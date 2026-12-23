// Meta Ads Expert V2 — the core orchestration: merge (revision only) ->
// normalize -> structural validation -> resolve assets -> quality gates ->
// store -> format recommendation. Step 7's defining rule: ONE pass, no
// automatic repair-retry loop. Deterministic normalization (enum aliases,
// CTA default, heuristic budget cap) runs before validation so a
// mechanical slip never counts as a real failure; anything that still
// fails after that is a genuine unresolved business issue, returned once
// as a single clean, customer-safe explanation — never fed back into
// another LLM attempt.
import { gatherBusinessSnapshot, getStoreCountryForFallback, searchContentForProduct, resolveNamedProductForCreativeAnswer, targetedSearchKeywords } from "./businessSnapshot.js";
import { resolveStrategyAssets } from "./assetResolution.js";
import { checkAccountHealthCached } from "./accountHealth.js";
import { resolveCreativeSelection, formatCreativeCandidatesQuestion, formatCreativeConfirmationQuestion, formatPrimaryTextQuestion, formatCarouselCreativeLines, toCreativeCandidateRefs, parseRequestedProduct, postMatchesProduct, formatCreativeNotFoundQuestion, matchCreativeCandidateId, messageIsBareCreativeAffirmation } from "./creativeResolution.js";
import {
  validateStrategyStructure, validateStrategyAgainstContext,
  normalizeStrategyEnumAliases, deriveCtaIfMissing, deriveApprovalRequiredIfMissing,
  deriveDefaultAssetRefsIfMissing, deriveAudienceReasoningIfMissing, deriveBudgetFromUserMessageIfMissing,
  deriveCountriesFromLocationsIfMissing, deriveEmptyArrayFieldsIfMissing, PURCHASE_LIKE_EVENTS,
} from "./strategySchema.js";
import {
  checkBudgetPolicy, capHeuristicBudget, verifyUserProvidedBudget, verifyDestinationUrl, bareNumberAnswerFromMessage,
  checkGoalAlignmentPolicy, checkLiteralGoalSubstitutionPolicy, checkSalesConsistencyPolicy, checkAudienceQualityPolicy,
  checkRevisionSubstantive, buildUnresolvedIssue, MAX_SUGGESTED_DAILY_BUDGET,
  repairSalesReasoningSummary, checkCreativeGroundingPolicy, repairCreativeReasoningForMissingEvidence,
  checkCreativeSourceAvailabilityPolicy, deriveReasoningSummaryIfMissing,
  checkLiteralCreativeSourceSubstitutionPolicy, repairCreativeDescriptionForUnavailableLiteralSource,
  checkCreativeProductMatchPolicy, checkUnverifiedPriceClaimPolicy,
  checkExplicitActionModeMisroutePolicy, userMessageContainsUrl,
  fingerprintStrategy, materialFingerprintStrategy,
} from "./policy.js";
import { insertStrategy, getStoredStrategy, getMostRecentStrategyForConversation, EXECUTABLE_STATUSES, insertFailedAttempt, recordStrategyApproval, findNearestApprovedAncestor } from "./strategyStore.js";
import { trace, traceEnabled } from "./diagnostics.js";
import { cryptoRandom } from "../../middleware.js";
import { getConnection, learnConnectionDefault } from "../../integrations/manager.js";

const ASSET_FIELDS = ["ad_account", "facebook_page", "pixel", "catalog", "instagram_identity"];

// Same "asset fields need a higher bar than any-key-present-overrides"
// rule V1 had to learn the hard way (round 11 live bug: a revision meant
// to only change audience/budget silently reassigned the ad account and
// Page because the model happened to restate them while fixing an
// unrelated error) — built into V2 from day one instead of discovered
// after a live incident. Every OTHER field keeps the plain "any key
// present in requestedChanges overrides the prior value" merge.
// Stream C: returns { merged, discarded } — every field the merge silently dropped
// or reverted is now a named entry, never a silent loss. discarded[] entries:
//   { field, requestedValue, priorValue, reason }
// Reasons: "asset_not_in_explicitAssetChanges" (ASSET_FIELDS revert),
//   "content_selector_dropped_source_or_layout_changed",
//   "content_selector_dropped_action_type_changed".
// The caller (runBuildOrRevise) surfaces `discarded` in the result (and in the
// stored row's resolvedAssets.discardedFields when the build succeeds) and
// in the failed-attempt row when it is rejected (§3.1). A discarded field is NOT
// itself a rejection — the revision may still be valid without it — but it must
// never again be presented to the user as applied.
function mergeForRevision(prior, requestedChanges, explicitAssetChanges) {
  const discarded = [];
  const merged = { ...prior.strategy, ...requestedChanges };
  // Round 62 (Nov 20 2026, live approval loop): content_selector holds
  // TWO independent answers — the creative pick (confirmedId/position)
  // and the ad text (primaryTextAnswer) — and the plain spread above
  // replaces the whole object, so answering the ad text silently wiped
  // the pick saved one turn earlier (and vice versa), re-injecting the
  // corresponding question every turn no matter how often the user
  // answered it. Deep-merge the selector instead: each answer is kept
  // until the user actually changes it. A field the user DOES change is
  // still overridden by the new value; a null/non-object selector still
  // replaces outright (an explicit clear, not a merge).
  if (requestedChanges?.content_selector && typeof requestedChanges.content_selector === "object" && !Array.isArray(requestedChanges.content_selector)
    && prior.strategy.content_selector && typeof prior.strategy.content_selector === "object" && !Array.isArray(prior.strategy.content_selector)) {
    merged.content_selector = { ...prior.strategy.content_selector, ...requestedChanges.content_selector };
  }
  for (const field of ASSET_FIELDS) {
    if (explicitAssetChanges.has(field)) continue;
    // Live bug (round 31): this protection exists to stop an ALREADY-
    // resolved asset from being silently reassigned by a restated field
    // (round 11's original bug) — it has nothing to protect when the
    // field was left genuinely UNRESOLVED (an ambiguous Pixel with no
    // default, resolvedAssets.pixelId null — see the matching relaxation
    // in assetResolution.js's pixel resolution). Reverting merged.pixel
    // back to the prior strategy's raw field in that case discarded the
    // user's actual answer to the open question before resolution ever
    // ran, causing a real live infinite loop: the SAME unresolved-
    // question error recurring forever even after the user answered it.
    // Only pixel currently has this "stored with a real open question,
    // resolvedAssets null" state — every other asset field either
    // resolves deterministically or hard-rejects the whole build/revise
    // at build time (never reaches storage half-resolved), so this
    // exception is scoped to pixel alone.
    if (field === "pixel" && !prior.resolvedAssets?.pixelId) continue;
    if (requestedChanges?.[field] !== undefined && JSON.stringify(requestedChanges[field]) !== JSON.stringify(prior.strategy[field])) {
      discarded.push({ field, requestedValue: requestedChanges[field], priorValue: prior.strategy[field], reason: "asset_not_in_explicitAssetChanges" });
    }
    merged[field] = prior.strategy[field];
  }
  // Round 33 sweep finding: content_selector isn't in ASSET_FIELDS above —
  // unlike ad_account/facebook_page/pixel/catalog, it has no single stable
  // identity of its own; its meaning depends entirely on WHICH list it's
  // resolved against (action_type for explicit_action mode,
  // creative_strategy.source for campaign mode — see resolveContentSelector
  // below and resolveCreativeSelection in creativeResolution.js). Module
  // header comments elsewhere claim this follows "the SAME ordinal/
  // confirmed-id contract" as the identity assets, but it never got the
  // matching protection: if THIS call changes action_type or
  // creative_strategy.source without also resending a fresh
  // content_selector, the plain spread above silently carries the OLD
  // selector forward — a `position` that indexed into the PREVIOUS list
  // could then silently apply against the NEW one. Fixed the same way as
  // the ASSET_FIELDS loop: discard the carried-forward selector when the
  // list it refers to changed and no fresh answer arrived this call. Both
  // consumers already degrade safely from there — resolveContentSelector
  // defaults to "most recent" (position 1), resolveCreativeSelection
  // re-asks on genuine ambiguity — neither guesses.
  const contentSelectorProvidedThisCall = requestedChanges?.content_selector !== undefined;
  if (!contentSelectorProvidedThisCall) {
    const priorActionType = prior.strategy.action_type;
    const priorSource = prior.strategy.creative_strategy?.source;
    const newActionType = merged.action_type;
    const newSource = merged.creative_strategy?.source;
    // Round 48 — layout (SINGLE/CAROUSEL) changes content_selector's own
    // MEANING just as much as source does: a single {position}/{confirmedId}
    // pick and a carousel's {positions: [...]}/{confirmedIds: [...]} list
    // are not interchangeable, so a selector carried forward across a
    // layout change (same reasoning as the source check already here)
    // would misapply just as badly as a stale position indexing into the
    // wrong candidate list.
    const priorLayout = prior.strategy.creative_strategy?.layout || "SINGLE";
    const newLayout = merged.creative_strategy?.layout || "SINGLE";
    if (priorActionType !== newActionType || priorSource !== newSource || priorLayout !== newLayout) {
      if (prior.strategy.content_selector !== undefined) {
        discarded.push({
          field: "content_selector",
          requestedValue: prior.strategy.content_selector,
          priorValue: prior.strategy.content_selector,
          reason: priorActionType !== newActionType ? "content_selector_dropped_action_type_changed" : "content_selector_dropped_source_or_layout_changed",
        });
      }
      delete merged.content_selector;
    }
  }
  return { merged, discarded };
}

// A strategy that only reasons about a fixed piece of content ("boost my
// latest Facebook post") never invents a raw id — content_selector refers
// to it ORDINALLY against the business snapshot's own recentContent list
// (which the model already saw via get_business_snapshot), or by an id the
// snapshot already confirmed. Resolved here, once, at build time, into the
// real id the executor will actually use — never re-guessed later.
function resolveContentSelector(strategy, snapshot) {
  if (strategy.mode !== "explicit_action") return { contentId: null, contentError: null };
  const selector = strategy.content_selector || {};
  if (selector.attachedMediaRef) return { contentId: selector.attachedMediaRef, contentError: null };
  // Round 37 fix (live production report: a boosted post was picked
  // silently, no candidate list, no confirmation — five real posts
  // available). BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST used to resolve
  // here by defaulting content_selector.position to 1 whenever unset,
  // with NO ambiguity handling and NO independent verification against
  // the user's own words at all. They now go through the SAME
  // resolveCreativeSelection (creativeResolution.js) candidate-list/
  // pendingCreative pipeline campaign mode already uses — see the caller
  // (runBuildOrRevise below), which synthesizes an EXISTING_PAGE_POST/
  // EXISTING_INSTAGRAM_POST creative_strategy for exactly these two
  // action types and folds the result's contentId in directly. This
  // function is left with only the one case that's genuinely never
  // ambiguous: a specific file the user attached in this chat.
  return { contentId: null, contentError: null };
}

function objectiveLabel(objective) {
  return {
    OUTCOME_SALES: "Website Purchases", OUTCOME_TRAFFIC: "Traffic", OUTCOME_LEADS: "Leads",
    OUTCOME_ENGAGEMENT: "Engagement", OUTCOME_AWARENESS: "Awareness", OUTCOME_APP_PROMOTION: "App Promotion",
  }[objective] || objective;
}

// Round 58 — the campaign name the executor creates in Meta (executor.js)
// as ONE shared formula, so the name the user approves in the recommendation
// text can never drift from the name that actually lands in Ads Manager.
// business_goal is the user's own goal text (e.g. "Website Purchases"); the
// objective is the raw enum Meta itself uses, defaulting exactly the way
// executeExplicitAction does when a strategy carries no objective.
export function campaignNameForStrategy(strategy) {
  const objective = strategy.recommended_objective || "OUTCOME_ENGAGEMENT";
  return `${strategy.business_goal} — ${objective}`;
}

const BUDGET_BASIS_EXPLANATION = {
  USER_PROVIDED: "as you specified",
  SAVED_POLICY: "based on your saved budget policy",
  HISTORICAL_PERFORMANCE: "based on your account's historical spend",
  HEURISTIC_STARTING_TEST: "as a conservative starting test budget",
};

// Step 11 — the ONLY thing the customer ever sees: no raw JSON, no
// internal ids, no schema names, no plan/strategy id.
// Live bug (round 30): this rendered a bare number ("500/day") with no
// currency at all — the backend text itself was never wrong, but with
// nothing telling the model what currency that number is actually in, it
// defaulted to "$" in its own prose on a real PKR account. Now renders the
// REAL resolved ad account's currency code (captured at build/revise time
// — see assetResolution.js/businessSnapshot.js) directly in the backend
// text itself, so there's no gap left for the model to fill with a guess.
// Falls back to the old bare-number rendering only when the currency
// genuinely isn't known yet (no ad account resolved).
function formatBudgetLine(strategy, names) {
  if (strategy.budget_daily == null) return "Not yet set — needs your input";
  const basis = BUDGET_BASIS_EXPLANATION[strategy.budget_basis] || "basis not specified";
  const amount = names.adAccountCurrency ? `${names.adAccountCurrency} ${strategy.budget_daily}/day` : `${strategy.budget_daily}/day`;
  return `${amount} (${basis})`;
}

// Live bug (round 31): the schema has ALWAYS had a goal_alignment field
// (literal_request/likely_business_outcome/recommendation_differs_from_
// literal_request) — designed exactly for "the user asked for traffic,
// the recommendation is sales instead" (checkGoalAlignmentPolicy/
// checkLiteralGoalSubstitutionPolicy above can both require it be SET —
// but nothing here ever rendered it into the text the customer actually
// reads. A policy check on a schema field only proves the model typed
// something into a property; it never guaranteed the visible
// recommendation actually explains the swap in its own prose. Rendered
// deterministically here so the acknowledgment reaches the customer
// regardless of whether the model's own reasoning_summary happens to
// restate it.
function formatGoalAlignmentNote(strategy) {
  if (!strategy.goal_alignment?.recommendation_differs_from_literal_request) return null;
  const { literal_request, likely_business_outcome } = strategy.goal_alignment;
  if (!literal_request && !likely_business_outcome) return null;
  const parts = [];
  if (literal_request) parts.push(`You asked for: ${literal_request}.`);
  parts.push(`Recommending ${objectiveLabel(strategy.recommended_objective)} instead${likely_business_outcome ? ` — ${likely_business_outcome}` : "."}`);
  return parts.join(" ");
}

// Round 42 fix — live bug (see the pixelName carry-forward fixes above):
// when a display NAME lookup fails for any reason, the summary line must
// never claim the field is unresolved/none if a real id WAS actually
// resolved — a wrong-looking id is still honest and visible; "(none)"/
// "(not resolved)" actively denies a value the customer needed to see
// before approving. Falls back to the emptyLabel only when there's truly
// no id either. Applied to Ad Account/Facebook Page/Pixel — the three
// summary lines that show a resolved NAME with an id behind it.
// Destination URL doesn't share this shape (it displays the raw value
// itself, no separate name/id split), so it's untouched.
//
// Round 43 fix — live bug: a name is arbitrary user text set in Meta's own
// UI (Events Manager, Page settings) and can be anything, including a
// duplicate of another field entirely — a production Pixel was literally
// named after the store's own URL ("https://beautybees.pk/"), making the
// Pixel and Destination URL summary lines show the identical string with
// the actual Pixel id nowhere visible. Two connected Pages with
// near-identical names (Beautybeespk / BeautyBees.pk) have the same
// problem. The id is what's actually unique and identifiable; the name is
// just a label. Shown together whenever both are known — name first
// (still the more human-readable lead) with the id alongside for real
// disambiguation, never the id alone dropping the name a user actually
// recognizes.
// Stream D — a Meta-side display name is arbitrary user text and can be a
// URL ("https://beautybees.pk/") or a duplicate of another field. It must
// NEVER be rendered where an identifier belongs. A URL-looking name is
// dropped entirely (the id alone identifies the asset); a name is only
// ever a human-readable label next to a real id.
function isUrlLikeName(value) {
  if (typeof value !== "string") return false;
  const v = value.trim();
  if (/^https?:\/\//i.test(v)) return true;
  if (/^www\./i.test(v)) return true;
  // Bare domain: "beautybees.pk", "beautybees.pk/" — but NOT a plain word
  // with no dot ("Beautybeespk"), which is a legitimate display name.
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\/?$/i.test(v)) return true;
  return false;
}

function isNumericMetaId(value) {
  return typeof value === "string" ? /^\d+$/.test(value.trim()) : typeof value === "number" && Number.isInteger(value);
}

function assetSummaryValue(name, id, emptyLabel) {
  const safeId = isNumericMetaId(id) ? String(id).trim() : (id || null);
  // Test-stage fix (round 43 vs Stream D): a name is only a problem when
  // it stands ALONE as the identifier — that was the live bug (a Pixel
  // named "https://beautybees.pk/" rendering identically to the
  // Destination URL line, id nowhere visible). With a real id present,
  // the name is a useful human label AND the id is what disambiguates:
  // "BeautyBees.pk (222)" tells the user which of two near-identical
  // Pages this is, while a bare "222" hides it. Stream D's version
  // dropped URL-like names even beside an id, which both hid the label
  // and broke the round-43 tests. The no-id case below is unchanged: a
  // bare URL-like name with no id is still never rendered.
  if (safeId) return name ? `${name} (${safeId})` : safeId;
  // A URL-looking name with no id is NOT a value — it is the absence of
  // one. Returning it would print "Pixel: https://…" with no id, the
  // exact live bug. Fall through to the empty label.
  return emptyLabel;
}

// Pixel-specific: the label is always "Pixel <id>" (never a name alone),
// and the three states a user must be able to tell apart are spelled out:
// resolved / connected-but-unresolved / none connected at all.
export function pixelSummaryValue({ pixelName, pixelId, anyPixelExists, pixelAmbiguous }) {
  const safeId = isNumericMetaId(pixelId) ? String(pixelId).trim() : null;
  // Same round-43 correction as assetSummaryValue above: with a real id,
  // the name is shown beside it whatever it looks like
  // ("https://beautybees.pk/ (1241102478031429)" is distinguishable from
  // the Destination URL line precisely BECAUSE the id is there); only a
  // name with NO id is ever suppressed.
  if (safeId) return pixelName ? `${pixelName} (${safeId})` : safeId;
  if (pixelAmbiguous) return "(multiple Pixels connected — none chosen yet)";
  if (anyPixelExists) return "(connected, but not resolved for this campaign)";
  return "(none — no Pixel connected, so purchases cannot be tracked)";
}

// Stream C: the Creative line is backend-rendered from the RESOLVED creative
// (real id + real caption/product + real date), never from the model's free-text
// creative_strategy.description — a description can claim anything ("Maybelline
// post") while the resolved id points at a different real post (Patrick Ta).
// When no creative is resolved yet, the line says so plainly and names the open
// question instead of inventing a description.
function formatCreativeLine(strategy, creative) {
  if (!creative) {
    const open = (strategy.unresolved_questions || []).find((q) => q.startsWith("Which ") || q.startsWith("To confirm —"));
    // Stream D (test stage): the open question is rendered here a SECOND
    // time (the questions list below already strips it) — without the
    // strip, markdown inside the question (e.g. a post caption carrying
    // "**Sale**") leaked into the recommendation verbatim.
    return open ? `Creative: Not yet chosen — ${stripMarkdownForDisplay(open)}` : "Creative: Not yet chosen";
  }
  if (creative.source === "EXISTING_PAGE_POST" || creative.source === "EXISTING_INSTAGRAM_POST") {
    const label = creative.source === "EXISTING_PAGE_POST" ? "Facebook post" : "Instagram post";
    // Stream D (test stage): same leak for a RESOLVED post — the caption
    // excerpt is real Meta data, but the recommendation is plain text, so
    // markdown markers in it would show literally. Stripped at render
    // time only; the stored caption is untouched.
    const caption = creative.captionExcerpt ? `"${stripMarkdownForDisplay(creative.captionExcerpt)}"` : "(no caption)";
    const date = creative.publishedDate ? `, posted ${creative.publishedDate}` : "";
    return `Creative: ${label} ${caption} (id ${creative.contentId}${date}, ${creative.priceInfo?.display || "price not listed"}${creative.permalink ? `, ${creative.permalink}` : ""})`;
  }
  if (creative.source === "PRODUCT_IMAGE" && creative.layout !== "CAROUSEL") {
    return `Creative: Product image "${creative.productName || "unknown product"}" (id ${creative.productId || creative.contentId || "unknown"}, ${creative.priceInfo?.display || "price not listed"})`;
  }
  if (creative.layout === "CAROUSEL") return "Creative: Carousel — see card list below.";
  return `Creative: ${stripMarkdownForDisplay(strategy.creative_strategy?.description || creative.source)}`;
}

// Stream D — formatRecommendation renders the customer-facing reply. Its
// own lines are plain text, but reasoning_summary/assumptions/unresolved
// questions/creative description are MODEL-AUTHORED and can arrive with
// raw markdown (**bold**, ## headings, `code`, [text](url)). Strip the
// markers at render time only — the stored strategy keeps the original
// text, so validation/diagnostics still see exactly what the model sent.
// Deliberately narrow: this removes formatting characters, never words.
function stripMarkdownForDisplay(value) {
  if (typeof value !== "string") return value;
  return value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\n)#{1,6}\s+/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(^|\n)\s*[-*]\s+/g, "$1• ");
}

function formatRecommendation(strategy, names, resolved, creative, opts = {}) {
  if (strategy.mode === "explicit_action") {
    const actionLabel = {
      BOOST_FACEBOOK_POST: "boost your most recent Facebook post",
      BOOST_INSTAGRAM_POST: "boost your most recent Instagram post",
      USE_ATTACHED_IMAGE: "run the image you attached as an ad",
      USE_ATTACHED_VIDEO: "run the video you attached as an ad",
    }[strategy.action_type] || "run this as an ad";
    const budgetLine = formatBudgetLine(strategy, names);
    // Round 40 — per-user defaults (ad account/Page/Pixel/destination URL)
    // are used SILENTLY, never asked about again once learned — visibility
    // in this summary is the only thing standing between a stale/wrong
    // default and an approved campaign built on it, so all four always
    // appear here, not just when freshly resolved this turn.
    const lines = [
      `I'll ${actionLabel}.`,
      ``,
      // Round 58 — the campaign name, exactly as it will be created in Meta
      // (campaignNameForStrategy, shared with the executor) — the user
      // approves a name they can actually see, never a nameless strategy.
      `Campaign: ${campaignNameForStrategy(strategy)}`,
      `Ad Account: ${assetSummaryValue(names.adAccountName, resolved?.adAccountId, "(not resolved)")}`,
      `Facebook Page: ${assetSummaryValue(names.pageName, resolved?.pageId, "(not resolved)")}`,
      ...(names.instagramUsername ? [`Instagram: @${names.instagramUsername}`] : resolved?.instagramId ? [`Instagram: connected (id ${resolved.instagramId})`] : []),
      `Pixel: ${pixelSummaryValue(opts.pixelState || { pixelName: names.pixelName, pixelId: resolved?.pixelId, anyPixelExists: Boolean(resolved?.pixelId), pixelAmbiguous: false })}`,
      `Destination URL: ${strategy.destination_url || "(not set)"}`,
      formatCreativeLine(strategy, creative),
      `Budget: ${budgetLine}`,
      `Status: Paused (won't spend until you approve)`,
      ``,
      `Why:`,
      stripMarkdownForDisplay(strategy.reasoning_summary),
    ];
    if (strategy.unresolved_questions?.length) {
      lines.push(``, `Before I can build this, I need you to confirm:`);
      for (const q of strategy.unresolved_questions) lines.push(`- ${stripMarkdownForDisplay(q)}`);
    } else {
      lines.push(``, `Approve this to proceed.`);
    }
    if (opts.discardedFields?.length) {
      lines.push(``, `Not applied — I couldn't change these as asked:`);
      for (const d of opts.discardedFields) lines.push(`- ${d.field}: kept the previous value (${d.reason}).`);
    }
    return lines.join("\n");
  }

  const genderLabel = { ALL: "All genders", MALE: "Men", FEMALE: "Women" }[strategy.gender] || strategy.gender;
  const budgetLine = formatBudgetLine(strategy, names);
  const placementsLabel = strategy.placements === "ADVANTAGE_PLUS" ? "Advantage+ (automatic)" : (strategy.manual_placements || []).join(", ");
  const goalAlignmentNote = formatGoalAlignmentNote(strategy);
  const lines = [
    `Based on your store, Meta account, and available business data, I recommend:`,
    ``,
    // Round 58 — the campaign name, exactly as it will be created in Meta
    // (campaignNameForStrategy, shared with the executor) — the user
    // approves a name they can actually see, never a nameless strategy.
    `Campaign: ${campaignNameForStrategy(strategy)}`,
    `Goal: ${objectiveLabel(strategy.recommended_objective)}`,
  ];
  if (goalAlignmentNote) lines.push(goalAlignmentNote);
  lines.push(
    `Audience: ${genderLabel} ${strategy.age_min}–${strategy.age_max}`,
    `Location: ${strategy.locations.join(", ")}`,
    `Strategy: ${strategy.targeting_approach.replace(/_/g, " ").toLowerCase()}`,
    `Placements: ${placementsLabel}`,
    `Optimization: ${strategy.optimization_event.replace(/_/g, " ").toLowerCase()}`,
    formatCreativeLine(strategy, creative),
    // Stream A — backend-rendered creative facts (never the model's
    // prose alone): the real post id, its real caption excerpt, and the
    // real linked product if any. This is what the user actually
    // approves — a fabrication that survived every earlier check would
    // still be visible here as the wrong caption/product before any
    // money is spent. Only rendered when a post creative was actually
    // resolved; otherwise the description line above stands alone.
    ...(creative && (creative.source === "EXISTING_PAGE_POST" || creative.source === "EXISTING_INSTAGRAM_POST")
      ? [`Creative post: ${creative.source === "EXISTING_PAGE_POST" ? "Facebook" : "Instagram"} post ${creative.postId || creative.contentId}${creative.captionExcerpt ? ` — "${creative.captionExcerpt}"` : ""}${creative.linkedProduct?.name ? ` (about: ${creative.linkedProduct.name})` : " (no product linked to this post)"}`]
      : []),
    // Round 48 — deterministic, backend-rendered card list for a carousel
    // (never the model's own free-text description alone) so the stated
    // default rule and the real per-card name/price actually reach the
    // text the user approves — same principle as formatGoalAlignmentNote/
    // assetSummaryValue elsewhere in this function: a fact this important
    // is never left to the model's prose to restate faithfully.
    ...formatCarouselCreativeLines(creative),
    `Budget: ${budgetLine}`,
    // Round 40 — per-user defaults are used SILENTLY and never re-asked
    // about — this summary is the only place a stale/wrong default
    // becomes visible before approval, so Ad Account/Pixel/Destination URL
    // always appear here, not just when freshly resolved this turn.
    `Ad Account: ${assetSummaryValue(names.adAccountName, resolved?.adAccountId, "(not resolved)")}`,
    `Facebook Page: ${assetSummaryValue(names.pageName, resolved?.pageId, "(not resolved)")}`,
    `Pixel: ${pixelSummaryValue(opts.pixelState || { pixelName: names.pixelName, pixelId: resolved?.pixelId, anyPixelExists: Boolean(resolved?.pixelId), pixelAmbiguous: false })}`,
    `Destination URL: ${strategy.destination_url || "(not set)"}`,
  );
  if (names.instagramUsername) lines.push(`Instagram: @${names.instagramUsername}`);
  else if (resolved?.instagramId) lines.push(`Instagram: connected (id ${resolved.instagramId})`);
  lines.push(`Status: Paused (won't spend until you approve)`);
  lines.push(``, `Why:`, stripMarkdownForDisplay(strategy.reasoning_summary));
  if (strategy.assumptions?.length) {
    lines.push(``, `Assumptions made:`);
    for (const a of strategy.assumptions) lines.push(`- ${stripMarkdownForDisplay(a)}`);
  }
  if (strategy.unresolved_questions?.length) {
    lines.push(``, `Before I can build this, I need you to confirm:`);
    for (const q of strategy.unresolved_questions) lines.push(`- ${stripMarkdownForDisplay(q)}`);
  } else {
    lines.push(``, `Approve this strategy or tell me what you'd like changed.`);
  }
  if (opts.discardedFields?.length) {
    lines.push(``, `Not applied — I couldn't change these as asked:`);
    for (const d of opts.discardedFields) lines.push(`- ${d.field}: kept the previous value (${d.reason}).`);
  }
  return lines.join("\n");
}

// Stream C (§1.3 fallback): derive the dispatcher's "which question is this
// answer for?" verdict from the STORED prior row when no explicit claimedBy
// was passed (model tool calls never pass one — see runBuildOrRevise). The
// verdict is "creative" only when a creative question is genuinely open on
// the prior row (stored creativeCandidates, or a pendingCreative) AND this
// turn's message matches one of the candidates that question showed — the
// same matcher the dispatcher uses, with the same shown-ids scoping. Any
// other message (or no prior row) yields null, and verifyUserProvidedBudget
// behaves exactly as before.
function deriveClaimedByFromPriorStored(priorStored, userMessage) {
  if (!priorStored || typeof userMessage !== "string") return null;
  const resolvedAssets = priorStored.resolvedAssets || {};
  const candidates = resolvedAssets.creativeCandidates;
  if ((!Array.isArray(candidates) || !candidates.length) && !resolvedAssets.pendingCreative) return null;
  const pendingQuestion = Array.isArray(resolvedAssets.pendingQuestions)
    ? resolvedAssets.pendingQuestions.find((q) => q.kind === "creative_candidates" || q.kind === "pending_creative")
    : null;
  const refs = Array.isArray(candidates) && candidates.length
    ? candidates
    : [{ id: resolvedAssets.pendingCreative.candidate.id, label: resolvedAssets.pendingCreative.candidate.captionExcerpt || resolvedAssets.pendingCreative.candidate.name || null }];
  // Same scoping rule as resolveCreativeSelection: a pending_creative
  // entry names only the single candidate being confirmed; a fresh pick
  // refers to the full list (refs), never just that one id.
  const matched = matchCreativeCandidateId(userMessage, refs, {
    questionPending: true,
    candidateIdsShown: pendingQuestion?.kind === "pending_creative" ? refs.map((r) => r.id) : (pendingQuestion?.candidateIds || null),
  });
  return matched ? "creative" : null;
}

async function runBuildOrRevise({ userId, conversationId, accessToken, requestedChanges, userMessage, explicitAssetChangesInput, revisionOf, priorStored, freshResearchRequired, claimedBy, claimedCreativeId }) {
  const explicitAssetChanges = new Set(Array.isArray(explicitAssetChangesInput) ? explicitAssetChangesInput.filter((f) => ASSET_FIELDS.includes(f)) : []);
  // Stream C: the model's own tool-call parameters can never write
  // pendingQuestions — it is backend-authored only (runBuildOrRevise writes
  // it at storage time; the orchestrator pre-loops read it). Strip any
  // model-supplied value here, before the merge, same as explicitAssetChanges
  // is allow-listed — mergeForRevision must never merge it in.
  if (requestedChanges && typeof requestedChanges === "object") {
    const { pendingQuestions: _ignoredPendingQuestions, pendingQuestion: _ignoredPendingQuestion, ...rest } = requestedChanges;
    requestedChanges = rest;
  }
  // Diagnostic (round 31 live bug: a revise_strategy call answering an
  // open Pixel-ambiguity question kept re-hitting the SAME question in a
  // loop) — the raw call parameters, before any merge/normalization, so a
  // future incident is diagnosable directly from this line rather than
  // inferred from the final stored row.
  if (traceEnabled && revisionOf) {
    trace("revise_strategy request", { conversationId, revisionOf, requestedChangesPixelRef: requestedChanges?.pixel?.ref ?? null, explicitAssetChangesInput: explicitAssetChangesInput || [] });
  }

  const { merged: mergedFromRevision, discarded: mergeDiscarded } = priorStored
    ? mergeForRevision(priorStored, requestedChanges, explicitAssetChanges)
    : { merged: requestedChanges, discarded: [] };
  let merged = mergedFromRevision;

  // Stream C: the dispatcher's verdict for this turn ("creative" | "budget" |
  // null) — threaded from the orchestrator pre-loops via the claimedBy
  // parameter. Model tool calls cannot pass it (orchestrator-only parameter,
  // never model-settable — see reviseStrategy below), so when it is absent,
  // derive the same verdict here from the STORED prior row: if a creative
  // question is open on the prior row and this message matches one of its
  // shown candidates, the bare number belongs to the creative question — a
  // USER_PROVIDED budget claim for that same number is then downgraded by
  // verifyUserProvidedBudget below instead of verified.
  const effectiveClaimedBy = claimedBy ?? deriveClaimedByFromPriorStored(priorStored, userMessage);

  // Round 63 (live bug, Nov 20 2026): a bare number answering a numbered
  // product list ("40" for product #40, Manyo Herb Green Cleansing Oil)
  // must never become the daily budget — but it did, via the model's OWN
  // revise call later in the same turn. The dispatcher and the creative
  // pre-loop already claim "40" for the creative question, and the
  // pre-loop saves the pick — but by the time the model calls
  // revise_strategy, the creative question is already cleared, so the
  // budget question looks like the sole open question and the same raw
  // "40" is re-read as a budget answer. Two facts about the PRIOR row
  // tell this call the number is already spent, and both are consulted
  // here, before anything downstream trusts a budget claim:
  //   (a) a creative question is still open on the prior row (a stored
  //       candidate list, or a pick awaiting confirmation) — a bare
  //       number replying to it is a pick, never a budget;
  //   (b) the prior row records that the number was already spent as a
  //       pick (consumedBareNumberForCreative, written below when this
  //       call itself resolves a pick from a bare number — the pre-loop's
  //       revise does exactly that, so the model's later call in the
  //       same turn finds the marker waiting for it).
  // Both are scoped to a budget that was UNSET before this call, so a
  // previously verified budget is never touched. A bare number in a LATER
  // turn is a new message: the marker lives only on the row that set it
  // (resolvedAssets is rebuilt fresh on every stored row, never carried
  // forward), so it cannot block a genuine later budget answer.
  const priorBudgetWasUnset = priorStored?.strategy?.budget_daily == null;
  const creativeQuestionOpenOnPrior = Boolean(
    (Array.isArray(priorStored?.resolvedAssets?.creativeCandidates) && priorStored.resolvedAssets.creativeCandidates.length > 0)
    || priorStored?.resolvedAssets?.pendingCreative,
  );
  // The prior row's shown list size (1 while a single pick awaits
  // confirmation): a bare number larger than this can never be a list
  // position, so it stays a budget answer (the round-57 >=100 rule).
  const creativeCandidateCount = Array.isArray(priorStored?.resolvedAssets?.creativeCandidates)
    ? priorStored.resolvedAssets.creativeCandidates.length
    : (priorStored?.resolvedAssets?.pendingCreative ? 1 : 0);
  const bareAnswerThisMessage = bareNumberAnswerFromMessage(userMessage);
  const markerNumber = priorStored?.resolvedAssets?.consumedBareNumberForCreative;
  const blockedBareNumber = priorBudgetWasUnset
    && typeof markerNumber === "number"
    && bareAnswerThisMessage === markerNumber
    ? markerNumber : null;
  const bareAnswerIsPlausiblePick = bareAnswerThisMessage != null
    && creativeCandidateCount > 0 && bareAnswerThisMessage <= creativeCandidateCount;
  const bareNumberIsCreativePick = priorBudgetWasUnset && bareAnswerThisMessage != null
    && (blockedBareNumber != null || (creativeQuestionOpenOnPrior && bareAnswerIsPlausiblePick));
  // What this call itself spends as a creative pick, recorded for the
  // next call in this turn (see (b) above). Only a bare-number pick
  // sets it; a name-based pick ("Maybelline Serum Matte Lipstick") has
  // no bare number to spend, so the marker stays null.
  const consumedBareNumberForCreative = effectiveClaimedBy === "creative" && bareAnswerThisMessage != null
    ? bareAnswerThisMessage : null;

  // Budget provenance verification (Step 4) — BEFORE anything downstream
  // trusts an USER_PROVIDED claim. Checked against the RAW requestedChanges
  // (this call's own assertion), not the merged object, so a revision that
  // silently carries forward an ALREADY-verified USER_PROVIDED budget
  // (this turn didn't even mention budget) isn't re-flagged.
  merged = verifyUserProvidedBudget(requestedChanges, merged, userMessage, { claimedBy: effectiveClaimedBy, creativeQuestionOpen: creativeQuestionOpenOnPrior, creativeCandidateCount, blockedBareNumber });
  // Round 63 (same block, non-USER_PROVIDED path): verifyUserProvidedBudget
  // only ever sees USER_PROVIDED claims, but the model can assert the pick
  // number as a budget with any basis — or none at all. A budget asserted
  // in THIS call, from the spent pick number, while the budget was unset
  // before, is cleared whatever basis it carries: a bare-number message
  // can never set a budget. An explicit money form ("Rs 750 per day",
  // "750/day", "change the budget to 750/day") is never a bare number,
  // so it is untouched by this.
  if (bareNumberIsCreativePick
    && typeof requestedChanges?.budget_daily === "number"
    && requestedChanges.budget_daily === bareAnswerThisMessage) {
    merged = { ...merged, budget_daily: null };
  }

  const { strategy: aliasNormalized, appliedAliases } = normalizeStrategyEnumAliases(merged);
  const ctaResolved = deriveCtaIfMissing(aliasNormalized);
  const approvalResolved = deriveApprovalRequiredIfMissing(ctaResolved);
  // For a revision, mergeForRevision() above already carries facebook_page/
  // ad_account forward from the prior strategy unless explicitAssetChanges
  // says otherwise, so this only ever actually fires on a fresh build_strategy
  // call where the model itself omitted the field.
  const assetRefsResolved = deriveDefaultAssetRefsIfMissing(approvalResolved);
  // Live bug (round 18): the model kept omitting budget_daily from its
  // build_strategy/revise_strategy call even on the turn RIGHT AFTER the
  // user had just typed a number ("500/day") in direct response to being
  // asked for one — re-asking the same question the user had already
  // answered, in a loop. Safe to fill in ONLY because the number comes
  // straight from the user's own current message (see
  // deriveBudgetFromUserMessageIfMissing's comment) — never invented.
  // Stream C (§1.2): a bare number is a budget ONLY when budget is the sole
  // open question on the PRIOR row (no creative question pending, exactly one
  // open question, and it is the budget question). A fresh build has no prior
  // row, so a first-turn bare "500" alone is NOT a budget — the model itself
  // must set budget_daily/USER_PROVIDED in the same call (verified separately
  // by verifyUserProvidedBudget above). This is intentional: on a fresh build
  // there is no stored budget question to answer.
  const priorQuestions = priorStored?.strategy?.unresolved_questions || [];
  const budgetIsSoleOpenQuestion = priorStored
    && priorStored.strategy?.budget_daily == null
    && !priorStored.resolvedAssets?.creativeCandidates?.length
    && !priorStored.resolvedAssets?.pendingCreative
    && priorQuestions.length === 1
    && priorQuestions[0] === "What daily budget would you like for this?";
  // Round 63: the bare-number fallback is off when this message's number
  // is a creative pick (see the block above) — after the pick, the budget
  // question may look like the sole open question, which is exactly how
  // the fallback re-read "40" as PKR 40/day. Currency-prefixed and
  // "/day"-suffixed forms still derive (the pattern branch inside
  // deriveBudgetFromUserMessageIfMissing is unaffected by this flag).
  const budgetFromMessageResolved = deriveBudgetFromUserMessageIfMissing(assetRefsResolved, userMessage, { allowBareNumber: budgetIsSoleOpenQuestion && !bareNumberIsCreativePick });
  // Live bug (round 22): "Missing required field 'countries'" hard-
  // rejected an otherwise-complete strategy — locations (e.g. "Pakistan")
  // was present, countries (the real ISO codes) was not. Only fires when
  // every location name maps unambiguously to a known country.
  const countriesResolved = deriveCountriesFromLocationsIfMissing(budgetFromMessageResolved);
  // Live bug (user-reported follow-up): the derivation above only helps
  // when the model supplied `locations` but omitted `countries` — it does
  // nothing when the model supplies NEITHER, which is what a live report
  // hit ("use one of my facebook page posts as the ad," no location
  // wording at all, 3 identical rejections). Falls back to the store's
  // own real, already-connected country (getStoreCountryForFallback,
  // businessSnapshot.js) — never invented, and never overrides a value
  // the model (or the user) actually supplied: only fires when BOTH
  // locations and countries are absent. If the store's country is
  // missing or ambiguous, getStoreCountryForFallback returns null and
  // this falls straight through to the existing "Missing required field"
  // rejection — advertising in the wrong country is worse than asking.
  const needsStoreCountryFallback = (!Array.isArray(countriesResolved.locations) || !countriesResolved.locations.length)
    && (!Array.isArray(countriesResolved.countries) || !countriesResolved.countries.length);
  const fallbackStoreCountry = needsStoreCountryFallback ? await getStoreCountryForFallback(userId) : null;
  const storeCountryResolved = fallbackStoreCountry
    ? { ...countriesResolved, locations: [fallbackStoreCountry], countries: [fallbackStoreCountry] }
    : countriesResolved;
  if (traceEnabled && fallbackStoreCountry) {
    trace("strategy locations/countries derived from store's own connected country (missing from model output entirely)", { conversationId, derivedCountry: fallbackStoreCountry });
  }
  // Live bug (round 24): "Missing required field 'reasoning_summary'" hard-
  // rejected a strategy right after the model recovered from a wrong-tool
  // attempt (execute_strategy with no active strategy -> falling back to
  // build_strategy), where it appears to deprioritize a field it may have
  // already reasoned through moments earlier. reasoning_summary is a
  // templated restatement of already-decided facts (see
  // repairSalesReasoningSummary below), not a unique judgment call, so a
  // missing summary is just the most extreme case of "wrong" — fixable the
  // same mechanical way, before structural validation ever sees it.
  const reasoningSummaryResolved = deriveReasoningSummaryIfMissing(storeCountryResolved);
  // Live bug (round 26): "Missing required field 'evidence_used'" hard-
  // rejected a strategy the same way — evidence_used (and the identically-
  // shaped assumptions) is explicitly allowed to be an empty array by its
  // own validation rule below, so an omitted value and an explicit []
  // mean the same thing structurally. Never invents evidence — only fills
  // in when the field is truly absent.
  const emptyArrayFieldsResolved = deriveEmptyArrayFieldsIfMissing(reasoningSummaryResolved);
  let normalized = capHeuristicBudget(emptyArrayFieldsResolved);
  // "campaign" is the default mode everywhere downstream — set it
  // explicitly on the object itself (not just as a local default inside
  // validateStrategyStructure) so every later `strategy.mode === "campaign"`
  // check (the ambiguous-Pixel unresolved_questions injection below,
  // content-selector resolution, etc.) behaves consistently regardless of
  // whether the caller bothered to set it.
  if (!normalized.mode) normalized = { ...normalized, mode: "campaign" };
  if (traceEnabled && appliedAliases.length) trace("strategy enum normalization", { conversationId, appliedAliases });
  if (traceEnabled && typeof aliasNormalized.approval_required !== "boolean") {
    trace("strategy approval_required defaulted (missing from model output)", { conversationId, defaultedTo: true });
  }
  if (traceEnabled && (assetRefsResolved.facebook_page !== approvalResolved.facebook_page || assetRefsResolved.ad_account !== approvalResolved.ad_account)) {
    trace("strategy asset ref(s) defaulted (missing from model output)", {
      conversationId,
      facebookPageDefaulted: assetRefsResolved.facebook_page !== approvalResolved.facebook_page,
      adAccountDefaulted: assetRefsResolved.ad_account !== approvalResolved.ad_account,
    });
  }
  if (traceEnabled && budgetFromMessageResolved.budget_daily !== assetRefsResolved.budget_daily) {
    trace("strategy budget derived from user message (missing from model output)", { conversationId, derivedBudget: budgetFromMessageResolved.budget_daily });
  }
  if (traceEnabled && countriesResolved.countries !== budgetFromMessageResolved.countries) {
    trace("strategy countries derived from locations (missing from model output)", { conversationId, derivedCountries: countriesResolved.countries });
  }
  if (traceEnabled && reasoningSummaryResolved.reasoning_summary !== storeCountryResolved.reasoning_summary) {
    trace("strategy reasoning_summary defaulted (missing from model output)", { conversationId, derivedReasoningSummary: reasoningSummaryResolved.reasoning_summary });
  }
  if (traceEnabled && (emptyArrayFieldsResolved.evidence_used !== reasoningSummaryResolved.evidence_used || emptyArrayFieldsResolved.assumptions !== reasoningSummaryResolved.assumptions)) {
    trace("strategy evidence_used/assumptions defaulted to [] (missing from model output)", {
      conversationId,
      evidenceUsedDefaulted: emptyArrayFieldsResolved.evidence_used !== reasoningSummaryResolved.evidence_used,
      assumptionsDefaulted: emptyArrayFieldsResolved.assumptions !== reasoningSummaryResolved.assumptions,
    });
  }
  if (traceEnabled && normalized.budget_daily !== budgetFromMessageResolved.budget_daily) {
    trace("strategy heuristic budget cap", { conversationId, original: budgetFromMessageResolved.budget_daily, capped: normalized.budget_daily, cap: MAX_SUGGESTED_DAILY_BUDGET });
  }

  const structural = validateStrategyStructure(normalized);
  if (!structural.valid) {
    // Round 25: dump the actual locations/countries values alongside the
    // error — the error string alone ("Missing required field 'countries'")
    // doesn't say WHY derivation didn't fire, which is what made this bug
    // take an extra round to root-cause. Any future occurrence is now
    // immediately diagnosable from the trace log instead of guessing.
    trace("strategy rejected (structural)", { conversationId, errors: structural.errors, locations: normalized.locations, countries: normalized.countries });
    // Stream C (§3.1): a rejected revision leaves a stored trace — the next
    // turn can tell "asked, rejected, never applied" from "never asked".
    // A failed attempt never supersedes and never becomes the active
    // strategy (separate table; getMostRecentStrategyForConversation reads
    // only meta_v2_strategies).
    const attemptId = insertFailedAttempt({ userId, conversationId, revisionOf: priorStored?.id || null, requestedChanges, discardedFields: mergeDiscarded, errors: structural.errors, userMessage });
    return { ok: false, unresolved: buildUnresolvedIssue(structural.errors), attemptId };
  }

  // Step 6: research is only refreshed when genuinely needed/requested —
  // a revision that doesn't ask for fresh data reuses the snapshot the
  // PRIOR strategy was already built from (still a real, once-fetched
  // trusted snapshot, just not re-fetched again this call).
  const needsFreshSnapshot = !priorStored || freshResearchRequired === true;
  const snapshot = needsFreshSnapshot ? await gatherBusinessSnapshot(userId, { userMessage }) : priorStored.snapshot;

  // Round 35 fix — verify a claimed destination_url against the user's
  // own current words before trusting it (same discipline as
  // verifyUserProvidedBudget above; checked against the RAW requestedChanges,
  // not the merged object, for the identical "this call's own assertion"
  // reason). Never silently ships a cached/suggested storeUrl the user
  // never actually confirmed — see the requirement block below.
  // Round 36 fix — pass the PRIOR stored value too, so a later call that
  // merely re-asserts an already-verified destination_url (never touched
  // by this turn's own message) doesn't get silently wiped back to null.
  normalized = verifyDestinationUrl(requestedChanges, normalized, userMessage, snapshot?.business?.storeUrl, priorStored?.strategy?.destination_url);

  // Round 40 — per-user default destination URL. "Confirmed this turn"
  // means THIS call's own requestedChanges actually claimed a
  // destination_url (never a value merely carried forward from a prior
  // revision via mergeForRevision's generic "any key present overrides"
  // spread, which would otherwise make an old, already-resolved value
  // look like a fresh confirmation on every later revision) AND it
  // survived verifyDestinationUrl above unchanged.
  const destinationUrlConfirmedThisTurn = typeof requestedChanges.destination_url === "string"
    && requestedChanges.destination_url.trim() && normalized.destination_url === requestedChanges.destination_url;

  // Read: applied ONLY when nothing was confirmed or carried forward this
  // call (normalized.destination_url still empty) — an explicit or
  // re-confirmed value from the user's own words this turn always wins
  // over a stored default, never the reverse (same priority order as the
  // Meta-asset resolvers: explicit > saved default). Always visible
  // afterward via the new "Destination URL" summary line below, so a
  // wrong stored default surfaces before approval rather than silently
  // producing a broken campaign — there's no live "does this still exist"
  // check possible for a URL the way there is for a Pixel/Page/ad account,
  // so visibility IS the safety net here.
  if (!normalized.destination_url && userId) {
    const conn = getConnection(userId, "meta_ads");
    const savedDefaultUrl = JSON.parse(conn?.meta || "{}").defaults?.destinationUrl || null;
    if (savedDefaultUrl) normalized = { ...normalized, destination_url: savedDefaultUrl };
  }

  // Write: same shared, independently-verified path as ad account/Page/
  // Pixel (assetResolution.js) — a value is only ever LEARNED as a lasting
  // default when it's independently found, literally, in THIS turn's raw
  // message (userMessageContainsUrl — the exact same literal-substring
  // check verifyDestinationUrl itself already applies for a manually-typed
  // URL), never just because verifyDestinationUrl above already accepted
  // it. That acceptance also allows an AFFIRMED SUGGESTION match ("yes,
  // use that" confirming the store's own URL) with no literal URL in the
  // message to re-check — accepted as a deliberate, narrower scope call
  // this round: that one confirmation shape doesn't teach a default, the
  // campaign itself is entirely unaffected either way.
  if (destinationUrlConfirmedThisTurn && userId && userMessageContainsUrl(userMessage, normalized.destination_url)) {
    learnConnectionDefault(userId, "meta_ads", "destinationUrl", normalized.destination_url);
  }

  // Round 42 fix — live bug: pixelName was missing from this object (every
  // other reused asset's display name — adAccountName, pageName — was
  // already carried forward here), so a revision that reused an
  // already-resolved Pixel via priorResolved (assetResolution.js's own
  // reuse branch — the common case after the FIRST turn that resolves it)
  // never had a name to carry, and the summary fell back to "(none)" even
  // though resolvedPixelId was genuinely set. Resolution itself was never
  // wrong — only this display value was lost on every subsequent turn.
  const priorResolved = priorStored
    ? { adAccountId: priorStored.resolvedAssets.adAccountId, adAccountName: priorStored.resolvedAssets.adAccountName, adAccountCurrency: priorStored.resolvedAssets.adAccountCurrency, pageId: priorStored.resolvedAssets.pageId, pageName: priorStored.resolvedAssets.pageName, instagramId: priorStored.resolvedAssets.instagramId, instagramUsername: priorStored.resolvedAssets.instagramUsername, pixelId: priorStored.resolvedAssets.pixelId, pixelName: priorStored.resolvedAssets.pixelName, catalogId: priorStored.resolvedAssets.catalogId }
    : null;
  const { resolved, names, resolutionErrors, anyPixelExists, usablePixelForSelectedAdAccount, pixelAmbiguous } =
    await resolveStrategyAssets(normalized, { userId, accessToken, priorResolved, explicitAssetChanges, snapshot, userMessage });

  // Round 58 / Phase 1 — account health check (accountHealth.js): before
  // building anything on top of resolved assets, verify the account is
  // actually healthy. Nov 6 2026: the ad account was disabled for a
  // past-due payment and nobody knew for days while code fixes were
  // chased, because the agent built the whole campaign first and only
  // failed at the last Meta write with a cryptic error. A proven problem
  // (disabled account, missing scope, unlinked Page, vanished Pixel)
  // stops the build here with a plain-language issue the owner can act
  // on. Only for strategies that will create a campaign (campaign mode or
  // explicit action), only when an ad account was resolved at all
  // (not-connected keeps the existing handling), and only when asset
  // resolution itself didn't already fail — those errors are reported
  // first below. The check is cached (healthy 5 min, unhealthy 60 s),
  // so a healthy account costs zero extra Meta calls on most turns.
  if ((normalized.mode === "campaign" || normalized.mode === "explicit_action") && resolved.adAccountId && !resolutionErrors.length) {
    const health = await checkAccountHealthCached({ userId, accessToken, adAccountId: resolved.adAccountId, pageId: resolved.pageId, pixelId: resolved.pixelId });
    if (!health.ok) {
      trace("account health check failed — stopping before building", { adAccountId: resolved.adAccountId, issues: health.issues.map((i) => i.code) });
      return { ok: false, unresolved: buildUnresolvedIssue(health.issues.map((i) => ({ field: i.field, message: i.message }))), attemptId: null };
    }
  }

  // Creative selection (Phase 1 follow-up: attach a real ad, not just a
  // Campaign + Ad Set) — same resolution shape as Pixel above: explicit
  // pick wins, then the prior strategy's ALREADY-RESOLVED choice is reused
  // verbatim (contentSelectorProvidedThisCall is checked against the RAW,
  // pre-merge requestedChanges — same "explicit this turn" signal
  // explicitAssetChanges is for identity assets), then a single real
  // candidate auto-resolves, then genuine ambiguity becomes a real
  // question. See creativeResolution.js's header comment for why this
  // deliberately does NOT write back to the account-level defaults record
  // the way Pixel does — content isn't a stable identity.
  const priorCreative = priorStored?.resolvedAssets?.creative || null;
  // Round 34 fix — a pick that was never independently verified against
  // the user's own words (creativeResolution.js's pendingCreative) is
  // read from its OWN separate stored field, never from resolvedAssets.
  // creative — so it can only ever be promoted by a fresh affirmation
  // inside resolveCreativeSelection, never by this reuse-verbatim lookup.
  const priorPendingCreative = priorStored?.resolvedAssets?.pendingCreative || null;
  // Round 44 fix — live bug: a confirmed creative re-opened its
  // confirmation question after a later, completely UNRELATED revision
  // (e.g. "change the gender to female and age to 22-45"). Traced to this
  // exact line: contentSelectorProvidedThisCall only ever checked whether
  // requestedChanges.content_selector was PRESENT, never whether it
  // actually differed from what was already resolved. A model that
  // restates content_selector verbatim while revising something else
  // entirely (a very ordinary thing for a model to do — it isn't told to
  // omit it the way it's told to omit unchanged identity-asset fields)
  // made this line true, which discards resolveCreativeSelection's
  // reuse-verbatim protection (creativeResolution.js) and routes back
  // through full re-verification against THIS turn's raw message — which,
  // being about gender/age, never mentions the post, so the already-
  // confirmed pick fails verification and reverts to pendingCreative. The
  // exact same class of bug round 11 already fixed for ad_account/
  // facebook_page/pixel (mergeForRevision above, ASSET_FIELDS) — "a
  // revision meant to only change audience/budget silently reassigned the
  // ad account and Page because the model happened to restate them" — but
  // content_selector was deliberately left out of that protection (round
  // 33: "it has no single stable identity of its own... its meaning
  // depends entirely on WHICH list it's resolved against"), which is true
  // for INTERPRETING a selector but doesn't hold for asking "is this
  // actually a new answer" — a selector that is byte-for-byte identical to
  // what's already stored can never mean something different this turn.
  // Compared against the PRIOR STRATEGY ROW's own content_selector (never
  // the resolved creative itself, which has already been translated into a
  // different shape) — same JSON.stringify deep-equality discipline
  // diffAgainstPrior already uses (round 38, the build_strategy redirect)
  // — so only a genuinely different selector value counts as "provided
  // this call"; an identical restatement is treated exactly like omitting
  // it, which is what lets the reuse-verbatim branch below apply.
  const contentSelectorRestatedIdentically = requestedChanges?.content_selector !== undefined
    && priorStored?.strategy?.content_selector !== undefined
    && JSON.stringify(requestedChanges.content_selector) === JSON.stringify(priorStored.strategy.content_selector);
  const contentSelectorProvidedThisCall = requestedChanges?.content_selector !== undefined && !contentSelectorRestatedIdentically;
  // Round 37 fix (live production report: explicit_action silently picked
  // a creative with no confirmation — "I'll boost your most recent
  // Facebook post" with five real candidates available, none asked
  // about). BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST used to resolve
  // their content through resolveContentSelector below, which had no
  // ambiguity handling at all and never independently verified a
  // model-supplied content_selector against the user's own words — the
  // exact bug class round 34 already fixed for campaign mode. Rather
  // than port that logic a second time, these two action types now go
  // through the SAME resolveCreativeSelection (creativeResolution.js)
  // candidate-list/pendingCreative pipeline campaign mode uses, by
  // synthesizing the EXISTING_PAGE_POST/EXISTING_INSTAGRAM_POST
  // creative_strategy shape that function expects (never stored on the
  // real strategy — normalized.creative_strategy stays unset for
  // explicit_action everywhere else, exactly as before). USE_ATTACHED_
  // IMAGE/USE_ATTACHED_VIDEO reference a specific chat attachment, never
  // ambiguous, and keep going through resolveContentSelector unchanged.
  const explicitActionCreativeSource = normalized.mode === "explicit_action"
    ? { BOOST_FACEBOOK_POST: "EXISTING_PAGE_POST", BOOST_INSTAGRAM_POST: "EXISTING_INSTAGRAM_POST" }[normalized.action_type] || null
    : null;
  // Stream A — stash the MODEL's own creative identity values BEFORE
  // anything overwrites them (P-A5, below): checkCreativeProductMatchPolicy
  // (P-A4) must compare these pre-overwrite values against the
  // backend-resolved creative, never the overwritten ones.
  const modelAssertedCreative = {
    postId: normalized.creative_strategy?.postId,
    caption: normalized.creative_strategy?.caption,
    linkedProduct: normalized.creative_strategy?.linkedProduct,
  };
  // Test-stage fix (round 44 re-pick): on a revise, `normalized` is the
  // MERGED strategy, so creative_strategy.postId/caption here are usually
  // INHERITED from the prior confirmed creative — not asserted by the
  // model this turn. When the user re-picks ("actually use 2."), the
  // resolution correctly returns 111_2, but the P-A4 check then compared
  // the stale inherited 111_5 against it and hard-rejected a genuine
  // re-pick as a fabrication. A value identical to the prior confirmed
  // creative is staleness, not fabrication — the user's verified re-pick
  // supersedes it, so it is not a model assertion at all. Only a value
  // that is NEITHER the prior creative NOR the resolved one reaches the
  // P-A4 check (a real fabrication still fires there). The caption is
  // cleared with the postId: it belongs to the same stale identity.
  if (priorCreative && modelAssertedCreative.postId
    && (modelAssertedCreative.postId === priorCreative.postId || modelAssertedCreative.postId === priorCreative.contentId)) {
    modelAssertedCreative.postId = undefined;
    modelAssertedCreative.caption = undefined;
  }
  // Stream A — build-time safety net (layer 2). The snapshot-time search
  // (businessSnapshot.js) only knows the product named in the SNAPSHOT
  // call's own message; the product may instead have been named in an
  // earlier turn (now sitting in business_goal / creative_strategy.
  // description) or this may be a revise reusing a stale
  // priorStored.snapshot. If a real product is named, the snapshot's
  // candidates contain no post about it, and this exact product was NOT
  // already deep-searched for this snapshot (productSearch.searched),
  // search now and merge any matches into a shallow copy of the
  // snapshot passed to resolveCreativeSelection below. The stored
  // snapshot row is NOT mutated — the merged copy lives only for this
  // call; the next fresh snapshot re-derives it. If the search finds
  // nothing, resolveCreativeSelection's not-found branch (P-A3c) asks
  // the user — this block never asks anything itself.
  let snapshotForCreative = snapshot;
  {
    const sourceForSearch = normalized.mode === "campaign" ? normalized.creative_strategy?.source : explicitActionCreativeSource;
    if ((sourceForSearch === "EXISTING_PAGE_POST" || sourceForSearch === "EXISTING_INSTAGRAM_POST")) {
      const requestedProductForSearch = parseRequestedProduct({ strategy: normalized, userMessage, snapshot });
      if (requestedProductForSearch) {
        const section = sourceForSearch === "EXISTING_PAGE_POST" ? snapshot?.recentContent?.facebookPosts : snapshot?.recentContent?.instagramPosts;
        const alreadySearched = section?.productSearch?.searched === true && section?.productSearch?.requestedProduct === requestedProductForSearch;
        const alreadyShownMatch = (section?.items || []).some((i) => postMatchesProduct(i, requestedProductForSearch));
        if (!alreadySearched && !alreadyShownMatch) {
          const deep = await searchContentForProduct({
            accessToken,
            pageId: snapshot?.metaAssets?.defaultPage?.id || null,
            instagramAccountId: snapshot?.metaAssets?.instagram?.account?.accountId || null,
            platform: sourceForSearch === "EXISTING_PAGE_POST" ? "facebook" : "instagram",
            productName: requestedProductForSearch,
            sampleProducts: snapshot?.business?.sampleProducts || [],
          });
          const key = sourceForSearch === "EXISTING_PAGE_POST" ? "facebookPosts" : "instagramPosts";
          const priorItems = section?.items || [];
          const seen = new Set(priorItems.map((i) => i.id));
          const mergedItems = [...priorItems];
          for (const m of deep.matched) {
            if (!seen.has(m.id)) { mergedItems.push(m); seen.add(m.id); }
          }
          snapshotForCreative = {
            ...snapshot,
            recentContent: {
              ...snapshot.recentContent,
              [key]: {
                ...section,
                items: mergedItems,
                productSearch: { searched: true, requestedProduct: requestedProductForSearch, matched: deep.matched.length > 0, postsScanned: deep.postsScanned, pagesFetched: deep.pagesFetched, reachedBound: deep.reachedBound },
              },
            },
          };
        }
      }
    }
  }
  // Stream C (§2.1/§2.4): the prior row's stored creative pending-question
  // entry — the ONLY "a question was asked" anchor for selector verification
  // and pendingCreative promotion below. Read ONLY from priorStored, never
  // from the row being built now (a question asked THIS turn cannot be
  // answered by THIS turn's message — the model's own tool-call parameters
  // can never write this record).
  const priorPendingQuestions = Array.isArray(priorStored?.resolvedAssets?.pendingQuestions)
    ? priorStored.resolvedAssets.pendingQuestions : null;
  const creativePendingQuestion = priorPendingQuestions
    ? priorPendingQuestions.find((q) => q.kind === "creative_candidates" || q.kind === "pending_creative") || null
    : null;
  const priorCreativeCandidates = priorStored?.resolvedAssets?.creativeCandidates || null;
  // Promotion of a pendingCreative requires the prior row to actually have
  // an open pending-creative confirmation question (kind "pending_creative"
  // in its stored record). Rows stored before Stream C have no record at
  // all — for those, the presence of the pendingCreative itself is the
  // record (it only exists because the confirmation question was asked).
  // A bare "yes" with a destination-URL question ALSO open claims neither
  // (the dispatcher's ambiguousAffirmation rule, orchestrator/index.js):
  // an embedded, subject-naming phrase ("use that post") still promotes,
  // but a bare word does not.
  const urlQuestionOpenOnPrior = (priorStored?.strategy?.unresolved_questions || [])
    .some((q) => q.startsWith("This campaign needs a destination website URL"));
  const pendingCreativeQuestion = Boolean(priorPendingCreative)
    && (priorPendingQuestions === null || creativePendingQuestion?.kind === "pending_creative")
    && !(urlQuestionOpenOnPrior && messageIsBareCreativeAffirmation(userMessage));
  // Round 59 — a PRODUCT_IMAGE creative question answered by NAMING the
  // product (live bug, Nov 19 2026: "Maybelline Serum Matte Lipstick"
  // re-listed the same 50 products). Two halves, both here so they cover
  // the model-called revise as well as the orchestrator pre-loop:
  // (b) a pre-loop claim (claimedCreativeId) names a product the snapshot
  // doesn't contain — merge it into snapshotForCreative so
  // resolveCreativeSelection can find it instead of rejecting the pick
  // as "not one of the real creative candidates already shown"; (a2) a
  // model-called revise with no selector: resolve the name from the raw
  // message (sample first, then the targeted store search — same token
  // rule everywhere) and synthesise the pick + claim, exactly as the
  // pre-loop does. Round 62 extends (a2) to a FRESH build too (no
  // priorStored): PR #8 fixed name search at the snapshot level only, so
  // a user naming the product in the FIRST message still got the full
  // 51-item list re-asked at strategy level (live Nov 20 bug) — now the
  // named product is the pick straight away and only the ad-text question
  // (if any) stays open. A name that matches NO real product, on a message
  // that actually looks like a bare product name (2+ product keywords,
  // no question mark, no digits, short), becomes namedProductNotFound —
  // an honest not-found question instead of a silent re-list. A message
  // that doesn't look like a bare name (compound reply, question,
  // budget/price in it) falls through to the existing ambiguity path,
  // never a wrong not-found. Appending never mutates the stored snapshot
  // (snapshotForCreative is a fresh shallow copy for this call).
  let effectiveClaimedCreativeId = claimedCreativeId;
  let namedProductNotFound = null;
  if (normalized.mode === "campaign" && normalized.creative_strategy?.source === "PRODUCT_IMAGE") {
    const sampleProductsForCreative = snapshotForCreative.business?.sampleProducts || [];
    const appendNamedProduct = (product) => {
      const current = snapshotForCreative.business?.sampleProducts || [];
      if (current.some((p) => String(p.id) === String(product.id))) return;
      snapshotForCreative = {
        ...snapshotForCreative,
        business: { ...(snapshotForCreative.business || {}), sampleProducts: [...current, { ...product, foundByTargetedSearch: true }] },
      };
    };
    if (typeof claimedCreativeId === "string" && claimedCreativeId) {
      const alreadyInSnapshot = sampleProductsForCreative.some((p) => String(p.id) === claimedCreativeId);
      if (!alreadyInSnapshot) {
        const { product: resolved } = await resolveNamedProductForCreativeAnswer(userId, userMessage, sampleProductsForCreative);
        if (resolved && String(resolved.id) === claimedCreativeId) appendNamedProduct(resolved);
      }
    }
    if (!contentSelectorProvidedThisCall
      && (creativePendingQuestion?.kind === "creative_candidates" || !priorStored)
      && !priorCreative && !priorPendingCreative) {
      const { product: named, matched } = await resolveNamedProductForCreativeAnswer(userId, userMessage, sampleProductsForCreative);
      if (named) {
        appendNamedProduct(named);
        normalized = { ...normalized, content_selector: { confirmedId: String(named.id) } };
        effectiveClaimedCreativeId = String(named.id);
      } else if (!priorStored) {
        // Round 62 — fresh build: a message that names no real product
        // is just a goal statement ("I want more website sales"), never
        // a failed product answer — the honest not-found line below is
        // only meaningful when a creative question was actually open, so
        // it never fires here; the call simply falls through to the
        // normal ambiguity question naming the real candidates.
      } else if (!matched && typeof userMessage === "string"
        && targetedSearchKeywords(userMessage).length >= 2
        && !/[?]/.test(userMessage) && !/\d/.test(userMessage) && userMessage.trim().length <= 120) {
        namedProductNotFound = userMessage.trim();
      }
    }
  }
  // Round 62 — a pick already settled on the prior row is trusted, not
  // re-verified against every later, unrelated message. The live loop's
  // second half: the user picked #51, then gave ad text that never
  // repeated the product name — and the pick was re-verified against THAT
  // message, failed, and demoted back to pending, re-opening the question
  // it had already answered. A pick is "settled" when the prior row
  // already carries the SAME confirmedId, no pick is pending confirmation
  // there, and the candidate question is already closed on it — i.e. the
  // pick was verified once, on the turn it was made, and nothing since
  // has challenged it. Trusting it reuses the round-59 claim path (the
  // claim is orchestrator-only, never model-settable — and here the
  // "claim" is just the prior row's own stored pick, not a new assertion).
  // The same settled state trusts a carried-forward ad-text answer:
  // resolvePrimaryText re-checks the answer against the CURRENT message,
  // so a later unrelated revision would otherwise resurrect the ad-text
  // question even though the answer was already verified against the
  // user's own words on the turn it was given. Only an UNCHANGED answer
  // is trusted — a model-invented different answer still goes through
  // the normal verification against this turn's message.
  const priorSelector = priorStored?.strategy?.content_selector;
  const priorHasCreativeQuestionOpen = (priorStored?.strategy?.unresolved_questions || [])
    .some((q) => q.startsWith("Which ") && q.includes("should I use as the ad's creative?"));
  const settledPickVerified = Boolean(priorSelector?.confirmedId)
    && normalized.content_selector?.confirmedId === priorSelector.confirmedId
    && !priorPendingCreative
    && !priorHasCreativeQuestionOpen;
  if (settledPickVerified && !effectiveClaimedCreativeId) {
    effectiveClaimedCreativeId = String(priorSelector.confirmedId);
  }
  const verifiedPrimaryTextAnswer = settledPickVerified
    && typeof priorSelector?.primaryTextAnswer === "string" && priorSelector.primaryTextAnswer.trim()
    && normalized.content_selector?.primaryTextAnswer === priorSelector.primaryTextAnswer
    ? priorSelector.primaryTextAnswer
    : null;
  const creativeResolution = normalized.mode === "campaign"
    ? resolveCreativeSelection({ strategy: normalized, snapshot: snapshotForCreative, priorCreative, priorPendingCreative, contentSelectorProvidedThisCall, userMessage, pendingQuestion: creativePendingQuestion, pendingCreativeQuestion, priorCreativeCandidates, claimedCreativeId: effectiveClaimedCreativeId, namedProductNotFound, verifiedPrimaryTextAnswer })
    : explicitActionCreativeSource
      ? resolveCreativeSelection({
          strategy: { ...normalized, mode: "campaign", creative_strategy: { source: explicitActionCreativeSource, description: normalized.business_goal || "" } },
          snapshot: snapshotForCreative, priorCreative, priorPendingCreative, contentSelectorProvidedThisCall, userMessage,
          pendingQuestion: creativePendingQuestion, pendingCreativeQuestion, priorCreativeCandidates, explicitAction: true, claimedCreativeId,
        })
      : { creative: null, ambiguousCandidates: [], creativeError: null, needsPrimaryTextQuestion: false, unsupportedSource: false, pendingCreative: null };
  if (creativeResolution.creativeError) {
    resolutionErrors.push({ field: "creative_strategy", message: creativeResolution.creativeError, code: "META_V2_CREATIVE_NOT_FOUND" });
  }
  // Preserves resolveContentSelector's old "no recent posts found" message
  // for the zero-candidates case — resolveCreativeSelection deliberately
  // returns no error there for EXISTING_PAGE_POST/EXISTING_INSTAGRAM_POST
  // (its own comment: checkCreativeSourceAvailabilityPolicy already
  // covers that for campaign mode, with campaign-mode-specific advice —
  // "switch to PRODUCT_IMAGE" — that makes no sense for a boost action,
  // so it's deliberately NOT reused here).
  if (explicitActionCreativeSource && !creativeResolution.creative && !creativeResolution.ambiguousCandidates.length
    && !creativeResolution.pendingCreative && !creativeResolution.creativeError && !creativeResolution.creativeNotFound) {
    const isInstagram = explicitActionCreativeSource === "EXISTING_INSTAGRAM_POST";
    resolutionErrors.push({
      field: "content_selector",
      message: `No recent ${isInstagram ? "Instagram" : "Facebook"} posts were found to boost — check the connected ${isInstagram ? "Instagram account" : "Facebook Page"}.`,
      code: "META_V2_CONTENT_NOT_FOUND",
    });
  }
  // Stream A — backend-populated identity (P-A5): whatever the model
  // wrote in creative_strategy.postId/caption/linkedProduct is
  // overwritten from the backend-resolved candidate (or deleted when
  // nothing resolved). The model's own values are never trusted — a
  // disagreement is caught by checkCreativeProductMatchPolicy (P-A4),
  // which runs later against the PRE-overwrite values stashed above in
  // modelAssertedCreative, so the comparison must happen before this
  // overwrite — see the call-site note in P-A4.
  // Guarded on normalized.creative_strategy existing: explicit_action
  // strategies deliberately carry no creative_strategy at all, and
  // inventing a sourceless one here would corrupt that shape — their
  // resolved creative identity already lives in resolvedAssets.creative.
  if (creativeResolution.creative && (creativeResolution.creative.source === "EXISTING_PAGE_POST" || creativeResolution.creative.source === "EXISTING_INSTAGRAM_POST") && normalized.creative_strategy) {
    const c = creativeResolution.creative;
    normalized = {
      ...normalized,
      creative_strategy: {
        ...normalized.creative_strategy,
        postId: c.postId || c.contentId,
        caption: c.caption || null,
        linkedProduct: c.linkedProduct || null,
      },
    };
  } else if (normalized.creative_strategy) {
    // Nothing resolved (or a non-post source): never leave a stale or
    // model-asserted identity sitting on the strategy.
    const { postId: _droppedPostId, caption: _droppedCaption, linkedProduct: _droppedLinkedProduct, ...rest } = normalized.creative_strategy;
    normalized = { ...normalized, creative_strategy: rest };
  }
  if (traceEnabled) {
    trace("creative resolution", {
      conversationId, source: normalized.creative_strategy?.source, resolved: Boolean(creativeResolution.creative),
      ambiguousCount: creativeResolution.ambiguousCandidates.length, needsPrimaryTextQuestion: creativeResolution.needsPrimaryTextQuestion,
      unsupportedSource: creativeResolution.unsupportedSource, reusedFromPrior: !contentSelectorProvidedThisCall && Boolean(priorCreative),
      pending: Boolean(creativeResolution.pendingCreative), pendingAffirmed: Boolean(priorPendingCreative) && Boolean(creativeResolution.creative) && !contentSelectorProvidedThisCall,
    });
  }

  // Live bug (round 31): a revision's requestedChanges only ever names the
  // fields actually changing (e.g. just budget_daily, from the round-30
  // auto-revise triggered by the user supplying a budget in chat) —
  // mergeForRevision above carries every OTHER field forward from the
  // prior row via the generic "any key present in requestedChanges
  // overrides" merge, and unresolved_questions is one of those (not an
  // ASSET_FIELD). A MECHANICALLY-injected question from a PRIOR row (the
  // budget-missing ask below, or the ambiguous-Pixel ask further below)
  // therefore survives verbatim into a revision that actually answers
  // it — the underlying condition is now false, but the stale question
  // text is still sitting in unresolved_questions, which the round-31
  // execution-time gate (checkV2ExecutionApprovalGate/executeStrategy)
  // correctly refuses to execute past, blocking a strategy that's
  // genuinely ready. Prune BOTH known mechanical questions the moment
  // their trigger condition is no longer true, right before the two
  // injection blocks below (so a condition that's STILL true simply gets
  // re-added by them, deduplicated via the same Set pattern they already
  // use) — never touches a genuine, model-authored business question,
  // which is never exactly one of these two fixed strings.
  // Creative candidate/primaryText questions are DYNAMIC strings (the real
  // candidate list, or the real product name, embedded in the text) — the
  // exact-string match above can't recognize them, so they're pruned by a
  // stable prefix instead (see creativeResolution.js's formatters — both
  // always start with these exact phrases regardless of which real
  // candidates/product they name).
  const isCreativeCandidatesQuestion = (q) => q.startsWith("Which ") && q.includes("should I use as the ad's creative?");
  // Round 34 fix — pendingCreative's confirmation question, same stable-
  // prefix pruning discipline as the two above (see
  // formatCreativeConfirmationQuestion, creativeResolution.js).
  const isCreativeConfirmationQuestion = (q) => q.startsWith("To confirm — you'd like to use");
  // Stream A — the not-found question (formatCreativeNotFoundQuestion,
  // creativeResolution.js), same stable-prefix pruning discipline.
  const isCreativeNotFoundQuestion = (q) => q.startsWith("I couldn't find a ");
  const isPrimaryTextQuestion = (q) => q.startsWith('What ad text would you like for the "');
  // Round 35 fix (live bug — Meta error 100/3858720: "Your campaign
  // objective requires an external website URL"). An existing Facebook/
  // Instagram post carries no link of its own; a website-conversion
  // objective needs one on the ad creative regardless. Computed here (not
  // just at the injection block below) so the SAME condition can prune
  // this question the moment it's no longer true, exactly like the Pixel-
  // ambiguity/creative-candidates questions above.
  const isDestinationUrlQuestion = (q) => q.startsWith("This campaign needs a destination website URL");
  const needsDestinationUrl = normalized.mode === "campaign"
    && PURCHASE_LIKE_EVENTS.has(normalized.optimization_event)
    && normalized.conversion_location === "WEBSITE"
    && ["EXISTING_PAGE_POST", "EXISTING_INSTAGRAM_POST"].includes(normalized.creative_strategy?.source)
    && !normalized.destination_url;
  if (normalized.unresolved_questions?.length) {
    normalized = {
      ...normalized,
      unresolved_questions: normalized.unresolved_questions.filter((q) => {
        if (q === "What daily budget would you like for this?") return normalized.budget_daily == null;
        if (q === "This ad account has multiple Meta Pixels connected and none is set as the default — which one should track purchases for this campaign?") return !resolved.pixelId;
        if (isCreativeCandidatesQuestion(q)) return creativeResolution.ambiguousCandidates.length > 0;
        if (isCreativeConfirmationQuestion(q)) return Boolean(creativeResolution.pendingCreative);
        if (isCreativeNotFoundQuestion(q)) return Boolean(creativeResolution.creativeNotFound);
        if (isPrimaryTextQuestion(q)) return creativeResolution.needsPrimaryTextQuestion;
        if (isDestinationUrlQuestion(q)) return needsDestinationUrl;
        return true;
      }),
    };
  }

  // Requirement (round-14-equivalent, built in from the start this time):
  // a genuinely AMBIGUOUS Pixel (2+ available, no default, no explicit
  // choice) becomes a real unresolved_questions ask, never a hard
  // rejection and never a silent objective downgrade.
  if (normalized.mode === "campaign" && PURCHASE_LIKE_EVENTS.has(normalized.optimization_event) && !resolved.pixelId && pixelAmbiguous) {
    const question = "This ad account has multiple Meta Pixels connected and none is set as the default — which one should track purchases for this campaign?";
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Same principle, for creative: 2+ real candidates for the strategy's
  // chosen creative_strategy.source, no explicit pick — a real question
  // naming the real candidates (ids, captions/product names, real
  // engagement or an honest "no engagement data available"), never a
  // silent "use the first one."
  // explicitActionCreativeSource stands in for normalized.creative_strategy?.
  // source below wherever the question text needs to say "Facebook post"/
  // "Instagram post" rather than a generic "item" — normalized.creative_strategy
  // itself stays genuinely unset for explicit_action (see above).
  const creativeQuestionSource = normalized.mode === "campaign" ? normalized.creative_strategy?.source : explicitActionCreativeSource;
  if (creativeResolution.ambiguousCandidates.length > 0) {
    const question = formatCreativeCandidatesQuestion(creativeQuestionSource, creativeResolution.ambiguousCandidates);
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Round 34 fix — a pick that couldn't be independently verified against
  // the user's own words (creativeResolution.js's pendingCreative) is
  // never silently trusted as `creative`; it must be confirmed back to
  // the user first, concretely enough (real caption excerpt + real post
  // date) that a wrong guess is obvious at a glance. Same
  // unresolved_questions/approval_required mechanism as every other open
  // business question — execute_strategy stays blocked, and the
  // orchestrator's final-reply gate (orchestrator/index.js) requires this
  // question to actually reach the customer, not just get generated here.
  if (creativeResolution.pendingCreative) {
    // .source here is always the real (possibly synthetic, for
    // explicit_action) source resolveCreativeSelection itself resolved
    // against — already correct without needing creativeQuestionSource.
    const question = formatCreativeConfirmationQuestion(creativeResolution.pendingCreative.source, creativeResolution.pendingCreative.candidate, creativeResolution.pendingCreative.totalCandidates);
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Stream A — a real product was named but no post about it exists
  // among the posts checked. A real unresolved question (same mechanism
  // as the ambiguous-candidates question above): it sets
  // approval_required and blocks execute_strategy via the existing gate
  // (orchestrator/index.js) until answered. Never a silent substitution,
  // never a rejection — the user may legitimately choose PRODUCT_IMAGE
  // or ask for older posts.
  if (creativeResolution.creativeNotFound) {
    const question = formatCreativeNotFoundQuestion(creativeResolution.creativeNotFound.source, creativeResolution.creativeNotFound);
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // A resolved PRODUCT_IMAGE candidate with no real shortDescription and
  // no verified user-supplied answer — never let the model invent ad
  // copy (explicitly out of scope). Asked exactly once, in plain
  // language, the same way budget_daily is asked for above.
  if (creativeResolution.needsPrimaryTextQuestion) {
    const question = formatPrimaryTextQuestion(creativeResolution.resolvedProductForQuestion);
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Live bug (round 29): a strategy could be built/revised and PRESENTED
  // to the user with budget_daily left unset — checkBudgetPolicy
  // (policy.js) deliberately never rejects this (money is a genuine user
  // decision, never invented, same principle as this block's Pixel case
  // above), and formatRecommendation already renders "Budget: Not yet
  // set — needs your input" in the text, but without a matching
  // unresolved_questions entry the SAME recommendation also closed with
  // "Approve this strategy...", inviting the user to approve something
  // that structurally cannot execute. The gap was only ever caught later,
  // at execute_strategy time, by checkV2ExecutionApprovalGate (orchestrator/
  // index.js) — by then the user has already said "approve," and no
  // amount of repeating that word can supply a budget that was never
  // asked for. Ask for it up front, exactly once, as a real question —
  // deriveBudgetFromUserMessageIfMissing above already tried extracting
  // it from the user's own current message, so reaching this point means
  // it's genuinely not there yet. Applies to both modes (a boost/explicit
  // action needs a real budget just as much as a full campaign).
  if (normalized.budget_daily == null) {
    const question = "What daily budget would you like for this?";
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Round 35 fix — see needsDestinationUrl above. snapshot.business.storeUrl
  // (businessSnapshot.js, from the connected WooCommerce/Shopify store) is
  // offered ONLY as a suggested candidate, never assumed — the user's own
  // words must confirm it (verifyDestinationUrl above), same discipline as
  // every other confirmable value in this pipeline. Deliberately no
  // fallback to a hardcoded/cached domain: the store's own domain has
  // changed before, so a stale value must never reach a real ad without
  // being named back to the user first.
  if (needsDestinationUrl) {
    const suggestedUrl = snapshot?.business?.storeUrl;
    const question = suggestedUrl
      ? `This campaign needs a destination website URL for the ad (it'll show on the "${normalized.cta === "SHOP_NOW" ? "Shop Now" : "call-to-action"}" button) — your connected store's URL is ${suggestedUrl}. Should I use that, or a different one?`
      : `This campaign needs a destination website URL for the ad's call-to-action button — what URL would you like it to link to?`;
    normalized = { ...normalized, unresolved_questions: [...new Set([...(normalized.unresolved_questions || []), question])], approval_required: true };
  }

  // Round 37 fix — explicit_action's BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST
  // structurally cannot send a call_to_action/destination link at all
  // today: meta.boost_post's object_story_id/object_story_spec creative
  // (tools/meta/campaigns.js) has no such parameter, unlike attachCampaignCreative
  // (executor.js, campaign mode). A sales/purchase-style objective on a
  // boosted post would reach Meta and fail exactly the way live incident
  // (round 37) did for campaign mode — Meta error 100/3858720, "Your
  // campaign objective requires an external website URL." Refused here
  // instead, as a genuine structural rejection (never a soft
  // unresolved_questions ask — there's no answer that makes this work
  // today; a real fix is tracked separately under the dispatch-
  // unification project, #3). Checked against BOTH optimization_event and
  // recommended_objective since explicit_action requires neither, so the
  // model may have set only one. PURCHASE_LIKE_EVENTS itself isn't
  // reimported here (policy.js already imports FROM strategySchema.js —
  // importing back would cycle); the two-value list is small and stable
  // enough to duplicate directly rather than restructure the module graph
  // for it.
  const explicitActionNeedsUnsupportedCta = normalized.mode === "explicit_action"
    && ["BOOST_FACEBOOK_POST", "BOOST_INSTAGRAM_POST"].includes(normalized.action_type)
    && (["PURCHASE", "ADD_TO_CART"].includes(normalized.optimization_event) || normalized.recommended_objective === "OUTCOME_SALES");
  if (explicitActionNeedsUnsupportedCta) {
    resolutionErrors.push({
      field: "action_type",
      message: `Boosting an existing post can't be set up for a Sales/Purchase objective yet — Meta requires a destination URL and call-to-action button for that objective, and this app can't attach one to a boosted post today. Build a full campaign strategy instead (mode: "campaign", creative_strategy.source EXISTING_PAGE_POST or EXISTING_INSTAGRAM_POST) — that path fully supports it — or keep this as a Traffic/Engagement boost if a simple boosted post is genuinely what's wanted.`,
      code: "META_V2_EXPLICIT_ACTION_CTA_UNSUPPORTED",
    });
  }

  // Round 39 fix — companion to explicitActionNeedsUnsupportedCta above,
  // same "genuine structural rejection, never a soft unresolved_questions
  // ask" discipline, but the opposite direction: USE_ATTACHED_IMAGE/
  // USE_ATTACHED_VIDEO create a REAL new ad via meta.create_image_ad/
  // meta.create_video_ad (campaigns.js), whose own creative payload
  // structurally REQUIRES a real link — unlike BOOST_FACEBOOK_POST/
  // BOOST_INSTAGRAM_POST's object_story_id creative, which has no link
  // field at all. Executor previously sent link: "" unconditionally for
  // this case (live gap — Meta error 100/1815520, "the link in this ad is
  // either missing or invalid for Link Click Ads optimization"), since
  // explicit_action mode never collects a destination_url anywhere.
  // Deliberately does NOT add a destination_url question/pre-loop here
  // (that machinery is campaign-mode-only and already deployed/working) —
  // destination_url is a general, mode-agnostic schema field the model
  // can already set on any build_strategy call, so this only READS it: if
  // the model already supplied a real one this turn, honor it (executor.js
  // now uses strategy.destination_url as the real link instead of "");
  // otherwise refuse before ever reaching Meta, same as the CTA-unsupported
  // case above.
  const explicitActionAttachedMediaNeedsLink = normalized.mode === "explicit_action"
    && ["USE_ATTACHED_IMAGE", "USE_ATTACHED_VIDEO"].includes(normalized.action_type)
    && !normalized.destination_url;
  if (explicitActionAttachedMediaNeedsLink) {
    resolutionErrors.push({
      field: "destination_url",
      message: `Using an attached ${normalized.action_type === "USE_ATTACHED_VIDEO" ? "video" : "image"} as an ad requires a real destination URL for the ad's link — none was given. Ask the user what URL this ad should link to, then set destination_url from their own words and rebuild.`,
      code: "META_V2_EXPLICIT_ACTION_LINK_REQUIRED",
    });
  }

  // Round 37 fix — for BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST, contentId
  // now comes from creativeResolution above (the unified pipeline) rather
  // than resolveContentSelector's own (now-removed) list logic; see that
  // function's own comment. resolveContentSelector still owns the one
  // case that's genuinely never ambiguous: a specific file the user
  // attached in chat (USE_ATTACHED_IMAGE/USE_ATTACHED_VIDEO).
  let { contentId, contentError } = resolveContentSelector(normalized, snapshot);
  if (explicitActionCreativeSource && creativeResolution.creative) {
    contentId = creativeResolution.creative.contentId;
  }
  if (contentError) resolutionErrors.push({ field: "content_selector", message: contentError, code: "META_V2_CONTENT_NOT_FOUND" });

  const contextual = validateStrategyAgainstContext(normalized, {
    resolvedAdAccountId: resolved.adAccountId, resolvedPageId: resolved.pageId, resolvedPixelId: resolved.pixelId,
    resolvedInstagramId: resolved.instagramId, resolvedCatalogId: resolved.catalogId, pixelAmbiguous,
  });

  const hasStoreData = snapshot.business.commerceConnected && snapshot.business.commerceDataStatus === "exists";
  const hasCampaignHistory = (snapshot.metaHistory.campaignCount || 0) > 0;
  const businessSignals = {
    clearEcommerceWithPurchaseTracking: hasStoreData && anyPixelExists,
    hasStrongerAudienceEvidence: hasStoreData || hasCampaignHistory,
  };

  const audienceReasoningResolved = deriveAudienceReasoningIfMissing(normalized, businessSignals, snapshot);
  if (traceEnabled && audienceReasoningResolved.audience_reasoning !== normalized.audience_reasoning) {
    trace("strategy audience_reasoning defaulted (no stronger evidence exists)", { conversationId });
  }
  normalized = audienceReasoningResolved;

  // Live bug fix (creative-selection follow-up): when the user literally
  // asked for a platform whose content genuinely isn't usable right now,
  // mechanically acknowledge that in creative_strategy.description instead
  // of silently falling back to PRODUCT_IMAGE with no mention of what was
  // asked (see repairCreativeDescriptionForUnavailableLiteralSource in
  // policy.js). Applied unconditionally — it only edits description text,
  // never a real business decision, so unlike the two reasoning_summary
  // repairs below it doesn't need to be gated behind baseChecksClean.
  normalized = repairCreativeDescriptionForUnavailableLiteralSource(normalized, userMessage, snapshot);

  const goalErrors = [...checkGoalAlignmentPolicy(normalized, businessSignals), ...checkLiteralGoalSubstitutionPolicy(normalized, userMessage), ...checkExplicitActionModeMisroutePolicy(normalized, userMessage)];
  let salesConsistencyErrors = checkSalesConsistencyPolicy(normalized);
  let creativeGroundingErrors = checkCreativeGroundingPolicy(normalized, snapshot);
  // NOT eligible for the text-only auto-repair below — which specific
  // product to recommend instead is a real business decision, not a
  // wording fix (see checkCreativeSourceAvailabilityPolicy in policy.js).
  // Also includes checkLiteralCreativeSourceSubstitutionPolicy — the user
  // literally asked for a platform whose content IS usable but the model
  // picked something else anyway; same "genuine business decision, not a
  // mechanical patch" reasoning applies.
  const creativeSourceErrors = [
    ...checkCreativeSourceAvailabilityPolicy(normalized, snapshot),
    ...checkLiteralCreativeSourceSubstitutionPolicy(normalized, userMessage, snapshot),
    // Stream A — identity: the resolved creative must actually be about
    // the product the user asked for (P-A4). Same "genuine business
    // decision, not a mechanical patch" reasoning as the two above — a
    // mismatch is rejected, never auto-repaired. modelAssertedCreative
    // is the PRE-overwrite model values (P-A5), not the overwritten
    // strategy fields.
    ...checkCreativeProductMatchPolicy(normalized, userMessage, snapshot, creativeResolution.creative, modelAssertedCreative),
  ];
  const priceClaimErrors = checkUnverifiedPriceClaimPolicy(normalized, snapshot, userMessage);
  const audienceErrors = checkAudienceQualityPolicy(normalized, businessSignals);
  const budgetErrors = checkBudgetPolicy(normalized);
  const revisionErrors = priorStored ? checkRevisionSubstantive({ priorStrategy: priorStored.strategy, newStrategy: normalized, requestedChanges }) : [];

  // Non-strategic presentation repairs (live bugs): when the ONLY thing
  // wrong is reasoning_summary's WORDING — every real business decision
  // (objective, audience, budget, assets, placements) already checked out
  // — deterministically regenerate it instead of rejecting a sound
  // strategy over prose. See repairSalesReasoningSummary/
  // repairCreativeReasoningForMissingEvidence in policy.js. Never a
  // second build_strategy call, never another LLM generation — this stays
  // inside the model's one attempt. The two repairs are mutually
  // exclusive here (each only fires when the OTHER isn't also failing) —
  // repairSalesReasoningSummary's text never claims content performance,
  // and repairCreativeReasoningForMissingEvidence's text never mentions
  // purchases/CPA/ROAS, so chaining them would let one repair's text
  // silently undo the other's fix. The rare case where a strategy fails
  // BOTH simultaneously is returned as a real (double) rejection instead —
  // that reasoning_summary needs actual attention, not a mechanical patch.
  const baseChecksClean = !resolutionErrors.length && !contextual.errors.length &&
    !goalErrors.length && !audienceErrors.length && !budgetErrors.length && !revisionErrors.length && !creativeSourceErrors.length && !priceClaimErrors.length;
  if (baseChecksClean && salesConsistencyErrors.length && !creativeGroundingErrors.length) {
    if (traceEnabled) trace("strategy reasoning_summary auto-repaired (sales consistency)", { conversationId, before: normalized.reasoning_summary });
    normalized = { ...normalized, reasoning_summary: repairSalesReasoningSummary(normalized) };
    salesConsistencyErrors = checkSalesConsistencyPolicy(normalized);
  } else if (baseChecksClean && creativeGroundingErrors.length && !salesConsistencyErrors.length) {
    if (traceEnabled) trace("strategy reasoning_summary auto-repaired (creative grounding)", { conversationId, before: normalized.reasoning_summary });
    normalized = { ...normalized, reasoning_summary: repairCreativeReasoningForMissingEvidence(normalized) };
    creativeGroundingErrors = checkCreativeGroundingPolicy(normalized, snapshot);
  }

  const errors = [...resolutionErrors, ...contextual.errors, ...goalErrors, ...salesConsistencyErrors, ...creativeGroundingErrors, ...creativeSourceErrors, ...priceClaimErrors, ...audienceErrors, ...budgetErrors, ...revisionErrors];

  trace("strategy final decision", {
    conversationId, accepted: errors.length === 0,
    resolvedAdAccountId: resolved.adAccountId, resolvedPageId: resolved.pageId,
    anyPixelExists, usablePixelForSelectedAdAccount, resolvedPixelId: resolved.pixelId, pixelAmbiguous,
    recommended_objective: normalized.recommended_objective, optimization_event: normalized.optimization_event,
    budget_daily: normalized.budget_daily, budget_basis: normalized.budget_basis,
    unresolvedQuestions: normalized.unresolved_questions || [],
    errorCount: errors.length,
  });

  if (errors.length) {
    trace("strategy rejected (policy/resolution)", { conversationId, errors });
    // Stream C (§3.1): same failed-attempt audit row as the structural
    // rejection above — a rejected revision is stored, never silently lost.
    const attemptId = insertFailedAttempt({ userId, conversationId, revisionOf: priorStored?.id || null, requestedChanges, discardedFields: mergeDiscarded, errors, userMessage });
    return { ok: false, unresolved: buildUnresolvedIssue(errors), attemptId };
  }

  // Persisted the SAME way resolved.pixelCandidates already is
  // (assetResolution.js) — real, Meta/WooCommerce/Shopify-confirmed
  // candidate ids only, never guessed — so the orchestrator's creative
  // auto-revise pre-loop (index.js, mirroring the pixel auto-revise) can
  // match the user's plain-chat answer against them without re-resolving
  // from scratch or trusting the model to call revise_strategy on its own.
  // Each entry also carries `label` — the SAME display text
  // formatCreativeCandidatesQuestion already showed the user (the product
  // name for PRODUCT_IMAGE, the post's caption excerpt otherwise) — so the
  // auto-revise matcher can recognize "the product name as displayed", not
  // just the id, exactly as the question invited ("reply with the number,
  // or describe which one").
  const creativeCandidateRefs = creativeResolution.ambiguousCandidates.length
    ? toCreativeCandidateRefs(creativeQuestionSource, creativeResolution.ambiguousCandidates)
    : null;
  // pendingCreative (round 34) is stored separately from `creative` and
  // from `creativeCandidates` — it's a single unverified pick awaiting an
  // explicit affirmation, not a list the auto-revise pre-loop should match
  // plain-chat text against (that pre-loop only runs while resolvedAssets.
  // creative is null AND creativeCandidates is populated; leaving
  // creativeCandidates null while pending means the ONLY way to settle it
  // is the dedicated affirmation check inside resolveCreativeSelection —
  // never a re-guess).
  // Stream C (§2.1): the structured pending-question record, stored inside
  // the existing resolvedAssetsJson (no migration). Rebuilt from the FINAL
  // unresolved_questions on every stored row, so entries whose question is
  // no longer open are pruned by construction. Entries carried forward keep
  // their ORIGINAL askedStrategyId/askedAt — a revision that merely carries
  // a question forward must not refresh them (otherwise "asked after" could
  // never be satisfied). New entries record THIS row's id (generated here
  // and passed to insertStrategy below, so the record names the row that
  // actually asked) and now as askedAt; the turn boundary itself is
  // enforced by reading this record ONLY from priorStored, never from the
  // row being built. Model-authored questions (anything not matching a
  // known mechanical kind) get no entry.
  const newStrategyId = cryptoRandom();
  const priorPendingQuestionEntries = Array.isArray(priorStored?.resolvedAssets?.pendingQuestions)
    ? priorStored.resolvedAssets.pendingQuestions : [];
  const pendingQuestionsForStorage = [];
  for (const q of normalized.unresolved_questions || []) {
    let kind = null;
    let candidateIds = null;
    let candidateLabels = null;
    let questionSource = null;
    if (isCreativeCandidatesQuestion(q)) {
      kind = "creative_candidates";
      questionSource = creativeQuestionSource || null;
      const refs = toCreativeCandidateRefs(creativeQuestionSource, creativeResolution.ambiguousCandidates);
      candidateIds = refs.map((r) => r.id);
      candidateLabels = refs.map((r) => r.label);
    } else if (isCreativeConfirmationQuestion(q)) {
      kind = "pending_creative";
      questionSource = creativeResolution.pendingCreative?.source || null;
      const c = creativeResolution.pendingCreative?.candidate;
      candidateIds = c ? [c.id] : [];
      candidateLabels = c ? [c.captionExcerpt || c.name || null] : [];
    } else if (q === "What daily budget would you like for this?") {
      kind = "budget";
    } else if (q.startsWith("This campaign needs a destination website URL")) {
      kind = "destination_url";
    } else if (isPrimaryTextQuestion(q)) {
      kind = "primary_text";
    } else if (q === "This ad account has multiple Meta Pixels connected and none is set as the default — which one should track purchases for this campaign?") {
      kind = "pixel";
    } else {
      continue;
    }
    const carried = priorPendingQuestionEntries.find((e) => e.kind === kind && e.question === q);
    pendingQuestionsForStorage.push(carried || {
      kind, question: q, askedStrategyId: newStrategyId, askedAt: new Date().toISOString(),
      candidateIds, candidateLabels, source: questionSource,
    });
  }
  // Round 63: the bare number this call spent as a creative pick (null
  // when it spent none — a name-based pick, or no pick at all). Stored
  // only on this row so the next revise in this same turn can tell the
  // number is already spent; resolvedAssets is rebuilt fresh on every
  // stored row, so the marker cannot leak into a later turn.
  const resolvedForStorage = { ...resolved, contentId, creative: creativeResolution.creative, creativeCandidates: creativeCandidateRefs, pendingCreative: creativeResolution.pendingCreative, pendingQuestions: pendingQuestionsForStorage, discardedFields: mergeDiscarded, consumedBareNumberForCreative };
  const recommendationText = formatRecommendation(normalized, names, resolved, creativeResolution.creative, { discardedFields: mergeDiscarded, pixelState: { pixelName: names.pixelName, pixelId: resolved.pixelId, anyPixelExists, usablePixelForSelectedAdAccount, pixelAmbiguous } });
  // Stream B (P0, build-once): an identical rebuild must NOT insert a new
  // row. Before this, every successful build_strategy/revise_strategy call
  // inserted a fresh 'proposed' row and superseded the previous one — so a
  // model that re-called build_strategy (same turn or a later turn; the
  // per-turn counters reset every orchestrate() call) minted a new
  // strategyId each time, and the live test saw build_strategy called 5
  // times for one request. The fingerprint is computed on the NORMALIZED
  // strategy (after all derive*/normalization), so harmless restatement
  // differences (enum aliases, a defaulted CTA) do not defeat the dedup,
  // while any real change (budget, audience, creative, destination URL —
  // Patch 0 extended the fingerprint to cover those) does. Only dedups
  // against an EXECUTABLE prior row: an 'executed' prior row is never
  // returned as a fresh build (the already-executed gate owns that case),
  // and a 'failed'/'rejected'/'superseded' prior row has nothing worth
  // reusing. A dedup returns the EXISTING row verbatim — same strategyId,
  // same recommendationText — so the model can present it and wait for
  // approval, and the persisted approval (Patch 1) on that row, if any,
  // is untouched: nothing changed, so there is nothing to re-approve.
  // Genuine changes never reach this branch as identical — they go through
  // the normal insert below as a revision (revisionOf set), which is the
  // correct path for a real change.
  if (priorStored && EXECUTABLE_STATUSES.has(priorStored.status)) {
    const priorFingerprint = fingerprintStrategy(priorStored.strategy);
    const newFingerprint = fingerprintStrategy(normalized);
    if (priorFingerprint === newFingerprint) {
      trace("strategy build deduped (identical to active strategy)", { conversationId, strategyId: priorStored.id });
      return { ok: true, strategyId: priorStored.id, recommendationText: priorStored.recommendationText, strategy: priorStored.strategy, resolved: priorStored.resolvedAssets, deduplicated: true, discardedFields: mergeDiscarded };
    }
  }
  // Stream C (§3.5) — no-op guard, AFTER Stream B's fingerprint dedup above
  // (dedup first: an identical rebuild returns the existing row as
  // deduplicated). A revision that passes all checks yet changes nothing —
  // e.g. the change was reverted by mergeForRevision into an identical value
  // without tripping checkRevisionSubstantive — must not insert a new row
  // (which would supersede the prior row and let the model report success
  // for a change that never happened). Returns the EXISTING row, marked
  // noOp, with the real reason. requestedChanges === {} is explicitly
  // exempt: the pendingCreative promotion path calls revise_strategy with
  // {} deliberately, and promoting a pending creative changes nothing in
  // the strategy fields while being a genuine, legitimate effect.
  // NOTE: after the dedup above, this only ever fires when dedup did not —
  // in practice for a revision of an EXECUTED prior row (dedup only covers
  // EXECUTABLE statuses). That is the intended composition.
  if (priorStored && Object.keys(requestedChanges || {}).length > 0) {
    const priorFingerprint = fingerprintStrategy(priorStored.strategy);
    const newFingerprint = fingerprintStrategy(normalized);
    const creativeUnchanged = JSON.stringify(creativeResolution.creative ?? null) === JSON.stringify(priorStored.resolvedAssets?.creative ?? null);
    if (priorFingerprint === newFingerprint && creativeUnchanged) {
      const notApplied = [
        ...Object.keys(requestedChanges).map((field) => ({ field, reason: "value_unchanged_after_revision" })),
        ...mergeDiscarded,
      ];
      return {
        ok: true, noOp: true, strategyId: priorStored.id,
        recommendationText: priorStored.recommendationText
          + `\n\nNo change applied — the requested revision left every field exactly as it was (${notApplied.map((n) => n.field).join(", ")}). Nothing was updated; tell me what you'd like changed and I'll apply it.`,
        strategy: priorStored.strategy, resolved: priorStored.resolvedAssets,
        notApplied, discardedFields: mergeDiscarded,
      };
    }
  }
  // Round 62 (Nov 20 2026, live approval loop) — approval carry-forward.
  // The approved ancestor is found BEFORE the insert (insertStrategy
  // supersedes every proposed/approved row for the conversation first,
  // so the ancestor's status is only still 'approved' here). Its
  // approval must have been valid for its OWN stored content, and the
  // new strategy must be materially identical to it (same budget,
  // audience, creative pick, destination URL, assets — only the open
  // questions and the user's own ad-text answer moved, see
  // materialFingerprintStrategy, policy.js). When both hold, the new row
  // inherits the approval bound to ITS OWN exact fingerprint, so
  // hasValidApproval and the orchestrator gate accept it without the user
  // having to approve the same deal twice. Any material change means no
  // carry — the next execute asks for a fresh approval, exactly as before.
  const approvedAncestor = priorStored ? findNearestApprovedAncestor(userId, priorStored) : null;
  const approvalCarriesForward = Boolean(approvedAncestor)
    && approvedAncestor.approvalFingerprint === fingerprintStrategy(approvedAncestor.strategy)
    && materialFingerprintStrategy(approvedAncestor.strategy) === materialFingerprintStrategy(normalized);
  const stored = insertStrategy({
    id: newStrategyId, userId, conversationId, mode: normalized.mode || "campaign", strategy: normalized,
    resolved: resolvedForStorage, names, snapshotVersion: snapshot.version, snapshot, recommendationText, revisionOf,
  });
  if (approvalCarriesForward) {
    recordStrategyApproval(stored.id, fingerprintStrategy(normalized), "carried-forward");
  }

  // Success — including a strategy with real unresolved_questions (a
  // genuine business decision left open, e.g. an ambiguous Pixel or a
  // pending goal-confirmation tradeoff). Those are already embedded in
  // `strategy.unresolved_questions` and rendered into recommendationText
  // itself ("Before I can build this, I need you to confirm: ..."); this
  // is NOT the same as a hard validation failure (`ok: false`) — the
  // strategy is still fully stored and presentable, just not silently
  // approved.
  return { ok: true, strategyId: stored.id, recommendationText, strategy: normalized, resolved: resolvedForStorage, discardedFields: mergeDiscarded };
}

// Round 38 fix (the actual "rebuild blast radius" bug — round 34's and
// round 36's investigations both traced their deadlock to the SAME root:
// once the model gets stuck on an unresolved question it can't reliably
// answer via revise_strategy, it eventually calls build_strategy instead,
// which has always meant priorStored: null — a genuinely from-scratch
// strategy that silently discards every field already resolved on the
// conversation's active strategy (budget, creative, destination_url, the
// resolved Pixel — all of it, in one call). Deterministic pre-loops (see
// orchestrator/index.js) reduce how OFTEN the model needs to fall back
// like this; this fix is what makes the fallback itself harmless. An
// answered question stays answered until the user changes it — never
// "if the model behaves," which is the property those pre-loops alone
// cannot guarantee (they only ever cover ONE turn's answer to ONE
// question; nothing stopped the model from discarding all of them at
// once via the wrong tool).
//
// Only compares WHAT THE MODEL ACTUALLY SUBMITTED against what's already
// stored (diffAgainstPrior below) — never passes the model's full,
// freshly-restated object straight into the revision merge. That
// distinction matters: build_strategy's own calling convention is
// "restate the complete strategy" (unlike revise_strategy's "send ONLY
// what's changing"), so treating every restated field as an explicit
// "the user asked to reconsider this" claim would trip
// checkRevisionSubstantive (policy.js) on every field the model
// faithfully repeats unchanged — breaking build_strategy's normal
// operation, not fixing anything. Diffing first means only genuine
// changes ever reach the merge/policy pipeline; everything else is
// inherited from the prior row through the exact same mergeForRevision
// spread (and its ASSET_FIELDS/content_selector protections) a real
// revise_strategy call already goes through, untouched.
function diffAgainstPrior(fullStrategy, priorStrategy) {
  const changes = {};
  for (const [key, value] of Object.entries(fullStrategy || {})) {
    if (JSON.stringify(value) !== JSON.stringify(priorStrategy?.[key])) changes[key] = value;
  }
  return changes;
}

export async function buildStrategy({ userId, conversationId, accessToken, strategy, userMessage, explicitAssetChanges }) {
  // getMostRecentStrategyForConversation (no status filter) — the same
  // lookup the revise_strategy tool wrapper falls back to (round 37) —
  // so build_strategy and revise_strategy agree on what "the active
  // strategy for this conversation" means, regardless of which one the
  // model happens to call. Only proposed/approved/executed rows are
  // treated as live context to preserve; rejected/failed strategies have
  // nothing worth carrying forward, so a genuinely fresh build is correct
  // there (and 'superseded' can never be the MOST RECENT row for a
  // conversation by construction — something newer superseded it).
  const priorStored = conversationId ? getMostRecentStrategyForConversation(userId, conversationId) : null;
  if (priorStored && (EXECUTABLE_STATUSES.has(priorStored.status) || priorStored.status === "executed")) {
    const requestedChanges = diffAgainstPrior(strategy, priorStored.strategy);
    // Stream C (§3.5): the model restated the whole strategy identically —
    // return the prior row as a no-op directly, never run the full pipeline
    // just to re-insert an identical row. Marked deduplicated as well as
    // noOp: this is the same outcome Stream B's fingerprint dedup in
    // runBuildOrRevise returns for an identical rebuild (existing row,
    // existing recommendation text, no new row), and the two paths must
    // report it identically — an identical rebuild that reaches this
    // early return used to come back without the flag.
    if (Object.keys(requestedChanges).length === 0) {
      return { ok: true, noOp: true, deduplicated: true, strategyId: priorStored.id, recommendationText: priorStored.recommendationText, strategy: priorStored.strategy, resolved: priorStored.resolvedAssets, notApplied: [] };
    }
    return runBuildOrRevise({ userId, conversationId, accessToken, requestedChanges, userMessage, explicitAssetChangesInput: explicitAssetChanges, revisionOf: priorStored.id, priorStored, freshResearchRequired: true });
  }
  return runBuildOrRevise({ userId, conversationId, accessToken, requestedChanges: strategy, userMessage, explicitAssetChangesInput: explicitAssetChanges, revisionOf: null, priorStored: null, freshResearchRequired: true });
}

export async function reviseStrategy({ userId, conversationId, accessToken, strategyId, requestedChanges, freshResearchRequired, explicitAssetChanges, userMessage, claimedBy, claimedCreativeId }) {
  const prior = getStoredStrategy(userId, strategyId);
  if (!prior) {
    return { ok: false, unresolved: { field: "strategyId", issue: `strategyId "${strategyId}" does not match any strategy you own — it may be from a different conversation or doesn't exist.`, allIssues: [] } };
  }
  // Round 37 fix (live production report: an unrelated targeting change
  // after a campaign was already created re-opened the creative-candidate
  // question — five real posts re-listed, even though one was already
  // confirmed). Root cause: this function refused to revise an EXECUTED
  // strategy at all, so the model's only path forward was build_strategy
  // — a from-scratch build with priorStored always null, losing every
  // previously-resolved field (creative included; reusedFromPrior/
  // pendingCreative never got the chance to apply, since they only ever
  // read from priorStored). 'executed' is now accepted here too, so the
  // new revision row correctly carries the prior creative/resolvedAssets
  // forward through the SAME, unmodified mergeForRevision/creativeResolution
  // machinery every other revision already uses. This does NOT mean the
  // resulting strategy can silently re-execute against Meta — a revision
  // of an executed strategy is a NEW row (insertStrategy's supersede
  // logic never touches the executed one, which stays exactly as it was)
  // and execute_strategy on it is separately blocked by
  // checkV2ExecutionApprovalGate (orchestrator/index.js) and
  // executeStrategy's own defense-in-depth check (executor.js) — see
  // getExecutedAncestorStrategy (strategyStore.js) — specifically so it
  // can never silently create a SECOND real campaign.
  if (!EXECUTABLE_STATUSES.has(prior.status) && prior.status !== "executed") {
    return { ok: false, unresolved: { field: "strategyId", issue: `This strategy is no longer active (status: ${prior.status}) and can't be revised.`, allIssues: [] } };
  }
  return runBuildOrRevise({ userId, conversationId, accessToken, requestedChanges, userMessage, explicitAssetChangesInput: explicitAssetChanges, revisionOf: strategyId, priorStored: prior, freshResearchRequired, claimedBy, claimedCreativeId });
}
