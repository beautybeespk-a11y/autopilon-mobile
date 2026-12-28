import db from "../db.js";
import { cryptoRandom } from "../middleware.js";
import { chatComplete } from "../ai/provider.js";
import { listToolsForSkills, getTool } from "../tools/registry.js";
import { getAgentSkillIds } from "./permissions.js";
import { runTool, resumeAfterConfirmation } from "./executor.js";
import { resolveApprovalNotifications } from "./notifications.js";
import { enforceQuota } from "./billing.js";
import { enforceSpendLimit } from "./costControls.js";
import { recordAiTextUsage } from "./costEngine.js";
import { resolveOrgId } from "./voiceUsage.js";
import { getActivePlanForConversation } from "../agents/metaExpert/planner.js";
import { messageIndicatesExecutionApproval, fingerprintPlan } from "../agents/metaExpert/policy.js";
import { normalizePlanEnumAliases } from "../agents/metaExpert/planSchema.js";
import { getActiveStrategyForConversation, getMostRecentStrategyForConversation, getMostRecentExecutedStrategyForConversation, getExecutedAncestorStrategy, getStoredStrategy, hasValidApproval, recordStrategyApproval } from "../agents/metaExpertV2/strategyStore.js";
import { messageIndicatesExecutionApproval as messageIndicatesExecutionApprovalV2, messageIndicatesStrongExecutionApproval, PERFORMANCE_CLAIM_WORDS, messageAffirmsSuggestedUrl, extractUrlFromMessage, messageAcknowledgesSeparateCampaign, fingerprintStrategy as fingerprintStrategyV2 } from "../agents/metaExpertV2/policy.js";
import { trace as v2Trace } from "../agents/metaExpertV2/diagnostics.js";
import { reviseStrategy as reviseStrategyV2 } from "../agents/metaExpertV2/strategyBuilder.js";
import { deriveBudgetFromUserMessageIfMissing } from "../agents/metaExpertV2/strategySchema.js";
import { matchCreativeCandidateId, messageAffirmsPendingCreative, messageRequestsCreativeOptionsList, messageIsBareCreativeAffirmation } from "../agents/metaExpertV2/creativeResolution.js";
import { distinctiveTokens } from "../agents/metaExpertV2/productMatching.js";
import { findUnsourcedPriceClaims, snapshotSourcedPriceAmounts, snapshotSourcedDiscountPercents, parsePriceAmount, findListingPriceViolations, formatSourcedPostListing, fixSocialMarkdownImageLinks, hasSocialMarkdownImageLink } from "../agents/metaExpertV2/priceGrounding.js";
import { requireValidToken } from "../integrations/manager.js";
import { gatherBusinessSnapshot, resolveNamedProductForCreativeAnswer } from "../agents/metaExpertV2/businessSnapshot.js";

const MAX_STEPS = 8; // raised from 5 in Phase 2 — research flows chain search + multiple reads + report generation

// A real, recurring failure mode with faster/smaller models (this
// deployment's default is gpt-4o-mini): the model responds with type
// "final" and text like "let me check that for you" or "please hold on,"
// but never actually attaches a tool call — the turn just ends there, and
// whatever it said it would do never happens. Caught live in production
// (Meta Ads Manager narrating "I'll retrieve the posts" with an empty
// trace, three separate times in one debugging session). This can't be
// fully prevented by agent instructions alone (models don't follow
// wording 100% of the time) — this catches it at the one place every
// agent's response passes through, instead of re-patching each agent's
// prompt as the pattern turns up. Deliberately narrow and past-tense-safe
// (won't match "I checked and found..."): only future/present-intent
// phrasing that specifically implies an action is still pending.
//
// Two more real occurrences (live) escaped the "verb + immediate object"
// version of this regex: "I will first retrieve the recent posts..." and
// "Let me proceed with that." — both have a word (an adverb, a
// preposition) between the modal verb and its object, so a shape that
// required them adjacent still missed real cases. Chasing the exact
// grammatical shape of every way a model can phrase "I'm about to do
// this" is whack-a-mole. Matching on the commitment PHRASE alone — no
// requirement about what follows it — is far more robust, at the cost of
// occasionally nudging a legitimate final answer that happens to contain
// one of these (e.g. "I will continue monitoring this weekly" as a
// closing remark on completed work). That's an acceptable trade: the
// nudge is capped at one retry (MAX_NARRATION_NUDGES) and a correct final
// answer survives being asked to confirm it has nothing left to do,
// whereas a real unfulfilled action silently returned as done does not
// recover on its own. "let me know" is excluded — it's asking the user
// something, not promising an action.
// Round 69 (live, Nov 22 2026) — that "survives" claim is FALSE for a
// daily-check-in report: its recommendation says "Tell me and I will
// propose a fix for your approval", "I will" matches this pattern, and
// the nudge below told the model to "call the right tool now" — so it
// called propose_campaign_edit, the tool its recommendation named. The
// check-in report is a complete verified answer (its recommendation is
// an invitation for the user to reply, not an action the model owes
// now), so a final backed by a check-in this turn is exempt from this
// nudge — see the soundsLikeUnfulfilledAction check in the loop.
const NARRATION_WITHOUT_ACTION = /\b(let me(?!\s+know)|let's|i'll|i will|i'm going to|i am going to|i plan to|i need to|i'm about to|i am about to|hold on|one moment|give me a moment|please wait)\b/i;
// Exactly one retry — this must never become a second way to loop
// indefinitely alongside MAX_STEPS/stepsRun (which this doesn't touch,
// since a narrated-but-toolless response was never counted as a step to
// begin with). If the model narrates again even after being told to
// stop, just return that reply rather than keep spending real tokens on
// it — same "stop trying" instinct as the tool-failure retry message a
// few lines below already has for a different failure shape.
const MAX_NARRATION_NUDGES = 1;

// CONFIRMED LIVE BUG (round 17): after execute_strategy was blocked for a
// missing budget and the model correctly asked the user for one, the
// user replied with a plain number ("500/day"). The model's NEXT
// decision was "final" with the reply "Executing the strategy with a
// daily budget of 500 PKR." — Agent Trace showed only Planning ->
// Completed, no tool ever called. Nothing was actually revised or
// executed; the reply asserted a real-money action was happening when it
// wasn't. NARRATION_WITHOUT_ACTION above only catches FUTURE-tense
// commitments ("I'll do X") — it doesn't cover a PRESENT/PAST-tense claim
// that something is already running or done, which is arguably worse
// since it tells the customer a real action already occurred.
// checkStaleFactualAnswerGate (stepsRun === 0 only) and the honesty guard
// (only fires when build/revise_strategy was actually REJECTED this
// turn) both structurally can't catch this either — neither engages when
// no V2 tool was attempted at all this turn. Scoped tightly to the exact
// language a genuine execute/revise completion claim uses, and gated on
// hasV2Tools + neither revise_strategy nor execute_strategy having
// actually run this turn — a legitimate final reply after a REAL
// execute_strategy call this turn (e.g. "Your campaign is now created
// and paused") is untouched, since executeCalledThisTurn is true there.
// Round 19 (live testing): the SAME class of bug recurred with wording
// the pattern above didn't cover — "Your campaign to increase website
// sales is now set up and will be executed... Thank you for your
// approval!" (Agent Trace: Planning -> Completed, zero tool calls) — the
// user had just said "approved" and an active strategy existed, but
// execute_strategy was never even attempted. Chasing every possible
// phrasing of "I did it" with more regex alternatives is exactly the
// whack-a-mole this file's own NARRATION_WITHOUT_ACTION comment already
// warns against, so this adds a STRUCTURAL trigger instead of relying on
// wording alone: whenever the user's CURRENT message contains genuine
// approval language and an active V2 strategy exists, execute_strategy
// must actually be ATTEMPTED this turn — no phrasing of "final" is
// legitimate otherwise, regardless of what it says. This doesn't replace
// the text-pattern check (still useful for the non-approval case, e.g.
// round 17's "500/day" with no "approve" wording), it's checked in
// addition — either signal alone is enough to block.
// Round 21 (live testing): recurred YET AGAIN with a phrasing the round-19
// pattern still didn't cover — "The campaign has been successfully
// executed with the selected Pixel..." (Agent Trace: Planning ->
// Completed, zero tool calls). The adverb "successfully" inserted between
// "has been" and "executed" broke the old pattern's rigid adjacency
// requirement (`(has been) (executed)` with nothing allowed between them)
// — the third distinct wording variant to slip through in three rounds.
// Rather than keep adding exact phrases (guaranteed to lose the next
// round too), this now tolerates filler words between the auxiliary verb
// and the participle (`.{0,25}` gap) and adds "successfully executed" as
// its own unconditional catch-all, since that specific two-word phrase is
// an unambiguous completion claim on its own regardless of what precedes
// it.
const EXECUTION_CLAIM_WITHOUT_CALL_PATTERN = /\b(executing the (strategy|campaign)|i'?ve (set|updated|increased|revised|applied)\b.{0,30}\bbudget|successfully executed|(campaign|strategy|ad ?set)\b.{0,30}\b(is now|has been|will be|was)\b.{0,25}\b(created|running|live|executing|executed|set ?up)\b|proceeding to (execute|create) the (campaign|strategy))\b/i;
const MAX_EXECUTION_CLAIM_NUDGES = 1;
const MAX_PERFORMANCE_DATA_CLAIM_NUDGES = 1;
function checkExecutionClaimWithoutCallGate({ decision, userMessage, hasV2Tools, hasActiveV2Strategy, executeCalledThisTurn, reviseCalledThisTurn, executeGateBlockedThisTurn, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  if (executeCalledThisTurn || reviseCalledThisTurn) return null;
  const claimsCompletion = EXECUTION_CLAIM_WITHOUT_CALL_PATTERN.test(decision.message);
  // Live bug (round 29): "approvedButNeverAttempted" used to fire purely
  // off hasActiveV2Strategy + approval language, with no way to tell
  // "the model never even tried" (the original bug this gate exists for)
  // apart from "the model DID try execute_strategy, got a clear,
  // structural pre-check rejection (e.g. no budget set), and is now
  // honestly relaying that reason." Forcing a retry in the second case is
  // actively harmful — the SAME pre-check blocks it again, and after the
  // one nudge is spent, the hard-stop fallback below told the user to
  // just say "approve" again, which cannot fix a missing budget. Now
  // excluded via executeGateBlockedThisTurn — a genuinely honest final
  // reply that already explains what's blocking execution is left alone;
  // only a reply that actively CLAIMS completion (claimsCompletion) is
  // still caught, since that's dishonest regardless of what happened.
  // Round 35 follow-up: also excluded via destinationUrlJustAutoConfirmedThisTurn
  // — this SAME raw userMessage was already spent confirming the
  // destination URL via the deterministic pre-loop above; it must never
  // ALSO count as campaign-approval language pushing the model toward
  // execute_strategy in the same turn (the real risk this fix closes).
  // Round 38: same exclusion for pendingCreativeJustAutoConfirmedThisTurn
  // — messageAffirmsPendingCreative's own trigger words overlap directly
  // with approval language ("yes" satisfies both), unlike budget/Pixel/
  // creative-candidate's own signals.
  const approvedButNeverAttempted = hasActiveV2Strategy && messageIndicatesExecutionApprovalV2(userMessage) && !executeGateBlockedThisTurn && !destinationUrlJustAutoConfirmedThisTurn && !pendingCreativeJustAutoConfirmedThisTurn;
  if (!claimsCompletion && !approvedButNeverAttempted) return null;
  if (approvedButNeverAttempted && !claimsCompletion) {
    return 'The user just approved the active strategy in their current message, but meta_expert_v2.execute_strategy was never actually called this turn. Call it now with type "tool_call" — never tell the user the campaign is set up, created, executing, or running unless that tool call actually ran (it requires a separate confirmation step, so say that plainly if it comes back awaiting confirmation, never claim it already spent or executed).';
  }
  return 'Your reply claims the strategy is being executed, revised, updated, or set up, but neither meta_expert_v2.revise_strategy nor meta_expert_v2.execute_strategy was actually called this turn — nothing happened. If you now have what you need (e.g. a budget the user just gave you, or explicit approval), call the real tool now with type "tool_call" instead of describing it as done. Never describe an action as executing/created/updated/running/set up unless the matching tool call actually ran and succeeded this turn.';
}

// Round 54 fix (CRITICAL live production bug, worse than any prior one):
// "how did last week compare to the week before" and, separately,
// "which ad set is spending the most" were each answered with ZERO tool
// calls (Agent Trace: Planning -> Completed) and fully INVENTED numbers —
// claimed spend 5,000 against a real 587.41, claimed revenue 30,000
// against a real ALL-TIME account total of 57,340 (arithmetically
// impossible as a single week), and two fabricated CAMPAIGN names
// standing in for a specific ad set (one of them paused, with no ad set
// in the real active campaign at all). checkExecutionClaimWithoutCallGate
// above exists for a claimed ACTION with no backing call; nothing existed
// for a claimed DATA point. This is that gate, for data — the load-
// bearing fix for this round. Checked with NO stepsRun restriction, same
// reasoning as checkExecutionClaimWithoutCallGate: a tool call earlier
// this turn for something unrelated doesn't excuse fabricating a number
// now.
//
// Never a bare digit run alone (an id, a position, an unrelated count) —
// only a number appearing directly next to a RECOGNIZED performance-
// metric word counts as a claimed figure, in either order ("spend $500"
// or "$500 in spend").
const PERFORMANCE_METRIC_WORDS = "(?:spend|spent|roas|return on ad spend|cpa|cost per (?:acquisition|purchase|action|result|click)|ctr|click-through(?: rate)?|cpc|cpm|clicks?|impressions?|reach|purchases?|conversions?|revenue)";
const PERFORMANCE_NUMBER_TOKEN = "\\$?\\d[\\d,]*(?:\\.\\d+)?%?";
const METRIC_THEN_NUMBER_PATTERN = new RegExp(`\\b${PERFORMANCE_METRIC_WORDS}\\b[^.?!\\n]{0,25}?(${PERFORMANCE_NUMBER_TOKEN})`, "gi");
const NUMBER_THEN_METRIC_PATTERN = new RegExp(`(${PERFORMANCE_NUMBER_TOKEN})[^.?!\\n]{0,25}?\\b${PERFORMANCE_METRIC_WORDS}\\b`, "gi");
// A period-over-period CLAIM asserts a FRESH comparison was just
// computed — always needs its own fresh call this turn, even if its
// individual numbers happen to overlap with something said before (see
// priorAssistantFigures' own restatement exemption below, which
// deliberately excludes this case).
const PERIOD_COMPARISON_CLAIM_PATTERN = /\b(compared to|vs\.?|versus)\b.{0,20}\b(last week|this week|the week before|previous (week|period)|prior (week|period))\b|\blast week\b.{0,30}\b(the week before|previous week|prior week)\b|\bweek[- ]over[- ]week\b/i;
// get_business_snapshot is account/campaign granularity only — it cannot
// honestly name which SPECIFIC ad set is doing what. A reply mentioning
// "ad set(s)" with performance figures needs the granular tool
// specifically (or the campaign-edit tools, which read live ad-set data
// for their own drift check) — this is the second confirmed live bug:
// a campaign presented as if it were an ad set.
const AD_SET_MENTION_PATTERN = /\bad sets?\b/i;

function normalizePerformanceFigure(raw) {
  return raw.replace(/[$,]/g, "");
}
function extractPerformanceFigures(text) {
  if (typeof text !== "string") return [];
  const figures = new Set();
  for (const m of text.matchAll(METRIC_THEN_NUMBER_PATTERN)) figures.add(normalizePerformanceFigure(m[1]));
  for (const m of text.matchAll(NUMBER_THEN_METRIC_PATTERN)) figures.add(normalizePerformanceFigure(m[1]));
  return [...figures];
}

const PERFORMANCE_BACKED_TOOLS = [
  "meta_expert_v2.get_business_snapshot",
  "meta_expert_v2.get_performance_breakdown",
  "meta_expert_v2.build_strategy",
  "meta_expert_v2.revise_strategy",
  "meta_expert_v2.propose_campaign_edit",
  "meta_expert_v2.apply_campaign_edit",
  "meta_expert_v2.execute_strategy",
  // Round 68 — the daily check-in IS a performance-backed report
  // (yesterday, last 7 days, best/worst ad sets, real numbers from
  // live Meta). A reply that quotes it is backed, not unbacked: live,
  // Nov 21 2026, its absence here made the performance-data-claim gate
  // trip on a verbatim check-in reply and nudge the model to call
  // get_performance_breakdown and write its own summary instead.
  "meta_expert_v2.get_daily_checkin",
  // Phase 3 — scale/pause proposals/applies quote real ad-set numbers
  // and the user's own target; a reply presenting them is backed.
  "meta_expert_v2.propose_scale_pause",
  "meta_expert_v2.apply_scale_pause",
  "meta_expert_v2.get_target_cost_per_order",
  "meta_expert_v2.set_target_cost_per_order",
];
const AD_SET_GRANULAR_TOOLS = ["meta_expert_v2.get_performance_breakdown", "meta_expert_v2.propose_campaign_edit", "meta_expert_v2.apply_campaign_edit", "meta_expert_v2.get_daily_checkin", "meta_expert_v2.propose_scale_pause", "meta_expert_v2.apply_scale_pause"];

// priorAssistantFigures (built once per orchestrate() call from `history`
// — see this gate's call site) is every performance figure the ASSISTANT
// ITSELF already stated in an EARLIER turn of this SAME conversation. By
// induction, any such figure could only have reached history by already
// passing THIS gate once, backed by a real tool call at the time — so a
// follow-up restating it ("so the ROAS was 9.1?") is a legitimate
// reference to an already-verified fact, never a fresh fabrication, and
// must not be blocked. A number the USER supplies that the assistant
// never itself said is NOT in this set (it's built only from assistant
// turns), so confirming an invented user guess still gets caught — only
// a number genuinely traceable to this conversation's own prior real
// tool-backed reply is exempted, nothing "from nowhere."
// calledToolNames — a Set of every toolName dispatched THIS TURN,
// built from `toolResults` (always populated on every dispatch, success
// or failure — see this gate's call site). Round 54 follow-up fix:
// this gate originally read v2ToolCallCounts, which ONLY ever increments
// for V2_SINGLE_CALL_TOOLS/V2_RETRYABLE_BUILD_TOOLS (get_business_snapshot,
// execute_strategy, build_strategy, revise_strategy) — get_performance_breakdown
// was never in either set, so a genuinely successful call to it was
// invisible to this gate, which would then wrongly block an honest,
// backed reply. Caught by this round's own tests once get_performance_breakdown
// started succeeding more often (round 53's campaignId requirement
// previously meant most real calls to it failed anyway, which is why
// this stayed latent through the first round-54 production reports).
// Round 68 — exported so the regression suite can prove the backing
// lists directly: a check-in-backed reply must pass this gate.
export function checkPerformanceDataClaimWithoutCallGate({ decision, hasV2Tools, calledToolNames, priorAssistantFigures }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  const message = decision.message;
  const claimedFigures = extractPerformanceFigures(message);
  const claimsPeriodComparison = PERIOD_COMPARISON_CLAIM_PATTERN.test(message);
  if (!claimedFigures.length && !claimsPeriodComparison) return null;

  const isPureRestatement = claimedFigures.length > 0 && !claimsPeriodComparison
    && claimedFigures.every((f) => priorAssistantFigures.includes(f));
  if (isPureRestatement) return null;

  const mentionsAdSets = AD_SET_MENTION_PATTERN.test(message);
  const calledGranularTool = AD_SET_GRANULAR_TOOLS.some((t) => calledToolNames.has(t));
  if (mentionsAdSets && !calledGranularTool) {
    return 'Your reply names or compares specific AD SETS with performance numbers, but meta_expert_v2.get_performance_breakdown — the only tool with real ad-set-level data — was never called this turn. meta_expert_v2.get_business_snapshot alone is account/campaign-level and can never honestly answer an ad-set-level question. Call meta_expert_v2.get_performance_breakdown with the real campaign id now and answer ONLY from what it actually returns — never a campaign\'s own name or data presented as if it were an ad set.';
  }
  const calledAnyBackingTool = PERFORMANCE_BACKED_TOOLS.some((t) => calledToolNames.has(t));
  if (!calledAnyBackingTool) {
    return 'Your reply states specific performance figures or a period-over-period comparison, but no tool that could have returned real numbers was called this turn. Call meta_expert_v2.get_business_snapshot (account-level) or meta_expert_v2.get_performance_breakdown (one campaign, broken down by ad set/ad) now and answer ONLY from what it actually returns. Never state a specific number, percentage, or period comparison that wasn\'t just returned by a real tool call this turn — not from memory, not estimated, not invented.';
  }
  return null;
}

// Round 68 — the daily-check-in VERBATIM gate. The check-in tool
// returns ONE verified answer (reportText) and its description tells the
// model to copy it word for word — but a prompt instruction cannot
// survive another gate: live, Nov 21 2026, the performance-data-claim
// gate tripped on the verbatim reply and nudged the model to call
// get_performance_breakdown and write its own summary instead, so the
// user got "no activity in the last 7 days" with no numbers at all.
// This gate runs BEFORE that one in the final-decision loop and enforces
// the copy at the same layer as the delta and price gates: nudge once
// (the model re-reads the tool result and copies it), then on a second
// offense the turn is answered with the tool's reportText itself — a
// paraphrased check-in can never reach the user. Whitespace is
// normalised before comparing, so a reflowed copy still passes; any
// rewording, added recommendation, or dropped line does not. It only
// fires when the check-in tool actually ran this turn and returned a
// report — a reply with no check-in behind it is untouched.
export function checkDailyCheckinVerbatimGate({ decision, hasV2Tools, latestCheckinResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  const reportText = latestCheckinResult?.reportText;
  if (typeof reportText !== "string" || reportText.length === 0) return null;
  const normalize = (t) => String(t).replace(/\s+/g, " ").trim();
  if (normalize(decision.message) === normalize(reportText)) return null;
  return "Your reply is not the daily check-in report the tool returned. The tool's reportText is the verified answer — copy it word for word, nothing before it, nothing after it, no summary, no rewording, no extra recommendation of your own. Do not call another tool and do not write your own version of the numbers.";
}
const MAX_DAILY_CHECKIN_VERBATIM_NUDGES = 1;

// SEO Round 3 — validation gate, not just verbatim. Model may improve
// pack wording ONLY from tool facts; reply is checked in code: title
// <=60, meta <=160, clean slug, keyword first line + benefits heading,
// FAQ/alt present, every price/size matches store facts, no placeholder
// or filler when store material exists. One repair nudge naming the
// failures, then the verified tool pack is delivered labelled fallback.
export function checkSeoPackQualityGate({ decision, userMessage, latestSeoPackText, latestSeoPackFacts }) {
  if (decision.type !== "final" || typeof decision.message !== "string") return null;
  if (typeof latestSeoPackText !== "string" || !latestSeoPackText.length) return null;
  if (!/\b(rank\s*math|seo pack|full pack|draft pack)\b/i.test(String(userMessage || ""))) return null;
  const msg = decision.message;
  const normalize = (t) => String(t).replace(/\s+/g, " ").trim();
  if (normalize(msg) === normalize(latestSeoPackText)) return null;
  const failures = [];
  const field = (label) => msg.match(new RegExp(`^${label}:\\s*(.+)$`, "im"))?.[1]?.trim() || "";
  const keyword = field("Focus keyword"), title = field("SEO title"), meta = field("Meta description"), slug = field("Slug");
  if (!keyword) failures.push("missing focus keyword");
  if (!title || title.length > 60) failures.push("SEO title missing or over 60 characters");
  if (!meta || meta.length > 160) failures.push("meta description missing or over 160 characters");
  if (!slug || slug.length > 60 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) failures.push("slug missing or not clean complete words");
  if (!/^Category:/im.test(msg)) failures.push("missing category");
  const tags = field("Tags").split(",").map((t) => t.trim()).filter(Boolean);
  if (tags.length < 5 || tags.length > 7) failures.push("tags must be 5-7");
  if (!/FAQ:/i.test(msg) || !/\bQ:/.test(msg)) failures.push("missing FAQ with real answers");
  if (!/^Image alt text:\s*\S/im.test(msg)) failures.push("missing image alt text");
  const longPart = msg.split(/Long description:/i)[1] || "";
  if (keyword && !longPart.toLowerCase().includes(keyword.toLowerCase())) failures.push("keyword missing from long description first line");
  if (keyword && !msg.includes(`Benefits of ${keyword}`)) failures.push("benefits heading must contain the focus keyword");
  const facts = latestSeoPackFacts || {};
  for (const m of msg.matchAll(/\b(?:PKR|Rs\.?|USD|\$)\s?(\d[\d,]*(?:\.\d+)?)/gi)) {
    if (!facts.price || Number(m[1].replace(/,/g, "")) !== Number(facts.price)) failures.push("a price does not match store facts");
  }
  const realSize = facts.size ? String(facts.size).toLowerCase().replace(/\s+/g, "") : null;
  for (const m of msg.matchAll(/\b(\d+(?:\.\d+)?)\s?(ml|g|kg|l|oz)\b/gi)) {
    if (`${m[1]}${m[2].toLowerCase()}` !== realSize) failures.push("a size does not match store facts");
  }
  if (facts.hasDescription && /(not listed yet|only benefits stated|confirm each benefit|copy the exact directions|shop cleanser)/i.test(msg))
    failures.push("placeholder/filler copy although store description has real material");
  if (/safe fallback|failed validation/i.test(msg)) failures.push("internal validation label must not be shown to the customer");
  if (/\b(is|are|was|were|the|a|an|for|with|to|of|and|or)\.$/i.test(meta.trim())) failures.push("meta description ends in a broken sentence");
  if (facts.country && keyword && !keyword.toLowerCase().includes(String(facts.country).toLowerCase()))
    failures.push("focus keyword missing country buying intent");
  if (!failures.length) return null;
  return `Your Rank Math pack failed validation: ${[...new Set(failures)].join("; ")}. Rewrite it using ONLY the tool's store facts — or copy packText word for word. Never invent a price, size, ingredient or claim.`;
}
export const checkSeoPackVerbatimGate = checkSeoPackQualityGate;
const MAX_SEO_PACK_VERBATIM_NUDGES = 1;

// Round 69 (live, Nov 22 2026) — the tools a daily check-in must never
// lead to in the same turn. A check-in is a REPORT plus an invitation
// ("tell me and I will propose a fix"): the turn's job is to deliver
// it and wait for the user. Any edit/execute/propose call after it is
// unprompted by definition — nobody asked for a change in this turn —
// and it is exactly what happened live: the model called
// propose_campaign_edit right after the check-in and the call failed
// only because that conversation had no executed campaign; in a
// conversation where the agent DID create the campaign it would have
// started an edit flow the customer never asked for. Read-only tools
// are deliberately NOT in this set: the check-in tool's own
// description already tells the model not to call anything after it,
// and a read-only follow-up cannot start an action flow.
const CHECKIN_BLOCKED_ACTION_TOOLS = new Set([
  "meta_expert_v2.propose_campaign_edit",
  "meta_expert_v2.apply_campaign_edit",
  // Phase 3 — the check-in's scale/pause section is words only; storing
  // or applying a proposal in the same turn would be the unprompted
  // edit PR #18 forbids. The user replies first.
  "meta_expert_v2.propose_scale_pause",
  "meta_expert_v2.apply_scale_pause",
  "meta_expert_v2.execute_strategy",
  "meta_expert_v2.build_strategy",
  "meta_expert_v2.revise_strategy",
]);
const MAX_CHECKIN_ACTION_BLOCK_NUDGES = 1;
// Round 69 — exported so the regression suite can prove the block
// directly, same discipline as checkDailyCheckinVerbatimGate above.
// Returns the nudge text when the call must be blocked, null when it
// may proceed: only an action tool selected AFTER get_daily_checkin
// already ran this turn is blocked. A later turn (new user message)
// is unaffected — the check is per-turn, from toolResults.
export function checkCheckinActionBlock({ toolName, checkinRanThisTurn }) {
  if (!checkinRanThisTurn) return null;
  if (!CHECKIN_BLOCKED_ACTION_TOOLS.has(toolName)) return null;
  return `"${toolName}" cannot be called after a daily check-in in the same turn. The check-in is a report — its recommendation is an invitation for the user to reply, not an instruction to act now. Respond with type "final" using the check-in report text, and wait for the user to ask for a change before proposing or applying one.`;
}

// Round 55 (Phase 3B — diagnosis). Sibling to
// checkPerformanceDataClaimWithoutCallGate above, same discipline: a
// JUDGEMENT (not just a raw figure) must be backed by a real tool result
// this turn. performanceBreakdown.js now computes a deterministic
// `diagnosis` array (creative fatigue, zero conversions, CTR decline,
// budget concentration — see that file's own header comment for the full
// design and the thresholds). This gate stops the model from reaching a
// verdict in its own words — "this ad set looks fatigued" — when either
// the tool was never called this turn, or it was called and returned no
// diagnosis findings at all (meaning nothing actually crossed a
// threshold). Deliberately checked at the coarse grain of "did
// diagnosis come back non-empty," not by matching the claim's exact
// wording against a specific finding — the same grain
// checkPerformanceDataClaimWithoutCallGate already uses for raw figures
// (it trusts "a backing tool was called," not a figure-by-figure replay).
const DIAGNOSIS_CLAIM_PATTERN = /\b(fatigu(?:e|ed|ing)|losing|underperform\w*|declin\w*|worsening|struggling|saturat\w*|burnt?[- ]out|creative problem)\b/i;
const MAX_DIAGNOSIS_CLAIM_NUDGES = 1;
function checkDiagnosisClaimWithoutBackingGate({ decision, hasV2Tools, calledToolNames, latestBreakdownResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  if (!DIAGNOSIS_CLAIM_PATTERN.test(decision.message)) return null;
  const hasBacking = calledToolNames.has("meta_expert_v2.get_performance_breakdown") && latestBreakdownResult?.diagnosis?.length > 0;
  if (hasBacking) return null;
  return 'Your reply makes a performance judgement (fatigue, underperformance, decline, saturation...), but meta_expert_v2.get_performance_breakdown either wasn\'t called this turn or returned no diagnosis findings at all — meaning nothing actually crossed a real threshold. Call it now and base any judgement ONLY on what diagnosis actually returns, with the real number and threshold it names — never a verdict from memory or intuition. If diagnosis genuinely returns nothing, say the data doesn\'t support a judgement right now rather than asserting one.';
}

// Round 55 (Phase 3B) — 3B is RECOMMENDATIONS ONLY: no tool exists this
// round that pauses a campaign/ad set, changes a budget, or disables
// anything (that's 3C). So a claim that one of those already happened is
// never true, full stop — unlike the gates above, there is no "was the
// right tool called" check to make, because no such tool exists to call.
// Blocked unconditionally, no nudge: there's nothing to retry toward.
const FALSE_ACTION_CLAIM_PATTERN = /\bi'?ve (paused|turned off|disabled|stopped|reduced the budget|cut the budget|lowered the budget)\b/i;
const MAX_FALSE_ACTION_CLAIM_NUDGES = 1;
function checkFalseActionClaimGate({ decision, hasV2Tools }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  if (!FALSE_ACTION_CLAIM_PATTERN.test(decision.message)) return null;
  return "Your reply claims you already paused, disabled, or changed the budget of something. No tool exists yet that can do that — this round is recommendations only. Rewrite your reply as a recommendation (\"consider pausing...\", \"this ad set is a candidate for a lower budget...\") and never state that an action was taken.";
}

// Requirement (round 54): the hard-stop below must never be a dead end —
// "never getting numbers is the one that cannot bend," but a user asking
// a reasonable question still deserves either real data or an honest,
// specific reason it isn't available right now, never just "ask again."
// Attempts ONE real, always-safe fetch (get_business_snapshot — zero
// parameters, the same call instruction #1 already tells the model to
// make first) and composes the reply from WHATEVER IT ACTUALLY RETURNED —
// never from the model's own rejected claim. Deliberately never includes
// a number from bestPerformingCampaigns (real campaign NAMES/ids only) —
// this function's whole job is to be the one place that is allowed to
// fail toward "no numbers" with total confidence, so it holds itself to
// an even stricter bar than the gate it backs up.
async function composeHonestPerformanceFallback(userId, userMessage) {
  try {
    const snapshot = await gatherBusinessSnapshot(userId, { userMessage });
    if (!snapshot.metaConnected) {
      return "I don't have a verified answer for that — your Meta Ads account isn't connected right now, so there's no real data to report. Connect it and ask again.";
    }
    const items = snapshot.metaHistory?.bestPerformingCampaigns?.items || [];
    if (!items.length) {
      return "I don't have a verified answer for that right now — I wasn't able to confirm real performance data for any campaign in this account just now. Ask me again in a moment, or name a specific campaign and I'll pull its real numbers directly.";
    }
    const names = items.map((c) => `"${c.name}" (id ${c.campaignId})`).join(", ");
    return `I don't have a verified answer for that yet, so rather than guess, here's what I can actually confirm right now: your real campaigns with recent data are ${names}. Tell me which one you'd like a detailed breakdown for (ad sets, ads, or a week-over-week comparison) and I'll pull the real numbers for it.`;
  } catch (err) {
    return "I wasn't able to pull real performance numbers just now — please ask again in a moment and I'll fetch the actual figures rather than guess.";
  }
}

// Round 54 follow-up (live production bug): get_performance_breakdown
// correctly returned real, internally-consistent numbers for a
// last_30d-resolved comparison, but the reply itself called the two
// 30-day windows "last week (September 9 to October 8)" and "previous
// week (August 10 to September 8)." The numbers were real; the period
// NAME was a false statement about what was actually measured. Enforced
// deterministically — the real resolved span, not the model's own
// wording, decides whether "week" language is even allowed.
const CURRENT_WEEK_PHRASE_TEST = /\b(last week|this week)\b/i;
const PRIOR_WEEK_PHRASE_TEST = /\b(the week before|previous week|prior week)\b/i;
const WEEK_OVER_WEEK_TEST = /\bweek[- ]over[- ]week\b/i;
const ANY_WEEK_LABEL_PATTERN = /\b(last week|this week|the week before|previous week|prior week|week[- ]over[- ]week)\b/i;
const CURRENT_WEEK_PHRASE_GLOBAL = /\b(last week|this week)\b/gi;
const PRIOR_WEEK_PHRASE_GLOBAL = /\b(the week before|previous week|prior week)\b/gi;
const WEEK_OVER_WEEK_GLOBAL = /\bweek[- ]over[- ]week\b/gi;
const MAX_PERIOD_MISLABEL_NUDGES = 1;

function daySpanBetween(since, until) {
  if (!since || !until) return null;
  const start = new Date(`${since}T00:00:00Z`);
  const end = new Date(`${until}T00:00:00Z`);
  return Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
}

// Reads the actual resolved span(s) straight off THIS turn's real
// get_performance_breakdown result — never off the model's own claim.
// `current` covers both shapes the tool returns: a comparison's own
// currentRange, or (no comparison requested) the top-level dateRange.
function resolveBreakdownSpans(result) {
  const currentRange = result?.comparison?.currentRange
    || (result?.dateRange?.resolvedSince && result?.dateRange?.resolvedUntil
      ? { since: result.dateRange.resolvedSince, until: result.dateRange.resolvedUntil, label: result.dateRange.label }
      : null);
  const priorRange = result?.comparison?.priorRange || null;
  return {
    currentSpan: currentRange ? daySpanBetween(currentRange.since, currentRange.until) : null,
    priorSpan: priorRange ? daySpanBetween(priorRange.since, priorRange.until) : null,
    currentLabel: currentRange?.label || null,
    priorLabel: priorRange?.label || null,
  };
}

function checkPeriodMislabelGate({ decision, hasV2Tools, latestBreakdownResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string" || !latestBreakdownResult) return null;
  const message = decision.message;
  if (!ANY_WEEK_LABEL_PATTERN.test(message)) return null;
  const { currentSpan, priorSpan, currentLabel, priorLabel } = resolveBreakdownSpans(latestBreakdownResult);
  const currentWrong = CURRENT_WEEK_PHRASE_TEST.test(message) && currentSpan != null && currentSpan !== 7;
  const priorWrong = PRIOR_WEEK_PHRASE_TEST.test(message) && priorSpan != null && priorSpan !== 7;
  const wowWrong = WEEK_OVER_WEEK_TEST.test(message) && ((currentSpan != null && currentSpan !== 7) || (priorSpan != null && priorSpan !== 7));
  if (!currentWrong && !priorWrong && !wowWrong) return null;
  const parts = [];
  if (currentSpan != null) parts.push(`the current period is actually ${currentSpan} days (${currentLabel})`);
  if (priorSpan != null) parts.push(`the prior period is actually ${priorSpan} days (${priorLabel})`);
  return `Your reply calls the period "a week," but ${parts.join(" and ")} — never say "last week"/"the week before"/"week over week" unless the real resolved span is exactly 7 days. Restate using the ACTUAL label from the tool result (dateRange.label, or comparison.currentRange.label/priorRange.label) or the real dates/day-count directly, worded naturally.`;
}

// Hard-stop path — the nudge was spent and the reply STILL mislabels the
// period. Rather than block the whole reply (the NUMBERS are real and
// already correct), deterministically rewrite just the mislabelled
// phrase using the real label computed from the actual resolved dates —
// same natural phrasing the tool itself would state ("the 30 days from 9
// Sep to 8 Oct"), never a mechanical date dump.
function rewritePeriodMislabel(message, latestBreakdownResult) {
  const { currentSpan, priorSpan, currentLabel, priorLabel } = resolveBreakdownSpans(latestBreakdownResult);
  let rewritten = message;
  if (currentLabel && currentSpan !== 7) rewritten = rewritten.replace(CURRENT_WEEK_PHRASE_GLOBAL, currentLabel);
  if (priorLabel && priorSpan !== 7) rewritten = rewritten.replace(PRIOR_WEEK_PHRASE_GLOBAL, priorLabel);
  if ((currentSpan != null && currentSpan !== 7) || (priorSpan != null && priorSpan !== 7)) {
    rewritten = rewritten.replace(WEEK_OVER_WEEK_GLOBAL, "period-over-period");
  }
  return rewritten;
}

// Round 54 follow-up #3 (live production bug): checkPeriodMislabelGate
// above guards how a period is NAMED once get_performance_breakdown
// actually returned a comparison — it has nothing to say when a
// comparison was never attempted in the first place. Live bug: asked
// "how did last week compare to the week before," the model called the
// tool with a plain 30-day range and no compareToPriorPeriod at all —
// the reply stated a single total, no "last week" wording to catch
// (correctly not caught by the gate above), and the user had no way to
// tell from the output that a different question had been answered.
// Same failure class as checkPerformanceDataClaimWithoutCallGate: a
// reply that silently answers something other than what was asked.
//
// COMPARISON_WORD_PATTERN alone ("compare"/"vs"/"versus") is too broad
// for a Meta-ads conversation — "compare these two creative images" and
// "which ad set is spending the most vs the others" are ordinary,
// non-period questions that must never trip this. Only fires when a
// comparison word appears near actual period/time vocabulary (week,
// month, day, period, previous, prior, before, last, yesterday) — the
// false-positive cost here is unusually high, since the fallback below
// is a hard stop, not a deterministic rewrite: a wrongly-fired gate kills
// a legitimate question outright rather than just rephrasing a label.
const COMPARISON_WORD_PATTERN = /\b(compar(?:e|ed|ing|ison)|vs\.?|versus)\b/gi;
const PERIOD_VOCAB_PATTERN = /\b(weeks?|months?|days?|period|previous|prior|before|last|yesterday)\b/i;
const WEEK_OR_MONTH_OVER_OVER_PATTERN = /\bweek[- ]over[- ]week\b|\bmonth[- ]over[- ]month\b/i;
const COMPARISON_PROXIMITY_CHARS = 40;
function messageRequestsPeriodComparison(message) {
  if (typeof message !== "string") return false;
  if (WEEK_OR_MONTH_OVER_OVER_PATTERN.test(message)) return true;
  for (const match of message.matchAll(COMPARISON_WORD_PATTERN)) {
    const windowStart = Math.max(0, match.index - COMPARISON_PROXIMITY_CHARS);
    const windowEnd = Math.min(message.length, match.index + match[0].length + COMPARISON_PROXIMITY_CHARS);
    if (PERIOD_VOCAB_PATTERN.test(message.slice(windowStart, windowEnd))) return true;
  }
  return false;
}
const MAX_COMPARISON_MISSING_NUDGES = 1;
// latestBreakdownResult?.comparison is the right test, not merely
// whether get_performance_breakdown was called: an honest
// { unavailable: true, reason: "..." } (genuinely nothing to compare
// against) means a comparison WAS attempted, and must pass through
// untouched — only the silent case, where no comparison was even
// attempted, trips this.
function checkComparisonRequestedButMissingGate({ decision, hasV2Tools, userMessage, latestBreakdownResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  if (!messageRequestsPeriodComparison(userMessage)) return null;
  if (latestBreakdownResult?.comparison) return null;
  return 'You asked a question that compares two periods, but your reply reports only a single-period total — no actual period-over-period comparison was performed this turn. Call meta_expert_v2.get_performance_breakdown with a specific campaignId AND compareToPriorPeriod: true now, and answer using the real current-vs-prior totals and deltas it returns — never a single total presented as if it answered a comparison question.';
}

// Round 57 (Test 2 live bug — deltas copied, not computed): the delta
// COMPUTATION in performanceBreakdown.js is correct (it computes
// percentChange from the real current/prior totals and rates, and the
// round-53 tests pin it) — but nothing ever verified the REPLY's delta
// figures against it. In live testing the model reported byte-identical
// deltas across two runs with different underlying numbers (spend
// +343.70%, CTR +15.93%, frequency +63.81% — the frequency figure
// matching NEITHER run's ratio, +64.58% and +20.00%): it copied delta
// percentages from conversation history instead of the tool result's
// comparison.deltas. The existing gates only check that A backing tool
// was called, never that the percentages match what it returned. This
// gate closes that hole at the same layer: when a real comparison was
// performed this turn, any delta percentage the final reply states for a
// NAMED metric must match the tool's computed delta for that metric.
// A percentage only counts as a STATED DELTA when it carries an explicit
// sign ("+343.70%", "-8.25%") or a direction word just before it ("rose
// 15.93%", "down 20%") — a plain percentage ("CTR 4.08%") is a RATE, not
// a delta, and is never compared, so a reply that only quotes rates
// passes untouched. Tolerance is 0.5 percentage points: quoting the
// tool's deltas verbatim differs by at most 0.01 (rounding), and
// honestly recomputing from the displayed rounded totals by at most
// ~0.3 — while the live copied frequency delta was 0.77 points off the
// displayed-totals figure in the good run and 43.81 off in the bad one.
// A copy that lands within 0.5 points of the true delta is
// undetectable by value alone — accepted residual, documented here
// rather than silently: the nudge hands the model the exact correct
// values either way, so even a borderline false positive self-corrects.
const COMPARISON_DELTA_LABELS = [
  { pattern: /\bspend\b/i, key: "spendPct", name: "spend" },
  { pattern: /\bpurchases?\b|\borders?\b/i, key: "purchasesPct", name: "purchases" },
  { pattern: /\bcpa\b/i, key: "cpaPct", name: "CPA" },
  { pattern: /\broas\b/i, key: "roasPct", name: "ROAS" },
  { pattern: /\bctr\b/i, key: "ctrPct", name: "CTR" },
  { pattern: /\bfrequency\b/i, key: "frequencyPct", name: "frequency" },
  { pattern: /\bcpc\b/i, key: "cpcPct", name: "CPC" },
  { pattern: /\bcpm\b/i, key: "cpmPct", name: "CPM" },
  { pattern: /\bcvr\b/i, key: "cvrPct", name: "CVR" },
  { pattern: /\baov\b/i, key: "aovPct", name: "AOV" },
];
const DELTA_TOLERANCE_PP = 0.5;
const DELTA_LABEL_PROXIMITY_CHARS = 40;
const DELTA_DIRECTION_WORDS = /\b(up|down|rose|risen|fell|fallen|increased|decreased|grew|grown|shrank|shrunk|higher|lower|jumped|dropped|climbed|change|changed|delta)\b/i;
const DELTA_DIRECTION_DOWN_WORDS = /\b(down|fell|fallen|decreased|shrank|shrunk|lower|dropped)\b/i;
export function checkComparisonDeltaMismatchGate({ decision, hasV2Tools, latestBreakdownResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  const deltas = latestBreakdownResult?.comparison?.deltas;
  if (!deltas || typeof deltas !== "object") return null;
  const message = decision.message;
  const mismatches = [];
  for (const match of message.matchAll(/([+-]?)(\d+(?:\.\d+)?)\s*%/g)) {
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    const tokenStart = match.index;
    // Is this a stated DELTA? Explicit sign, or a direction word in the
    // ~14 chars before the number. A plain "4.08%" is a rate — skip.
    let stated = null;
    if (match[1] === "+") stated = value;
    else if (match[1] === "-") stated = -value;
    else {
      const before = message.slice(Math.max(0, tokenStart - 14), tokenStart);
      if (!DELTA_DIRECTION_WORDS.test(before)) continue;
      stated = DELTA_DIRECTION_DOWN_WORDS.test(before) ? -value : value;
    }
    // Attribute it to the nearest metric label. A label BEFORE the value
    // wins over one after it: in the natural "Spend +343.70%, CTR
    // +15.93%" list form, the NEXT metric's label sits only a couple of
    // characters after the previous metric's value, so nearest-by-distance
    // alone mis-attributes +343.70% to CTR. Only when no label precedes
    // the value within 40 chars (e.g. "up 343.70% on spend") is a
    // following label used.
    let nearest = null;
    let nearestBeforeDistance = Infinity;
    let nearestAfterDistance = Infinity;
    let nearestAfter = null;
    for (const label of COMPARISON_DELTA_LABELS) {
      for (const labelMatch of message.matchAll(new RegExp(label.pattern.source, "gi"))) {
        if (labelMatch.index + labelMatch[0].length <= tokenStart) {
          const distance = tokenStart - (labelMatch.index + labelMatch[0].length);
          if (distance <= DELTA_LABEL_PROXIMITY_CHARS && distance < nearestBeforeDistance) {
            nearest = label;
            nearestBeforeDistance = distance;
          }
        } else if (labelMatch.index >= tokenStart + match[0].length) {
          const distance = labelMatch.index - (tokenStart + match[0].length);
          if (distance <= DELTA_LABEL_PROXIMITY_CHARS && distance < nearestAfterDistance) {
            nearestAfter = label;
            nearestAfterDistance = distance;
          }
        }
      }
    }
    if (!nearest) nearest = nearestAfter;
    if (!nearest) continue;
    const computed = deltas[nearest.key];
    if (typeof computed !== "number") continue; // null delta (zero base) — nothing to verify against
    if (Math.abs(stated - computed) > DELTA_TOLERANCE_PP) {
      mismatches.push({ name: nearest.name, stated, computed });
    }
  }
  if (!mismatches.length) return null;
  const lines = mismatches.map((m) => `  - ${m.name}: you wrote ${m.stated >= 0 ? "+" : ""}${m.stated}% — the real comparison returns ${m.computed >= 0 ? "+" : ""}${m.computed.toFixed(2)}%`).join("\n");
  const correct = COMPARISON_DELTA_LABELS
    .filter((l) => typeof deltas[l.key] === "number")
    .map((l) => `${l.name} ${deltas[l.key] >= 0 ? "+" : ""}${deltas[l.key].toFixed(2)}%`)
    .join(", ");
  return `Your reply states period-over-period deltas that do NOT match the real comparison this turn's meta_expert_v2.get_performance_breakdown call actually returned:\n${lines}\nQuote the tool result's comparison.deltas verbatim — never restate delta percentages from an earlier message, and never recompute them from rounded figures. The real deltas are: ${correct}.`;
}

// Round 57 — deterministic fallback for the delta gate above: on the
// second offense the reply is built from the tool result's own computed
// deltas, never from the model's words, so the user still gets the real
// comparison instead of a refusal.
function formatVerifiedComparisonReply(latestBreakdownResult) {
  const comparison = latestBreakdownResult?.comparison;
  const deltas = comparison?.deltas;
  if (!deltas || typeof deltas !== "object") return null;
  const fmt = (v) => (typeof v === "number" ? `${v >= 0 ? "+" : ""}${v.toFixed(2)}%` : "n/a");
  const currentLabel = comparison.currentRange?.label || "the current period";
  const priorLabel = comparison.priorRange?.label || "the prior period";
  const lines = COMPARISON_DELTA_LABELS.map((l) => `${l.name}: ${fmt(deltas[l.key])}`).join("\n");
  return `Here's the period-over-period comparison from the real data (${currentLabel} vs ${priorLabel}):\n${lines}`;
}
const MAX_COMPARISON_DELTA_NUDGES = 1;

// Round 60 (stale price live bug — Nov 19 2026): in a NEW chat the owner
// asked "which product should I use as the creative?" and the agent
// recommended the Huda Beauty Liquid Matte Mousse with "Price: PKR 1700
// each" — while the live store price is Rs 1,299 (the price WAS 1,700
// before and has since changed). The same stale 1,700 had already been
// caught and fixed in the 11.11 sale captions on Nov 13. Two price paths
// exist and only one is safe: the candidate list is rendered by backend
// code from the snapshot's live sampleProducts (it showed 1,299 in the
// same session, twice), while the recommendation prose is model free text
// — the model HAD 1,299 in context and still wrote 1,700, most likely
// picked up from an old Facebook post caption (the agent itself said the
// product "has recently been featured in your Facebook posts", and
// captions carry prices — the Oct 2 Maybelline caption says "Price 1250
// Each"). Nothing stopped it: there is no price check anywhere under
// server/ (grep "price" over this file returns zero hits), and the tool
// description's NEVER-invent list doesn't include prices — performance
// figures got a guard in round 54 and deltas got
// checkComparisonDeltaMismatchGate in round 57, but a price typed by
// hand in prose had neither the instruction nor the gate. This gate
// closes that hole at the same layer, mirroring the delta gate: when a
// snapshot was fetched this turn, any currency-marked price the final
// reply states next to a product name from that snapshot must match the
// snapshot's price for that product, exactly.
//
// What counts as a STATED PRICE: a number carrying a currency marker
// (Rs/PKR/₨) — the candidate list's bare "(id 6362, 1299)" numbers never
// match, so the safe list path is untouched. Skipped, never verified:
// a daily/monthly budget ("PKR 550/day", "PKR 550 per day", or anything
// with "budget" just before it), a discount ("Rs 500 off", "Save Rs
// 500"), a struck-through old price ("was Rs 7,500"), and a threshold
// ("free shipping over Rs 7,500") — none of those is a claim about the
// product's current price. A price is only attributed to a product when
// a cluster of that product's distinctive name tokens (at least 3, or
// all of them for a short name, within a 60-char span — the same floor
// as the token-matching rule) sits within 120 chars of it, and that
// product is the uniquely nearest one; a tie, or a product named
// nowhere near the price, fails open — the gate can only verify what it
// can attribute, and an unverifiable price is the model's business, not
// a provable lie. Comparison is exact on the parsed number (1,299 ==
// 1299.00); prices are catalogue facts, not estimates, so there is no
// tolerance to argue about.
// Round 61 (Nov 20 2026 — the morning after PR #9 deployed): the live
// reply that slipped through wrote the price number-first, "1700 PKR",
// and the pattern below only matched currency-BEFORE-number, so the gate
// saw zero stated prices and never fired. The pattern now matches the
// currency on either side of the number; findRecommendationPriceMismatches
// takes the number from whichever group matched. The skip rules are
// unchanged and were re-verified for number-first forms ("550 PKR/day"
// still skips — the after-text /day check applies after the match, which
// now ends after "PKR" — and "was 1,700 PKR" still skips, the was-before
// check looking at the text before the digits).
const PRICE_CURRENCY_PATTERN = /(?:(?:Rs\.?|PKR|₨)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:Rs\.?|PKR|₨))/gi;
const PRICE_MENTION_SPAN_CHARS = 60;
const PRICE_MENTION_MIN_TOKENS = 3;
const PRICE_PRODUCT_PROXIMITY_CHARS = 120;
const PRICE_BUDGET_SKIP_BEFORE_CHARS = 25;
const PRICE_WAS_SKIP_BEFORE_CHARS = 15;
const PRICE_THRESHOLD_SKIP_BEFORE_CHARS = 15;

function escapeRegExpForPriceGate(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Spans in `message` where enough distinctive tokens of `productName`
// cluster together to count as the product being named there. A mention
// is a SET of tokens, not the full name word-for-word: the live reply
// said "Huda Beauty Liquid Matte Mousse" while the catalogue name is
// "Huda Beauty Liquid Matte Mousse Soft Blur Lip Cream".
function findProductNameMentions(message, productName) {
  const wanted = distinctiveTokens(productName);
  if (!wanted.length) return [];
  const required = Math.min(PRICE_MENTION_MIN_TOKENS, wanted.length);
  const lower = message.toLowerCase();
  const hits = [];
  for (const token of wanted) {
    const re = new RegExp(`\\b${escapeRegExpForPriceGate(token)}\\b`, "g");
    for (const m of lower.matchAll(re)) {
      hits.push({ token, index: m.index, end: m.index + m[0].length });
    }
  }
  if (!hits.length) return [];
  hits.sort((a, b) => a.index - b.index);
  const spans = [];
  for (let i = 0; i < hits.length; i++) {
    const start = hits[i].index;
    const cluster = [hits[i]];
    for (let j = i + 1; j < hits.length && hits[j].index <= start + PRICE_MENTION_SPAN_CHARS; j++) {
      cluster.push(hits[j]);
    }
    if (new Set(cluster.map((h) => h.token)).size >= required) {
      spans.push({ start, end: Math.max(...cluster.map((h) => h.end)) });
    }
  }
  return spans;
}

function formatPriceLike(originalNumeric, value) {
  const hasCommas = originalNumeric.includes(",");
  const decimals = originalNumeric.includes(".") ? originalNumeric.split(".")[1].length : 0;
  let out = hasCommas ? Number(value).toLocaleString("en-US") : String(value);
  if (decimals > 0) {
    const [intPart, decPart] = out.split(".");
    out = `${intPart}.${(decPart || "").padEnd(decimals, "0").slice(0, decimals)}`;
  }
  return out;
}

// The shared scan behind both the gate and the deterministic fallback:
// every currency-marked price in the reply that can be attributed to
// exactly one snapshot product, whose stated number differs from that
// product's live catalogue price. Returns the mismatches with the exact
// matched text and its index, so the fallback can rewrite them in place.
function findRecommendationPriceMismatches(message, sampleProducts) {
  const products = (Array.isArray(sampleProducts) ? sampleProducts : [])
    .filter((p) => p && typeof p.name === "string" && p.name.trim() && parsePriceAmount(p.price) !== null);
  if (!products.length || typeof message !== "string" || !message) return [];
  const mentionsByProduct = products.map((product) => ({
    product,
    cataloguePrice: Number(product.price),
    mentions: findProductNameMentions(message, product.name),
  })).filter((entry) => entry.mentions.length > 0);
  if (!mentionsByProduct.length) return [];
  const mismatches = [];
  for (const match of message.matchAll(PRICE_CURRENCY_PATTERN)) {
    // Round 61: the currency may sit on either side of the number
    // ("PKR 1700" or "1700 PKR") — the number is whichever group matched.
    const numericText = match[1] ?? match[2];
    const stated = Number(numericText.replace(/,/g, ""));
    if (!Number.isFinite(stated)) continue;
    const priceStart = match.index;
    const priceEnd = match.index + match[0].length;
    // Not a current-price claim: a budget, a discount, a struck-through
    // old price, or a threshold — never verified, never flagged.
    const after = message.slice(priceEnd, priceEnd + 12);
    if (/^\s*(\/(day|month|week)|per\s+(day|month|week)\b|a\s+(day|month|week)\b)/i.test(after)) continue;
    if (/^\s*off\b/i.test(after)) continue;
    const before = message.slice(Math.max(0, priceStart - PRICE_BUDGET_SKIP_BEFORE_CHARS), priceStart);
    if (/\b(budget|save|saved|saving|discount)\b/i.test(before)) continue;
    const wasBefore = message.slice(Math.max(0, priceStart - PRICE_WAS_SKIP_BEFORE_CHARS), priceStart);
    if (/\bwas\b/i.test(wasBefore)) continue;
    const thresholdBefore = message.slice(Math.max(0, priceStart - PRICE_THRESHOLD_SKIP_BEFORE_CHARS), priceStart);
    if (/\b(over|above|under|below)\b/i.test(thresholdBefore)) continue;
    // Attribute to the uniquely nearest named product, if any is close.
    let nearest = null;
    let nearestDistance = Infinity;
    let tied = false;
    for (const entry of mentionsByProduct) {
      let distance = Infinity;
      for (const span of entry.mentions) {
        if (priceStart < span.end && span.start < priceEnd) distance = 0;
        else distance = Math.min(distance, Math.abs(priceStart - span.end), Math.abs(span.start - priceEnd));
      }
      if (distance < nearestDistance) {
        nearest = entry;
        nearestDistance = distance;
        tied = false;
      } else if (distance === nearestDistance) {
        tied = true;
      }
    }
    if (!nearest || tied || nearestDistance > PRICE_PRODUCT_PROXIMITY_CHARS) continue;
    if (stated === nearest.cataloguePrice) continue;
    mismatches.push({
      productName: nearest.product.name,
      stated,
      correct: nearest.cataloguePrice,
      index: priceStart,
      statedText: match[0],
      correctedText: match[0].replace(numericText, formatPriceLike(numericText, nearest.cataloguePrice)),
    });
  }
  return mismatches;
}

// Completion 2 (Dec 23 2026): the attributed-mismatch scan above fails
// open exactly where the live invented-price bug lived — posts whose
// product is not in sampleProducts (or has no price) got a uniform
// invented "Price: PKR 2500" each, attributable to nothing. Second scan:
// ANY price/discount claim in the reply that no sourced amount in this
// turn's snapshot backs (website/caption priceInfo) is unsourced.
// Budget/spend/CPA phrasing is skipped inside findUnsourcedPriceClaims.
function findUnsourcedReplyPriceClaims(message, latestSnapshotResult, attributedMismatches) {
  const hasSnapshotFacts = Boolean(
    latestSnapshotResult?.business?.sampleProducts?.length
    || latestSnapshotResult?.recentContent?.facebookPosts?.items?.length
    || latestSnapshotResult?.recentContent?.instagramPosts?.items?.length
  );
  if (!hasSnapshotFacts) return [];
  const attributedIndexes = new Set(attributedMismatches.map((m) => m.index));
  return findUnsourcedPriceClaims(message, {
    allowedAmounts: snapshotSourcedPriceAmounts(latestSnapshotResult),
    allowedDiscountPercents: snapshotSourcedDiscountPercents(latestSnapshotResult),
  }).filter((c) => !attributedIndexes.has(c.index));
}

export function checkRecommendationPriceMismatchGate({ decision, hasV2Tools, latestSnapshotResult }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  const sampleProducts = latestSnapshotResult?.business?.sampleProducts;
  const mismatches = Array.isArray(sampleProducts) && sampleProducts.length
    ? findRecommendationPriceMismatches(decision.message, sampleProducts)
    : [];
  const unsourced = findUnsourcedReplyPriceClaims(decision.message, latestSnapshotResult, mismatches);
  // Round 2: per-item listing enforcement — a price that exists SOMEWHERE
  // in the catalogue is not sourced for THIS post, and a sourced price
  // without its source label in the same block is label-stripping.
  const listingViolations = findListingPriceViolations(decision.message, latestSnapshotResult);
  const rawImageLinks = hasSocialMarkdownImageLink(decision.message);
  if (!mismatches.length && !unsourced.length && !listingViolations.length && !rawImageLinks) return null;
  if (!mismatches.length && (listingViolations.length || rawImageLinks)) {
    const named = [...new Set(listingViolations.map((v) => v.statedText))].join(", ");
    return `Your listing states prices that are not verified for the specific post/product they are attached to${named ? ` (${named})` : ""}, or without their source label. A price from another catalogue item is not this item's price. Quote ONLY each item's own priceInfo.display verbatim, including its label — "(website price)", "(caption price — may be outdated, confirm before use)", or "price not listed" — and link posts as [View post](url), never markdown image syntax. Rewrite the listing with each item's own sourced price state.`;
  }
  if (!mismatches.length) {
    const named = [...new Set(unsourced.map((c) => c.statedText))].join(", ");
    return `Your reply states a price/discount no source in this turn's snapshot backs (${named}). Never invent a price or offer claim — a uniform price across different posts/products is invention, not data. Quote ONLY each item's priceInfo.display from meta_expert_v2.get_business_snapshot (website price, or caption price labelled as possibly outdated). When priceInfo says "price not listed", write exactly that and ask the user for the price. Rewrite the reply with sourced prices only.`;
  }
  const lines = mismatches.map((m) => `  - ${m.productName}: you wrote ${m.statedText} — the live store price is ${m.correctedText}`).join("\n");
  const correct = [...new Map(mismatches.map((m) => [m.productName, m])).values()]
    .map((m) => `${m.productName} ${m.correctedText}`)
    .join(", ");
  return `Your reply states a product price that does NOT match the live store price this turn's meta_expert_v2.get_business_snapshot call actually returned:\n${lines}\nQuote prices ONLY from business.sampleProducts' price for that product — never a price from a post caption, an old message, or memory. Post captions can carry stale prices. The live prices are: ${correct}.`;
}

// Round 60 — deterministic fallback for the price gate above: on the
// second offense the reply is rebuilt from the tool result's own prices
// by rewriting the wrong numbers in place, so the user still gets the
// recommendation — with the live prices — instead of a refusal.
function formatVerifiedPricesReply(decision, latestSnapshotResult) {
  if (typeof decision?.message !== "string") return null;
  // Round 2: a listing that still violates per-item grounding is replaced
  // wholesale with the server-templated listing — prices, labels and
  // links exactly as sourced, nothing model-written left to go wrong.
  if (findListingPriceViolations(decision.message, latestSnapshotResult).length) {
    const templated = formatSourcedPostListing(latestSnapshotResult);
    if (templated) return templated;
  }
  const sampleProducts = latestSnapshotResult?.business?.sampleProducts;
  const mismatches = Array.isArray(sampleProducts) && sampleProducts.length
    ? findRecommendationPriceMismatches(decision.message, sampleProducts)
    : [];
  const unsourced = findUnsourcedReplyPriceClaims(decision.message, latestSnapshotResult, mismatches);
  if (!mismatches.length && !unsourced.length) {
    return hasSocialMarkdownImageLink(decision.message) ? fixSocialMarkdownImageLinks(decision.message) : null;
  }
  const rewrites = [
    ...mismatches.map((m) => ({ index: m.index, statedText: m.statedText, correctedText: m.correctedText })),
    // Unsourced price -> the honest state, in place; unsourced discount
    // claim -> removed as a claim, never replaced with another number.
    ...unsourced.map((c) => ({ index: c.index, statedText: c.statedText, correctedText: c.kind === "price" ? "price not listed" : "discount not verified" })),
  ];
  let corrected = decision.message;
  for (const m of rewrites.sort((a, b) => b.index - a.index)) {
    corrected = corrected.slice(0, m.index) + m.correctedText + corrected.slice(m.index + m.statedText.length);
  }
  return fixSocialMarkdownImageLinks(corrected);
}
const MAX_RECOMMENDATION_PRICE_NUDGES = 1;

// Round 47 (live production bug): "change the campaign budget to 750/day"
// after a campaign was already created got a "final" reply presenting the
// new number and asking for approval — with NO meta_expert_v2.
// propose_campaign_edit call behind it. Nothing in this file (or in
// revise_strategy/execute_strategy's own tool descriptions) ever steered
// the model toward the campaign_edit tools once a campaign is already
// live in Meta — the model's tool choice, unassisted, decided whether the
// edit worked, exactly the thing that must never be true. The user then
// approved that fabricated recommendation; the NEXT turn's
// execute_strategy call hit checkAlreadyExecutedV2Strategy's dead end
// (nothing to execute — no propose_campaign_edit row had ever been
// created), so the approval did nothing.
// checkExecutionClaimWithoutCallGate above already solves the sibling
// problem for the ORIGINAL build->execute flow, but its trigger
// (hasActiveV2Strategy — proposed/approved only) structurally cannot see
// this state: once a campaign is executed, there IS no active strategy,
// so that gate never engages. This is a separate function, not a branch
// added to that one, because the remedy tool is different
// (propose_campaign_edit, not execute_strategy/revise_strategy) and the
// state it fires on is the opposite (no active strategy, not "one
// exists").
// Same structural-trigger philosophy as checkExecutionClaimWithoutCallGate's
// approvedButNeverAttempted case: never trust exact wording alone to catch
// every phrasing of "here's your new budget, approve?" — trigger off
// STATE instead. A "final" reply, in a conversation whose most recent
// real strategy is EXECUTED and nothing is currently proposed, that
// itself uses approval-soliciting language is exactly this bug regardless
// of which field it claims to change — messageIndicatesExecutionApprovalV2
// is reused here against the MODEL's OWN text (not the user's), which is
// a repurposing of that function but a sound one: a genuine recommendation
// asking "shall I proceed?"/"reply approve to apply this" necessarily
// contains the same approval vocabulary that function already matches.
// propose_campaign_edit/apply_campaign_edit having run this turn is
// excluded, so a reply that correctly already proposed (or applied) a
// real edit is left alone.
function checkPostExecutionChangeWithoutEditCallGate({ decision, hasV2Tools, hasActiveV2Strategy, mostRecentExecutedV2Strategy, proposeEditCalledThisTurn, applyEditCalledThisTurn }) {
  if (!hasV2Tools || decision.type !== "final" || typeof decision.message !== "string") return null;
  if (hasActiveV2Strategy || !mostRecentExecutedV2Strategy) return null;
  if (proposeEditCalledThisTurn || applyEditCalledThisTurn) return null;
  if (!messageIndicatesExecutionApprovalV2(decision.message)) return null;
  const campaignId = mostRecentExecutedV2Strategy.executionResult?.campaignId;
  const adSetId = mostRecentExecutedV2Strategy.executionResult?.adSetId;
  return `Your reply presents a change to a campaign that's already live in Meta (Campaign ID: ${campaignId}, Ad Set ID: ${adSetId}) and asks for approval, but meta_expert_v2.propose_campaign_edit was never actually called this turn — nothing was computed or saved, so approving this would do nothing. If the request is a budget and/or audience (gender, age range, countries) change, call meta_expert_v2.propose_campaign_edit now with the real requestedChanges instead of describing the change in prose. If it's a creative change, tell the user that isn't supported on an existing campaign — building a new campaign is the way to change the creative.`;
}
const MAX_POST_EXECUTION_CHANGE_NUDGES = 1;

// A hard output boundary against internal data reaching the user — not
// just an instruction (buildSystemPrompt() below already tells the model
// never to copy the "[Underlying tool data...]" history annotation
// forward, but confirmed live: that instruction alone was NOT reliable
// enough — the exact same leak recurred). Every one of these strings is
// something a human-written recommendation would never naturally
// produce — a bracketed internal-context marker, an internal identifier
// in camelCase/snake_case, or raw tool-call JSON syntax — so their mere
// presence in a "final" message is itself the signal, without needing to
// know which specific internal mechanism produced it this time (today
// it's the tool-data-history annotation; tomorrow it could be a raw
// planId echoed from a tool result, or JSON scaffolding — all covered by
// the same check rather than chasing each source individually).
// Exported so a regression test can assert directly against this exact
// pattern (server/test/internalLeakageGuardRegression.js) without needing
// a full mocked model round-trip through orchestrate().
//
// Round 3 (live testing) added: a raw "Plan ID: ..." line appearing
// directly in a customer-facing recommendation — formatRecommendation()
// (server/agents/metaExpert/planner.js) never puts one there, so this was
// the model adding it itself; caught the same way as everything else here,
// by pattern-matching the leak rather than trusting the prompt not to
// produce it. conversationId and raw plan-status enum values (proposed/
// approved/executing/superseded — internal state words, distinct from the
// human-facing "Status: Paused" line the formatter DOES produce) join the
// same list for the same reason.
export const INTERNAL_LEAK_PATTERNS = new RegExp(
  [
    /underlying tool data/i,
    /do not repeat verbatim/i,
    /\bplanId\b/i,
    /\bplan[_ ]id\s*[:#]/i,
    /\binternal_plan\b/i,
    /\bconversationId\b/i,
    /"toolName"\s*:/i,
    /"resolved(AdAccountId|PageId|PixelId|CatalogId)"/i,
    /resolvedAdAccountId/i,
    /resolvedPageId/i,
    /\bstatus"?\s*[:=]\s*"?(proposed|approved|executing|executed|failed|rejected|superseded)"?/i,
  ]
    .map((r) => r.source)
    .join("|"),
  "i"
);
const MAX_LEAK_NUDGES = 1;

// Live bug (round 31): a PKR ad account, and the model's OWN final reply
// still wrote "$500"/"Daily Budget: $500" even though the build_strategy/
// revise_strategy tool result it just received already carried the real
// currency in recommendationText ("PKR 500/day" — see formatBudgetLine,
// strategyBuilder.js, round 30's fix). agentLibrary.js only ever told the
// model to present that text "in plain language," which is an open
// invitation to paraphrase — and paraphrasing silently reverted to a "$"
// default. A prompt instruction alone already proved unreliable for this
// exact class of bug once before (see INTERNAL_LEAK_PATTERNS above, same
// principle) — this is money, not prose, so it gets the same backend-
// enforced treatment: nudge the model once to rewrite using the real
// currency, and if it still doesn't, deterministically substitute every
// "$<amount>" for "<CURRENCY> <amount>" below rather than let a wrong
// currency symbol reach a real spend decision. Only fires when the
// account's real currency is known and genuinely isn't USD (a literal "$"
// is correct for a real USD account) — never invents a currency that
// wasn't actually resolved.
// Two separate regexes (not one shared `g`-flagged one) — a global regex's
// `.test()` is stateful (lastIndex persists across calls), which would
// silently alternate true/false across repeated calls on different
// messages. DOLLAR_AMOUNT_TEST_PATTERN is a plain test; DOLLAR_AMOUNT_
// REPLACE_PATTERN is only ever used with .replace(), which doesn't share
// that hazard.
const DOLLAR_AMOUNT_TEST_PATTERN = /\$\s?\d[\d,]*(?:\.\d+)?/;
const DOLLAR_AMOUNT_REPLACE_PATTERN = /\$\s?(\d[\d,]*(?:\.\d+)?)/g;
const MAX_CURRENCY_NUDGES = 1;
function messageHasWrongDollarSign(message, realCurrency) {
  return Boolean(realCurrency) && realCurrency !== "USD" && typeof message === "string" && DOLLAR_AMOUNT_TEST_PATTERN.test(message);
}

// Same nudge-then-deterministic-hardstop shape as the dollar-sign guard
// above, for the SAME class of bug (a structured-field check alone can't
// stop the model's own free-text final reply from editorializing beyond
// what was actually verified) applied to creative performance claims.
// checkCreativeGroundingPolicy (policy.js) already rejects a STRATEGY
// FIELD claiming "high/best-performing" without real engagement data
// behind it — this is the missing other half: the model's own customer-
// facing prose could still say "this is your best-performing post!" on
// top of an otherwise fully-compliant, honest strategy, and nothing
// caught that. PERFORMANCE_CLAIM_WORDS is imported (not redefined) so
// both layers agree on exactly what counts as a performance claim.
// Live bug (user-reported follow-up): asked why Facebook posts couldn't be
// read, the model's own final reply said "due to a permissions issue" —
// invented, and wrong (the user's live account had pages_read_engagement
// granted the whole time, confirmed against Meta's own /me/permissions).
// The REAL reason was already captured, unwrapped, straight from Meta's
// Graph API error (businessSnapshot.js's attempt() -> Fix 1's reason
// threading), and mechanically inserted into
// creative_strategy.description by
// repairCreativeDescriptionForUnavailableLiteralSource (policy.js) — but
// nothing stopped the model's own free-text final reply from paraphrasing
// that specific, real detail into a vaguer, invented-sounding one. Same
// failure class, same fix shape, as messageHasWrongDollarSign above: a
// structured field being correct doesn't stop the model's own prose from
// diverging from it. capturedUnavailableReason() parses the exact
// sentence shape repairCreativeDescriptionForUnavailableLiteralSource
// always produces ("You asked for X ... right now (<reason>). ...") — if
// that shape isn't present, there's nothing captured to enforce, so this
// never fires as a false positive on an ordinary reply.
const MAX_UNAVAILABLE_REASON_NUDGES = 1;
const CAPTURED_UNAVAILABLE_REASON_PATTERN = /^You asked for .+? right now \((.+?)\)\./;
function capturedUnavailableReason(activeStrategy) {
  const description = activeStrategy?.strategy?.creative_strategy?.description;
  if (typeof description !== "string") return null;
  return description.match(CAPTURED_UNAVAILABLE_REASON_PATTERN)?.[1] || null;
}

// Live bug (round 34): build_strategy correctly produced a real
// unresolved_questions entry asking which of 5 real Facebook posts to use
// (recommendationText embeds every unresolved question in one bulleted
// list — see strategyBuilder.js's formatRecommendation) — but the model's
// own final visible reply relayed the pixel and budget bullets from that
// SAME list and silently dropped the creative-pick one. Same failure
// class, same fix shape, as capturedUnavailableReason above: a structured
// field being correctly computed doesn't stop the model's own free-text
// final reply from selectively omitting part of it.
//
// checkUnresolvedCreativeChoiceGate reads the ALREADY-computed canonical
// question straight from the stored strategy's own unresolved_questions
// (strategyBuilder.js already built the exact right text once, with full
// real candidate data — captions, dates, ids — never re-derived here from
// the STORED creativeCandidates refs, which are only {id, label} and
// can't reconstruct that text). CREATIVE_QUESTION_ANCHOR_PATTERN matches
// either open-creative-question shape: a genuine multi-candidate
// ambiguity (formatCreativeCandidatesQuestion) or a pendingCreative
// confirmation (formatCreativeConfirmationQuestion, round 34's second
// fix) — both formatters deliberately end with the same "...as the ad's
// creative[.?]" phrase so one check covers either.
//
// KNOWN OPEN GAP (filed, not fixed, round 51 follow-up): this anchor only
// enforces that SOME creative question reached the customer — it never
// verifies the model relayed the REST of the backend-authored text
// faithfully. Round 51's escape-hatch sentence (formatCreativeConfirmationQuestion's
// "say 'show me the other options' to see all N real candidates...") is a
// real, backend-computed fact (the real candidate count) sitting right
// next to the enforced anchor phrase, and a live production reply dropped
// the count entirely ("...let me know if you'd like to see other
// options") while still passing this gate, because the gate never checked
// for it. Same class of risk as round 41 (compound-answer resolution) —
// a fact the backend computed correctly can still fail to reach the
// customer purely through the model's own paraphrase, with nothing here
// to catch it — and it will matter more as more backend-authored facts
// (counts, ids, dates) flow through text this gate only spot-checks by a
// single substring. Not addressed this round: fixing it means either
// widening this gate to verify specific facts (which numbers/which
// phrases, case by case) or a structurally different approach (e.g.
// surfacing escape-hatch text as real structured data rather than prose
// the model must transcribe) — a design decision bigger than this round's
// fix, left for its own round rather than bolted on here.
const MAX_CREATIVE_QUESTION_NUDGES = 1;
const CREATIVE_QUESTION_ANCHOR_PATTERN = /as the ad's creative[.?]/i;
function checkUnresolvedCreativeChoiceGate(activeStrategy) {
  if (!activeStrategy || activeStrategy.resolvedAssets?.creative != null) return null;
  const questions = activeStrategy.strategy?.unresolved_questions;
  if (!Array.isArray(questions)) return null;
  return questions.find((q) => CREATIVE_QUESTION_ANCHOR_PATTERN.test(q)) || null;
}

const MAX_PERFORMANCE_CLAIM_NUDGES = 1;
function activeCreativeHasRealEngagement(activeStrategy) {
  const creative = activeStrategy?.resolvedAssets?.creative;
  if (!creative || creative.source === "PRODUCT_IMAGE" || !activeStrategy?.snapshot) return false;
  const allContent = [
    ...(activeStrategy.snapshot.recentContent?.facebookPosts?.items || []),
    ...(activeStrategy.snapshot.recentContent?.instagramPosts?.items || []),
  ];
  return allContent.find((c) => c.id === creative.contentId)?.engagement?.status === "exists";
}

// matchCreativeCandidateId moved to creativeResolution.js (round 34) — it's
// now also used INSIDE resolveCreativeSelection to independently verify a
// model-supplied content_selector against the raw current-turn message
// (see that module's header comment on resolveCreativeSelection for why),
// not just here for the auto-revise pre-loop below. Imported above.

// Issue 6 (live testing round 3): "Create the best campaign you recommend
// for my business" led the model to call meta_expert.execute_campaign_plan
// as its very first action, with no plan ever proposed — which reached
// Meta and failed with a raw "Invalid parameter" error. The tool's own
// state-machine checks (planner.js/tools/meta/metaExpert.js) already
// refuse to execute when no valid plan exists, but that's still the model
// being ALLOWED to try and finding out after the fact. This gate runs in
// the orchestrator, before the tool is ever dispatched — the model is
// never even given the chance to call Meta without (a) an active plan for
// this conversation and (b) genuine approval language in the user's own,
// current message. Presenting a recommendation is not approval; only the
// user's own words are.
export function checkExecutionApprovalGate({ userId, conversationId, userMessage }) {
  const active = getActivePlanForConversation(userId, conversationId);
  if (!active) {
    return "No active campaign plan exists for this conversation yet. Call meta_expert.create_campaign_plan first (after meta_expert.research_business_context if you haven't already), present the recommendation to the user, and only call this tool once they've explicitly approved it.";
  }
  if (!messageIndicatesExecutionApproval(userMessage)) {
    return 'The user has not explicitly approved the current plan in their latest message. Present (or re-present) the recommendation and wait for clear approval language (e.g. "approve", "proceed", "run it", "yes, create it") before calling this tool.';
  }
  return null;
}

// Meta Ads Expert V2's own version of the gate above, kept as a SEPARATE
// function (not a shared/modified checkExecutionApprovalGate) per the V2
// rebuild's own instruction: build V2 beside the original planner, never
// patch the original's internals to serve V2. Same principle — the model
// is never even given the chance to call meta_expert_v2.execute_strategy
// without (a) an active strategy for this conversation and (b) genuine
// approval language in the user's own, current message — just pointed at
// V2's own strategy store (server/agents/metaExpertV2/strategyStore.js)
// instead of the original planner's meta_campaign_plans table.
// Live bug (round 31): getActiveStrategyForConversation only ever returns
// a 'proposed'/'approved' row (see strategyStore.js) — once a strategy is
// executed, it structurally CANNOT be found there again. A user who
// approved a second time (idempotency working exactly as designed — no
// second campaign gets created) was told "No active strategy exists...
// call build_strategy first," the SAME message a conversation where
// nothing had ever been built would get. The model, facing an
// unexplained failure on a request it had every reason to think should
// succeed, improvised "It seems I need to rebuild the strategy due to a
// technical issue" — precisely the duplicate-campaign outcome this whole
// gate exists to prevent. Exported separately from the message-returning
// gate below (rather than folded into it) specifically so the tool-
// dispatch call site (orchestrator/index.js's main loop) can hard-bypass
// the model ENTIRELY for this case — same reasoning as the meta_ads raw-
// tool-failure short-circuit elsewhere in this file: a message fed back
// to the model as a generic "error" gives it room to improvise a
// different-sounding reaction each time, which is exactly what happened
// here. Returns the real ids so the caller never has to re-derive them.
//
// Round 47 — named once and reused by every "your campaign already
// exists" message below (this function's own two call sites), so the
// capability is described identically wherever it's mentioned. Before
// round 45 this was accurate as "resume it in Ads Manager when you're
// ready to spend" — round 45 added a real, supported way to change budget
// and audience without ever leaving the conversation, and leaving the old
// wording in place meant a live "change the budget" request dead-ended
// with Ads Manager as if it were the only option. Named after the real
// capability, with Ads Manager mentioned second (only for actually
// resuming spend), not instead of it.
const POST_EXECUTION_EDIT_CAPABILITY_TEXT = "ask to change its budget or audience (gender, age range, countries) and I'll set that up as a real edit for you to approve — Ads Manager is only needed to resume it when you're ready to spend";
export function checkAlreadyExecutedV2Strategy({ userId, conversationId }) {
  const mostRecent = getMostRecentStrategyForConversation(userId, conversationId);
  if (mostRecent?.status !== "executed" || !mostRecent.executionResult) return null;
  return { strategyId: mostRecent.id, campaignId: mostRecent.executionResult.campaignId, adSetId: mostRecent.executionResult.adSetId };
}

export function checkV2ExecutionApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn }) {
  const active = getActiveStrategyForConversation(userId, conversationId);
  if (!active) {
    const alreadyExecuted = checkAlreadyExecutedV2Strategy({ userId, conversationId });
    if (alreadyExecuted) {
      return `This strategy has ALREADY been executed — do not rebuild it, and do not call execute_strategy or build_strategy again for this. Campaign ID: ${alreadyExecuted.campaignId}. Ad Set ID: ${alreadyExecuted.adSetId}. The correct reply is to tell the user their campaign already exists, share those two ids in plain language, and tell them they can ${POST_EXECUTION_EDIT_CAPABILITY_TEXT} — never describe this as a technical issue or a problem that needs fixing. If the user's current message is already asking for a budget or audience change, call meta_expert_v2.propose_campaign_edit now instead of just describing this.`;
    }
    return "No active strategy exists for this conversation yet. Call meta_expert_v2.build_strategy first (after meta_expert_v2.get_business_snapshot if you haven't already), present the recommendation to the user, and only call this tool once they've explicitly approved it.";
  }
  // Round 37 fix (live production report: an unrelated targeting change
  // after a campaign was already created lost the confirmed creative,
  // since revise_strategy used to refuse to touch an EXECUTED strategy
  // at all — see reviseStrategy's own comment, strategyBuilder.js). That
  // refusal is now relaxed so the creative/budget/audience survive a
  // revision — but the resulting strategy must NEVER be allowed to
  // silently create a SECOND, real campaign via execute_strategy, since
  // this app has no way to update the campaign that already exists (a
  // separate, tracked gap). Checked FIRST, before the approval-language
  // check below — an ordinary "approve" here would otherwise read as
  // approving the generic recommendation, when what it's actually about
  // to do is create an entirely separate campaign, which needs its own,
  // explicit, unambiguous acknowledgment (messageAcknowledgesSeparateCampaign,
  // policy.js — never a bare "approve"/"yes", the same words used for
  // ordinary approval everywhere else). Deliberately NOT a dead end
  // (learned from the destination-URL deadlock this codebase already had
  // to fix once): the block message itself names BOTH real ways forward.
  // Round 47 fix — this block used to say "editing an existing campaign
  // isn't supported yet" unconditionally, which stopped being true the
  // moment round 45 shipped meta_expert_v2.propose_campaign_edit/
  // apply_campaign_edit. A false statement in a gate that steers tool
  // selection is worse than the missing feature it used to describe (it
  // actively points the model AWAY from the tool that would work), so
  // this now names the real path instead of refusing outright. Auto-
  // routing an ordinary revision's changed fields into a real
  // propose_campaign_edit call is a separate, later round (a genuine
  // design question — see campaignEditor.js's EDITABLE_FIELDS for what's
  // even in scope) — this only fixes the message, so the model is at
  // least told the truth about which tool to reach for.
  const executedAncestor = getExecutedAncestorStrategy(userId, active);
  if (executedAncestor) {
    const campaignId = executedAncestor.executionResult?.campaignId;
    const adSetId = executedAncestor.executionResult?.adSetId;
    // active IS ITSELF a campaign_edit proposal (see campaignEditor.js) —
    // execute_strategy can structurally never apply it (executor.js's own
    // META_V2_WRONG_EXECUTION_TOOL guard would also catch this, but
    // blocking it here first lets the model self-correct within the same
    // turn instead of burning a real tool call on a guaranteed rejection).
    // Unconditional — unlike the ordinary-revision case below,
    // messageAcknowledgesSeparateCampaign has no bearing here: there is no
    // "separate campaign" reading of executing an edit proposal.
    if (active.strategy?.mode === "campaign_edit") {
      return `This is a campaign EDIT proposal (Campaign ID: ${campaignId}, Ad Set ID: ${adSetId}), not a new strategy to execute — meta_expert_v2.execute_strategy can never apply it. Call meta_expert_v2.apply_campaign_edit instead, once the user has explicitly approved this edit in their current message.`;
    }
    if (!messageAcknowledgesSeparateCampaign(userMessage)) {
      return `This revision is for a campaign that has ALREADY been created in Meta (Campaign ID: ${campaignId}, Ad Set ID: ${adSetId}) — execute_strategy is blocked here, since running it would create a SECOND, real campaign rather than update the one that exists. Tell the user plainly, in these terms: this updates the recommendation, but the campaign already exists in Meta (share the Campaign ID). If the change is to budget and/or audience (gender, age range, countries), call meta_expert_v2.propose_campaign_edit with those same changes instead — that's the real, supported way to apply this to the live campaign. If the change is to the creative, that's not supported here; they can change it directly in Meta Ads Manager, or explicitly ask you to create a SEPARATE, additional campaign with these updated settings if that's genuinely what they want. Never assume the separate-campaign option from a bare "approve" alone — only call execute_strategy again once they've said so explicitly (e.g. "create a new campaign", "approve a separate campaign").`;
    }
  }
  // Round 35 follow-up (real risk, confirmed by trace): the destination-
  // URL auto-revise pre-loop (orchestrator/index.js) can resolve the LAST
  // open question off a bare "yes" — the SAME raw userMessage
  // messageIndicatesExecutionApprovalV2 below would otherwise read as
  // campaign approval. Checked BEFORE that call, unconditionally — this
  // is the real dispatch boundary (the nudge in
  // checkExecutionClaimWithoutCallGate is advisory only; this is what
  // actually decides whether real money gets spent), so it must hard-
  // block here even if the model calls this tool anyway despite that
  // nudge already being suppressed.
  if (destinationUrlJustAutoConfirmedThisTurn) {
    return "This message was just used to confirm the destination URL for this campaign — that confirmation has been saved, but it is NOT approval to execute the campaign, and execute_strategy has been blocked. Tell the user plainly: the URL is saved, the campaign has NOT been created yet, and they need to say \"approve\" (or similar) separately to actually launch it. Present the now-complete, updated recommendation and wait for that explicit, separate approval before calling execute_strategy again.";
  }
  // Round 38 (same risk, discovered for pendingCreative this time —
  // see pendingCreativeJustAutoConfirmedThisTurn's own declaration
  // comment above): a bare "yes" confirming the pending creative must
  // never ALSO count as campaign approval in the same turn.
  if (pendingCreativeJustAutoConfirmedThisTurn) {
    return "This message was just used to confirm the pending creative for this campaign — that confirmation has been saved, but it is NOT approval to execute the campaign, and execute_strategy has been blocked. Tell the user plainly: the creative is confirmed, the campaign has NOT been created yet, and they need to say \"approve\" (or similar) separately to actually launch it. Present the now-complete, updated recommendation and wait for that explicit, separate approval before calling execute_strategy again.";
  }
  // Round 62 (Nov 20 2026, live approval loop): approval given on an
  // EARLIER turn must still count — the old check demanded approval
  // language in the very latest message, so approving and then answering
  // an open question wiped the approval and the loop never ended. A
  // persisted approval that is still VALID for the active row (status
  // 'approved' AND fingerprint still matches the current content —
  // hasValidApproval, strategyStore.js) now passes this check exactly
  // like fresh approval language. A bare "yes" still never counts on its
  // own (it can only ever become approval through a recorded card click
  // or a strong-approval turn), and a strategy that changed materially
  // since approval has a stale fingerprint, so hasValidApproval is false
  // and fresh approval is still required. The consumption blocks above
  // (destination URL / pending creative just confirmed THIS turn) still
  // run first, so a message spent confirming something else is never
  // also approval.
  if (!messageIndicatesExecutionApprovalV2(userMessage) && !hasValidApproval(active)) {
    return 'The user has not explicitly approved the current strategy in their latest message. Present (or re-present) the recommendation and wait for clear approval language (e.g. "approve", "proceed", "run it", "yes, create it") before calling this tool.';
  }
  // Live bug: budget_daily is deliberately nullable at build time (the
  // schema explicitly allows it — "Null if a budget policy/user input is
  // still needed, never invent a number"), so a strategy can be validly
  // SAVED with no budget set. Nothing here checked for that before letting
  // an "approve" reach execute_strategy — the call went through to the
  // real Meta Ad Set creation, which requires a real budget, and Meta's
  // own API rejected it with a raw "(#100) Invalid parameter" the
  // customer saw verbatim after clicking Approve. Same principle as the
  // rest of this gate: catch it before the tool is ever dispatched, not
  // after a doomed real API call.
  if (typeof active.strategy.budget_daily !== "number" || active.strategy.budget_daily <= 0) {
    return "This strategy still has no daily budget set — Meta requires a real budget to create the Ad Set and this call would fail. Ask the user what daily budget they'd like (or call meta_expert_v2.revise_strategy with a budget_daily once they answer) before calling execute_strategy again.";
  }
  // Live bug (round 31): a strategy with a genuinely AMBIGUOUS Pixel (2+
  // Pixels connected, none set as default — see strategyBuilder.js) is
  // correctly stored with a real unresolved_questions entry asking which
  // one to use, and resolvedAssets.pixelId is genuinely null until that's
  // answered — but nothing here ever checked for a real unresolved
  // question before letting an "approve" reach execute_strategy. The
  // strategy still had PURCHASE optimization_event, so the ad set request
  // built with a null promoted_object.pixel_id, and Meta rejected it with
  // "You can't use the selected performance goal with your campaign
  // objective" (Meta error 100/2490408) — a genuinely confusing message
  // for what was actually a missing-Pixel-choice problem. A real
  // unresolved_questions entry means a genuine business decision is still
  // open regardless of what the user's message says — "approve" cannot
  // answer a question it never addressed.
  //
  // Design principle (written down after shipping the same trap twice —
  // destination_url, round 36; pendingCreative, round 38): any field that
  // can appear in unresolved_questions and block execute_strategy HERE
  // must have a deterministic resolution path — one of the auto-revise
  // pre-loops above, not just a model-facing question the model is
  // trusted to relay correctly. A gate with no deterministic way to
  // satisfy it is not a safety check, it's a trap: the model asks
  // correctly, the user answers correctly (verbatim, repeatedly), and
  // nothing moves — the exact shape of both live incidents this comment
  // is named after. Before adding a NEW unresolved_questions entry
  // anywhere in strategyBuilder.js, add its matching auto-revise pre-loop
  // in this file in the SAME change — never as a follow-up.
  if (Array.isArray(active.strategy.unresolved_questions) && active.strategy.unresolved_questions.length > 0) {
    // Round 41 fix — live incident: the user said "approve" three times
    // while a pendingCreative confirmation was the actual open question.
    // "approve" is real approval language (messageIndicatesExecutionApprovalV2),
    // so it never even reached this generic block as a confusing non-answer
    // — it reached checkV2ExecutionApprovalGate's OWN earlier
    // pendingCreativeJustAutoConfirmedThisTurn check, found it false (this
    // message never auto-confirmed anything), and fell through to here,
    // which named the open question but never said WHY "approve" didn't
    // already answer it. A gate with no deterministic way to satisfy it is
    // a trap (see the design principle above) — this is the narrower
    // version of that trap: a gate that IS satisfiable, but never tells
    // the user which word actually satisfies it, so a real, repeated,
    // good-faith answer ("approve") keeps failing silently. Special-cased
    // to pendingCreative specifically (checked against the same
    // resolvedAssets.pendingCreative field the pendingCreative pre-loop
    // itself reads, above) rather than rewriting this message for every
    // unresolved_questions type — the other fields' own pre-loops already
    // resolve a genuine answer before this gate is ever reached, so this
    // exact confusion is unique to pendingCreative's affirmation-vs-
    // approval overlap.
    // Round 62 (Nov 20 2026, live approval loop): this gate is the real
    // dispatch boundary in chat — the executor's own recording (executor.js)
    // never runs when the gate blocks first — so an "approve" that arrives
    // while a question is still open must be RECORDED here, not lost:
    // strong approval language only ("approve"/"proceed"/"run it" — never
    // a bare "yes"), bound to this row's exact fingerprint. The next
    // revise carries it forward when only the questions changed (see
    // strategyBuilder.js), so the user approves once and the answered
    // strategy executes. Recorded for BOTH unresolved variants below.
    if (messageIndicatesStrongExecutionApproval(userMessage)) {
      recordStrategyApproval(active.id, fingerprintStrategyV2(active.strategy), "gate-approve-blocked");
    }
    if (active.resolvedAssets?.pendingCreative) {
      return `This strategy still has an unresolved question that must be answered first: "${active.strategy.unresolved_questions[0]}" — "approve" only confirms EXECUTION, it does NOT confirm the creative. Ask the user to explicitly confirm the creative itself first (e.g. "yes", "use that post", "correct"), which will save it via meta_expert_v2.revise_strategy — only then call execute_strategy again with a separate approval.`;
    }
    return `This strategy still has an unresolved question that must be answered first: "${active.strategy.unresolved_questions[0]}" — ask the user for that specific answer, then call meta_expert_v2.revise_strategy with the answer before calling execute_strategy again.`;
  }
  return null;
}

// Stream B — typed-approve lookup: the pending confirmation for THIS
// conversation, if any. confirmation_requests has no conversationId column
// (server/db.js:151) — the join goes through tool_executions, which does
// (executionId -> conversationId, parameters JSON holding strategyId).
// Only meta_expert_v2.execute_strategy confirmations are ever resumed
// from chat; apply_campaign_edit keeps its own card-only path.
function findPendingV2ExecuteConfirmation({ userId, conversationId }) {
  return db.prepare(
    `SELECT c.*, e.conversationId AS execConversationId, e.parameters AS execParameters, e.toolName AS execToolName
     FROM confirmation_requests c
     JOIN tool_executions e ON e.id = c.executionId
     WHERE c.userId = ? AND c.status = 'pending' AND c.toolName = 'meta_expert_v2.execute_strategy'
       AND e.conversationId = ? AND c.expiresAt > ?
     ORDER BY c.createdAt DESC, c.rowid DESC LIMIT 1`
  ).get(userId, conversationId, new Date().toISOString());
}

// Round 45 (edit-an-existing-campaign feature) — the SAME explicit-
// approval-this-turn discipline as checkV2ExecutionApprovalGate above,
// checked BEFORE meta_expert_v2.apply_campaign_edit is ever dispatched —
// a live ad set update is exactly as real a mutation as execute_strategy's
// campaign creation, and must never be implied. Deliberately a separate,
// new function rather than extending checkV2ExecutionApprovalGate itself:
// that gate's own unresolved_questions/pendingCreative/destinationUrl
// checks are specific to a CAMPAIGN strategy's shape and don't apply to a
// campaign_edit row at all (no creative, no destination_url, no Pixel —
// see campaignEditor.js's own validation, which rejects those fields
// outright before a campaign_edit row can even be proposed). Only fires
// when the active strategy for this conversation genuinely IS a pending
// campaign_edit proposal — never interferes with an ordinary campaign
// strategy's own approval flow, which checkV2ExecutionApprovalGate above
// still owns entirely, untouched.
export function checkV2CampaignEditApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn = false, pendingCreativeJustAutoConfirmedThisTurn = false }) {
  const active = getActiveStrategyForConversation(userId, conversationId);
  if (!active || active.strategy?.mode !== "campaign_edit") return null;
  // Round 57: this used the WEAK check (messageIndicatesExecutionApprovalV2)
  // — a bare whole-message "yes"/"ok"/"sure" counted as approval. Those
  // words are consumable answers to other open questions (a destination-URL
  // or pending-creative confirmation), exactly the collision the executor's
  // own check already refuses — so a bare "yes" answering another question
  // could approve a live ad-set edit. Now uses the STRONG check, the same
  // one execute_strategy's defense-in-depth uses, plus the same consumption
  // flags the execute gate already takes: a message spent confirming a URL
  // or a creative is never also edit approval. The strong pattern was
  // extended in the same round to cover "apply it"/"apply the edit"/
  // "yes, apply it" — the approval language this gate's own error message
  // suggests, which previously matched NEITHER check.
  if (destinationUrlJustAutoConfirmedThisTurn || pendingCreativeJustAutoConfirmedThisTurn) {
    return "This message was just used to confirm the destination URL or the creative for this campaign — that confirmation has been saved, but it is NOT approval to apply the edit, and apply_campaign_edit has been blocked. Tell the user plainly: the edit has NOT been applied yet, and they need to say \"approve\" (or \"yes, apply it\") separately to actually apply it.";
  }
  if (!messageIndicatesStrongExecutionApproval(userMessage)) {
    return 'The user has not explicitly approved this campaign edit in their latest message. Present (or re-present) the proposed changes and wait for clear approval language (e.g. "approve", "proceed", "yes, apply it") before calling meta_expert_v2.apply_campaign_edit.';
  }
  return null;
}

// Phase 3 (scale/pause) — same explicit-approval-this-turn discipline
// as the campaign-edit gate above, for a pending scale_pause proposal:
// scaling a budget or pausing a running ad set is a real mutation and
// must never be implied by a bare "yes" answering another question.
export function checkV2ScalePauseApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn = false, pendingCreativeJustAutoConfirmedThisTurn = false }) {
  const active = getActiveStrategyForConversation(userId, conversationId);
  if (!active || active.strategy?.mode !== "scale_pause") return null;
  if (destinationUrlJustAutoConfirmedThisTurn || pendingCreativeJustAutoConfirmedThisTurn) {
    return "This message was just used to confirm the destination URL or the creative — that confirmation is NOT approval to apply the scale/pause changes, and apply_scale_pause has been blocked. Tell the user plainly: nothing has been changed yet, and they need to say \"approve\" (or \"yes, apply it\") separately to actually apply them.";
  }
  if (!messageIndicatesStrongExecutionApproval(userMessage)) {
    return 'The user has not explicitly approved these scale/pause changes in their latest message. Present (or re-present) the proposal and wait for clear approval language (e.g. "approve", "proceed", "yes, apply it") before calling meta_expert_v2.apply_scale_pause.';
  }
  return null;
}

// CONFIRMED LIVE BUG (V2 live testing): "I want more sales to my website"
// led the model to call meta_expert_v2.build_strategy repeatedly within
// the same turn until MAX_STEPS was hit and the user saw the generic
// step-limit fallback reply. build_strategy returning `valid:false` is a
// normal `status:"completed"` tool result (see runTool()/executeNow() in
// orchestrator/executor.js) — not a thrown "failed" outcome — so nothing
// ever capped how many times the MODEL could re-invoke the tool from
// scratch. strategyBuilder.js's "one generation attempt, no internal
// repair loop" (Step 7) only bounds what happens INSIDE a single call;
// it does nothing to stop the model calling the tool again a moment
// later. Same nudge-then-hard-stop shape as every other gate in this
// file: each of the 4 V2 tools may be REALLY dispatched at most once per
// turn; a repeat attempt is intercepted here — before it ever reaches
// runTool(), so a second real build/revise/snapshot/execute NEVER
// actually happens — and answered with a nudge quoting exactly what the
// first call returned. A second repeat (a third total call for that
// tool) hard-stops the turn with a clean customer-safe reply instead of
// looping toward MAX_STEPS.
// CONFIRMED LIVE BUG (round 28): a validation-rejected build_strategy call
// ("locations must be a non-empty array...", then on a separate attempt
// "audience_reasoning" required) could never be retried this turn — the
// gate below blocked EVERY repeat call to a V2_SINGLE_CALL_TOOLS tool
// regardless of whether the first real call succeeded or was rejected.
// That's correct for get_business_snapshot (idempotent read — re-fetching
// wastes a call, never "fixes" anything) and execute_strategy (real
// money/API mutation — retrying it automatically risks creating a
// duplicate real campaign, and its own pre-dispatch gate,
// checkV2ExecutionApprovalGate, already blocks anything genuinely
// retryable before runTool() is ever reached). It was WRONG for
// build_strategy/revise_strategy: a structural validation slip (a missing
// field, a malformed value) is exactly the kind of thing the model could
// fix on a second attempt using data it already has — the backend's own
// derive*IfMissing/normalization chain (strategyBuilder.js) already
// mechanically fixes what it safely can before validation ever runs, so a
// rejection that still reaches the model IS something worth letting it
// retry, not an automatic "genuine business issue, give up and ask the
// user" as the tool's old description used to claim.
const V2_SINGLE_CALL_TOOLS = new Set([
  "meta_expert_v2.get_business_snapshot",
  "meta_expert_v2.execute_strategy",
]);
// build_strategy/revise_strategy get a bounded number of REAL retries
// within the same turn, but only while every attempt so far has been a
// genuine validation rejection (valid:false) — the moment a call
// SUCCEEDS, it reverts to single-call behavior (no reason to keep calling
// it, and revise_strategy inserts a NEW stored row per successful call —
// unbounded successful re-calls would create duplicate stored strategies
// for one turn).
// Stream B: "exactly once" is enforced PERSISTENTLY, not just per-turn —
// runBuildOrRevise() (strategyBuilder.js) returns the existing strategyId
// when a build/revise produces a fingerprint-identical strategy to the
// active row, instead of inserting a new row. This per-turn cap (3) only
// ever bounds valid:false retries; a successful build in ANY turn is the
// last build for that request unless the user actually changes something,
// in which case the change goes through revise_strategy.
const V2_RETRYABLE_BUILD_TOOLS = new Set(["meta_expert_v2.build_strategy", "meta_expert_v2.revise_strategy"]);
const MAX_V2_BUILD_ATTEMPTS = 3; // 1 initial + 2 retries
const MAX_V2_TOOL_NUDGES = 1;

// Human-readable digest of what a V2 tool's first (and only allowed) real
// call this turn actually returned — quoted back to the model so "use the
// first result" is something it can act on, not just an instruction to
// obey blindly.
function summarizeV2ToolResult(toolName, outcome) {
  if (!outcome) return "no result was captured for it.";
  if (outcome.status === "failed") return `it failed: ${outcome.error}`;
  const result = outcome.result;
  if (toolName === "meta_expert_v2.get_business_snapshot") {
    return "it returned the current business snapshot, already shown to you above — use that data, don't fetch it again.";
  }
  if (toolName === "meta_expert_v2.build_strategy" || toolName === "meta_expert_v2.revise_strategy") {
    if (result?.valid === false) {
      return `it was rejected as unresolved — field "${result.field}": ${result.issue}. That's a genuine business issue, not something calling it again will fix.`;
    }
    return `it succeeded (strategyId: ${result?.strategyId}) — the recommendation text was already returned to you above; present it and wait for the user's explicit approval.`;
  }
  if (toolName === "meta_expert_v2.execute_strategy") {
    return `it succeeded (campaignId: ${result?.campaignId}) — the campaign was already created, paused. Do not execute it again.`;
  }
  return `it returned: ${JSON.stringify(result)}`;
}

// User-answerable required fields only — everything else in
// internal_strategy_schema.json's `required` list (objective, audience
// reasoning, bid strategy, evidence_used, etc.) is explicitly the model's
// OWN job to generate per the retry guidance above, so it should
// essentially never be the reason a strategy exhausts its retry budget.
const USER_FACING_FIELD_LABELS = {
  locations: "which location(s) to target",
  countries: "which country to target",
  budget_daily: "a daily budget",
  creative_strategy: "which ad creative to use",
  "creative_strategy.source": "which ad creative to use",
  "creative_strategy.description": "which ad creative to use",
  manual_placements: "which ad placements to use",
  age_min: "the target age range",
  age_max: "the target age range",
  content_selector: "which content to use for the ad",
};

// Live bug (user-reported): the exhausted-retry and fabricated-success-
// guard replies below used to splice the raw internal validation message
// straight into the customer-facing reply — e.g. "countries must be a
// non-empty array of 2-letter ISO 3166-1 country codes" — which names
// nothing actionable to a real user. Translates the rejection's `field`
// into a genuinely plain-language ask for the small set of fields a user
// could actually answer; anything else (which per the retry guidance
// should always be the model's own job) gets an honest, non-technical
// fallback instead of a guessed translation or schema-speak.
function describeUnresolvedIssueForCustomer(outcome) {
  const field = outcome?.result?.field;
  const label = field && USER_FACING_FIELD_LABELS[field];
  if (label) return `I still need to know ${label} before I can finish this.`;
  return "I ran into an issue completing this that I wasn't able to resolve after a few tries.";
}

// CONFIRMED LIVE BUG (round 13): "Why did you choose all genders 18-65 and
// PKR 10,000/day? Review my WooCommerce products, Meta history, and
// audience data, then improve the plan before I approve it" was answered
// directly from conversational memory — the Agent Trace showed only
// Planning -> Completed, no tool ever called. The reply repeated stale
// claims almost verbatim from earlier turns, including "your account
// lacks a connected Meta Pixel" — directly contradicted by that SAME
// conversation's own earlier research_business_context result
// (metaPixelCount: 2) — and asked the user to design demographics/budget
// themselves, exactly the intake-form behavior this agent is supposed to
// never exhibit. Nothing backend-enforced ever required the model to
// actually call a tool for this kind of request; every other gate in this
// file (checkExecutionApprovalGate, checkCreatePlanRetryGate) only engages
// AFTER the model has already decided to call a specific tool.
//
// Two deterministic triggers, checked ONLY when stepsRun === 0 (no tool
// has been called yet THIS turn — once one has, the model is answering
// from fresh data, not memory, so neither trigger applies past that
// point):
//
//   1. Plan review/revision intent while an active plan exists: "review,"
//      "improve," "optimize," "reconsider," "why did you choose," etc.
//      aimed at the plan/audience/budget/targeting. This must always go
//      through the real revision path (research first if data was asked
//      for, then create_campaign_plan with revisesPlanId) — never a
//      conversational answer built from what the assistant said earlier.
//   2. A direct question about CURRENT connected integration state (a
//      Pixel, Page, ad account, WooCommerce/Shopify connection) — these
//      facts can only be known by actually checking, and change over time
//      (a Pixel can be added after an earlier turn correctly said there
//      wasn't one) — a "final" answer to one of these with no tool call
//      this turn is answering from potentially-stale memory, not fact.
//
// Deliberately loose/non-exhaustive regexes — same trade-off
// NARRATION_WITHOUT_ACTION above already documents: an occasional
// unnecessary nudge (one extra model turn, capped by
// MAX_STALE_ANSWER_NUDGES) is far cheaper than a real live bug like this
// one going uncaught.
const PLAN_REVIEW_INTENT_PATTERNS = new RegExp(
  [
    /\breview\b.{0,60}\b(plan|campaign|audience|budget|woocommerce|shopify|meta (history|data)|account data)\b/i,
    /\b(improve|optimi[sz]e|reconsider|refine|re-?evaluate|revise)\b.{0,40}\b(plan|campaign|audience|budget|targeting)\b/i,
    /\bwhy did you (choose|pick|select|recommend|set)\b/i,
    /\bwhy (was|is) (that|this|the)\b.{0,40}\b(audience|budget|amount|targeting|chosen|choice)\b/i,
    /\bchange the audience\b/i,
    /\buse my (account|store|woocommerce|shopify|meta) (data|history)\b.{0,40}\b(refine|improve|revise|campaign|plan)\b/i,
    /\brefresh (my|the) (data|research)\b/i,
  ]
    .map((r) => r.source)
    .join("|"),
  "i"
);
const INTEGRATION_STATE_NOUN_PATTERN = /\b(pixel|meta pixel|facebook page|ad account|woocommerce|shopify)\b/i;
const INTEGRATION_STATE_QUESTION_PATTERNS = new RegExp(
  [
    // Verb before the noun ("do I have a Pixel", "is WooCommerce connected").
    /\b(does|do|is|are|has|have)\b.{0,30}\b(pixel|meta pixel|facebook page|ad account|woocommerce|shopify)\b/i,
    // Noun before the verb ("my Pixel — is it connected?").
    /\b(pixel|meta pixel|facebook page|ad account|woocommerce|shopify)\b.{0,30}\b(connect|exist|set ?up|selected|active)\b/i,
    /\bwhat('| i)?s? my (default )?(ad account|facebook page|pixel)\b/i,
  ]
    .map((r) => r.source)
    .join("|"),
  "i"
);
// A short follow-up ("are you sure? check again.") carries no
// integration-state keywords of its own — it only makes sense read against
// what was just said. If the immediately preceding assistant turn asserted
// an integration-state fact (e.g. "no Pixel connected") and the user is
// now pressing on it, that assertion must be re-verified with a real tool
// call, not repeated from memory a second time.
const STALE_CLAIM_FOLLOWUP_PATTERNS = /\b(are you sure|sure\?|check again|double[- ]check|confirm that|verify that|really\?|are you certain)\b/i;
const MAX_STALE_ANSWER_NUDGES = 1;

// CONFIRMED LIVE BUG (V2 live testing): "Choose the exact best creative
// for this campaign from my recent Facebook/Instagram content and
// WooCommerce products. Tell me which specific Reel/post/product you
// selected and why." was answered directly — Agent Trace showed only
// Planning -> Completed, no tool ever called — yet the reply confidently
// named a specific post/product/date and described it as high engagement/
// proven effectiveness. None of that could have been known: it was
// invented. Neither PLAN_REVIEW_INTENT_PATTERNS (requires an ACTIVE plan/
// strategy, and doesn't match "choose"/"pick"/"which post/product"
// phrasing at all) nor INTEGRATION_STATE_QUESTION_PATTERNS (Pixel/Page/ad
// account/store connection only) covers a creative-selection request —
// this category of ask fell through every existing gate in this file.
//
// Deliberately checked with NO hasActivePlan requirement (unlike
// PLAN_REVIEW_INTENT_PATTERNS) — a creative-selection request is just as
// invention-prone on a brand-new conversation with no strategy yet as it
// is mid-revision; the trigger is the request TYPE, not conversation
// state. Same loose/non-exhaustive regex trade-off as every other trigger
// in this file — an occasional unnecessary nudge is far cheaper than
// naming a real post/product/date that was never actually looked up.
// Kept as a labeled ARRAY (not just a combined regex) so live diagnostic
// tracing (see checkCreativeRevisionRequiredGate's call site below) can
// report exactly WHICH sub-pattern matched a real message, not just a
// yes/no — that's the difference between "the gate never ran" and "the
// gate ran but this specific phrasing doesn't match any pattern" when
// debugging a live report.
const CREATIVE_SELECTION_INTENT_PATTERN_LIST = [
  { label: "choose/pick/select + quality + noun", pattern: /\b(choose|pick|select)\b.{0,60}\b(best|exact|strongest|top|right)\b.{0,50}\b(reel|post|creative|content|product|video|image)\b/i },
  { label: "choose/pick/select + noun + purpose", pattern: /\b(choose|pick|select)\b.{0,40}\b(reel|post|creative|content|product)\b.{0,40}\b(advertise|for (this|the) (ad|campaign)|to (run|use))\b/i },
  { label: "which noun should/for ad", pattern: /\bwhich\b.{0,40}\b(product|reel|post|creative|content)\b.{0,40}\b(should|to use|for (this|the) (ad|campaign))\b/i },
  { label: "use my best/recent noun", pattern: /\buse my (best|recent|top|strongest)\b.{0,40}\b(reel|post|content|creative|product)\b/i },
  { label: "compare my recent posts", pattern: /\bcompare (my )?(recent )?(posts|reels|content|creatives)\b/i },
  { label: "which existing creative reuse", pattern: /\bwhich (existing )?(ad )?creative\b.{0,40}\breuse\b/i },
  { label: "best/highest-performing noun", pattern: /\b(best|strongest|top|highest[- ]performing)\b.{0,30}\b(reel|post|creative|content)\b/i },
  // "change/update/optimize the creative" — no choose/pick/select verb,
  // no quality adjective, so none of the patterns above catch it; this
  // is the exact live-bug follow-up shape ("optimize the campaign
  // creative") reported after the snapshot-forcing fix above shipped.
  { label: "change/update/optimize the creative", pattern: /\b(change|update|swap|replace|optimi[sz]e|revise)\b.{0,40}\b(the )?(ad |campaign )?creative\b/i },
  // Bare platform statement — no choose/pick/select/compare/best verb at
  // all ("I want an Instagram post/Reel," "boost my Facebook post," "not
  // a product"), so none of the patterns above catch it. Live-bug
  // follow-up: this exact phrasing reached build/revise_strategy without
  // ever forcing a fresh snapshot, which is also what let a stale/absent
  // Instagram-content status go unchecked before creative_strategy.source
  // was picked. Second live-bug follow-up: the original "facebook post"
  // (singular, adjacent) alternative missed the real phrasing "use one of
  // my facebook page posts" — broadened to match "facebook"/"fb" followed
  // by "post(s)" with up to 2 words in between, same fix as
  // policy.js's LITERAL_FACEBOOK_POST_WORDS.
  { label: "bare platform statement", pattern: /\b(instagram (post|reel)|ig (post|reel)|facebook\b(?:\s+\S+){0,2}?\s+posts?|fb\b(?:\s+\S+){0,2}?\s+posts?|not a product|no product)\b/i },
];
const CREATIVE_SELECTION_INTENT_PATTERNS = new RegExp(
  CREATIVE_SELECTION_INTENT_PATTERN_LIST.map((p) => p.pattern.source).join("|"),
  "i"
);
// Diagnostic-only helper — returns the label of the FIRST sub-pattern that
// matches, or null. Never used for real gating logic (that still runs
// against the combined CREATIVE_SELECTION_INTENT_PATTERNS regex above,
// unchanged) — purely so a trace log can say exactly which phrasing rule
// fired.
function matchedCreativeSelectionPatternLabel(userMessage) {
  if (typeof userMessage !== "string") return null;
  const hit = CREATIVE_SELECTION_INTENT_PATTERN_LIST.find((p) => p.pattern.test(userMessage));
  return hit ? hit.label : null;
}

// Round 54 fix — proactive half of the fabricated-performance-data fix
// (see checkPerformanceDataClaimWithoutCallGate, the load-bearing
// backstop, for the live bug this answers). Routes a performance
// question toward a real tool call BEFORE the model ever gets a chance
// to answer from invented numbers, same loose/non-exhaustive regex
// trade-off as every other trigger in this file — an occasional
// unnecessary nudge is far cheaper than inventing a week's spend.
const PERFORMANCE_QUESTION_INTENT_PATTERNS = new RegExp(
  [
    /\bhow (is|are|did|has)\b.{0,40}\b(campaign|ad set|ad|account)\b.{0,30}\b(doing|perform|performing|performed|done)\b/i,
    /\bwhich\b.{0,30}\b(campaign|ad set|ad)\b.{0,30}\b(spending|spend|converting|performing|performs)\b/i,
    /\b(spending|converting)\b.{0,20}\b(the )?(most|least|worst|best)\b/i,
    /\bhow (did|has|does)\b.{0,40}\b(compare|compared|do|done)\b.{0,30}\b(last week|this week|the week before|previous (week|period)|prior (week|period))\b/i,
    /\b(week[- ]over[- ]week|month[- ]over[- ]month)\b/i,
    /\bwhat('s| is| was)\b.{0,25}\b(the )?(spend|roas|cpa|ctr|cpc|cpm|revenue|purchases|clicks|impressions|reach)\b/i,
  ]
    .map((r) => r.source)
    .join("|"),
  "i"
);

// Returns a nudge message when the model's "final" decision should be
// blocked because it's answering a plan-review/revision request or an
// integration-state question without ever calling a tool this turn — or
// null when neither trigger applies. `hasMetaExpertTools` guards against
// nudging an agent that doesn't even have the Meta Expert skill enabled.
// `lastAssistantMessage` (the most recent assistant turn in history, if
// any) lets a content-free follow-up ("are you sure? check again.") be
// matched against the integration-state claim it's actually challenging.
function checkStaleFactualAnswerGate({ userMessage, hasActivePlan, hasMetaExpertTools, hasV2Tools, lastAssistantMessage }) {
  if (!hasMetaExpertTools || typeof userMessage !== "string") return null;
  if (hasActivePlan && PLAN_REVIEW_INTENT_PATTERNS.test(userMessage)) {
    return 'This looks like a request to review or revise the ACTIVE campaign plan (e.g. "review my data," "why did you choose this audience/budget," "improve/reconsider the plan") — that must go through the real revision path, never a conversational answer from memory. If the user asked you to review WooCommerce products, Meta account history, or audience data, call meta_expert.research_business_context first to get CURRENT data — a Pixel or connection status can change between turns, never state it from what an earlier turn said. Then call meta_expert.create_campaign_plan with revisesPlanId set to the active plan\'s id, changing only what the current evidence actually supports, before presenting anything to the user.';
  }
  // Round 51 follow-up (live production report): this branch's whole
  // point is "the model is about to pick/compare creative — force it to
  // use real data instead of inventing." Its own instruction text tells
  // the model to call revise_strategy with a content_selector — exactly
  // the wrong move when the user's message (same CREATIVE_SELECTION_INTENT_
  // PATTERNS phrasing can say "select ad creatives" while genuinely asking
  // to see the candidate list, never to have one picked) is actually a
  // messageRequestsCreativeOptionsList request. Collapsing the just-
  // reopened ambiguous list back into a guessed single pick is now
  // prevented at the source (resolveCreativeSelection, creativeResolution.js
  // — the selector itself is ignored for a list-request message), but an
  // instruction that tells the model to do the wrong thing in a known case
  // will keep causing redundant/confusing tool calls even once its effect
  // is harmless, so this branch is skipped entirely for that case.
  if (CREATIVE_SELECTION_INTENT_PATTERNS.test(userMessage) && !messageRequestsCreativeOptionsList(userMessage)) {
    const snapshotTool = hasV2Tools ? "meta_expert_v2.get_business_snapshot" : "meta_expert.research_business_context";
    // Stream B: NEVER instruct the model to pick a creative itself via
    // revise_strategy. The old revisionClause told it to call revise_strategy
    // "updating ONLY the creative fields … with what the real data supports"
    // — i.e. to self-pick a candidate and store it as the strategy's
    // creative. That is the live fabrication path (a relabelled post stored
    // as the chosen creative). The snapshot call stays mandatory (real data
    // before any naming), but the NEXT step is to present the real candidate
    // list to the user and ask THEM to choose. Only a later turn, carrying
    // the user's own pick, may call revise_strategy with a content_selector.
    const revisionClause = hasV2Tools && hasActivePlan
      ? " Since an active strategy already exists for this conversation, present the real candidate list from the snapshot to the user and ask them to choose — do NOT pick one yourself and do NOT call meta_expert_v2.revise_strategy with a content_selector you chose. Only call revise_strategy with a creative pick once the user has picked one in their own words."
      : "";
    return `This asks you to select or compare specific creative (a Reel, post, or product) for an ad. Never name a specific post, product, or date, and never describe something as "high engagement," "high performing," or "proven effectiveness," without real CURRENT data behind it. Call ${snapshotTool} first to get the actual recent content list before selecting or describing anything specific.${revisionClause} If no real engagement/performance data is available for a piece of content, say so plainly and choose based on clearly-labeled factors instead (e.g. "Based on content relevance and format...") — never claim something is your best- or highest-performing content without the numbers to back it up.`;
  }
  if (PERFORMANCE_QUESTION_INTENT_PATTERNS.test(userMessage)) {
    const snapshotTool = hasV2Tools
      ? "meta_expert_v2.get_business_snapshot (account-level) or meta_expert_v2.get_performance_breakdown (one campaign, broken down by ad set/ad)"
      : "meta_expert.research_business_context";
    return `This asks about REAL performance (spend, CPA, ROAS, CTR, clicks, impressions, reach, purchases, revenue, or a period-over-period comparison). Never state a specific number, percentage, or comparison from memory or estimation — call ${snapshotTool} now and answer ONLY from what it actually returns. If this names or implies a SPECIFIC ad set, you must call meta_expert_v2.get_performance_breakdown for the real campaign — the account-level snapshot alone cannot honestly say which ad set is doing what, and a campaign's own name/data must never be presented as if it were an ad set.`;
  }
  if (INTEGRATION_STATE_QUESTION_PATTERNS.test(userMessage)) {
    return "This asks about CURRENT connected integration state (a Pixel, Page, ad account, or store connection) — these can change between turns and must never be answered from what an earlier message said. Call the real lookup tool (meta_expert.research_business_context, meta.list_pages, meta.list_ad_accounts, etc. as appropriate) to get the CURRENT answer before replying.";
  }
  if (
    STALE_CLAIM_FOLLOWUP_PATTERNS.test(userMessage) &&
    typeof lastAssistantMessage === "string" &&
    INTEGRATION_STATE_NOUN_PATTERN.test(lastAssistantMessage)
  ) {
    return "The user is pressing on an integration-state claim (a Pixel, Page, ad account, or store connection) made in the previous turn. That claim can go stale between turns and must be re-verified with a real tool call now, not simply repeated from memory. Call the real lookup tool (meta_expert.research_business_context, meta.list_pages, meta.list_ad_accounts, etc. as appropriate) to get the CURRENT answer before replying.";
  }
  return null;
}

// CONFIRMED LIVE BUG (V2 live testing, follow-up): the creative-selection
// gate above successfully forced a real meta_expert_v2.get_business_snapshot
// call and the model correctly avoided inventing engagement data — but
// with an ACTIVE strategy already in place, the model then finished
// (type: "final") right after the snapshot, never calling
// meta_expert_v2.revise_strategy at all. checkStaleFactualAnswerGate above
// only runs when stepsRun === 0 (no tool called yet THIS turn) — once the
// snapshot call happens, stepsRun becomes 1 and that gate no longer
// applies, so nothing backend-enforced ever required the SECOND step
// (the actual revision) to happen too.
//
// Checked on EVERY "final" decision this turn (no stepsRun restriction —
// that's the whole point, this fires AFTER a tool has already been
// called), with its own nudge budget (MAX_CREATIVE_REVISION_NUDGES) so it
// doesn't interfere with the snapshot-forcing gate's own one-nudge budget
// above. `revisedThisTurn` is read from the SAME v2ToolCallCounts map the
// V2 single-call gate already maintains — a call counts as satisfying
// this requirement whether it succeeded or was rejected (a genuine
// rejection is a real, honest attempt; the single-call gate already
// prevents that from becoming a retry loop).
const MAX_CREATIVE_REVISION_NUDGES = 1;
// Round 51 follow-up (same reasoning as checkStaleFactualAnswerGate's own
// round-51 comment above): this gate's instruction text ("updating ONLY
// the creative fields ... with what the business snapshot actually
// supports") tells the model to supply content_selector — wrong when the
// user's message is actually messageRequestsCreativeOptionsList, asking
// to SEE the candidates rather than have one picked. The pick itself can
// no longer collapse the reopened list (resolveCreativeSelection ignores
// content_selector for that message), but the instruction to make one is
// still wrong and still worth not giving.
export function checkCreativeRevisionRequiredGate({ userMessage, hasActiveV2Strategy, hasV2Tools, revisedThisTurn, builtThisTurn = false, activeStrategy = null }) {
  if (!hasV2Tools || !hasActiveV2Strategy || revisedThisTurn || builtThisTurn) return null;
  if (typeof userMessage !== "string" || !CREATIVE_SELECTION_INTENT_PATTERNS.test(userMessage)) return null;
  if (messageRequestsCreativeOptionsList(userMessage)) return null;
  // PR #3 (Nov 6 2026) — the gate as written fired on EVERY final
  // decision when an active strategy existed, including a first-turn
  // presentation of a strategy built THIS turn. On a first turn there
  // is nothing legitimate to revise — the only revise available is a
  // self-pick, which PR #1 banned — so the gate hard-stopped the very
  // reply it was supposed to protect, with a canned message that
  // carried zero information about whether the search had worked
  // (live Test 1 failure, both PR #1 and PR #2 re-tests). The gate now
  // fires ONLY when a revise is genuinely the required next step:
  //   * builtThisTurn — a build_strategy succeeded this turn.
  //     Presenting the strategy that was JUST built is not a creative
  //     *change*.
  //   * resolved creative (and the message is not a change request) —
  //     presenting an already-chosen creative is not a change either.
  //     A change/update request still requires a revise, so the
  //     anti-fabrication protection is not lost for genuine changes.
  //   * the only open creative question is a not-found question —
  //     "I couldn't find a post about X" has nothing to revise; the
  //     correct action is to present that question as the final reply.
  // An open candidates question ("Which of these...") or confirmation
  // question ("To confirm —...") on a strategy NOT built this turn
  // still fires the gate when the model finalises without revising —
  // that is the genuine case: the user answered, or the creative must
  // change, and only revise_strategy can apply it.
  if (activeStrategy?.resolvedAssets?.creative && matchedCreativeSelectionPatternLabel(userMessage) !== "change/update/optimize the creative") return null;
  const openQuestions = activeStrategy?.strategy?.unresolved_questions || [];
  const openCreativeQuestions = openQuestions.filter((q) => typeof q === "string" && (q.startsWith("Which ") || q.startsWith("To confirm —") || q.startsWith("I couldn't find a ")));
  if (openCreativeQuestions.length > 0 && openCreativeQuestions.every((q) => q.startsWith("I couldn't find a "))) return null;
  // Stream B: the old text ordered the model to call revise_strategy with
  // creative fields "with what the business snapshot actually supports" —
  // a direct instruction to self-pick. The gate's real job is narrower:
  // stop the model finalizing a creative-selection answer without real
  // data AND without the user's pick. It now requires the snapshot (already
  // enforced by checkStaleFactualAnswerGate) and then requires the model to
  // PRESENT the candidates and ask — never to store a pick itself. The
  // required flow is: get_business_snapshot -> present candidates, ask the
  // user to choose -> (next turn, with their pick) revise_strategy -> final.
  // `revisedThisTurn` still suppresses the gate: a revise carrying the
  // USER's own pick satisfies it, same as before.
  return 'An active strategy already exists for this conversation and this is a creative-selection/change request. You must first have real snapshot data (call meta_expert_v2.get_business_snapshot if you have not this turn), then present the real candidate list to the user and ask them to choose which creative to use. Do NOT pick one yourself and do NOT call meta_expert_v2.revise_strategy with a content_selector you chose — only call revise_strategy with a creative pick once the user has picked one in their own words. Preserve the existing objective, audience, budget, Page, ad account, and Pixel exactly as they are; never rebuild the campaign from scratch.';
}

// Issue 5 (live testing round 5): "I want more sales to my website" put
// the model into an unbounded loop calling meta_expert.create_campaign_plan
// six times, each presumably rejected, until MAX_STEPS was hit and the
// user saw a raw "Reached step limit" trace line — an internal
// orchestration failure with no customer-safe framing at all. Two
// deterministic gates, checked per-turn (state lives in orchestrate()'s
// own closure, reset every call — matches every other nudge counter in
// this file):
//
//   1. Duplicate: the new attempt's plan.js fingerprintPlan() matches the
//      PREVIOUS attempt's, and that previous attempt was rejected — the
//      model resubmitted an unchanged plan hoping for a different
//      result. Blocked immediately with META_PLAN_DUPLICATE_RETRY,
//      without spending a real createPlan() call/DB write on it.
//   2. Limit: attempts >= 2 (one initial + one automatic repair) — the
//      model is not even given the chance to try a third time. Returns a
//      customer-safe "final" reply directly, ending the turn, rather than
//      feeding the rejection back and letting the loop continue toward
//      MAX_STEPS.
//
// Returns { blocked: "duplicate" | "limit" | null, message }.
// The limit check runs BEFORE the duplicate check: `attempts` counts every
// create_campaign_plan call this turn, whether it was a real attempt or a
// blocked duplicate (both branches below increment it, in orchestrate()) —
// so once the cap is reached, a THIRD call is always hard-stopped here,
// never allowed through as "just another duplicate check." This is what
// bounds "no more than 2 total create_campaign_plan attempts per user turn"
// regardless of whether the model keeps resubmitting the same plan or
// starts inventing new ones.
// Round 10 (live testing), requirement 4: apply the SAME deterministic
// enum-alias normalization planner.js applies before structural validation
// (normalizePlanEnumAliases, planSchema.js) BEFORE fingerprinting too — a
// resubmission that only differs from the one just rejected by a harmless
// alias spelling (e.g. LOWEST_COST_WITHOUT_BID_CAP vs. the canonical
// LOWEST_COST_WITHOUT_CAP) must fingerprint identically, not look like a
// genuinely different repair. Pure/stateless, so it's safe to call here on
// the raw (possibly partial, pre-merge) tool call parameters directly.
function fingerprintPlanNormalized(parameters) {
  return fingerprintPlan(normalizePlanEnumAliases(parameters).plan);
}

function checkCreatePlanRetryGate({ parameters, attempts, lastFingerprint, wasLastRejected, maxAttempts }) {
  if (attempts >= maxAttempts) {
    return {
      blocked: "limit",
      message: `Already attempted ${attempts} times this turn (1 initial + 1 automatic repair) — no further attempts are allowed. Respond with type "final" and tell the user plainly what's blocking it.`,
    };
  }
  if (wasLastRejected && lastFingerprint && fingerprintPlanNormalized(parameters) === lastFingerprint) {
    return {
      blocked: "duplicate",
      message:
        'META_PLAN_DUPLICATE_RETRY: This plan is identical (in every strategic field) to the one just rejected — resubmitting it will fail the same way. Fix the SPECIFIC field(s) named in the last rejection\'s repairGuidance, or if it genuinely can\'t be resolved, respond with type "final" and tell the user plainly what\'s blocking it instead of calling this again.',
    };
  }
  return { blocked: null, message: null };
}

function createPlan({ userId, conversationId, goal }) {
  const id = cryptoRandom();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO execution_plans (id, userId, conversationId, goal, status, createdAt, updatedAt) VALUES (?, ?, ?, ?, 'planning', ?, ?)"
  ).run(id, userId, conversationId || null, goal, now, now);
  return id;
}

function setPlanStatus(planId, status) {
  db.prepare("UPDATE execution_plans SET status = ?, updatedAt = ? WHERE id = ?").run(status, new Date().toISOString(), planId);
}

function buildSystemPrompt({ agentSystemPrompt, availableTools }) {
  const toolDocs = availableTools
    .map((t) => `- ${t.name}: ${t.description} | parameters: ${JSON.stringify(t.parameters)}`)
    .join("\n");

  const hasResearchTools = availableTools.some((t) => t.category === "research");
  const researchGuidance = hasResearchTools
    ? `

When researching:
- Use web_search to find sources, then read_webpage on the most relevant results before concluding anything.
- Some pages will fail to load (blocked, paywalled, etc.) — that's normal. If read_webpage fails, try a different result or proceed using the search result's snippet; don't give up on the whole request over one failed page.
- Use generate_report to synthesize findings once you have enough source material.
- Clearly separate facts drawn from sources from your own analysis/recommendations.
- Always include the sources you used in your final message.
- Never save anything to the Knowledge Library without first asking the user — use save_research only after they agree, since it requires their confirmation anyway.`
    : "";

  return `${agentSystemPrompt}

You can take real actions using the tools below when the user's request calls for one.
Available tools:
${toolDocs || "(none available to this agent)"}${researchGuidance}

Respond with ONLY a single JSON object, no other text, matching exactly one of these shapes:

1. Plain conversational reply (no tool needed):
{"type": "final", "message": "<your reply>"}

2. A single tool call:
{"type": "tool_call", "toolName": "<name>", "parameters": { ... }}

3. Multiple tool calls in sequence (only when the user clearly asked for multiple actions):
{"type": "plan", "goal": "<short summary>", "steps": [{"toolName": "<name>", "parameters": {...}}, ...]}

Rules:
- Only use a tool name from the list above.
- Never invent a tool.
- If no tool applies, use "final".
- When a tool returns a list of named items that have their own ID (campaigns, ad accounts, tasks, saved research, etc.), mention each item's real ID alongside its name in your reply — the user or a later step may need to reference it, and the name alone usually isn't enough to look it up again.
- When a tool result contains many items (e.g. more than 5), summarize the most relevant ones concisely rather than listing every field for every item in full — a complete, shorter answer is better than a longer one that gets cut off.
- Earlier messages in this conversation may end with a "[Underlying tool data from this turn, for your own reference in follow-ups — do not repeat verbatim: ...]" note. That note is internal context only, added after the fact — it was never actually said out loud and is not part of any reply you or the user wrote. Never copy that bracketed note, or its "[...]" formatting, into your own message — write your own plain-language reply using the data it contains instead.
- Output raw JSON only — no markdown fences, no commentary.`;
}

// Exported so a regression test can call this directly with a non-string
// argument (the exact case its own coercion below exists to handle)
// without needing a full mocked chatComplete()/orchestrate() round-trip.
export function safeParseDecision(text) {
  // Defensive: some providers can hand back something other than a plain
  // string (e.g. an array of content parts) — coerce rather than crash the
  // whole request on a .trim() call.
  const asString = typeof text === "string" ? text : Array.isArray(text) ? text.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("") : String(text ?? "");
  const cleaned = asString.trim().replace(/^```json/i, "").replace(/^```/, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    // The model didn't return valid JSON — most often because the reply was
    // truncated mid-object (a long list plus a tight token limit). Try to
    // salvage the "message" field's content with a regex before giving up
    // and dumping the raw JSON scaffold in front of the user.
    const salvage = cleaned.match(/"message"\s*:\s*"([\s\S]*)/);
    if (salvage) {
      let message = salvage[1];
      // Trim a trailing, unterminated JSON tail if present (closing quote/brace).
      message = message.replace(/"\s*\}\s*$/, "");
      // Un-escape the common JSON escapes so the salvaged text reads naturally.
      message = message.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      return { type: "final", message: message.trim() || "I ran into trouble formatting that reply — could you ask again, maybe for fewer items at once?" };
    }
    // Confirmed live: a model attempted a tool_call with an unfilled
    // placeholder token as a parameter value (e.g. "dailyBudget":
    // YOUR_DAILY_BUDGET — a bare, unquoted word, not valid JSON) instead of
    // either resolving the real value or asking the user for it. That has
    // no "message" field to salvage, so the old fallback below
    // (`{type:"final", message: text.trim()}`) dumped the raw, broken
    // tool_call scaffolding straight into the chat as if it were a normal
    // reply — exactly the "never show raw JSON scaffolding to the user"
    // bug the orchestrate() loop's own unrecognized-shape branch already
    // guards against, just reached through a different path. Anything that
    // still looks like an attempted JSON envelope (starts with "{") is
    // flagged instead of shown verbatim; orchestrate() nudges the model to
    // retry with a real value once rather than silently failing outright,
    // same pattern as the narration nudge. Only genuinely freeform,
    // non-JSON prose (no leading "{") falls through to being shown as-is —
    // that's an intentional, permissive fallback for the rare case a model
    // replies without the structured envelope at all.
    if (cleaned.startsWith("{")) {
      return {
        type: "final",
        message: "I wasn't able to put that request together correctly — let me try again.",
        _malformedEnvelope: true,
      };
    }
    // Bug fix: this used to call `text.trim()` on the ORIGINAL argument
    // instead of `asString` (the coerced string computed above) — for the
    // exact non-string case this function's own coercion exists to handle
    // (e.g. a provider returning an array of content parts), `text` has no
    // `.trim` method and this threw a TypeError instead of falling back
    // gracefully. `asString` is guaranteed to be a real string in every
    // case, and is identical to `text` whenever `text` already was one, so
    // this changes nothing for the (already-working) plain-string path.
    return { type: "final", message: asString.trim() };
  }
}

function traceStep(type, detail, state) {
  return { type, detail, state };
}

// Recovers a real tool call when the model produced valid-but-malformed JSON —
// most commonly a duplicate "type" key (once holding the tool name, once
// holding something else, e.g. {"type":"create_memory","content":"...","type":"preference"}).
// JSON.parse silently keeps only the LAST duplicate key, so the tool name can
// already be lost from `decision` by the time we see it — this scans the
// ORIGINAL raw text instead, before that collapse happens.
function salvageMalformedToolCall(raw, decision) {
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return null;
  const matches = [...raw.matchAll(/"(?:type|toolName)"\s*:\s*"([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);
  const registeredMatches = [...new Set(matches)].filter((name) => getTool(name));
  if (registeredMatches.length !== 1) return null; // ambiguous or nothing recognizable — don't guess
  const toolName = registeredMatches[0];
  const parameters = { ...decision };
  // "type" is deleted only when it *was* the tool-name field (i.e. it still
  // equals the tool name after parsing) — if a duplicate key caused a
  // different value to survive (as in the create_memory example above),
  // that surviving value is itself a real parameter (e.g. the memory's
  // "type": "preference") and must be kept, not discarded.
  if (decision.type === toolName) delete parameters.type;
  delete parameters.toolName;
  return [{ toolName, parameters }];
}

// Stream C — one deterministic dispatcher for "which open question is this reply for?"
// Reads ONLY the stored active strategy's open questions (resolvedAssets.pendingQuestions,
// resolvedAssets.creativeCandidates, resolvedAssets.pendingCreative, strategy.unresolved_questions)
// and the raw userMessage. Returns per-field claims; a single bare-number token may be
// claimed by AT MOST ONE field, and a pending creative question ALWAYS wins it over budget.
// Compound replies claim per-field: "3, budget 600/day" claims creative=3 AND budget=600.
// A bare number with NO creative question pending and NO other open question except budget
// may still be a budget (the round-18 "500" case) — that is the ONLY bare-number budget path.
// A bare affirmation ("yes") with BOTH a pending-creative question and a destination-URL
// question open claims NEITHER (ambiguousAffirmation) — the pre-loops must not fire on it,
// and the model must be nudged to disambiguate. Typed execution approval ("approve",
// "proceed", ...) claims nothing here — it is an execution approval, not a creative
// answer, and the dispatcher leaves approval messages alone.
export function resolvePendingQuestionAnswer({ activeStrategy, userMessage }) {
  const claims = { creativeId: null, budgetDaily: null, budgetClaimedBy: null, bareNumberClaimedBy: null, pixelId: null, destinationUrl: null, ambiguousAffirmation: false };
  if (!activeStrategy || typeof userMessage !== "string") return claims;

  const resolvedAssets = activeStrategy.resolvedAssets || {};
  const questions = activeStrategy.strategy?.unresolved_questions || [];
  const hasCreativeCandidates = Array.isArray(resolvedAssets.creativeCandidates) && resolvedAssets.creativeCandidates.length > 0 && resolvedAssets.creative == null;
  const hasPendingCreative = Boolean(resolvedAssets.pendingCreative);
  const creativeQuestionPending = hasCreativeCandidates || hasPendingCreative;
  const budgetQuestionOpen = activeStrategy.strategy?.budget_daily == null
    || questions.includes("What daily budget would you like for this?");
  const pendingEntries = Array.isArray(resolvedAssets.pendingQuestions) ? resolvedAssets.pendingQuestions : [];

  // A bare affirmation with two open affirmation-questions (pending creative +
  // destination URL) claims neither — recorded here so both pre-loops skip it.
  const urlQuestionOpen = questions.some((q) => q.startsWith("This campaign needs a destination website URL"));
  const pendingCreativeQuestionOpen = hasPendingCreative
    && questions.some((q) => q.startsWith("To confirm — you'd like to use"));
  if (pendingCreativeQuestionOpen && urlQuestionOpen && messageIsBareCreativeAffirmation(userMessage)) {
    claims.ambiguousAffirmation = true;
  }

  // 1. Creative FIRST. A bare number / "N)"/"N." / id / label is a post selection
  //    whenever a creative question is pending — never a budget, even if the
  //    budget question is also open. matchCreativeCandidateId itself is also
  //    gated (§2.2) so it returns null when no creative question is pending.
  if (creativeQuestionPending) {
    const candidates = resolvedAssets.creativeCandidates
      || (resolvedAssets.pendingCreative ? [{ id: resolvedAssets.pendingCreative.candidate.id, label: resolvedAssets.pendingCreative.candidate.captionExcerpt || resolvedAssets.pendingCreative.candidate.name || null }] : []);
    const shownEntry = pendingEntries.find((e) => e.kind === "creative_candidates" || e.kind === "pending_creative");
    // Same scoping rule as resolveCreativeSelection: a pending_creative
    // entry names only the single candidate being confirmed; a fresh pick
    // ("2.") refers to the full candidate list, never just that one id.
    const matched = matchCreativeCandidateId(userMessage, candidates, {
      questionPending: true,
      candidateIdsShown: shownEntry?.kind === "pending_creative"
        ? (Array.isArray(candidates) ? candidates.map((c) => c.id) : null)
        : (shownEntry?.candidateIds || (Array.isArray(candidates) ? candidates.map((c) => c.id) : null)),
    });
    if (matched) {
      claims.creativeId = matched;
      claims.bareNumberClaimedBy = "creative";
    }
  }

  // 2. Budget SECOND, and only from a signal that names money. A bare number is
  //    a budget whenever (a) no creative question is pending (enforced above:
  //    bareNumberClaimedBy would already be "creative"), AND (b) either the
  //    message carries a currency prefix / "/day" suffix, OR it is just the
  //    bare number on its own and cannot plausibly be a creative position:
  //    no creative question is pending at all, or the number is at least
  //    100. Round 57: the old rule ALSO required budget to be the SOLE
  //    open question kind — that re-broke the live "500" case the moment
  //    any other question was still open (which, before this round's
  //    creative/destination fixes, was always: the answers never landed,
  //    so the questions never closed). The sole-kind condition is
  //    redundant now that creative claims FIRST — except for one hole it
  //    used to cover: a SMALL out-of-range number ("3" for a 2-candidate
  //    list) is far more plausibly a mistyped position than a real budget,
  //    and claiming it as PKR 3/day is the exact Stream C trap. The 100
  //    floor closes that hole without re-breaking "500": below PKR 100/day
  //    is below any real Meta minimum daily budget (the live test budgets
  //    are 500-700), while a real candidate list never numbers 100
  //    options — so a bare number >= 100 beside an open creative question
  //    can only be a budget. No other open field can be answered by a
  //    bare number at all (a destination needs a URL/domain, a Pixel
  //    needs a >=10-digit id in pixelCandidates, ad copy is free text and
  //    its pre-loop explicitly excludes a dispatcher-claimed bare number).
  //    "3" with a creative question pending still never reaches here as
  //    a budget — it claims nothing and the question is re-asked.
  if (budgetQuestionOpen && claims.bareNumberClaimedBy !== "creative") {
    const bareNumberMatch = /^\s*(\d+)\s*\.?\s*$/.exec(userMessage);
    const bareNumberValue = bareNumberMatch ? Number(bareNumberMatch[1]) : null;
    const extracted = deriveBudgetFromUserMessageIfMissing(
      { budget_daily: null },
      userMessage,
      { allowBareNumber: !creativeQuestionPending || (bareNumberValue != null && bareNumberValue >= 100) }
    );
    if (typeof extracted.budget_daily === "number") {
      claims.budgetDaily = extracted.budget_daily;
      claims.budgetClaimedBy = "user_message";
      if (/^\s*\d+\s*\.?\s*$/.test(userMessage)) claims.bareNumberClaimedBy = "budget";
    }
  }

  // 3. Pixel (digit-run id) and destination URL (explicit URL / reuse phrase) keep
  //    their existing matchers, but only run on signals that cannot be a bare
  //    creative position: a Pixel id is a long digit run (>= 10 digits) that is
  //    ALSO in resolvedAssets.pixelCandidates; a bare "3" never matches here.
  //    (Those pre-loops keep their existing matchers — see the note on
  //    claims.pixelId / claims.destinationUrl below: the dispatcher does not
  //    claim them, because their signals are unambiguous by construction, so
  //    the pre-loops read the raw message exactly as before. claims.pixelId
  //    and claims.destinationUrl stay null and are reserved for a future
  //    stream that gives those fields the same pendingQuestion record.)
  return claims;
}

// Stream C — whether a bare affirmation ("yes") may promote the pending creative
// on THIS turn's stored state: the pending-creative confirmation question must
// be open, and the message must not be a bare affirmation that could equally be
// answering a destination-URL question (resolvePendingQuestionAnswer's
// ambiguousAffirmation). An embedded, subject-naming phrase ("use that post")
// still promotes — messageAffirmsPendingCreative itself handles that branch.
function pendingCreativeAffirmationAllowed(activeStrategy, pendingAnswer, userMessage) {
  if (!activeStrategy?.resolvedAssets?.pendingCreative) return false;
  const questions = activeStrategy.strategy?.unresolved_questions || [];
  if (!questions.some((q) => q.startsWith("To confirm — you'd like to use"))) return false;
  if (pendingAnswer?.ambiguousAffirmation && messageIsBareCreativeAffirmation(userMessage)) return false;
  return true;
}

const MAX_SELF_ANSWERED_CREATIVE_NUDGES = 1;
const MAX_FIDELITY_NUDGES = 1;
const MAX_CLAIMED_REVISION_NUDGES = 1;

// Stream C: the model asked the user a creative question (stored pendingQuestion,
// askedStrategyId = a PREVIOUS row) and then, in this same turn, called
// build_strategy/revise_strategy with a content_selector — but the user's raw
// message contains no answer to that question (resolvePendingQuestionAnswer()
// claimed nothing for creative, and no pre-loop fired). The resulting
// pendingCreative/creative is the MODEL's pick, not the user's. Block the final
// reply from presenting it as chosen: nudge once ("present the open question,
// do not state a pick"), then deterministically append the stored question.
// openCreativeQuestion is the question text captured at the START of the turn
// (before any pre-loop/model call could resolve it away); creativeResolvedThisTurn
// is true when the active strategy's creative appeared or changed during the turn.
function checkSelfAnsweredCreativeGate({ pendingAnswer, reviseCalledThisTurn, creativeResolvedThisTurn, openCreativeQuestion, hasPendingCreativeNow, pendingCreativeJustAutoConfirmedThisTurn, pendingCreativeAffirmedByUserThisTurn, creativeResolvedByNamePreLoop }) {
  // Round 59 name-based answer: the user DID answer, by naming a real
  // catalogue product the dispatcher claim cannot see — the pre-loop
  // resolved it from their own words, never a model self-answer.
  if (creativeResolvedByNamePreLoop) return null;
  if (pendingCreativeJustAutoConfirmedThisTurn) return null;
  // Test-stage fix (round 41 compound): a pending creative can be promoted
  // by ANOTHER pre-loop's revise — the budget revise's own
  // resolveCreativeSelection promotes it when the same compound message
  // affirms it — so the dedicated pendingCreative pre-loop never runs and
  // its flag above is never set. The creative still resolved from the
  // USER's own affirmation, not from the model self-answering, so the gate
  // must not fire. Scoped to creativeResolvedThisTurn: if the promotion
  // did NOT happen (still pending), the gate still fires as before.
  if (creativeResolvedThisTurn && pendingCreativeAffirmedByUserThisTurn) return null;
  if (pendingAnswer?.creativeId) return null; // user DID answer — not self-answered
  if (!reviseCalledThisTurn) return null;
  if (!openCreativeQuestion) return null;
  if (!hasPendingCreativeNow && !creativeResolvedThisTurn) return null;
  return openCreativeQuestion;
}

// Stream C: the model's final reply must contain the stored row's three load-bearing
// facts — the Budget value, the Creative value, and the Destination URL — by VALUE,
// not by paraphrase. A reply that narrates a different budget/creative/URL than the
// stored row is a claimed-but-not-applied report, even if a revise_strategy call ran
// this turn. Narrowed to VALUES (not verbatim whole lines — a legitimate paraphrase
// like "PKR 600 per day" for a stored "PKR 600/day" would otherwise trip the gate
// on every turn): each field is only checked when the reply mentions that field's
// topic at all, and passes when the stored value (or, for the creative, its caption
// excerpt) appears in the reply. Returns the stored lines that are missing, or null.
// Nudge once, then deterministically append the stored lines.
function checkStoredRecommendationFidelityGate(activeStrategy, decisionMessage) {
  if (!activeStrategy || typeof decisionMessage !== "string") return null;
  const text = activeStrategy.recommendationText || "";
  const storedLines = ["Budget:", "Creative:", "Destination URL:"].map((prefix) =>
    text.split("\n").find((line) => line.startsWith(prefix)) || null);
  const strategy = activeStrategy.strategy || {};
  const resolved = activeStrategy.resolvedAssets || {};
  const missing = [];
  // Budget: value is the amount (with currency when known). Only checked when
  // the reply mentions budgets at all and a budget is actually set.
  if (storedLines[0] && typeof strategy.budget_daily === "number" && /budget/i.test(decisionMessage)) {
    const amount = resolved.adAccountCurrency ? `${resolved.adAccountCurrency} ${strategy.budget_daily}` : `${strategy.budget_daily}`;
    if (!decisionMessage.includes(amount) && !decisionMessage.includes(`${strategy.budget_daily}`)) missing.push(storedLines[0]);
  }
  // Creative: value is the resolved content id, or its caption excerpt.
  // Only checked when the reply mentions the creative at all and one is resolved.
  if (storedLines[1] && resolved.creative && /creative|post|image|reel|video/i.test(decisionMessage)) {
    const contentId = resolved.creative.contentId || resolved.creative.productId || null;
    const caption = resolved.creative.captionExcerpt || null;
    const hasValue = (contentId && decisionMessage.includes(contentId))
      || (caption && decisionMessage.includes(caption))
      || (resolved.creative.productName && decisionMessage.includes(resolved.creative.productName));
    if (!hasValue) missing.push(storedLines[1]);
  }
  // Destination URL: value is the URL itself. Only checked when the reply
  // mentions links/URLs at all and one is set.
  if (storedLines[2] && strategy.destination_url && /url|link|destination|website(?! price)/i.test(decisionMessage)) {
    if (!decisionMessage.includes(strategy.destination_url)) missing.push(storedLines[2]);
  }
  return missing.length ? missing : null;
}

/**
 * Runs one turn of the orchestrator: decide (plan/tool_call/final), execute
 * any tool calls through the executor, and produce a final natural-language
 * response plus a trace of what happened for the ToolActivity UI.
 */
export async function orchestrate({ userId, agentId, conversationId, userMessage, history, agentSystemPrompt, extraContext, extraImage }) {
  const trace = [traceStep("planning", null, "active")];
  const skillIds = getAgentSkillIds(agentId);
  const availableTools = listToolsForSkills(skillIds);
  const modelChoice = agentId ? db.prepare("SELECT aiProvider, aiModel, orgId FROM agents WHERE id = ?").get(agentId) : null;

  // Chat is the highest-volume AI path in the app and, until this pass, was
  // the one place that called chatComplete() directly with no quota check
  // and no usage/cost recording at all — every other generation surface
  // (Content Studio, automations) went through billing.js, this didn't.
  // orgId must be the org the AGENT belongs to, not just any org the user
  // happens to be a member of — a user in multiple orgs chatting through an
  // org-B agent must never be billed/blocked against org A. Only fall back
  // to the user's default org (voiceUsage.js's resolveOrgId) for personal
  // agents that aren't scoped to any org at all.
  const orgId = modelChoice?.orgId || resolveOrgId(userId);
  if (orgId) {
    enforceQuota(orgId, "maxAiRequests", "AI requests");
    enforceSpendLimit(orgId, { agentId, userId });
  }

  const systemPrompt = buildSystemPrompt({ agentSystemPrompt, availableTools });
  let planId = null;
  let stepsRun = 0;
  let conversationForModel = [...history];

  // extraContext (e.g. an attached file's extracted text) is appended to
  // what the MODEL sees for this turn only — it's deliberately not part of
  // `history` as loaded from the DB, so the stored/displayed transcript
  // stays short and re-opening the conversation later doesn't replay a
  // wall of pasted file content.
  if (extraImage && conversationForModel.length) {
    // An attached image can't be folded into the text string the way
    // extraContext is — it becomes a multimodal content array instead
    // (canonical { type: "text" | "image", ... } parts; each provider
    // adapter converts these to its own vendor shape). Also turn-only,
    // never persisted into `history`.
    const last = conversationForModel[conversationForModel.length - 1];
    if (last.role === "user") {
      const text = extraContext ? `${last.content}\n\n${extraContext}` : last.content;
      conversationForModel = [
        ...conversationForModel.slice(0, -1),
        { ...last, content: [{ type: "text", text: text || "" }, { type: "image", mimeType: extraImage.mimeType, data: extraImage.base64 }] },
      ];
    }
    // Temporary diagnostic — remove once image attachments are confirmed
    // working end-to-end.
    console.log("[orchestrate] built multimodal content:", {
      lastRoleWasUser: last.role === "user",
      provider: modelChoice?.aiProvider || process.env.AI_PROVIDER || "anthropic",
      model: modelChoice?.aiModel || null,
    });
  } else if (extraContext && conversationForModel.length) {
    const last = conversationForModel[conversationForModel.length - 1];
    if (last.role === "user") {
      conversationForModel = [
        ...conversationForModel.slice(0, -1),
        { ...last, content: `${last.content}\n\n${extraContext}` },
      ];
    }
  }
  const toolResults = [];
  // Accumulated across every model call in this turn (a multi-step
  // tool-calling turn can call the model several times) — exposed to
  // callers (the Public API's agent execution, Task 45) that need a
  // per-turn usage total. Not a second source of truth: these are the
  // exact same numbers recordAiTextUsage() below already writes into
  // usage_records for billing; this is just also handing them back to the
  // caller in the return value, which nothing previously did.
  const usageTotals = { promptTokens: 0, completionTokens: 0 };
  let narrationNudges = 0;
  let malformedNudges = 0;
  let leakNudges = 0;
  let staleAnswerNudges = 0;
  let creativeRevisionNudges = 0;
  let executionClaimNudges = 0;
  let postExecutionChangeNudges = 0;
  let currencyNudges = 0;
  let performanceClaimNudges = 0;
  let unavailableReasonNudges = 0;
  let creativeQuestionNudges = 0;
  // Stream C — one nudge each for the self-answered-creative gate, the
  // stored-recommendation fidelity gate, and the claimed-revision-without-
  // change gate (final branch, below). Same nudge-then-append shape as the
  // other final-reply guards in this function.
  let selfAnsweredCreativeNudges = 0;
  let fidelityNudges = 0;
  let claimedRevisionNudges = 0;
  // Set true the moment checkV2ExecutionApprovalGate blocks a real
  // execute_strategy attempt this turn (see round-29 fix in
  // checkExecutionClaimWithoutCallGate above) — distinguishes "the model
  // genuinely never tried" from "the model tried, got a clear pre-check
  // reason, and is now honestly relaying it."
  let executeGateBlockedThisTurn = false;
  // Round 35 follow-up (real risk, confirmed by trace, not hypothetical):
  // the destination-URL auto-revise pre-loop below can resolve the LAST
  // open question using a bare "yes" — the SAME raw userMessage that
  // messageIndicatesExecutionApprovalV2 (checkExecutionClaimWithoutCallGate
  // and checkV2ExecutionApprovalGate) independently reads as campaign
  // approval. Compounded, a "yes" meant only to confirm a URL could
  // silently launch a real campaign in the same turn — the user meant one
  // thing and got a live campaign. Set true ONLY when that pre-loop
  // actually auto-confirmed the URL via affirmation this turn; threaded
  // into both gates below so THIS SAME message can never also approve
  // execution — a separate, later "approve" is required once the model
  // re-presents the now-complete recommendation.
  let destinationUrlJustAutoConfirmedThisTurn = false;
  // Round 38 — same exact risk destinationUrlJustAutoConfirmedThisTurn
  // exists for, now also true for pendingCreative: messageAffirmsPendingCreative's
  // own trigger words ("yes", "correct", "confirmed", ...) overlap
  // directly with messageIndicatesExecutionApprovalV2's — unlike budget/
  // Pixel/creative-candidate's own trigger signals (a number, an id, a
  // list marker), which never look like approval language on their own.
  // Discovered by this round's own regression test failing with "chat
  // mock exhausted" — the exact same failure shape round 36's original
  // destination_url fix caught — confirming a bare "yes" confirming the
  // pending creative was ALSO being read as campaign approval in the same
  // turn before this flag existed.
  let pendingCreativeJustAutoConfirmedThisTurn = false;
  // Round 38 — set true by any deterministic auto-revise pre-loop below
  // that actually matches and saves something THIS turn (budget/Pixel/
  // creative-candidate/pendingCreative/destination_url). Read by the
  // primaryTextAnswer pre-loop (the last one in this section, deliberately)
  // to avoid capturing the WHOLE raw message as literal ad copy when part
  // of that same message was already claimed by something else — see its
  // own comment for why a compound message beyond that narrow check is a
  // documented, remaining gap rather than something this flag fully solves.
  let otherFieldAutoRevisedThisTurn = false;
  const MAX_MALFORMED_NUDGES = 1;
  const hasMetaExpertTools = availableTools.some((t) => t.name?.startsWith("meta_expert.") || t.name?.startsWith("meta_expert_v2."));
  const hasV2Tools = availableTools.some((t) => t.name?.startsWith("meta_expert_v2."));
  let createPlanAttempts = 0;
  let lastCreatePlanFingerprint = null;
  let lastCreatePlanWasRejected = false;
  const MAX_CREATE_PLAN_ATTEMPTS = 2;
  // Per-turn state for the V2 single-call gate (see V2_SINGLE_CALL_TOOLS
  // above) — keyed by tool name, reset every orchestrate() call same as
  // every other nudge counter in this function.
  const v2ToolCallCounts = new Map();
  const v2ToolNudgeCounts = new Map();
  const v2ToolLastOutcome = new Map();
  // Stream B — counts gate-blocked execute_strategy attempts THIS TURN (see
  // Change B). Reset every orchestrate() call like every other per-turn
  // counter in this function.
  let executeGateBlocksThisTurn = 0;
  const MAX_V2_EXECUTE_GATE_BLOCKS = 2; // 1st block: directive feedback; 2nd: hard-stop the turn
  // Round 54 — built ONCE per orchestrate() call (history is fixed for
  // the whole turn): every performance figure the ASSISTANT itself
  // already stated in an EARLIER turn of this conversation. See
  // checkPerformanceDataClaimWithoutCallGate's own header comment for why
  // this is what makes a follow-up restatement ("so the ROAS was 9.1?")
  // safe to allow without a fresh tool call this turn, while a genuinely
  // new number still isn't.
  const priorAssistantFigures = extractPerformanceFigures(
    (Array.isArray(history) ? history : [])
      .filter((m) => m?.role === "assistant" && typeof m.content === "string")
      .map((m) => m.content)
      .join("\n")
  );
  let performanceDataClaimNudges = 0;
  let periodMislabelNudges = 0;
  let comparisonMissingNudges = 0;
  let comparisonDeltaNudges = 0;
  let recommendationPriceNudges = 0;
  let dailyCheckinVerbatimNudges = 0;
  let seoPackVerbatimNudges = 0;
  let checkinActionBlockNudges = 0;
  let diagnosisClaimNudges = 0;
  let falseActionClaimNudges = 0;

  // Stream C (§1.1): ONE dispatcher for the whole turn, computed once from
  // the stored active strategy BEFORE any pre-loop runs. Every pre-loop below
  // fires only on its own claim from pendingAnswer — never by re-matching the
  // raw message independently. A typed execution approval ("approve") claims
  // nothing here, so the typed-approve interception below is unaffected.
  // Creative runs BEFORE budget (§1.4) so a compound reply ("3, budget
  // 600/day") saves the creative first; the budget pre-loop then fires on
  // pendingAnswer alone (it does not re-check budget_daily, since the
  // creative revise's own round-18 derivation may already have saved it —
  // in that case its revise requests an identical value and is rejected
  // as a no-change revision (Stream C §3.5), so only one tool result
  // appears — which is correct: the outcome, both answers saved, is
  // what matters, not a second redundant dispatch).
  const activeStrategyAtTurnStart = hasV2Tools && conversationId ? getActiveStrategyForConversation(userId, conversationId) : null;
  const pendingAnswer = resolvePendingQuestionAnswer({ activeStrategy: activeStrategyAtTurnStart, userMessage });
  // Stream C (§2.5): the creative state at the START of the turn, captured
  // before any pre-loop can resolve it — the self-answered gate in the final
  // branch compares against this.
  const creativeContentIdBeforeTurn = activeStrategyAtTurnStart?.resolvedAssets?.creative?.contentId
    || activeStrategyAtTurnStart?.resolvedAssets?.creative?.productId || null;
  let creativeResolvedByNamePreLoop = false;
  const openCreativeQuestionAtTurnStart = (activeStrategyAtTurnStart?.strategy?.unresolved_questions || [])
    .find((q) => (q.startsWith("Which ") && q.includes("should I use as the ad's creative?")) || q.startsWith("To confirm — you'd like to use")) || null;

  // Live bug (creative attach follow-up — same class as the Pixel fix and
  // the budget fix): a genuinely ambiguous
  // creative (2+ real candidates, resolvedAssets.creative null,
  // resolvedAssets.creativeCandidates populated — see creativeResolution.js/
  // strategyBuilder.js) was left depending on the model calling
  // revise_strategy for a plain-chat answer — exactly the mechanism that
  // failed repeatedly for Pixel. Same fix, same shape: BEFORE the model
  // gets a turn, match the user's CURRENT message against the REAL
  // candidate ids/list-position already shown, and call revise_strategy
  // directly if there's exactly one unambiguous match.
  // Stream C (§1.1): fires ONLY on the dispatcher's creative claim — the id
  // is passed in, never re-matched from the raw message a second time.
  if (hasV2Tools && conversationId && pendingAnswer.creativeId != null) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const creativeCandidates = activeStrategy?.resolvedAssets?.creativeCandidates;
    const pendingCreative = activeStrategy?.resolvedAssets?.pendingCreative;
    // Round 58: the list branch below needs creativeCandidates — but while
    // a pick is PENDING, creativeCandidates is deliberately null (see
    // strategyBuilder.js: the ONLY way to settle a pending pick is the
    // dedicated affirmation check, never a re-guess). The dispatcher's
    // claim (resolvePendingQuestionAnswer) already scopes to the single
    // pending candidate in that state, so a claim naming exactly that
    // candidate is a verified confirmation of it — route it through the
    // same revise call, but with requestedChanges {} and the claim threaded
    // as claimedCreativeId (never as a content_selector: a selector pick
    // would be re-verified against the FULL candidate list inside
    // resolveCreativeSelection and fail for any pending pick that came
    // from a list position other than 1). A claim naming any OTHER id
    // never reaches this branch.
    const pendingClaimMatches = Boolean(pendingCreative)
      && pendingAnswer.creativeId === pendingCreative.candidate.id;
    if (activeStrategy && activeStrategy.resolvedAssets?.creative == null
      && ((Array.isArray(creativeCandidates) && creativeCandidates.length) || pendingClaimMatches)) {
      const matchedCreativeId = pendingAnswer.creativeId;
      if (matchedCreativeId) {
        try {
          const accessToken = requireValidToken(userId, "meta_ads");
          const revised = await reviseStrategyV2({
            userId, conversationId, accessToken, strategyId: activeStrategy.id,
            requestedChanges: pendingClaimMatches ? {} : { content_selector: { confirmedId: matchedCreativeId } },
            userMessage,
            claimedBy: pendingAnswer.bareNumberClaimedBy,
            claimedCreativeId: pendingClaimMatches ? matchedCreativeId : undefined,
          });
          if (revised.ok) {
            otherFieldAutoRevisedThisTurn = true;
            trace.push(traceStep("tool", "Auto-saved the creative you just chose (meta_expert_v2.revise_strategy)", "done"));
            toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
            // Same append-in-place pattern as the budget/Pixel auto-revise
            // blocks above — including when ONE of those already fired for
            // THIS SAME message (a single reply answering two open
            // questions at once, e.g. "1) <product> ... budget 600/day"):
            // conversationForModel/lastIdx are re-read fresh here, after
            // whichever earlier block already appended its own note, so
            // both notes stack rather than one overwriting the other.
            const lastIdx = conversationForModel.length - 1;
            const last = conversationForModel[lastIdx];
            if (last?.role === "user" && typeof last.content === "string") {
              conversationForModel = [
                ...conversationForModel.slice(0, lastIdx),
                { ...last, content: `${last.content}\n\n[System note: this message's chosen creative (id ${matchedCreativeId}) has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} If this message also indicates approval, you may now call meta_expert_v2.execute_strategy.]` },
              ];
            }
          } else {
            v2Trace("auto-revise creative failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
          }
        } catch (err) {
          v2Trace("auto-revise creative failed (error)", { conversationId, error: err.message });
        }
      }
    }
  }

  // Round 59 — name-based creative answer (live bug, Nov 19 2026): the
  // user answered a PRODUCT_IMAGE creative question by NAMING the product
  // ("Maybelline Serum Matte Lipstick") instead of picking a number, id
  // or label. The dispatcher claim above is null for that shape —
  // matchCreativeCandidateId only matches candidates already shown, and
  // only by literal label substring — so the pre-loop above never fires,
  // and without this the model re-lists the same 50 candidates forever.
  // Resolve the name against the REAL catalogue (sample first, then the
  // targeted store search — same token rule everywhere) and save it
  // exactly like a dispatcher claim: content_selector + claimedCreativeId
  // (never model-settable; runBuildOrRevise merges the product into the
  // snapshot and resolveCreativeSelection accepts the claim as verified).
  // Fires only on an open creative-CANDIDATES list question for
  // PRODUCT_IMAGE — never while a single pick is pending confirmation
  // (that state has creativeCandidates null by design, so this can't
  // fire there). A message that names no real product resolves nothing
  // here — the model's own revise call then reaches runBuildOrRevise's
  // honest not-found branch instead of silently re-listing.
  if (hasV2Tools && conversationId && pendingAnswer.creativeId == null) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const resolvedAssets = activeStrategy?.resolvedAssets || {};
    const creativeCandidates = resolvedAssets.creativeCandidates;
    const creativeListQuestionOpen = Array.isArray(resolvedAssets.pendingQuestions)
      && resolvedAssets.pendingQuestions.some((q) => q.kind === "creative_candidates");
    if (activeStrategy && resolvedAssets.creative == null && !resolvedAssets.pendingCreative
      && Array.isArray(creativeCandidates) && creativeCandidates.length > 0
      && activeStrategy.strategy?.creative_strategy?.source === "PRODUCT_IMAGE"
      && creativeListQuestionOpen) {
      try {
        const { product: named } = await resolveNamedProductForCreativeAnswer(
          userId, userMessage, activeStrategy.snapshot?.business?.sampleProducts || []);
        if (named) {
          const accessToken = requireValidToken(userId, "meta_ads");
          const revised = await reviseStrategyV2({
            userId, conversationId, accessToken, strategyId: activeStrategy.id,
            requestedChanges: { content_selector: { confirmedId: String(named.id) } },
            userMessage,
            claimedCreativeId: String(named.id),
          });
          if (revised.ok) {
            otherFieldAutoRevisedThisTurn = true;
            creativeResolvedByNamePreLoop = true;
            trace.push(traceStep("tool", "Auto-saved the creative you just chose (meta_expert_v2.revise_strategy)", "done"));
            toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
            // Same append-in-place pattern as the pre-loop above — the
            // note stacks with any earlier pre-loop's note for this same
            // message instead of overwriting it.
            const lastIdx = conversationForModel.length - 1;
            const last = conversationForModel[lastIdx];
            if (last?.role === "user" && typeof last.content === "string") {
              conversationForModel = [
                ...conversationForModel.slice(0, lastIdx),
                { ...last, content: `${last.content}\n\n[System note: this message's chosen creative (id ${named.id}) has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} If this message also indicates approval, you may now call meta_expert_v2.execute_strategy.]` },
              ];
            }
          } else {
            v2Trace("auto-revise creative by name failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
          }
        }
      } catch (err) {
        v2Trace("auto-revise creative by name failed (error)", { conversationId, error: err.message });
      }
    }
  }

  // CONFIRMED LIVE BUG (round 30): a user supplied a daily budget in
  // plain chat three separate times ("Rs.500"), the strategy's own
  // recommendation TEXT displayed it, but execute_strategy kept failing
  // "no daily budget set" — the model was narrating the update in its
  // reply instead of ever calling meta_expert_v2.revise_strategy to
  // actually persist it. Nothing backend-enforced ever REQUIRED that
  // call, and worse, the two approval gates then bounced the user in an
  // unsatisfiable loop ("not approved" -> approve -> "no budget" -> give
  // budget -> "not approved" again), since a bare budget reply carries no
  // approval language of its own.
  //
  // Fixed at the root rather than nudged: BEFORE the model is even asked
  // for a decision this turn, if there's an active V2 strategy missing
  // budget_daily and the user's CURRENT message contains an extractable
  // amount (the exact same narrow pattern deriveBudgetFromUserMessageIfMissing
  // already uses at build/revise time — currency-prefixed, "/day"-suffixed,
  // or the entire message is just a bare number), revise_strategy is
  // called for REAL, directly, before the model ever produces a reply —
  // "written to the strategy via revise_strategy before any reply is
  // generated," not a nudge hoping the model does it. A failure here
  // (not connected, a genuine validation rejection, etc.) is logged and
  // never breaks the turn — the model still gets exactly the same gates
  // it would have without this, no worse than before.
  // Stream C (§1.1): fires ONLY on the dispatcher's budget claim — never by
  // re-matching the raw message. A bare "3" answering a creative question is
  // claimed for creative and never reaches here.
  if (hasV2Tools && conversationId && pendingAnswer.budgetDaily != null) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    if (activeStrategy) {
      const extracted = { budget_daily: pendingAnswer.budgetDaily, budget_basis: "USER_PROVIDED" };
      if (typeof extracted.budget_daily === "number") {
        try {
          const accessToken = requireValidToken(userId, "meta_ads");
          const revised = await reviseStrategyV2({
            userId, conversationId, accessToken, strategyId: activeStrategy.id,
            requestedChanges: { budget_daily: extracted.budget_daily, budget_basis: extracted.budget_basis },
            userMessage,
            claimedBy: pendingAnswer.bareNumberClaimedBy,
          });
          if (revised.ok) {
            otherFieldAutoRevisedThisTurn = true;
            trace.push(traceStep("tool", "Auto-saved the budget you just gave (meta_expert_v2.revise_strategy)", "done"));
            toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
            // Appended to the LAST user turn (never pushed as a separate
            // message) — the chat API requires strict user/assistant
            // alternation, and there's no assistant turn to pair a new
            // message with here (this runs BEFORE the model's first
            // decision this turn). Same append-in-place pattern
            // extraContext/extraImage already use above. Only when that
            // last turn is a plain string (skipped, never crashed, for the
            // rare case it's a multimodal content array instead) — the
            // budget is still genuinely saved either way; only this
            // inline transparency note is what's skipped.
            const lastIdx = conversationForModel.length - 1;
            const last = conversationForModel[lastIdx];
            if (last?.role === "user" && typeof last.content === "string") {
              conversationForModel = [
                ...conversationForModel.slice(0, lastIdx),
                { ...last, content: `${last.content}\n\n[System note: this message's daily budget amount (${extracted.budget_daily}) has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} If this message also indicates approval, you may now call meta_expert_v2.execute_strategy.]` },
              ];
            }
          } else {
            v2Trace("auto-revise budget failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
          }
        } catch (err) {
          v2Trace("auto-revise budget failed (error)", { conversationId, error: err.message });
        }
      }
    }
  }

  // CONFIRMED LIVE BUG (round 31, third recurrence of "a user-supplied
  // answer doesn't persist" — user's own diagnosis, confirmed correct):
  // this account has a genuinely ambiguous Pixel (2+ Pixels, no saved
  // default). The user supplied the exact Pixel id FOUR separate times in
  // one conversation; the trace showed revise_strategy was never even
  // called — the model just narrated and re-asked the same question. The
  // SAME class of bug budget had (round 30) — the model cannot be relied
  // on to reliably call revise_strategy for a plain-text answer to its
  // own question — extended here to Pixel, with the SAME fix: BEFORE the
  // model is even asked for a decision this turn, if there's an active V2
  // strategy with a genuinely ambiguous Pixel (resolvedAssets.pixelId
  // null, resolvedAssets.pixelCandidates populated — see assetResolution.
  // js) and the user's CURRENT message contains one of those REAL
  // candidate ids as a standalone number (never a guess, never a partial
  // match — extracted digit runs compared for an EXACT match against ids
  // Meta itself already confirmed exist on this ad account), revise_strategy
  // is called for real, directly.
  //
  // This is also where the deeper design fix lives: resolveStrategyAssets
  // (assetResolution.js) now writes a genuinely-disambiguated Pixel choice
  // back to the account-level Default Pixel (integrations.meta_ads.
  // defaults.pixelId — the SAME saved-default record the resolver already
  // reads at priority 2, previously read-only from this chat flow). Once
  // this auto-revise succeeds ONE time, every FUTURE build_strategy — in
  // this conversation or any other — resolves the Pixel automatically at
  // that existing priority-2 step, before ambiguity is even possible
  // again, and never needs this auto-revise (or the model's cooperation)
  // a second time for this ad account.
  if (hasV2Tools && conversationId) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const pixelCandidates = activeStrategy?.resolvedAssets?.pixelCandidates;
    if (activeStrategy && activeStrategy.resolvedAssets?.pixelId == null && Array.isArray(pixelCandidates) && pixelCandidates.length) {
      // CONFIRMED LIVE BUG (round 33, user's own diagnosis): this used
      // Array.find(), which returns the FIRST candidate whose id appears
      // among the message's digit runs — with no check for whether a
      // SECOND real candidate id also appears. A natural correction
      // ("not 1299666955022281, I mean 1241102478031429") names BOTH real
      // ids in one message; find() silently picked whichever candidate
      // happened to come first in pixelCandidates' order (Meta's own
      // listPixels() response order — arbitrary, unrelated to which one
      // the user meant) and saved it as the permanent account-level
      // default with total confidence. Same "2+ matches → don't guess"
      // discipline matchCreativeCandidateId already has (this file, and
      // its own header comment) — that guard was built AFTER this pixel
      // matcher and never retrofitted here until now.
      const digitRuns = typeof userMessage === "string" ? userMessage.match(/\d+/g) || [] : [];
      const digitMatches = pixelCandidates.filter((id) => digitRuns.includes(id));
      const matchedPixelId = digitMatches.length === 1 ? digitMatches[0] : null;
      if (matchedPixelId) {
        try {
          const accessToken = requireValidToken(userId, "meta_ads");
          const revised = await reviseStrategyV2({
            userId, conversationId, accessToken, strategyId: activeStrategy.id,
            requestedChanges: { pixel: { ref: matchedPixelId } },
            // Round 33 (Bug B): this is the ONE trusted caller the
            // explicitAssetChanges gate is meant to let through — a real
            // id verified against the user's own raw message, not the
            // model's unverified claim. Declaring it explicitly here
            // (rather than leaving assetResolution.js's gate bypassed for
            // every caller, including the model, whenever nothing was
            // previously resolved) restores the documented contract in
            // tools/meta/metaExpertV2.js: "a REAL id is only ever honored
            // as the user's explicit choice when its field name is also
            // listed in explicitAssetChanges."
            explicitAssetChanges: ["pixel"],
            userMessage,
          });
          if (revised.ok) {
            otherFieldAutoRevisedThisTurn = true;
            trace.push(traceStep("tool", "Auto-saved the Pixel you just chose (meta_expert_v2.revise_strategy)", "done"));
            toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
            const lastIdx = conversationForModel.length - 1;
            const last = conversationForModel[lastIdx];
            if (last?.role === "user" && typeof last.content === "string") {
              conversationForModel = [
                ...conversationForModel.slice(0, lastIdx),
                { ...last, content: `${last.content}\n\n[System note: this message's chosen Pixel id (${matchedPixelId}) has already been saved to the active strategy via revise_strategy, and saved as your account's Default Pixel for future strategies too — no need to call it again for this. Updated recommendation: ${revised.recommendationText} If this message also indicates approval, you may now call meta_expert_v2.execute_strategy.]` },
              ];
            }
          } else {
            v2Trace("auto-revise pixel failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
          }
        } catch (err) {
          v2Trace("auto-revise pixel failed (error)", { conversationId, error: err.message });
        }
      }
    }
  }

  // Round 38 fix (production deadlock, same shape as round 36's
  // destination_url deadlock): a live report showed the user replying
  // "yes" three separate times to a pendingCreative confirmation question
  // — the exact word messageAffirmsPendingCreative accepts — and it never
  // resolved. Root cause: unlike the ambiguous-candidate-list case
  // directly above (which HAS this deterministic pre-loop), pendingCreative
  // promotion only ever happened inside resolveCreativeSelection
  // (creativeResolution.js), itself only reachable when build_strategy/
  // revise_strategy is actually CALLED — there was no equivalent of this
  // pre-loop for it at all, so promotion was entirely dependent on the
  // model choosing to call revise_strategy for a bare "yes." Same fix
  // shape as every pre-loop in this section: BEFORE the model's turn, if
  // the active strategy has a genuinely pending (picked-but-unverified)
  // creative and the user's CURRENT message affirms it
  // (messageAffirmsPendingCreative — whole-message-only, same discipline
  // as its siblings), call revise_strategy directly.
  //
  // requestedChanges is deliberately {} — resolveCreativeSelection's own
  // promotion path (creativeResolution.js) only requires
  // contentSelectorProvidedThisCall to be false (true here, since {} has
  // no content_selector key) and a matching priorPendingCreative; it
  // doesn't need any field to actually change. checkRevisionSubstantive
  // (policy.js) is safe with an empty object too — it only flags fields
  // requestedChanges explicitly names, so {} can never trip it.
  //
  // Design principle (see the fuller version of this comment at
  // checkV2ExecutionApprovalGate's unresolved_questions check below, the
  // actual gate this exists to keep satisfiable): any field that can
  // block execute_strategy MUST have a deterministic resolution path — a
  // gate with no deterministic way to satisfy it is a trap, and we have
  // now shipped that trap twice (destination_url, round 36; this one).
  if (hasV2Tools && conversationId) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const pendingCreative = activeStrategy?.resolvedAssets?.pendingCreative;
    // Stream C (§2.3): a bare "yes" promotes the pending pick ONLY when the
    // pending-creative confirmation question is genuinely open (and the same
    // "yes" is not equally an answer to a destination-URL question — the
    // dispatcher's ambiguousAffirmation rule). An embedded, subject-naming
    // phrase ("use that post") still promotes anywhere in the message.
    if (activeStrategy && pendingCreative && messageAffirmsPendingCreative(userMessage, { pendingCreativeQuestion: pendingCreativeAffirmationAllowed(activeStrategy, pendingAnswer, userMessage) })) {
      try {
        const accessToken = requireValidToken(userId, "meta_ads");
        const revised = await reviseStrategyV2({
          userId, conversationId, accessToken, strategyId: activeStrategy.id,
          requestedChanges: {}, userMessage,
        });
        if (revised.ok) {
          otherFieldAutoRevisedThisTurn = true;
          pendingCreativeJustAutoConfirmedThisTurn = true;
          trace.push(traceStep("tool", "Auto-confirmed the creative you just approved (meta_expert_v2.revise_strategy)", "done"));
          toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
          const lastIdx = conversationForModel.length - 1;
          const last = conversationForModel[lastIdx];
          if (last?.role === "user" && typeof last.content === "string") {
            // Deliberately does NOT say "you may now call execute_strategy"
            // — this message's affirmation was spent confirming the
            // creative, never doubles as campaign approval (see
            // pendingCreativeJustAutoConfirmedThisTurn below, which
            // backend-enforces this regardless of what the model does
            // with this note — same discipline as the destination_url
            // pre-loop's own note above).
            conversationForModel = [
              ...conversationForModel.slice(0, lastIdx),
              { ...last, content: `${last.content}\n\n[System note: this message's confirmation of the pending creative has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} This message confirmed the CREATIVE ONLY — it is NOT approval to execute the campaign. Present the now-complete recommendation and wait for the user's separate, explicit approval before calling meta_expert_v2.execute_strategy.]` },
            ];
          }
        } else {
          v2Trace("auto-revise pendingCreative failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
        }
      } catch (err) {
        v2Trace("auto-revise pendingCreative failed (error)", { conversationId, error: err.message });
      }
    }
  }

  // Round 51 fix (live production report): a user asked "can you list the
  // facebook recent post to select ad creatives" while a pendingCreative
  // confirmation was open (the single-post confirmation ABOVE this block
  // promotes/handles). That message is not an affirmation
  // (messageAffirmsPendingCreative), so the block above never fires — and
  // nothing else existed to re-open the real candidate list. The model
  // called get_business_snapshot and revise_strategy but never resent a
  // fresh content_selector, so resolveCreativeSelection's priorPendingCreative
  // branch (creativeResolution.js) just handed the SAME single candidate
  // back, and the same confirmation question was re-asked verbatim. Same
  // fix shape as every pre-loop in this section: BEFORE the model's turn,
  // if the active strategy has a pendingCreative and the user's CURRENT
  // message asks to see the options (messageRequestsCreativeOptionsList —
  // whole-message generic phrases, or an embedded, unambiguous phrase
  // naming post/creative/candidate/image — see that function's own
  // comment), call revise_strategy with content_selector explicitly
  // cleared to {} (an empty object, not omitted and NOT null —
  // validateStrategyStructure, strategySchema.js, hard-requires
  // content_selector to be a real object for an explicit_action strategy
  // regardless of action_type, so null would fail BOOST_FACEBOOK_POST/
  // BOOST_INSTAGRAM_POST's structural validation outright; {} satisfies
  // that check while still carrying no confirmedId/position, read
  // identically to null by resolveCreativeSelection's own `|| {}` fallback)
  // so mergeForRevision never carries the stale guessed selector forward
  // and resolveCreativeSelection re-derives against the real candidate
  // list — landing in its genuine-ambiguity branch (2+ real candidates, no
  // selector) rather than the pendingCreative branch, exactly the question
  // the user actually asked for.
  //
  // !messageAffirmsPendingCreative(userMessage) guards against the (already
  // impossible, by this file's own pattern design — see messageRequestsCreativeOptionsList's
  // header comment confirming no overlap) case of a message matching both;
  // kept explicit rather than relying on pattern disjointness alone, same
  // layering discipline destination_url/pendingCreative's own pre-loops use
  // elsewhere in this section.
  if (hasV2Tools && conversationId) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const pendingCreative = activeStrategy?.resolvedAssets?.pendingCreative;
    // Stream C (§2.3): the affirmation guard uses the same flag as the
    // pendingCreative pre-loop above, so a bare "yes" that genuinely affirms
    // the pending pick never also reopens the list.
    if (activeStrategy && pendingCreative && !messageAffirmsPendingCreative(userMessage, { pendingCreativeQuestion: pendingCreativeAffirmationAllowed(activeStrategy, pendingAnswer, userMessage) }) && messageRequestsCreativeOptionsList(userMessage)) {
      try {
        const accessToken = requireValidToken(userId, "meta_ads");
        const revised = await reviseStrategyV2({
          userId, conversationId, accessToken, strategyId: activeStrategy.id,
          requestedChanges: { content_selector: {} }, userMessage,
        });
        if (revised.ok) {
          otherFieldAutoRevisedThisTurn = true;
          trace.push(traceStep("tool", "Auto-reopened the creative candidate list you asked to see (meta_expert_v2.revise_strategy)", "done"));
          toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
          const lastIdx = conversationForModel.length - 1;
          const last = conversationForModel[lastIdx];
          if (last?.role === "user" && typeof last.content === "string") {
            conversationForModel = [
              ...conversationForModel.slice(0, lastIdx),
              { ...last, content: `${last.content}\n\n[System note: this message asked to see the creative options — the full real candidate list has already been re-opened via revise_strategy, replacing the single pending pick. Updated recommendation: ${revised.recommendationText} Present this full candidate list to the user now — do NOT re-present only the previously pending single post.]` },
            ];
          }
        } else {
          v2Trace("auto-revise creative options list reopen failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
        }
      } catch (err) {
        v2Trace("auto-revise creative options list reopen failed (error)", { conversationId, error: err.message });
      }
    }
  }

  // Live bug (round 35 — Meta error 100/3858720): an existing-post sales
  // campaign needs a real destination URL for the ad's call-to-action,
  // and nothing ever asked for one. Same fix shape as the budget/Pixel/
  // creative auto-revise blocks above — the model cannot be relied on to
  // reliably call revise_strategy for a plain-text answer to its own
  // question.
  //
  // Round 36 fix (production deadlock): the original version only handled
  // a bare whole-message affirmation ("yes") — a real user answering
  // several open questions in one message ("2, ye use the same url,
  // budget 600") never matched, so the field could never close. Now tries
  // two signals, same layering as matchCreativeCandidateId: an explicit
  // http(s) URL typed anywhere in the message (extractUrlFromMessage —
  // never invented, lifted verbatim from the user's own text, works even
  // with no store connected), then falls back to the suggested store URL
  // when the message affirms reusing it (messageAffirmsSuggestedUrl, now
  // itself broadened to recognize an unambiguous "use/same url/link"
  // phrase anywhere in the message, not just as the entire reply).
  // Whatever gets proposed here still passes through strategyBuilder.js's
  // verifyDestinationUrl (policy.js), which independently re-checks it
  // against this SAME raw message before it's ever trusted — this block
  // can never ship a value on its own say-so.
  if (hasV2Tools && conversationId) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const openQuestion = activeStrategy?.strategy?.unresolved_questions?.find((q) => q.startsWith("This campaign needs a destination website URL"));
    const suggestedUrl = activeStrategy?.snapshot?.business?.storeUrl;
    const typedUrl = extractUrlFromMessage(userMessage);
    // Stream C (§2.3): a bare "yes" with a pending-creative question ALSO open
    // claims neither — only a typed URL (unambiguous) may close the URL
    // question on such a turn. (ambiguousAffirmation is only ever true for a
    // bare affirmation, so an embedded, subject-naming phrase like "use the
    // same url" still claims the URL.)
    const candidateUrl = typedUrl || (suggestedUrl && !pendingAnswer.ambiguousAffirmation && messageAffirmsSuggestedUrl(userMessage) ? suggestedUrl : null);
    if (activeStrategy && openQuestion && candidateUrl) {
      try {
        const accessToken = requireValidToken(userId, "meta_ads");
        const revised = await reviseStrategyV2({
          userId, conversationId, accessToken, strategyId: activeStrategy.id,
          requestedChanges: { destination_url: candidateUrl },
          userMessage,
        });
        if (revised.ok) {
          destinationUrlJustAutoConfirmedThisTurn = true;
          otherFieldAutoRevisedThisTurn = true;
          trace.push(traceStep("tool", "Auto-saved the destination URL you just confirmed (meta_expert_v2.revise_strategy)", "done"));
          toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
          const lastIdx = conversationForModel.length - 1;
          const last = conversationForModel[lastIdx];
          if (last?.role === "user" && typeof last.content === "string") {
            // Deliberately does NOT say "you may now call execute_strategy"
            // — this message's affirmation was spent confirming the URL,
            // never doubles as campaign approval (see
            // destinationUrlJustAutoConfirmedThisTurn below, which backend-
            // enforces this regardless of what the model does with this
            // note).
            conversationForModel = [
              ...conversationForModel.slice(0, lastIdx),
              { ...last, content: `${last.content}\n\n[System note: this message's confirmed destination URL (${candidateUrl}) has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} This message confirmed the URL ONLY — it is NOT approval to execute the campaign. Present the now-complete recommendation and wait for the user's separate, explicit approval before calling meta_expert_v2.execute_strategy.]` },
            ];
          }
        } else {
          v2Trace("auto-revise destination_url failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
        }
      } catch (err) {
        v2Trace("auto-revise destination_url failed (error)", { conversationId, error: err.message });
      }
    }
  }

  // Round 38 fix (same class as pendingCreative above — a PRODUCT_IMAGE
  // ad with no real product description needs the user's own ad copy,
  // and nothing deterministically relayed it; entirely model-dependent
  // until now). Deliberately placed LAST in this pre-loop section (after
  // budget/Pixel/creative/pendingCreative/destination_url have already
  // had a chance to run and update otherFieldAutoRevisedThisTurn) — this
  // is the one pre-loop with no narrow signal to match against: the
  // question is genuinely open-ended free text, so the answer IS
  // whatever the user typed, verbatim (see the tool description in
  // tools/meta/metaExpertV2.js: "transcribe EXACTLY what the user typed
  // ... never write or improve it yourself"). That means it can't
  // independently recognize which PART of a message is meant for it the
  // way a digit or URL can.
  //
  // Scoped narrowly to keep that safe: only fires when the primaryText
  // question is the strategy's ONLY currently open question (re-read
  // fresh here, after every earlier pre-loop this turn already ran —
  // so "600/day, ad text: Get glowing skin today!" still resolves BOTH
  // correctly: the budget pre-loop above claims "600" and sets
  // otherFieldAutoRevisedThisTurn, budget's own question closes, and by
  // the time this block re-reads the active strategy, budget's question
  // is already gone from unresolved_questions), and only when
  // otherFieldAutoRevisedThisTurn is still false (nothing else claimed
  // part of THIS message) — a genuinely compound message that mixes free
  // text with another field's answer in the SAME turn still can't be
  // safely split (there's no reliable, non-fuzzy way to know where the ad
  // copy starts and the other answer ends), so it correctly falls back to
  // model-dependent for that one case. KNOWN REMAINING GAP, left
  // deliberately rather than silently: primaryText open ALONGSIDE another
  // question that this exact message ALSO tries to answer in one breath
  // will still depend on the model calling revise_strategy correctly. A
  // real fix would need an explicit convention (e.g. requiring the ad
  // copy to be quoted, or asking this question in strict isolation from
  // every other open question) — not built here; flagged for whoever
  // hits it in production next, per the design principle below.
  //
  // Approval language and the pendingCreative bare-affirmation words are
  // excluded — "approve" or "yes" alone is never genuine ad copy, and
  // treating it as such would ship nonsense text to a real ad.
  if (hasV2Tools && conversationId) {
    const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
    const questions = activeStrategy?.strategy?.unresolved_questions;
    const needsPrimaryTextOnly = Array.isArray(questions) && questions.length === 1
      && questions[0].startsWith('What ad text would you like for the "');
    const trimmedMessage = typeof userMessage === "string" ? userMessage.trim() : "";
    // Stream C (§1.1): a bare number the dispatcher already claimed for
    // another question is never ad copy. The affirmation exclusion uses the
    // bare-word shape directly (messageAffirmsPendingCreative now needs its
    // pendingCreativeQuestion flag, which cannot be true here — the
    // primaryText question is the ONLY open one).
    if (
      activeStrategy && needsPrimaryTextOnly && !otherFieldAutoRevisedThisTurn && trimmedMessage
      && !messageIndicatesExecutionApprovalV2(userMessage) && !messageIsBareCreativeAffirmation(userMessage)
      && pendingAnswer.bareNumberClaimedBy == null
    ) {
      try {
        const accessToken = requireValidToken(userId, "meta_ads");
        const revised = await reviseStrategyV2({
          userId, conversationId, accessToken, strategyId: activeStrategy.id,
          requestedChanges: { content_selector: { primaryTextAnswer: trimmedMessage } },
          userMessage,
        });
        if (revised.ok) {
          otherFieldAutoRevisedThisTurn = true;
          trace.push(traceStep("tool", "Auto-saved the ad text you just gave (meta_expert_v2.revise_strategy)", "done"));
          toolResults.push({ toolName: "meta_expert_v2.revise_strategy", result: { valid: true, strategyId: revised.strategyId, recommendationText: revised.recommendationText } });
          const lastIdx = conversationForModel.length - 1;
          const last = conversationForModel[lastIdx];
          if (last?.role === "user" && typeof last.content === "string") {
            conversationForModel = [
              ...conversationForModel.slice(0, lastIdx),
              { ...last, content: `${last.content}\n\n[System note: this message's ad text has already been saved to the active strategy via revise_strategy — no need to call it again for this. Updated recommendation: ${revised.recommendationText} If this message also indicates approval, you may now call meta_expert_v2.execute_strategy.]` },
            ];
          }
        } else {
          v2Trace("auto-revise primaryTextAnswer failed (rejected)", { conversationId, issue: revised.unresolved?.issue });
        }
      } catch (err) {
        v2Trace("auto-revise primaryTextAnswer failed (error)", { conversationId, error: err.message });
      }
    }
  }

  // Stream B (P0, typed "approve"): if the user typed approval in chat while
  // a confirmation card for meta_expert_v2.execute_strategy is still pending
  // for THIS conversation, resume THAT execution directly — never let the
  // model re-call execute_strategy and mint a second confirmation row while
  // the first stays pending until expiry (the live loop: "approve" ->
  // new card -> "approve" -> new card …). Runs AFTER the deterministic
  // auto-revise pre-loops above, so destinationUrlJustAutoConfirmedThisTurn /
  // pendingCreativeJustAutoConfirmedThisTurn are already known: if this same
  // message was just consumed confirming a URL or a pending creative, it is
  // NOT execution approval and this block is skipped entirely — the normal
  // flow re-presents the updated recommendation and waits for a separate
  // approval (same rule as checkV2ExecutionApprovalGate). A typed DECLINE
  // ("no", "don't", "cancel", "reject") resolves the pending confirmation
  // as rejected instead, so a stale card can never be approved later by
  // accident. If the confirmation's strategy is no longer the active one
  // (superseded by a revise, or already executed), the confirmation is
  // expired here and the turn falls through to the normal flow, which
  // re-presents the current recommendation — resuming a stale card would
  // execute (or fail on) a strategy the user is no longer looking at.
  if (hasV2Tools && conversationId && !destinationUrlJustAutoConfirmedThisTurn && !pendingCreativeJustAutoConfirmedThisTurn) {
    const pendingConfirmation = findPendingV2ExecuteConfirmation({ userId, conversationId });
    if (pendingConfirmation && typeof userMessage === "string") {
      const typedApproval = messageIndicatesExecutionApprovalV2(userMessage);
      const typedDecline = /^\s*(no|nope|don't|do not|cancel|reject|stop|not yet)\b/i.test(userMessage);
      if (typedApproval || typedDecline) {
        // Staleness: the card was created for a specific strategy. Resolve
        // it from the execution's parameters (strategyId, when the model
        // passed one) or fall back to "the active strategy at card time"
        // approximated by createdAt: if a NEWER strategy row exists for
        // this conversation than the card, the card is stale.
        let confirmationStrategy = null;
        try {
          const params = JSON.parse(pendingConfirmation.execParameters || "{}");
          if (params.strategyId) confirmationStrategy = getStoredStrategy(userId, params.strategyId);
        } catch { /* malformed parameters — treat as unresolvable, stale */ }
        const activeStrategy = getActiveStrategyForConversation(userId, conversationId);
        const newerStrategyExists = activeStrategy && new Date(activeStrategy.createdAt) > new Date(pendingConfirmation.createdAt);
        const strategyIsStale =
          (confirmationStrategy && !["proposed", "approved"].includes(confirmationStrategy.status)) ||
          (!confirmationStrategy && newerStrategyExists);
        if (strategyIsStale) {
          db.prepare("UPDATE confirmation_requests SET status = 'expired', resolvedAt = ? WHERE id = ?")
            .run(new Date().toISOString(), pendingConfirmation.id);
          resolveApprovalNotifications(pendingConfirmation.id);
          trace.push(traceStep("completed", "Pending approval was for a strategy that has since changed — expired, re-presenting the current recommendation.", "done"));
          // Fall through to the normal model loop below: it will present
          // the current recommendation and wait for a fresh approval.
        } else {
          let outcome;
          try {
            outcome = await resumeAfterConfirmation({ executionId: pendingConfirmation.executionId, approved: typedApproval });
          } catch (resumeErr) {
            // Card expired between lookup and resume, or the execution was
            // already resolved: fall through to the normal model loop
            // below, which re-presents the current recommendation and
            // waits for a fresh approval — never a 500-style reply.
            trace.push(traceStep("completed", `Pending approval could not be resumed (${resumeErr.message}) — re-presenting the current recommendation.`, "done"));
            outcome = null;
          }
          if (outcome) {
            trace.push(traceStep("completed", typedApproval ? "Typed approval resumed the pending execution." : "Typed decline rejected the pending execution.", "done"));
            if (planId) setPlanStatus(planId, typedApproval && outcome.status === "completed" ? "completed" : "failed");
            if (!typedApproval) {
              return {
                reply: "Understood — I won't create that campaign. The recommendation is still saved if you change your mind; just say so and I'll set it up again for your approval.",
                trace, toolResults, usage: usageTotals,
              };
            }
            if (outcome.status === "completed" && outcome.result) {
              const r = outcome.result;
              return {
                reply: `Done — your campaign is created and paused (Campaign ID: ${r.campaignId}, Ad Set ID: ${r.adSetId}). Nothing will spend until you resume it in Meta Ads Manager.${r.adId ? "" : " No ad was attached yet — see the note I gave with the recommendation."}`,
                trace,
                toolResults: [...toolResults, { toolName: "meta_expert_v2.execute_strategy", result: outcome.result }],
                usage: usageTotals,
              };
            }
            // Resume failed (e.g. the strategy was revised mid-flight, or
            // Meta rejected it). Never claim success; surface the real error
            // and fall back to asking — the model loop below would only
            // re-derive the same failure.
            return {
              reply: `I tried to create the campaign from your approval, but it didn't go through — ${outcome.error || "unknown error"}. Nothing was created. Tell me how you'd like to proceed and I'll sort it out.`,
              trace, toolResults, usage: usageTotals,
            };
          }
        }
      }
    }
  }

  // Stream C (§3.4c): the strategy fingerprint as the turn starts — BEFORE
  // the deterministic pre-loops above. A pre-loop save IS a change this
  // turn: the gate's job is to catch a reply claiming a revision when
  // NOTHING changed all turn (a phantom change the user would believe).
  // Capturing the fingerprint after the pre-loops made the gate fire —
  // hard-stopping with "I wasn't able to actually apply that" — whenever
  // a pre-loop had already applied the very change the model was
  // truthfully reporting (full live loop: user says "500/day", the
  // budget pre-loop saves it, the model says "I've set the budget" and
  // the gate falsely claims it wasn't applied). The final branch
  // compares the post-turn fingerprint against this turn-start one.
  const strategyFingerprintBeforeTurn = activeStrategyAtTurnStart?.strategy
    ? fingerprintStrategyV2(activeStrategyAtTurnStart.strategy)
    : null;

  while (stepsRun < MAX_STEPS) {
    const provider = modelChoice?.aiProvider || process.env.AI_PROVIDER || "anthropic";
    const completion = await chatComplete({
      messages: conversationForModel, systemPrompt,
      provider: modelChoice?.aiProvider || undefined,
      model: modelChoice?.aiModel || undefined,
    });
    // Every real chatComplete() call in this loop is billable — recorded
    // every iteration, not just once per user message, since a multi-step
    // tool-calling turn can call the model several times.
    usageTotals.promptTokens += completion.usage?.promptTokens || 0;
    usageTotals.completionTokens += completion.usage?.completionTokens || 0;
    if (orgId) {
      recordAiTextUsage(orgId, {
        provider, agentId: agentId || null, userId,
        promptTokens: completion.usage?.promptTokens || 0,
        completionTokens: completion.usage?.completionTokens || 0,
      });
    }
    // Every provider adapter returns { text, usage } — standardized so this
    // loop (and salvageMalformedToolCall below, which regexes the original
    // text) never has to special-case a given provider's return shape.
    const raw = completion.text;
    const decision = safeParseDecision(raw);

    if (decision.type === "final") {
      if (decision._malformedEnvelope && malformedNudges < MAX_MALFORMED_NUDGES) {
        malformedNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: raw },
          {
            role: "user",
            content: `That wasn't valid — it looks like you tried to call a tool but used a placeholder instead of a real value (e.g. a bare word like YOUR_AD_ACCOUNT_ID or YOUR_DAILY_BUDGET where a real id or number belongs). Never use placeholder tokens. If you don't have a real value yet, call the tool that resolves it first (e.g. meta.list_ad_accounts for an ad account id, meta.list_pages for a page id) — don't guess or invent one. If a value can only come from the user, ask them for it directly with type "final" instead of attempting the tool call.`,
          },
        ];
        continue;
      }
      const leaked = typeof decision.message === "string" && INTERNAL_LEAK_PATTERNS.test(decision.message);
      if (leaked && leakNudges < MAX_LEAK_NUDGES) {
        leakNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          {
            role: "user",
            content: `Your reply included internal data that must NEVER be shown to a user — a bracketed "[Underlying tool data...]" note, a raw internal id, or tool-call-shaped text. Rewrite your answer as a plain-language recommendation only: no ids, no mention of tools, schemas, or internal state — just what you're recommending and why.`,
          },
        ];
        continue;
      }
      if (leaked) {
        // Leaked again even after one retry — never show it. Fail safe with
        // a generic message rather than risk showing internal data twice.
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", null, "done"));
        if (planId) setPlanStatus(planId, "completed");
        return { reply: "I've put together a recommendation, but I'm having trouble phrasing it cleanly — could you ask me to summarize it again?", trace, toolResults, usage: usageTotals };
      }
      // Round 69 — hoisted above the narration check below: whether a
      // daily check-in ran this turn decides whether the narration
      // nudge may fire at all (see the comment on
      // NARRATION_WITHOUT_ACTION). The verbatim gate further down
      // reads the SAME result — one computation serves both. The tool
      // returns { reportText, generatedOn, scopeLabel } (round 67), so
      // reportText is what the gate compares against.
      const latestCheckinResult = toolResults
        .filter((r) => r.toolName === "meta_expert_v2.get_daily_checkin" && r.result)
        .map((r) => r.result)
        .pop() || null;
      const soundsLikeUnfulfilledAction =
        availableTools.length > 0 &&
        typeof decision.message === "string" &&
        !latestCheckinResult &&
        NARRATION_WITHOUT_ACTION.test(decision.message);
      if (soundsLikeUnfulfilledAction && narrationNudges < MAX_NARRATION_NUDGES) {
        narrationNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          {
            role: "user",
            content: `You said you'd do that, but didn't actually call a tool — nothing happened. If you have what you need, call the right tool now with type "tool_call" (or "plan" for multiple steps) instead of describing the next step. If something's genuinely missing that only the user can provide, ask for that specific thing with type "final" instead.`,
          },
        ];
        continue;
      }
      // Round 17 (live testing) — see EXECUTION_CLAIM_WITHOUT_CALL_PATTERN
      // above. Checked with NO stepsRun restriction (unlike the stale-
      // factual-answer gate below): the model could have called SOME
      // unrelated tool earlier this turn and still be about to claim an
      // execute/revise happened when it didn't.
      const executionClaimGateMessage = hasV2Tools
        ? checkExecutionClaimWithoutCallGate({
            decision, userMessage, hasV2Tools,
            hasActiveV2Strategy: Boolean(getActiveStrategyForConversation(userId, conversationId)),
            executeCalledThisTurn: (v2ToolCallCounts.get("meta_expert_v2.execute_strategy") || 0) > 0,
            reviseCalledThisTurn: (v2ToolCallCounts.get("meta_expert_v2.revise_strategy") || 0) > 0,
            executeGateBlockedThisTurn, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn,
          })
        : null;
      if (executionClaimGateMessage && executionClaimNudges < MAX_EXECUTION_CLAIM_NUDGES) {
        executionClaimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: executionClaimGateMessage },
        ];
        continue;
      }
      if (executionClaimGateMessage) {
        // Nudge already used and it STILL claimed an unexecuted action —
        // never let this reach the customer. Fail safe with an honest,
        // actionable message instead of a fabricated "done."
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Claimed an action that was never actually taken — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I wasn't able to actually apply that — could you say \"approve\" (or repeat whatever you'd like changed) one more time, and I'll update and execute the strategy for real this time?",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 54 fix (CRITICAL live production bug) — see
      // checkPerformanceDataClaimWithoutCallGate's own header comment.
      // The load-bearing fix this round: a "final" reply stating
      // performance figures or a period comparison with no backing tool
      // call this turn must never reach the customer, full stop.
      const calledToolNames = new Set(toolResults.map((r) => r.toolName));
      // Hoisted so both checkPeriodMislabelGate below AND the currency
      // gate further down (messageHasWrongDollarSign) can read the SAME
      // real result this turn — the currency gate's own real-currency
      // resolution (round 54 follow-up) needs this too.
      const latestBreakdownResult = toolResults
        .filter((r) => r.toolName === "meta_expert_v2.get_performance_breakdown" && r.result)
        .map((r) => r.result)
        .pop() || null;
      // Round 60 — the price gate below reads the SAME turn's snapshot,
      // hoisted here alongside the breakdown result for the same reason.
      const latestSnapshotResult = toolResults
        .filter((r) => r.toolName === "meta_expert_v2.get_business_snapshot" && r.result)
        .map((r) => r.result)
        .pop() || null;
      // Round 68 — the verbatim gate below reads the check-in report
      // hoisted above the narration check (round 69 moved it there so
      // the narration nudge can see it too). A verbatim copy of the
      // check-in report states figures and names ad sets, so without
      // this gate first the performance gate trips on it and nudges the
      // model to call get_performance_breakdown and write its own
      // summary — the exact live failure of Nov 21 2026.
      const dailyCheckinVerbatimGateMessage = checkDailyCheckinVerbatimGate({
        decision, hasV2Tools, latestCheckinResult,
      });
      if (dailyCheckinVerbatimGateMessage && dailyCheckinVerbatimNudges < MAX_DAILY_CHECKIN_VERBATIM_NUDGES) {
        dailyCheckinVerbatimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: dailyCheckinVerbatimGateMessage },
        ];
        continue;
      }
      if (dailyCheckinVerbatimGateMessage) {
        // Nudge already used and the reply is STILL not the report —
        // never let a paraphrased check-in reach the user. The verified
        // report is already in hand, so the turn is answered with it
        // directly instead of another fetch.
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Blocked a paraphrased daily check-in — delivered the tool's report instead.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return { reply: latestCheckinResult.reportText, trace, toolResults, usage: usageTotals };
      }
      const latestSeoPackResult = toolResults
        .filter((r) => ["seo_specialist.audit_store", "seo_specialist.audit_product"].includes(r.toolName) && r.result?.packText)
        .map((r) => r.result)
        .pop() || null;
      const latestSeoPackText = latestSeoPackResult?.packText || null;
      const seoPackVerbatimGateMessage = checkSeoPackQualityGate({
        decision, userMessage, latestSeoPackText, latestSeoPackFacts: latestSeoPackResult?.packFacts || null,
      });
      if (seoPackVerbatimGateMessage && seoPackVerbatimNudges < MAX_SEO_PACK_VERBATIM_NUDGES) {
        seoPackVerbatimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: seoPackVerbatimGateMessage },
        ];
        continue;
      }
      if (seoPackVerbatimGateMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Blocked a rewritten SEO pack — delivered the tool's pack instead.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return { reply: latestSeoPackText, trace, toolResults, usage: usageTotals }; // internal validation detail stays in trace, never customer-facing
      }
      const performanceDataClaimGateMessage = checkPerformanceDataClaimWithoutCallGate({
        decision, hasV2Tools, calledToolNames, priorAssistantFigures,
      });
      if (performanceDataClaimGateMessage && performanceDataClaimNudges < MAX_PERFORMANCE_DATA_CLAIM_NUDGES) {
        performanceDataClaimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: performanceDataClaimGateMessage },
        ];
        continue;
      }
      if (performanceDataClaimGateMessage) {
        // Nudge already used and it STILL stated unbacked figures —
        // never let this reach the customer, no matter what. Unlike the
        // action-claim gate above, this doesn't just ask the user to
        // repeat themselves: it makes ONE real, safe fetch itself
        // (composeHonestPerformanceFallback) and replies with whatever
        // that ACTUALLY returns — real campaign names to choose from, or
        // a plain admission it couldn't confirm anything right now.
        // Never a bare dead end, and never a number that wasn't just
        // fetched for real.
        trace[trace.length - 1].state = "done";
        const honestReply = await composeHonestPerformanceFallback(userId, userMessage);
        trace.push(traceStep("completed", "Blocked a performance claim with no backing tool call this turn — replaced with a real fetch.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return { reply: honestReply, trace, toolResults, usage: usageTotals };
      }
      // Round 54 follow-up #3 (live production bug) — see
      // checkComparisonRequestedButMissingGate's own header comment. No
      // deterministic rewrite is possible here (there's no real
      // comparison data to rewrite INTO) — the nudge is spent, so this
      // fails honest rather than let a single-period total silently
      // stand in for the comparison that was actually asked for.
      const comparisonMissingGateMessage = checkComparisonRequestedButMissingGate({
        decision, hasV2Tools, userMessage, latestBreakdownResult,
      });
      if (comparisonMissingGateMessage && comparisonMissingNudges < MAX_COMPARISON_MISSING_NUDGES) {
        comparisonMissingNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: comparisonMissingGateMessage },
        ];
        continue;
      }
      if (comparisonMissingGateMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "A comparison was requested but never actually performed — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I wasn't able to put together an actual period-over-period comparison for that — could you repeat the request (naming the specific campaign, if you haven't) and I'll pull the real current-vs-prior numbers this time?",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 57 — see checkComparisonDeltaMismatchGate's own header
      // comment. Same nudge-then-honest-fallback shape as the
      // comparison-missing gate above, with one difference: the numbers
      // ARE real and already fetched, so on the second offense the reply
      // is built deterministically from the tool result's own deltas
      // instead of letting a copied figure reach the customer.
      const comparisonDeltaMessage = checkComparisonDeltaMismatchGate({
        decision, hasV2Tools, latestBreakdownResult,
      });
      if (comparisonDeltaMessage && comparisonDeltaNudges < MAX_COMPARISON_DELTA_NUDGES) {
        comparisonDeltaNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: comparisonDeltaMessage },
        ];
        continue;
      }
      if (comparisonDeltaMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "A period-comparison reply stated deltas that did not match the real comparison — overridden with the verified figures.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: formatVerifiedComparisonReply(latestBreakdownResult) || "I wasn't able to verify the comparison figures in my reply — could you repeat the request and I'll pull the real current-vs-prior numbers again?",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 60 — see checkRecommendationPriceMismatchGate's own header
      // comment. Same nudge-then-honest-fallback shape as the delta gate
      // above, with one difference: the reply is otherwise fine, so on
      // the second offense the wrong numbers are rewritten in place from
      // the tool result's own prices instead of replacing the whole reply.
      const recommendationPriceMessage = checkRecommendationPriceMismatchGate({
        decision, hasV2Tools, latestSnapshotResult,
      });
      if (recommendationPriceMessage && recommendationPriceNudges < MAX_RECOMMENDATION_PRICE_NUDGES) {
        recommendationPriceNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: recommendationPriceMessage },
        ];
        continue;
      }
      if (recommendationPriceMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "A reply stated a product price that did not match the live store price — overridden with the verified prices.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: formatVerifiedPricesReply(decision, latestSnapshotResult) || "I wasn't able to verify the product price in my reply — could you repeat the request and I'll pull the real current store price again?",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 55 (Phase 3B) — see checkFalseActionClaimGate's own header
      // comment. No tool exists this round that pauses/disables/changes a
      // budget, so this claim can never be true, no matter what. One
      // nudge to rephrase as a recommendation, then an honest hard-stop —
      // same shape as every other gate here, even though the backing
      // condition itself never varies.
      const falseActionClaimMessage = checkFalseActionClaimGate({ decision, hasV2Tools });
      if (falseActionClaimMessage && falseActionClaimNudges < MAX_FALSE_ACTION_CLAIM_NUDGES) {
        falseActionClaimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: falseActionClaimMessage },
        ];
        continue;
      }
      if (falseActionClaimMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Claimed an action no tool could have taken this round — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I can recommend changes, but I can't actually pause, disable, or change a budget yet — that's not built in this round. Would you like me to lay out the recommendation instead, for you to apply yourself in Meta Ads Manager?",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 55 (Phase 3B) — see checkDiagnosisClaimWithoutBackingGate's
      // own header comment. Same nudge-then-hard-stop shape as the
      // performance-data-claim gate above, applied to a JUDGEMENT rather
      // than a raw figure. No deterministic rewrite is possible (there's
      // no real diagnosis to rewrite the claim INTO), so the hard-stop
      // strips the judgement rather than inventing one.
      const diagnosisClaimMessage = checkDiagnosisClaimWithoutBackingGate({ decision, hasV2Tools, calledToolNames, latestBreakdownResult });
      if (diagnosisClaimMessage && diagnosisClaimNudges < MAX_DIAGNOSIS_CLAIM_NUDGES) {
        diagnosisClaimNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: diagnosisClaimMessage },
        ];
        continue;
      }
      if (diagnosisClaimMessage) {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "A performance judgement with no backing diagnosis — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I don't have a verified basis for a judgement like that right now — let me pull the real numbers first. Ask me again and I'll base any recommendation only on what the data actually shows.",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 54 follow-up (live production bug) — see checkPeriodMislabelGate's
      // own header comment. Same nudge-then-deterministic-rewrite shape as
      // the "specific reason"/creative-question gates below: the NUMBERS
      // in this reply are real and already correct (a backing tool call
      // for data already happened, or the generic gate above would have
      // caught it) — only the period's NAME is wrong, so this rewrites
      // just that phrase rather than blocking the whole reply.
      {
        const periodMislabelMessage = checkPeriodMislabelGate({ decision, hasV2Tools, latestBreakdownResult });
        if (periodMislabelMessage && periodMislabelNudges < MAX_PERIOD_MISLABEL_NUDGES) {
          periodMislabelNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            { role: "user", content: periodMislabelMessage },
          ];
          continue;
        }
        if (periodMislabelMessage) {
          // Nudge already used and it STILL calls the period "a week" —
          // never let a false statement about what was measured reach
          // the customer. Deterministically rewrite just the mislabelled
          // phrase using the real label computed from the actual
          // resolved dates — the numbers themselves are untouched.
          decision.message = rewritePeriodMislabel(decision.message, latestBreakdownResult);
        }
      }
      // Round 47 — see checkPostExecutionChangeWithoutEditCallGate above.
      // getMostRecentExecutedStrategyForConversation is only actually
      // fetched when there's no active strategy (the gate itself also
      // checks hasActiveV2Strategy, but computing this first avoids an
      // extra DB lookup on the common "there's an active strategy" path).
      const activeV2StrategyForEditGate = hasV2Tools ? getActiveStrategyForConversation(userId, conversationId) : null;
      const mostRecentExecutedV2Strategy = hasV2Tools && !activeV2StrategyForEditGate
        ? getMostRecentExecutedStrategyForConversation(userId, conversationId)
        : null;
      const postExecutionChangeGateMessage = checkPostExecutionChangeWithoutEditCallGate({
        decision, hasV2Tools,
        hasActiveV2Strategy: Boolean(activeV2StrategyForEditGate),
        mostRecentExecutedV2Strategy,
        proposeEditCalledThisTurn: (v2ToolCallCounts.get("meta_expert_v2.propose_campaign_edit") || 0) > 0,
        applyEditCalledThisTurn: (v2ToolCallCounts.get("meta_expert_v2.apply_campaign_edit") || 0) > 0,
      });
      if (postExecutionChangeGateMessage && postExecutionChangeNudges < MAX_POST_EXECUTION_CHANGE_NUDGES) {
        postExecutionChangeNudges += 1;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: postExecutionChangeGateMessage },
        ];
        continue;
      }
      if (postExecutionChangeGateMessage) {
        // Nudge already used and it STILL presented an unbacked change as
        // approvable — never let this reach the customer. Fail safe with
        // an honest reply that names the real capability (round-45's
        // campaign edit) rather than a dead end or a fabricated
        // confirmation — the same "a dead end that doesn't point anywhere
        // is how the destination_url deadlock felt" reasoning applies here.
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Presented an unbacked campaign change as approvable — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I wasn't able to actually set that up yet — changing the budget or audience (gender, age range, countries) on a campaign that's already live is supported, so just tell me again what you'd like changed and I'll set up a real edit for you to approve.",
          trace, toolResults, usage: usageTotals,
        };
      }
      // Round 13 (live testing): only fires on the FIRST model decision of
      // this turn — once stepsRun > 0, a tool HAS already been called this
      // turn, so the model is answering from fresh data, not memory.
      if (stepsRun === 0 && staleAnswerNudges < MAX_STALE_ANSWER_NUDGES) {
        const lastAssistantMessage = [...history].reverse().find((m) => m?.role === "assistant")?.content;
        const staleGateMessage = checkStaleFactualAnswerGate({
          userMessage,
          hasActivePlan: Boolean(getActivePlanForConversation(userId, conversationId)) || Boolean(getActiveStrategyForConversation(userId, conversationId)),
          hasMetaExpertTools,
          hasV2Tools,
          lastAssistantMessage,
        });
        if (staleGateMessage) {
          staleAnswerNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            { role: "user", content: staleGateMessage },
          ];
          continue;
        }
      }
      // Mandatory revise_strategy step (live bug follow-up) — see
      // checkCreativeRevisionRequiredGate above. Deliberately checked with
      // NO stepsRun restriction: this fires specifically AFTER the model
      // has already called get_business_snapshot (satisfying the gate
      // above) but is trying to finalize without also revising the active
      // strategy's creative fields.
      {
        const revisedThisTurn = (v2ToolCallCounts.get("meta_expert_v2.revise_strategy") || 0) > 0;
        // PR #3 — a build_strategy that succeeded THIS turn (status
        // "completed", result valid:true — a valid:false rejection built
        // nothing presentable) means the active strategy is a fresh
        // presentation, not a creative change; the gate must not fire
        // on it. Derived from v2ToolLastOutcome, the same map the
        // rejected-outcome gate below already reads — no new state.
        const buildOutcomeThisTurn = v2ToolLastOutcome.get("meta_expert_v2.build_strategy");
        const builtThisTurn = buildOutcomeThisTurn?.status === "completed" && buildOutcomeThisTurn?.result?.valid === true;
        const activeV2Strategy = getActiveStrategyForConversation(userId, conversationId);
        const creativeRevisionMessage = checkCreativeRevisionRequiredGate({
          userMessage,
          hasActiveV2Strategy: Boolean(activeV2Strategy),
          hasV2Tools,
          revisedThisTurn,
          builtThisTurn,
          activeStrategy: activeV2Strategy,
        });
        // TEMPORARY diagnostic instrumentation (live bug: production still
        // shows get_business_snapshot -> final with no revise_strategy call
        // even after this gate shipped) — env-gated (META_EXPERT_V2_TRACE=1),
        // no secrets/tokens, safe to leave deployed. Remove once the trace
        // identifies which condition is actually false in production.
        v2Trace("creativeRevisionGate", {
          conversationId,
          creativeIntentMatched: matchedCreativeSelectionPatternLabel(userMessage) !== null,
          matchedPattern: matchedCreativeSelectionPatternLabel(userMessage),
          activeV2StrategyFound: Boolean(activeV2Strategy),
          activeV2StrategyId: activeV2Strategy?.id || null,
          activeV2StrategyStatus: activeV2Strategy?.status || null,
          activeV2StrategyConversationId: activeV2Strategy?.conversationId || null,
          hasV2Tools,
          reviseStrategyAlreadyCalledThisTurn: revisedThisTurn,
          buildStrategySucceededThisTurn: builtThisTurn,
          gateRan: true,
          gateDecision: !creativeRevisionMessage
            ? "allow"
            : creativeRevisionNudges < MAX_CREATIVE_REVISION_NUDGES
            ? "nudge"
            : "hard-stop",
          stepsRun,
          userMessageSnippet: typeof userMessage === "string" ? userMessage.slice(0, 200) : null,
        });
        if (creativeRevisionMessage) {
          if (creativeRevisionNudges < MAX_CREATIVE_REVISION_NUDGES) {
            creativeRevisionNudges += 1;
            conversationForModel = [
              ...conversationForModel,
              { role: "assistant", content: JSON.stringify(decision) },
              { role: "user", content: creativeRevisionMessage },
            ];
            continue;
          }
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", "Creative update could not be finalized through the required revision step.", "done"));
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply: "I wasn't able to sort out the creative choice — could you tell me which post, Reel, or product you'd like to use as the ad's creative? I'll set it up from there.",
            trace,
            toolResults,
            usage: usageTotals,
          };
        }
      }
      // CONFIRMED LIVE BUG: a rejected meta_expert_v2.build_strategy call
      // (this turn) fed its rejection guidance into the per-turn gate's
      // nudge above (see summarizeV2ToolResult); the model then dressed
      // that guidance up as if it were a complete, approvable strategy —
      // "the strategy remains paused until you approve it" — even though
      // NOTHING was ever actually saved for this conversation. A user who
      // then said "approve it" would hit checkV2ExecutionApprovalGate's
      // "No active strategy exists" failure, having been told the
      // opposite. Every gate up to this point fired correctly; nothing
      // stopped the model from fabricating a fake success out of a
      // rejection's own leftover text once it reached "final."
      //
      // Backend-enforced, deterministic, and narrow: only overrides the
      // reply when build_strategy/revise_strategy was attempted THIS TURN,
      // its real (dispatched) outcome was a genuine rejection
      // (valid:false), AND no active strategy exists for this conversation
      // right now — i.e. the backend can PROVE nothing was actually saved.
      // A genuine success, or a rejected revision of an EXISTING active
      // strategy (which stays active, untouched, since only a successful
      // revision ever supersedes it), never triggers this — the model's
      // own wording is trusted in every other case.
      if (hasV2Tools) {
        const lastBuildOutcome = v2ToolLastOutcome.get("meta_expert_v2.build_strategy");
        const lastReviseOutcome = v2ToolLastOutcome.get("meta_expert_v2.revise_strategy");
        const rejectedOutcome = [lastReviseOutcome, lastBuildOutcome].find((o) => o?.status === "completed" && o.result?.valid === false);
        if (rejectedOutcome && !getActiveStrategyForConversation(userId, conversationId)) {
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", "Strategy could not be finalized — nothing was saved this turn.", "done"));
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply: `I wasn't able to finalize a strategy for this request. ${describeUnresolvedIssueForCustomer(rejectedOutcome)} Could you tell me more, or would you like me to try a different approach?`,
            trace,
            toolResults,
            usage: usageTotals,
          };
        }
      }

      // Live bug (round 31): see messageHasWrongDollarSign/
      // DOLLAR_AMOUNT_TEST_PATTERN above — the model's own final reply
      // used "$" on a real PKR account.
      //
      // Round 54 follow-up (live production report): the SAME bug at a
      // new output path this gate's original realCurrency resolution
      // couldn't see — get_performance_breakdown has no active V2
      // strategy behind it (a performance QUESTION, not a campaign being
      // built), so activeStrategyForCurrency was always null for it and
      // this gate never fired; every figure rendered with "$" on a real
      // PKR account, misreading the numbers by roughly 280x. Extended to
      // also read latestBreakdownResult.currency (hoisted above,
      // computed from the SAME real meta.getAdAccount call the
      // breakdown itself made) — never model-authored either way.
      const activeStrategyForCurrency = hasV2Tools ? getActiveStrategyForConversation(userId, conversationId) : null;
      const realCurrency = activeStrategyForCurrency?.resolvedAssets?.adAccountCurrency || latestBreakdownResult?.currency || null;
      if (messageHasWrongDollarSign(decision.message, realCurrency)) {
        if (currencyNudges < MAX_CURRENCY_NUDGES) {
          currencyNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `This ad account's real currency is ${realCurrency}, not USD — your reply used a "$" sign for a budget amount. Rewrite your reply using "${realCurrency}" in place of every "$", for every amount — never a dollar sign on this account.`,
            },
          ];
          continue;
        }
        // Nudge already used and it STILL used "$" — never let a wrong
        // currency symbol reach a real spend decision. Deterministic, not
        // another model guess: every "$<amount>" becomes "<CURRENCY>
        // <amount>" directly, since the real currency is already known.
        decision.message = decision.message.replace(DOLLAR_AMOUNT_REPLACE_PATTERN, (_, amount) => `${realCurrency} ${amount}`);
      }

      // Same class of bug, for creative performance claims — see
      // PERFORMANCE_CLAIM_WORDS' export comment (policy.js) and
      // activeCreativeHasRealEngagement above. checkCreativeGroundingPolicy
      // already rejects this in the STRATEGY's own reasoning_summary/
      // creative_strategy.description field; this catches the same
      // unsupported claim if it shows up in the model's free-text final
      // reply instead, which that field-level check never sees.
      if (hasV2Tools && PERFORMANCE_CLAIM_WORDS.test(decision.message || "") && !activeCreativeHasRealEngagement(activeStrategyForCurrency)) {
        if (performanceClaimNudges < MAX_PERFORMANCE_CLAIM_NUDGES) {
          performanceClaimNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: "Your reply calls a piece of creative high-performing/best-performing/proven, but there's no real engagement or performance data behind that claim anywhere in this conversation's data. Rewrite your reply without that claim — describe the choice by relevance, format, or recency instead, never as proven or best-performing.",
            },
          ];
          continue;
        }
        // Nudge already used and it STILL made the claim — never let an
        // unsupported performance claim reach the customer. Deterministic
        // substitution, not another model guess: replace the specific
        // claim phrase with a neutral, honest one.
        decision.message = decision.message.replace(PERFORMANCE_CLAIM_WORDS, "a suitable");
      }

      // Live bug (user-reported follow-up): asked why Facebook posts
      // weren't available, the model's final reply said "due to a
      // permissions issue" — the real, captured reason
      // (capturedUnavailableReason above) said something specific and
      // different. Same nudge-then-deterministic-append shape as the
      // dollar-sign/performance-claim guards above.
      const capturedReason = hasV2Tools ? capturedUnavailableReason(activeStrategyForCurrency) : null;
      if (capturedReason && typeof decision.message === "string" && !decision.message.includes(capturedReason)) {
        if (unavailableReasonNudges < MAX_UNAVAILABLE_REASON_NUDGES) {
          unavailableReasonNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `Your reply explains why a platform's content isn't available, but doesn't include the actual captured reason. Rewrite your reply to include this exact detail verbatim: "${capturedReason}" — never a vaguer paraphrase like "a permissions issue" or "a technical issue."`,
            },
          ];
          continue;
        }
        // Nudge already used and it STILL left out the real reason — never
        // let an invented-sounding explanation reach the customer in place
        // of the specific one that was actually captured.
        decision.message = `${decision.message}\n\nSpecific reason: ${capturedReason}`;
      }

      // Round 34 fix — see checkUnresolvedCreativeChoiceGate above. A
      // genuine open creative question (multi-candidate ambiguity, or a
      // pendingCreative confirmation) must reach the customer, not just
      // get computed and then silently dropped from the model's own
      // paraphrase — same nudge-then-deterministic-append shape as every
      // other final-reply guard on this page.
      const unresolvedCreativeQuestion = hasV2Tools ? checkUnresolvedCreativeChoiceGate(activeStrategyForCurrency) : null;
      if (unresolvedCreativeQuestion && typeof decision.message === "string" && !CREATIVE_QUESTION_ANCHOR_PATTERN.test(decision.message)) {
        if (creativeQuestionNudges < MAX_CREATIVE_QUESTION_NUDGES) {
          creativeQuestionNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `Your reply finalized without asking the still-open question about which creative to use. Rewrite your reply to include this exact question, verbatim: "${unresolvedCreativeQuestion}"`,
            },
          ];
          continue;
        }
        // Nudge already used and the creative question is STILL missing —
        // never let the reply go out implying everything is settled while
        // a real, unanswered choice is still open (the same class of bug
        // as execute_strategy proceeding on an unresolved ambiguity — this
        // is the customer-facing half of that same rule).
        decision.message = `${decision.message}\n\n${unresolvedCreativeQuestion}`;
      }

      // Stream C (§2.5): the model asked the creative question and then
      // answered it itself this turn — present the stored question, never
      // the model's pick. Same nudge-then-deterministic-append shape as the
      // creative gate above.
      const reviseCalledThisTurn = (v2ToolCallCounts.get("meta_expert_v2.revise_strategy") || 0) > 0
        || (v2ToolCallCounts.get("meta_expert_v2.build_strategy") || 0) > 0
        || toolResults.some((r) => r.toolName === "meta_expert_v2.revise_strategy" || r.toolName === "meta_expert_v2.build_strategy");
      const freshCreative = activeStrategyForCurrency?.resolvedAssets?.creative;
      const freshCreativeId = freshCreative?.contentId || freshCreative?.productId || null;
      const creativeResolvedThisTurn = freshCreativeId != null && freshCreativeId !== creativeContentIdBeforeTurn;
      const hasPendingCreativeNow = Boolean(activeStrategyForCurrency?.resolvedAssets?.pendingCreative);
      // Test-stage fix (round 41 compound): whether THIS turn's raw message
      // affirmed the pending creative that was open at turn start — the
      // same allowed-check the pendingCreative pre-loop itself uses. A
      // promotion that happened inside another pre-loop's revise (e.g. the
      // budget revise) is still a user confirmation, not a model
      // self-answer, so the gate below must exempt it too.
      const pendingCreativeAffirmedByUserThisTurn = Boolean(
        activeStrategyAtTurnStart?.resolvedAssets?.pendingCreative
        && messageAffirmsPendingCreative(userMessage, { pendingCreativeQuestion: pendingCreativeAffirmationAllowed(activeStrategyAtTurnStart, pendingAnswer, userMessage) })
      );
      const selfAnsweredQuestion = hasV2Tools ? checkSelfAnsweredCreativeGate({
        pendingAnswer, reviseCalledThisTurn, creativeResolvedThisTurn,
        openCreativeQuestion: openCreativeQuestionAtTurnStart, hasPendingCreativeNow,
        pendingCreativeJustAutoConfirmedThisTurn, pendingCreativeAffirmedByUserThisTurn, creativeResolvedByNamePreLoop,
      }) : null;
      if (selfAnsweredQuestion && typeof decision.message === "string" && !CREATIVE_QUESTION_ANCHOR_PATTERN.test(decision.message)) {
        if (selfAnsweredCreativeNudges < MAX_SELF_ANSWERED_CREATIVE_NUDGES) {
          selfAnsweredCreativeNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `Your reply presents a creative pick the user never chose — the creative question is still open. Present the open question to the user and do NOT state a pick: "${selfAnsweredQuestion}"`,
            },
          ];
          continue;
        }
        decision.message = `${decision.message}\n\n${selfAnsweredQuestion}`;
      }

      // Stream C (§3.4b): the reply must carry the stored row's Budget /
      // Creative / Destination URL values (see
      // checkStoredRecommendationFidelityGate). Same nudge-then-append shape
      // as the creative gate above.
      const fidelityMissing = hasV2Tools ? checkStoredRecommendationFidelityGate(activeStrategyForCurrency, decision.message) : null;
      if (fidelityMissing?.length && typeof decision.message === "string") {
        if (fidelityNudges < MAX_FIDELITY_NUDGES) {
          fidelityNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `Your reply mentions the budget, creative, or destination URL but does not include the stored values. Rewrite your reply to include these exact stored lines verbatim:\n${fidelityMissing.join("\n")}`,
            },
          ];
          continue;
        }
        decision.message = `${decision.message}\n\n${fidelityMissing.join("\n")}`;
      }

      // Stream C (§3.4c): a revise was called this turn but the strategy
      // fingerprint is unchanged — the revision changed nothing, so a reply
      // claiming it did is a claimed-but-not-applied report. Nudge once,
      // then the honest fallback (same wording as the
      // checkExecutionClaimWithoutCallGate fallback above).
      const REVISION_CLAIM_PATTERN = /\b(set|updated|increased|revised|applied)\b.{0,30}\b(budget|creative|audience)/i;
      const postTurnFingerprint = activeStrategyForCurrency?.strategy ? fingerprintStrategyV2(activeStrategyForCurrency.strategy) : null;
      const claimedRevisionWithoutChange = hasV2Tools && reviseCalledThisTurn
        && strategyFingerprintBeforeTurn != null && postTurnFingerprint === strategyFingerprintBeforeTurn
        && typeof decision.message === "string" && REVISION_CLAIM_PATTERN.test(decision.message);
      if (claimedRevisionWithoutChange) {
        if (claimedRevisionNudges < MAX_CLAIMED_REVISION_NUDGES) {
          claimedRevisionNudges += 1;
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `Your reply claims a budget, creative, or audience change, but the stored strategy is unchanged from the start of this turn — the revision did not actually apply. Call meta_expert_v2.revise_strategy with a genuinely different value, or present the stored recommendation as-is without claiming a change.`,
            },
          ];
          continue;
        }
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Claimed a revision that changed nothing — overridden.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I wasn't able to actually apply that — could you say \"approve\" (or repeat whatever you'd like changed) one more time, and I'll update and execute the strategy for real this time?",
          trace, toolResults, usage: usageTotals,
        };
      }

      trace[trace.length - 1].state = "done";
      trace.push(traceStep("completed", null, "done"));
      if (planId) setPlanStatus(planId, "completed");
      return { reply: decision.message || "Done.", trace, toolResults, usage: usageTotals };
    }

    const calls =
      decision.type === "plan" && Array.isArray(decision.steps)
        ? decision.steps
        : decision.type === "tool_call"
        ? [{ toolName: decision.toolName, parameters: decision.parameters }]
        : salvageMalformedToolCall(raw, decision);

    if (!calls) {
      // Unrecognized shape — fail safe rather than ever showing raw JSON
      // scaffolding to the user (which is a real bug regardless of how the
      // model got here — the decision envelope is an internal format).
      trace.push(traceStep("completed", "Could not determine an action; answering directly.", "done"));
      return { reply: "I wasn't able to complete that — could you rephrase what you'd like me to do?", trace, toolResults, usage: usageTotals };
    }

    if (!planId) planId = createPlan({ userId, conversationId, goal: decision.goal || userMessage });
    trace[trace.length - 1].state = "done";

    for (const call of calls) {
      stepsRun += 1;

      const toolDef = getTool(call.toolName);
      const INTEGRATION_LABELS = { meta_ads: "Meta Ads", whatsapp: "WhatsApp Business" };
      if (toolDef?.category && INTEGRATION_LABELS[toolDef.category]) {
        trace.push(traceStep("integration", INTEGRATION_LABELS[toolDef.category], "done"));
      }
      trace.push(traceStep("tool", `Selected: ${call.toolName}`, "active"));

      // Round 69 — a daily check-in is a report, not a prelude to
      // acting: once it has run this turn, no edit/execute/propose
      // tool may be dispatched — the turn's job is to deliver the
      // report and wait for the user. Checked BEFORE any dispatch
      // attempt, same position as the V2 single-call gate below. First
      // offense nudges the model to deliver the report; a second
      // attempt even after being told ends the turn with the report
      // itself — the model never gets a third chance to start an
      // unprompted action flow. The tool description alone ("do not
      // call any other tool after this one") is a prompt instruction
      // and a model can ignore one; this is the deterministic backstop
      // for it, and for the narration-nudge path above (the exemption
      // there stops the push, this stops the call itself).
      const checkinRanThisTurn = toolResults.some((r) => r.toolName === "meta_expert_v2.get_daily_checkin" && r.result);
      const checkinActionBlockMessage = checkCheckinActionBlock({ toolName: call.toolName, checkinRanThisTurn });
      if (checkinActionBlockMessage) {
        if (checkinActionBlockNudges < MAX_CHECKIN_ACTION_BLOCK_NUDGES) {
          checkinActionBlockNudges += 1;
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("error", `${call.toolName} blocked after a daily check-in — delivering the report instead.`, "done"));
          toolResults.push({ toolName: call.toolName, error: `Blocked after a daily check-in — ${checkinActionBlockMessage}` });
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            { role: "user", content: checkinActionBlockMessage },
          ];
          continue;
        }
        // Second attempt even after being told — never dispatch it.
        // The verified report is already in hand, so end the turn
        // with it directly, like the verbatim gate's second-offense
        // fallback in the final branch above.
        const checkinReportText = toolResults
          .filter((r) => r.toolName === "meta_expert_v2.get_daily_checkin" && r.result)
          .map((r) => r.result.reportText)
          .pop();
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", "Blocked an unprompted action after a daily check-in — delivered the tool's report instead.", "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: checkinReportText || "Here's your daily check-in — let me know if you'd like me to look at anything in it.",
          trace, toolResults, usage: usageTotals,
        };
      }

      // V2 single-call gate — checked BEFORE any dispatch attempt, so a
      // repeat call for a tool already really-dispatched this turn NEVER
      // reaches runTool() a second time. See V2_SINGLE_CALL_TOOLS above.
      if (V2_SINGLE_CALL_TOOLS.has(call.toolName) && (v2ToolCallCounts.get(call.toolName) || 0) >= 1) {
        const priorSummary = summarizeV2ToolResult(call.toolName, v2ToolLastOutcome.get(call.toolName));
        const nudges = v2ToolNudgeCounts.get(call.toolName) || 0;
        if (nudges < MAX_V2_TOOL_NUDGES) {
          v2ToolNudgeCounts.set(call.toolName, nudges + 1);
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("error", `${call.toolName} already called once this turn — reusing that result.`, "done"));
          toolResults.push({ toolName: call.toolName, error: `Blocked duplicate call this turn — ${priorSummary}` });
          // PR #3 (c) — this nudge used to say 'Respond now with type
          // "final"' unconditionally, but the creative-revision gate
          // refuses exactly that final when a revise is still the
          // required next step — a blocked duplicate call pushed the
          // model toward a final the next gate would hard-stop. When
          // the creative gate WOULD fire on the next final (active
          // strategy, creative intent, nothing built or revised this
          // turn), redirect to build/revise first instead.
          let creativeGateWouldFire = false;
          if (call.toolName === "meta_expert_v2.get_business_snapshot") {
            const buildOutcomeNow = v2ToolLastOutcome.get("meta_expert_v2.build_strategy");
            const builtNow = buildOutcomeNow?.status === "completed" && buildOutcomeNow?.result?.valid === true;
            const revisedNow = (v2ToolCallCounts.get("meta_expert_v2.revise_strategy") || 0) > 0;
            const activeNow = getActiveStrategyForConversation(userId, conversationId);
            creativeGateWouldFire = Boolean(checkCreativeRevisionRequiredGate({ userMessage, hasActiveV2Strategy: Boolean(activeNow), hasV2Tools, revisedThisTurn: revisedNow, builtThisTurn: builtNow, activeStrategy: activeNow }));
          }
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: creativeGateWouldFire
                ? `"${call.toolName}" can only be called once per turn, and it was already called once this turn — ${priorSummary} Do not call "${call.toolName}" again. Do NOT respond with type "final" yet — a creative-selection answer cannot be finalised until the strategy has been built or revised this turn. Call build_strategy (for a fresh request) or revise_strategy (with the user's pick) first, then present it.`
                : `"${call.toolName}" can only be called once per turn, and it was already called once this turn — ${priorSummary} Do not call "${call.toolName}" again. Respond now with type "final" using that result — or, only for a genuinely valid build_strategy/revise_strategy result, present it and wait for the user's explicit approval before calling meta_expert_v2.execute_strategy.`,
            },
          ];
          continue;
        }
        // Second repeat (a third total call for this tool) — hard-stop
        // rather than let the loop grind toward MAX_STEPS.
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("completed", `${call.toolName} could not be finalized after one attempt this turn.`, "done"));
        if (planId) setPlanStatus(planId, "failed");
        return {
          reply: "I already have a result from earlier in this response and wasn't able to move past it — could you tell me more about what you'd like, or try again in a new message?",
          trace,
          toolResults,
          usage: usageTotals,
        };
      }

      // Bounded-retry gate for build_strategy/revise_strategy — see
      // V2_RETRYABLE_BUILD_TOOLS above. Unlike the single-call gate, a
      // FAILED (valid:false) prior attempt does NOT block the next real
      // call — only a prior SUCCESS does (never re-run a strategy that
      // already worked), or running out of the retry budget.
      if (V2_RETRYABLE_BUILD_TOOLS.has(call.toolName)) {
        const priorCalls = v2ToolCallCounts.get(call.toolName) || 0;
        const priorOutcome = v2ToolLastOutcome.get(call.toolName);
        const priorWasGenuineSuccess = priorCalls >= 1 && priorOutcome?.status === "completed" && priorOutcome.result?.valid !== false;
        if (priorWasGenuineSuccess) {
          const priorSummary = summarizeV2ToolResult(call.toolName, priorOutcome);
          const nudges = v2ToolNudgeCounts.get(call.toolName) || 0;
          if (nudges < MAX_V2_TOOL_NUDGES) {
            v2ToolNudgeCounts.set(call.toolName, nudges + 1);
            trace[trace.length - 1].state = "done";
            trace.push(traceStep("error", `${call.toolName} already succeeded once this turn — reusing that result.`, "done"));
            toolResults.push({ toolName: call.toolName, error: `Blocked duplicate call this turn — ${priorSummary}` });
            conversationForModel = [
              ...conversationForModel,
              { role: "assistant", content: JSON.stringify(decision) },
              { role: "user", content: `"${call.toolName}" already succeeded once this turn — ${priorSummary} Do not call it again. Respond now with type "final" using that result, or wait for the user's explicit approval before calling meta_expert_v2.execute_strategy.` },
            ];
            continue;
          }
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", `${call.toolName} could not be finalized after succeeding once this turn.`, "done"));
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply: "I already have a result from earlier in this response and wasn't able to move past it — could you tell me more about what you'd like, or try again in a new message?",
            trace, toolResults, usage: usageTotals,
          };
        }
        if (priorCalls >= MAX_V2_BUILD_ATTEMPTS) {
          // Every attempt this turn was a genuine validation rejection and
          // the retry budget is now exhausted — hard-stop rather than grind
          // toward MAX_STEPS. Reuses the exact same honest wording the
          // pre-existing "rejected + nothing active" guard further below
          // already uses, so the customer sees identical phrasing either way.
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", `${call.toolName} could not be finalized after ${priorCalls} attempts this turn.`, "done"));
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply: `I wasn't able to finalize a strategy for this request after a few tries. ${describeUnresolvedIssueForCustomer(priorOutcome)} Could you tell me more, or would you like me to try a different approach?`,
            trace, toolResults, usage: usageTotals,
          };
        }
        // Otherwise: first attempt this turn, or a genuine retry within
        // budget after a validation failure — fall through to runTool().
      }

      let outcome;
      if (call.toolName === "meta_expert.execute_campaign_plan") {
        const gateError = checkExecutionApprovalGate({ userId, conversationId, userMessage });
        if (gateError) outcome = { status: "failed", error: gateError };
      } else if (call.toolName === "meta_expert_v2.execute_strategy") {
        // Live bug (round 31): a second approval attempt on an ALREADY-
        // executed strategy used to fall through to checkV2
        // ExecutionApprovalGate's message being fed back to the model as
        // a generic tool "error" — which the model then improvised a
        // reaction to ("let me rebuild the strategy due to a technical
        // issue"), exactly the duplicate-campaign risk this whole gate
        // exists to prevent. Same reasoning as the meta_ads raw-tool-
        // failure short-circuit below: end the turn immediately,
        // deterministically, with the real campaign/ad set ids — the
        // model never gets a chance to react to this as if it were
        // something to fix.
        const alreadyExecuted = checkAlreadyExecutedV2Strategy({ userId, conversationId });
        if (alreadyExecuted) {
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", "Campaign already exists — nothing to execute.", "done"));
          if (planId) setPlanStatus(planId, "completed");
          return {
            reply: `Your campaign is already live — Campaign ID: ${alreadyExecuted.campaignId}, Ad Set ID: ${alreadyExecuted.adSetId}. It's currently paused — you can ${POST_EXECUTION_EDIT_CAPABILITY_TEXT}.`,
            trace, toolResults, usage: usageTotals,
          };
        }
        // Meta Ads Expert V2's own approval gate — see
        // checkV2ExecutionApprovalGate above. This runs IN ADDITION to the
        // V2 single-call gate above.
        // Stream B: a gate-blocked execute_strategy attempt now CONSUMES the
        // once-per-turn single-call slot (v2ToolCallCounts), exactly like a
        // real dispatch. Before this, the counting block below only ran when
        // outcome was unset, so a blocked attempt was free — the model could
        // re-attempt execute_strategy until MAX_STEPS. Counting it here means
        // the second attempt this turn is intercepted by the V2 single-call
        // gate above (one nudge, quoting the first block reason), and the
        // third hard-stops the turn. The counter is per-turn (reset every
        // orchestrate() call), so a legitimate retry in a LATER turn — e.g.
        // the user supplies the missing budget, then approves again — is
        // unaffected. executeGateBlocksThisTurn (Change B) is the separate,
        // tighter bound: a gate block for a reason the model cannot fix by
        // re-calling in the same turn (no approval language in THIS message)
        // hard-stops after the second block rather than spending the nudge.
        const gateError = checkV2ExecutionApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn });
        if (gateError) {
          outcome = { status: "failed", error: gateError };
          executeGateBlockedThisTurn = true;
          executeGateBlocksThisTurn += 1;
          v2ToolCallCounts.set("meta_expert_v2.execute_strategy", (v2ToolCallCounts.get("meta_expert_v2.execute_strategy") || 0) + 1);
          v2ToolLastOutcome.set("meta_expert_v2.execute_strategy", outcome);
        }
      } else if (call.toolName === "meta_expert_v2.apply_campaign_edit") {
        // Round 45 — same shape as the execute_strategy gate immediately
        // above: a gate-blocked attempt here doesn't consume the once-per-
        // turn dispatch budget, only a genuine apply attempt that reaches
        // runTool() below does.
        const editGateError = checkV2CampaignEditApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn });
        if (editGateError) {
          outcome = { status: "failed", error: editGateError };
        }
      } else if (call.toolName === "meta_expert_v2.apply_scale_pause") {
        // Phase 3 — same pre-dispatch approval gate as apply_campaign_edit.
        const scalePauseGateError = checkV2ScalePauseApprovalGate({ userId, conversationId, userMessage, destinationUrlJustAutoConfirmedThisTurn, pendingCreativeJustAutoConfirmedThisTurn });
        if (scalePauseGateError) {
          outcome = { status: "failed", error: scalePauseGateError };
        }
      } else if (call.toolName === "meta_expert.create_campaign_plan") {
        const gate = checkCreatePlanRetryGate({
          parameters: call.parameters || {},
          attempts: createPlanAttempts,
          lastFingerprint: lastCreatePlanFingerprint,
          wasLastRejected: lastCreatePlanWasRejected,
          maxAttempts: MAX_CREATE_PLAN_ATTEMPTS,
        });
        if (gate.blocked === "duplicate") {
          outcome = { status: "failed", error: gate.message };
          createPlanAttempts += 1;
        } else if (gate.blocked === "limit") {
          trace[trace.length - 1].state = "done";
          trace.push(traceStep("completed", "Campaign plan could not be finalized after one automatic repair attempt.", "done"));
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply:
              "I couldn't finalize the campaign recommendation automatically because one required business setting is still unresolved. Could you check your Meta Ads integration settings (ad account, Facebook Page, or budget), or tell me more about what you'd like for this campaign?",
            trace,
            toolResults,
            usage: usageTotals,
          };
        }
      }
      if (!outcome) {
        outcome = await runTool({
          toolName: call.toolName,
          parameters: call.parameters || {},
          userId,
          agentId,
          conversationId,
          planId,
          userMessage,
        });
        if (call.toolName === "meta_expert.create_campaign_plan") {
          createPlanAttempts += 1;
          lastCreatePlanWasRejected = outcome.status === "completed" && outcome.result && outcome.result.valid === false;
          lastCreatePlanFingerprint = fingerprintPlanNormalized(call.parameters || {});
        }
        if (V2_SINGLE_CALL_TOOLS.has(call.toolName) || V2_RETRYABLE_BUILD_TOOLS.has(call.toolName)) {
          v2ToolCallCounts.set(call.toolName, (v2ToolCallCounts.get(call.toolName) || 0) + 1);
          v2ToolLastOutcome.set(call.toolName, outcome);
        }
      }

      if (outcome.status === "awaiting_confirmation") {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("waiting", outcome.reason, "active"));
        setPlanStatus(planId, "running");
        return {
          reply: `Before I do that: ${outcome.reason}`,
          trace,
          toolResults,
          confirmation: { confirmationId: outcome.confirmationId, executionId: outcome.executionId, toolName: call.toolName },
          usage: usageTotals,
        };
      }

      if (outcome.status === "failed") {
        trace[trace.length - 1].state = "done";
        trace.push(traceStep("error", `${call.toolName} failed: ${outcome.error}`, "done"));
        toolResults.push({ toolName: call.toolName, error: outcome.error, code: outcome.code, subcode: outcome.subcode });

        // A raw Meta Ads (meta.* / category "meta_ads") tool failure ends
        // the turn immediately, deterministically, with the real error —
        // the model never sees it and therefore never improvises a
        // different-sounding workaround each time (a different retry
        // phrasing, an invented alternate parameter, a confident-sounding
        // "let me try another way" that doesn't actually address a real
        // Meta-side failure like an expired token, a rate limit, or a
        // genuine API rejection). Same failure, same customer-facing
        // wording, every time. This does NOT apply to meta_expert/
        // meta_expert_v2 (category "meta_expert"/"meta_expert_v2") — those
        // are a different, already-gated failure class (a REJECTED plan/
        // strategy is a "completed" result with valid:false, not a thrown
        // "failed" outcome at all) — nor to any other tool category, which
        // all keep the existing forgiving retry-nudge below unchanged.
        if (toolDef?.category === "meta_ads") {
          if (planId) setPlanStatus(planId, "failed");
          return {
            reply: `I couldn't complete this Meta Ads action — ${outcome.error} I haven't tried anything else automatically; let me know how you'd like to proceed.`,
            trace,
            toolResults,
            usage: usageTotals,
          };
        }

        // A gate-blocked execute_strategy attempt (checkV2ExecutionApprovalGate
        // above) gets its own directive feedback instead of the generic
        // "try a different source or query" wrapper below, which is a poor
        // fit for an already-specific, already-actionable reason (a missing
        // budget, missing approval language, etc.) — CONFIRMED LIVE BUG
        // (round 29): that generic framing, combined with the (now-fixed)
        // checkExecutionClaimWithoutCallGate bug, previously drove the model
        // to a dead end where it apologized and asked the user to just say
        // "approve" again — which cannot fix a missing budget, since nothing
        // about the strategy changes between identical approvals.
        if (call.toolName === "meta_expert_v2.execute_strategy" && executeGateBlockedThisTurn) {
          // Stream B: the FIRST gate-block in a turn gets the directive
          // feedback below (the model may still fix a fixable cause — e.g.
          // revise in a missing budget — or ask the user for the one missing
          // fact). The SECOND gate-block in the SAME turn hard-stops: nothing
          // the model can do in this turn changes the user's own message, so
          // a further attempt can only re-hit the same gate. The user gets
          // one honest reply, not a loop toward MAX_STEPS. A later turn
          // (new user message) resets executeGateBlocksThisTurn, so a
          // genuine retry after the user answers is unaffected.
          if (executeGateBlocksThisTurn >= MAX_V2_EXECUTE_GATE_BLOCKS) {
            trace[trace.length - 1].state = "done";
            trace.push(traceStep("completed", "Execution blocked twice this turn — stopping.", "done"));
            if (planId) setPlanStatus(planId, "failed");
            return {
              reply: "I wasn't able to create this campaign yet — the approval for this exact recommendation isn't complete. If I asked you for something (like a daily budget), send that and I'll set it up; then approve the updated recommendation and I'll create it (paused) for you.",
              trace,
              toolResults,
              usage: usageTotals,
            };
          }
          conversationForModel = [
            ...conversationForModel,
            { role: "assistant", content: JSON.stringify(decision) },
            {
              role: "user",
              content: `"${call.toolName}" was blocked: ${outcome.error}\nRespond now with type "final". If the reason names a specific missing fact only the user can supply (like a daily budget amount), ask for exactly that, in plain language — never ask the user to just say "approve" again, since that alone cannot fix this. If instead you already have what's needed, call meta_expert_v2.revise_strategy to fix it, then wait for approval before calling execute_strategy again. Never claim the strategy was executed, created, or is running — it was not.`,
            },
          ];
          continue;
        }

        // Report the failure back to the model instead of aborting the whole
        // response — a single blocked page or bad parameter shouldn't kill a
        // multi-step research flow. The model can retry a different source,
        // skip it, or summarize with what it already has.
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          {
            role: "user",
            content: `Tool "${call.toolName}" failed: ${outcome.error}. Try a different approach (e.g. a different source or query), continue without it, or respond with type "final" summarizing what you have so far.`,
          },
        ];
        continue;
      }

      trace[trace.length - 1].state = "done";
      toolResults.push({ toolName: call.toolName, result: outcome.result });

      // A validation-rejected build_strategy/revise_strategy call gets its
      // own, more directive feedback instead of the generic "Tool result:
      // ..." message below — CONFIRMED LIVE BUG (round 28): the model was
      // told, in effect, to give up and ask the user about a field it
      // should have generated itself (e.g. audience_reasoning — that's the
      // model's OWN analysis of the business snapshot it already fetched,
      // never something only a human could answer). Every issue is listed
      // (not just the first — see the metaExpertV2.js tool wrapper, which
      // now returns allIssues) so one retry can fix everything currently
      // wrong at once instead of discovering issues one at a time.
      if (V2_RETRYABLE_BUILD_TOOLS.has(call.toolName) && outcome.result?.valid === false) {
        const attemptsSoFar = v2ToolCallCounts.get(call.toolName) || 0;
        const remaining = MAX_V2_BUILD_ATTEMPTS - attemptsSoFar;
        const issues = Array.isArray(outcome.result.allIssues) && outcome.result.allIssues.length
          ? outcome.result.allIssues
          : [{ field: outcome.result.field, issue: outcome.result.issue }];
        const issuesText = issues.map((i) => `- ${i.field ? `"${i.field}": ` : ""}${i.issue}`).join("\n");
        const guidance = remaining > 0
          ? `You have ${remaining} more attempt(s) this turn. Fix these yourself using the business snapshot data you already fetched — fields like audience_reasoning, reasoning_summary, locations, targeting, and creative details are YOUR OWN analysis to produce, never something to ask the user for. Only ask the user directly for a fact only they can supply (a specific budget amount, explicit approval, or a genuinely ambiguous choice between multiple real options with no safe default) — and if that's the actual blocker, respond with type "final" and ask for exactly that, nothing else, never mentioning an internal field name.`
          : `You're out of attempts for "${call.toolName}" this turn. Respond now with type "final". If the blocker is something only the user can supply (a budget amount, explicit approval, an ambiguous choice), ask for exactly that — never mention an internal field name to the user.`;
        conversationForModel = [
          ...conversationForModel,
          { role: "assistant", content: JSON.stringify(decision) },
          { role: "user", content: `"${call.toolName}" was rejected. Every currently-failing field:\n${issuesText}\n${guidance}` },
        ];
        continue;
      }

      // Feed the tool's result back to the model so it can decide the next step
      // or produce the final summary.
      conversationForModel = [
        ...conversationForModel,
        { role: "assistant", content: JSON.stringify(decision) },
        { role: "user", content: `Tool "${call.toolName}" result: ${JSON.stringify(outcome.result)}. Continue, or respond with type "final" if done.` },
      ];
    }
  }

  if (planId) setPlanStatus(planId, toolResults.some((r) => !r.error) ? "completed" : "failed");
  // Internal orchestration detail — this loop hit MAX_STEPS without the
  // model producing a "final" response. Never surface the words "step
  // limit" to the user (round 6 requirement): both the trace label and the
  // reply below are worded as an ordinary stopping point, not an internal
  // failure.
  trace.push(traceStep("completed", "Finished processing this request.", "done"));
  const anySuccess = toolResults.some((r) => !r.error);
  return {
    reply: anySuccess
      ? "I completed several steps but wasn't able to finish everything in this pass. Here's what I found so far — let me know if you'd like me to continue."
      : "I wasn't able to complete this — every step I tried failed. Let me know if you'd like me to try a different approach.",
    trace,
    toolResults,
    usage: usageTotals,
  };
}
