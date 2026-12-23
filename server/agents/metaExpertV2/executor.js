// Meta Ads Expert V2 — Internal Execution Layer (Step 8/9). The ONLY code
// path that ever spends real money for a V2 strategy. Never reachable from
// the LLM directly — meta_expert_v2.execute_strategy (the tool wrapping
// this) is the sole entry point, and it only ever loads an ALREADY-
// approved, backend-validated strategy; nothing here reconstructs a
// campaign payload from what the model says in the moment.
//
// Reuses the existing, proven raw Meta primitives rather than
// reimplementing them: meta.createCampaign/meta.createAdSet directly
// (server/integrations/meta/api.js — the same functions the original
// planner's execute_campaign_plan already uses), and for an explicit
// action, the ALREADY-REGISTERED meta.boost_post / meta.create_image_ad
// tools' own execute() functions (server/tools/meta/campaigns.js) called
// directly as internal functions — never dispatched through the tool
// registry's LLM-facing path, and never exposed in this agent's skillIds
// (see server/tools/meta/metaExpertV2.js).
import * as meta from "../../integrations/meta/api.js";
import { getTool } from "../../tools/registry.js";
import { buildTargeting } from "../../tools/meta/campaigns.js";
import { publishEvent } from "../../automation/triggers.js";
import { MAX_EXECUTABLE_DAILY_BUDGET, messageAcknowledgesSeparateCampaign, messageIndicatesStrongExecutionApproval, fingerprintStrategy, checkCreativeProductMatchPolicy } from "./policy.js";
import { MIN_CAROUSEL_CARDS, MAX_CAROUSEL_CARDS, postMatchesProduct } from "./creativeResolution.js";
import { matchLinkedProduct } from "./businessSnapshot.js";
import { getStoredStrategy, getActiveStrategyForConversation, getExecutedAncestorStrategy, EXECUTABLE_STATUSES, recordStrategyApproval, hasValidApproval, findStaleApprovalFingerprint, setStrategyStatus, markStrategyExecuted, markStrategyFailed, preserveStrategyAfterRejection } from "./strategyStore.js";
import { campaignNameForStrategy } from "./strategyBuilder.js";
import { checkAccountHealthCached } from "./accountHealth.js";
import { buildPlacementTargeting } from "./placements.js";
import { assertV2RuntimeEnabled } from "./runtimeGate.js";
import { logger } from "../../config/logger.js";

// Live bug (round 20): a PKR ad account, "budget_daily: 500" (the user's
// own words, "500/day", meaning 500 whole Rupees), and Meta's real Ad Set
// creation STILL rejected it as too low: "(#100/3858558) To avoid zero
// results, your budget must be at least PKR250.00" — 500 > 250, so this
// made no sense until traced to the actual root cause: Meta's Marketing
// API requires daily_budget in the ad account's currency's SMALLEST unit
// (100 = $1.00 for USD, 100 = PKR 1.00 for PKR — same 2-decimal
// convention), which the internal schema's own field description already
// says ("In the ad account's currency's smallest unit") — but nothing in
// this codebase ever actually did that conversion. budget_daily is set
// and compared everywhere else (MAX_SUGGESTED_DAILY_BUDGET/
// MAX_EXECUTABLE_DAILY_BUDGET, the user's own "500/day" wording, every
// policy check) in ordinary MAJOR units (whole Rupees/Dollars) — the only
// place minor units actually matter is the literal Meta API call, so the
// conversion happens ONLY here, right before that call, never touching
// the stored/displayed/compared value anywhere else. A small number of
// real currencies (JPY, KRW, VND, and others Meta treats the same way as
// Stripe's documented zero-decimal set) have no minor unit at all — their
// multiplier is 1, everything else defaults to 100. Three-decimal
// currencies (e.g. BHD/KWD/OMR) are deliberately NOT special-cased here —
// too small an edge case to guess Meta's exact behavior for without a
// live account to verify against; PKR/USD/EUR/GBP and the vast majority
// of real currencies are unaffected by that omission.
const META_ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
]);
function currencyMinorUnitMultiplier(currencyCode) {
  if (typeof currencyCode !== "string" || !currencyCode) return 100;
  return META_ZERO_DECIMAL_CURRENCIES.has(currencyCode.toUpperCase()) ? 1 : 100;
}
// Exported (round 45) — campaignEditor.js's live ad-set budget edit reuses
// this exact conversion rather than re-deriving it; the "edit an existing
// campaign" feature must never become a way around the same minor-unit/cap
// discipline creation already enforces.
export function toMetaBudgetMinorUnits(majorAmount, currencyCode) {
  if (typeof majorAmount !== "number" || !Number.isFinite(majorAmount)) return majorAmount;
  return Math.round(majorAmount * currencyMinorUnitMultiplier(currencyCode));
}

// Meta's real Ad Set optimization_goal enum doesn't include "PURCHASE" (or
// this strategy's other custom-event-style optimization_event values) —
// conversion events are optimized via optimization_goal: "OFFSITE_
// CONVERSIONS" plus a promoted_object naming the Pixel and which specific
// event to optimize for. Same mapping the original planner's execution
// step already established as correct against Meta's real API.
const CONVERSION_EVENT_TO_META_GOAL = { PURCHASE: "OFFSITE_CONVERSIONS", ADD_TO_CART: "OFFSITE_CONVERSIONS", LEAD: "OFFSITE_CONVERSIONS", COMPLETE_REGISTRATION: "OFFSITE_CONVERSIONS" };
function buildOptimizationFields(strategy, resolvedPixelId) {
  const metaGoal = CONVERSION_EVENT_TO_META_GOAL[strategy.optimization_event];
  if (!metaGoal) return { optimization_goal: strategy.optimization_event || "LINK_CLICKS" };
  return { optimization_goal: metaGoal, promoted_object: { pixel_id: resolvedPixelId, custom_event_type: strategy.optimization_event } };
}

// Stream B — failure classification for the executeStrategy() catch below.
// The old code had exactly one carve-out (Meta 100/3858558, budget below
// the PKR 250 minimum) and burned every other failure to 'failed', which
// removes the strategy from EXECUTABLE_STATUSES and forces a full rebuild
// for problems a single revise_strategy could fix — or for transient Meta
// errors that would succeed on a plain retry. Classification:
//   - "retryable": transient, nothing about the strategy is wrong. Keep
//     'proposed'; a retry of the SAME approved strategy (same fingerprint,
//     persisted approval still valid) may proceed without re-approval.
//   - "revisable": Meta rejected a specific, fixable field. Keep 'proposed'
//     so revise_strategy can fix exactly that field; the error message must
//     name the fix (callers surface err.message). Approval is NOT
//     re-granted: if the revise changes the fingerprint, a fresh approval
//     is required (invariant I2); if it changes nothing, Patch 4 dedups
//     and the persisted approval stands.
//   - "terminal": the strategy can never execute as stored AND no revise
//     can repair it (account/Page gone, currency changed, structurally
//     wrong execution tool/action). Mark 'failed' — the honest terminal
//     state, and the user needs a fresh build.
//   - "permission": Meta refused on permission grounds (error 10/200 —
//     e.g. instagram_basic not granted, a declined/revoked scope). The
//     strategy itself is fine; keep 'proposed' and tell the user plainly
//     to reconnect and approve all permissions, then retry the SAME
//     approved strategy. Never a raw "(#200) Permission Error".
//   - "unknown": anything unclassified. Keep 'proposed' (do NOT burn it)
//     but log loudly: burning an unknown error hides the real cause behind
//     a rebuild, while keeping it proposed risks a retry loop — bounded by
//     the orchestrator's per-turn gates (Patch 2) and by the fact that a
//     retry still needs approval (Patch 1). If unknown errors recur in
//     production, classify them explicitly here instead of widening this
//     branch silently.
// Meta error codes/subcodes come from metaFetch (server/integrations/meta/
// api.js), which preserves err.code/err.subcode from Meta's own payload;
// executeNow() (server/orchestrator/executor.js) already forwards them.
// Non-Meta errors (fetch TypeError, ECONNRESET, timeouts) carry no code.
const META_RETRYABLE_CODES = new Set([4, 17, 32, 500, 503]);
const META_REVISABLE_SUBCODES = new Map([
  // [subcode, fix hint appended to the surfaced message]
  [3858558, "Raise budget_daily to at least the minimum Meta requires for this account currency, then approve the revised strategy."],
  [2490408, "Change optimization_event (or recommended_objective) to a combination Meta accepts for this objective, then approve the revised strategy."],
  [1870227, "This is an internal targeting error (advantage_audience) — report it; do not ask the user to change anything."],
  [3858720, "Set a real destination_url and call-to-action for this objective, then approve the revised strategy."],
  [1815520, "The creative has no usable link for this optimization — pick a different creative or optimization_event, then approve the revised strategy."],
  [1815857, "Change bid_strategy to LOWEST_COST_WITHOUT_CAP (no bid_amount), then approve the revised strategy."],
  [2238146, "This is an internal creative/CTA placement error — report it; do not ask the user to change anything."],
]);
export function classifyExecutionFailure(err) {
  if (!err || typeof err !== "object") return { outcome: "unknown", reason: "Unknown execution failure." };
  // Thrown by this file's own pre-dispatch / re-verification checks with a
  // META_V2_* code, or by fetch itself — never a Meta field rejection.
  if (typeof err.code === "string" && String(err.code).startsWith("META_V2_")) {
    // Placement/identity refusals are fixable by revising the strategy
    // (valid placements, or linking/reconnecting Instagram) — revisable,
    // never terminal, and never silently Advantage+.
    if (err.code === "META_V2_INVALID_PLACEMENTS" || err.code === "META_V2_INSTAGRAM_IDENTITY_REQUIRED" || err.code === "META_V2_INSTAGRAM_SCOPE_MISSING") {
      return { outcome: "revisable", reason: err.message };
    }
    return { outcome: "terminal", reason: err.message };
  }
  if (err.code === 10 || err.code === 200) {
    return {
      outcome: "permission",
      reason: `Meta refused this on permission grounds (error ${err.code}${err.subcode ? `/${err.subcode}` : ""}: ${err.message}). Your Meta connection is missing a permission this needs — reconnect your Meta account and approve all permissions (including the Instagram permission, if asked), then retry this same approved strategy. Nothing about the strategy itself needs to change.`,
    };
  }
  if (err instanceof TypeError || err.code === "ECONNRESET" || err.code === "ETIMEDOUT" || err.code === "ENOTFOUND" || /fetch failed|network|timed out|socket hang up/i.test(err.message || "")) {
    return { outcome: "retryable", reason: `${err.message} (transient — nothing about the strategy itself failed; retry the same approved strategy.)` };
  }
  if (err.code === 429 || META_RETRYABLE_CODES.has(err.code)) {
    return { outcome: "retryable", reason: `${err.message} (transient Meta error — retry the same approved strategy.)` };
  }
  if (err.code === 100 && META_REVISABLE_SUBCODES.has(err.subcode)) {
    return { outcome: "revisable", reason: `${err.message} ${META_REVISABLE_SUBCODES.get(err.subcode)}` };
  }
  return { outcome: "unknown", reason: err.message };
}

// Live bug (round 31, third recurrence): "You can't use the selected
// performance goal with your campaign objective. Please select a
// different goal, or edit your campaign." (Meta error 100/2490408).
// Traced via the round-31 diagnostic logging to promoted_object.pixel_id:
// null in the actual ad set request — optimization_event was PURCHASE
// (requires OFFSITE_CONVERSIONS + a real promoted_object), but
// resolvedAssets.pixelId was null. Root cause: a strategy with a
// genuinely ambiguous Pixel (2+ Pixels, no default) is correctly stored
// with a real unresolved_questions entry and pixelId left null
// (strategyBuilder.js) — nothing previously blocked execution while that
// question was still open (fixed separately: checkV2ExecutionApprovalGate/
// executeStrategy's own unresolved_questions check above).
//
// Rather than fix one field per round as each new Meta rejection reveals
// it, this validates the WHOLE objective/optimization_goal/promoted_object
// combination once, right before anything is sent, and fails with a clear
// message naming the exact bad pairing — never another cryptic Meta
// rejection reaching the customer for a combination this codebase itself
// produced. OBJECTIVE_ALLOWED_OPTIMIZATION_EVENTS is deliberately scoped
// to the exact enums this strategy schema supports (internal_strategy_
// schema.json) and Meta's real, documented Outcome-Driven Ads Experiences
// objective/optimization-goal compatibility — not an attempt at Meta's
// full API surface, which this codebase never needs since these are the
// only combinations it can ever generate.
const OBJECTIVE_ALLOWED_OPTIMIZATION_EVENTS = {
  OUTCOME_SALES: new Set(["PURCHASE", "ADD_TO_CART", "LINK_CLICKS", "LANDING_PAGE_VIEWS"]),
  OUTCOME_TRAFFIC: new Set(["LINK_CLICKS", "LANDING_PAGE_VIEWS", "REACH", "IMPRESSIONS"]),
  OUTCOME_LEADS: new Set(["LEAD", "COMPLETE_REGISTRATION", "LINK_CLICKS", "LANDING_PAGE_VIEWS"]),
  OUTCOME_ENGAGEMENT: new Set(["THRUPLAY", "LINK_CLICKS", "IMPRESSIONS", "REACH"]),
  OUTCOME_AWARENESS: new Set(["REACH", "IMPRESSIONS", "THRUPLAY"]),
  OUTCOME_APP_PROMOTION: new Set(["APP_INSTALLS", "LINK_CLICKS"]),
};
function validateCampaignFieldCombination(strategy, resolvedAssets, targeting) {
  const allowedEvents = OBJECTIVE_ALLOWED_OPTIMIZATION_EVENTS[strategy.recommended_objective];
  if (allowedEvents && !allowedEvents.has(strategy.optimization_event)) {
    const err = new Error(`Invalid pairing: campaign objective "${strategy.recommended_objective}" cannot use optimization_event "${strategy.optimization_event}" — Meta rejects this combination. Build a revised strategy with a compatible optimization_event, or a compatible objective.`);
    err.code = "META_V2_INVALID_FIELD_COMBINATION";
    throw err;
  }
  // OFFSITE_CONVERSIONS (any conversion-event optimization) requires a
  // real, resolved Pixel to name in promoted_object — Meta rejects the ad
  // set with an unrelated-sounding "performance goal" error when this is
  // missing rather than naming the Pixel directly (the exact live bug
  // this validator exists to catch before it ever reaches Meta).
  if (CONVERSION_EVENT_TO_META_GOAL[strategy.optimization_event] && !resolvedAssets.pixelId) {
    const err = new Error(`optimization_event "${strategy.optimization_event}" requires a real Meta Pixel (promoted_object.pixel_id), but none is resolved for this strategy. Build a revised strategy once a Pixel is chosen.`);
    err.code = "META_V2_INVALID_FIELD_COMBINATION";
    throw err;
  }
  // Live bug (round 31, fourth recurrence): Meta now hard-requires
  // targeting_automation.advantage_audience to be explicitly 0 or 1 — no
  // default, and omitting it entirely is rejected outright ("you need to
  // enable or disable the Advantage audience feature," Meta error
  // 100/1870227). buildV2Targeting below always sets it, so a failure
  // here means some future code path built a targeting spec that skipped
  // it — caught here, before ANY Meta call, rather than as a round trip
  // to Meta's API to rediscover the same mandatory field a second time.
  const advantageAudience = targeting?.targeting_automation?.advantage_audience;
  if (advantageAudience !== 0 && advantageAudience !== 1) {
    const err = new Error("targeting_automation.advantage_audience must be explicitly 0 or 1 — Meta requires this field with no default and rejects the ad set outright when it's missing.");
    err.code = "META_V2_INVALID_FIELD_COMBINATION";
    throw err;
  }
}

// Live bug (round 31, fourth recurrence): "To create your ad set, you need
// to enable or disable the Advantage audience feature. This can be done by
// setting the advantage_audience flag to either 1 or 0 within the
// targeting_automation field in the targeting spec." (Meta error
// 100/1870227) — a newer Meta API requirement with no default; omitting
// the field entirely is rejected. Always 0 for every V2 campaign-mode
// strategy — never Meta's audience-EXPANSION default: the strategy names
// an explicit audience (gender/age/countries) the user actually approved,
// and Meta's "Advantage audience" (value 1) is documented to let Meta
// expand DELIVERY beyond that stated targeting on its own — silently
// running against people outside what was approved is exactly the class
// of drift a real spend decision must never be subject to unasked. If a
// future strategy genuinely wants broad/automatic audience expansion,
// that must become a real field on the strategy schema the user sees and
// approves, never a value hardcoded here without their knowledge.
// Exported (round 45) — campaignEditor.js's live ad-set audience edit
// reuses this exact targeting construction (same advantage_audience: 0
// discipline, never left to Meta's own expansion default) rather than
// re-deriving it independently.
export function buildV2Targeting(strategy, { instagramId = null } = {}) {
  return {
    ...buildTargeting({ countries: strategy.countries, ageMin: strategy.age_min, ageMax: strategy.age_max, gender: strategy.gender === "ALL" ? undefined : strategy.gender?.toLowerCase() }),
    // Manual placements, typed (placements.js): publisher_platforms +
    // facebook_positions/instagram_positions exactly as approved.
    // Advantage+ omits them (Meta automatic). MANUAL without placements,
    // unknown values, and Instagram-only without a resolved Instagram
    // identity throw BEFORE any Meta call — never a silent Advantage+.
    ...buildPlacementTargeting(strategy, { instagramId }),
    targeting_automation: { advantage_audience: 0 },
  };
}

// The Instagram identity for a creative/targeting: the one resolved and
// stored at build time when present; otherwise (a strategy stored before
// identity resolution ran for every Page) resolved live from the Page —
// Page-linked preferred, ambiguity yields null rather than a guess.
async function resolveInstagramIdForExecution(accessToken, resolvedAssets) {
  if (resolvedAssets?.instagramId) return resolvedAssets.instagramId;
  if (!resolvedAssets?.pageId) return null;
  const identity = await meta.resolveInstagramIdentity(accessToken, resolvedAssets.pageId).catch(() => null);
  return identity?.status === "exists" ? identity.accountId : null;
}

// Creative attach (Phase 1 follow-up) — a campaign-mode strategy's real
// creative was already resolved at build/revise time (creativeResolution.js,
// stored on resolvedAssets.creative — never re-derived here). This builds
// the same request shapes meta.boost_post/meta.create_image_ad
// (tools/meta/campaigns.js) already use, but calls meta.createAdCreative/
// meta.createAd DIRECTLY rather than through those tools' execute()
// wrappers — the ONLY reason being that this file's own always-on
// diagnostic logging (see executeCampaignMode's comment) needs the real
// request bodies, which the tool wrappers don't expose to a caller.
// resolvedAssets.creative is null for the three sources explicitly out of
// scope this session (GENERATED_IMAGE/GENERATED_VIDEO/USER_ATTACHED_MEDIA
// — see creativeResolution.js) or for a strategy stored before this
// feature existed — the campaign/ad set are still created either way,
// just honestly reported as not having a creative attached, never
// silently skipped without saying so.
const CREATIVE_UNSUPPORTED_SOURCES = new Set(["GENERATED_IMAGE", "GENERATED_VIDEO", "USER_ATTACHED_MEDIA"]);
async function attachCampaignCreative(stored, accessToken, adAccountId, adSetId, campaignId, pageId, instagramId = null) {
  const { strategy, resolvedAssets } = stored;
  const creative = resolvedAssets.creative;
  if (!creative) {
    const source = strategy.creative_strategy?.source;
    const skippedReason = CREATIVE_UNSUPPORTED_SOURCES.has(source)
      ? `creative_strategy.source "${source}" isn't supported for automatic ad attach yet — the campaign and ad set were created (paused), but you'll need to add the actual ad creative manually in Ads Manager.`
      : "No creative was resolved for this strategy — the campaign and ad set were created (paused), but no ad was attached.";
    return { adId: null, creativeId: null, attached: false, skippedReason };
  }

  // Stream A (test stage, P-A10 case 4) — execution-time product-match
  // backstop. The build-time P-A4 check is the primary defense, but a row
  // stored BEFORE it shipped (or otherwise fabricated) can still carry a
  // creative about a different product than the strategy's goal names.
  // Re-run the same policy here, against the stored strategy/snapshot/
  // creative, before any ad is created: a Patrick Ta post stored under a
  // Maybelline goal must refuse here, not reach Meta. Runs BEFORE the
  // live-caption re-validation below (which only compares the live
  // caption to the stored one — it cannot see that the stored one was
  // wrong for the goal in the first place). The throw propagates through
  // executeCampaignMode's existing cleanup (campaign deleted, original
  // error rethrown unchanged), exactly like the caption-mismatch throw.
  if (creative.source === "EXISTING_PAGE_POST" || creative.source === "EXISTING_INSTAGRAM_POST") {
    const productMatchErrors = checkCreativeProductMatchPolicy(strategy, "", stored.snapshot || null, creative, null);
    if (productMatchErrors.length) {
      const err = new Error(`Creative verification failed: ${productMatchErrors[0].message} No ad was created.`);
      err.code = "META_V2_CREATIVE_MISMATCH";
      throw err;
    }
  }

  // Stream A — execution-time re-validation of WHAT the post is about,
  // not just which id it has. The resolved creative was verified at
  // build/revise time against the snapshot then; the post may since have
  // been edited or deleted on Facebook, or the stored row may predate
  // the anti-fabrication checks entirely. Re-read the LIVE post from
  // Meta and compare its real caption (and linked product, recomputed
  // the same literal way) against what the strategy claims. A mismatch
  // throws BEFORE createAdCreative — no ad is ever created from a post
  // that no longer says what the strategy claims it says. The throw
  // propagates through executeCampaignMode's existing cleanup (campaign
  // deleted, original error rethrown unchanged).
  if (creative.source === "EXISTING_PAGE_POST" || creative.source === "EXISTING_INSTAGRAM_POST") {
    const liveCaption = creative.source === "EXISTING_PAGE_POST"
      ? (await meta.getPagePost(accessToken, pageId, creative.contentId)).message || null
      : (await meta.getInstagramMedia(accessToken, creative.contentId)).caption || null;
    const normalize = (s) => (s || "").toLowerCase().replace(/\s+/g, " ").trim();
    // Back-compat: rows stored before P-A3 carry no caption at all. A
    // missing stored caption means "cannot verify what was never
    // stored" — the object_story_id read-back below is still enforced,
    // and the failure mode is a loud refusal to proceed on a stale row
    // only when the strategy ALSO names a product (the case that can
    // actually be fabricated). A row with no stored caption and no
    // requested product proceeds on the id check alone, exactly as
    // before — do not invent a caption to compare against.
    const storedCaption = creative.caption || null;
    if (storedCaption && normalize(liveCaption) !== normalize(storedCaption)) {
      const err = new Error(`Creative verification failed: the live ${creative.source === "EXISTING_PAGE_POST" ? "Facebook post" : "Instagram post"} (${creative.contentId}) no longer has the caption this strategy was built on — it may have been edited or replaced since. Rebuild the strategy so the creative is re-resolved from current data; no ad was created.`);
      err.code = "META_V2_CREATIVE_MISMATCH";
      throw err;
    }
    if (storedCaption && creative.linkedProduct?.name) {
      const liveItem = { caption: liveCaption, captionExcerpt: liveCaption ? liveCaption.slice(0, 140) : null, linkedProduct: null };
      // linkedProduct is recomputed from the LIVE caption against the
      // store's real products (same literal rule as the snapshot, via the
      // statically imported matchLinkedProduct — never a duplicated rule),
      // not trusted from the stored row: a caption edited to be about a
      // different product must fail here even if the stored row still
      // claims the old one.
      const sampleProducts = stored.snapshot?.business?.sampleProducts || [];
      if (!stored.snapshot?.business?.sampleProducts) {
        logger.warn("meta_expert_v2.execute_strategy.creative_revalidation_no_snapshot_products", { strategyId: stored.id, contentId: creative.contentId });
      }
      liveItem.linkedProduct = matchLinkedProduct(liveCaption, sampleProducts);
      if (!postMatchesProduct(liveItem, creative.linkedProduct.name)) {
        const err = new Error(`Creative verification failed: the live post (${creative.contentId}) is no longer about "${creative.linkedProduct.name}" — its caption changed since this strategy was built. Rebuild the strategy so the creative is re-resolved from current data; no ad was created.`);
        err.code = "META_V2_CREATIVE_MISMATCH";
        throw err;
      }
    }
  }

  let creativeFields;
  if (creative.source === "EXISTING_PAGE_POST") {
    creativeFields = { name: `${strategy.business_goal} — creative`, object_story_id: creative.contentId };
  } else if (creative.source === "EXISTING_INSTAGRAM_POST") {
    const igAccountId = instagramId || await meta.getInstagramAccountId(accessToken, pageId);
    if (!igAccountId) {
      const err = new Error("No Instagram Business Account identity could be resolved for this Page — cannot attach the resolved Instagram post. Link the Instagram account to the Page, or reconnect Meta and approve the Instagram permission, then try again.");
      err.code = "META_V2_INSTAGRAM_IDENTITY_REQUIRED";
      throw err;
    }
    // instagram_user_id, not instagram_actor_id — Meta deprecated the
    // latter in Marketing API v22.0 (migration deadline Jan 21, 2026,
    // already passed); source_instagram_media_id is unaffected. Both
    // belong INSIDE object_story_spec (confirmed against Meta's own
    // docs) — a flat top-level pair is silently ignored by the real API,
    // which is exactly why the read-back verification below (checking
    // object_story_spec.source_instagram_media_id) previously could never
    // have passed against a real account.
    creativeFields = { name: `${strategy.business_goal} — creative`, object_story_spec: { instagram_user_id: igAccountId, source_instagram_media_id: creative.contentId } };
  } else if (creative.source === "PRODUCT_IMAGE" && creative.layout === "CAROUSEL") {
    // Round 48 (carousel ads) — verified empirically against the live Meta
    // API (v25.0): child_attachments nested inside object_story_spec.
    // link_data (same wrapper the single-card link_data shape above
    // already uses); call_to_action FLAT inside each child_attachment
    // (its own third, distinct placement — neither the top-level shape
    // EXISTING_PAGE_POST uses nor the nested-in-link_data shape the
    // single-card PRODUCT_IMAGE case above uses); each child carries its
    // own link/image_hash/name/description; the parent link_data.link is
    // still required/accepted; NO parent message — sending one was never
    // tested as accepted and the user's own confirmation explicitly says
    // not to invent one here.
    //
    // Defense in depth — creativeResolution.js's own
    // resolveCarouselSelection already enforces this bound at propose/
    // build time; re-checked here too (same cited numbers, imported, never
    // re-declared) so a strategy stored before this bound existed, or
    // reached via any other path, can never silently send an out-of-range
    // card count to Meta. A rejection Meta itself still returns for some
    // OTHER count-related reason (e.g. an account-level restriction this
    // app doesn't know about) surfaces verbatim below — never swallowed,
    // never silently truncated.
    if (creative.cards.length < MIN_CAROUSEL_CARDS || creative.cards.length > MAX_CAROUSEL_CARDS) {
      throw new Error(`A carousel must have between ${MIN_CAROUSEL_CARDS} and ${MAX_CAROUSEL_CARDS} cards — this strategy has ${creative.cards.length}.`);
    }
    const childAttachments = [];
    for (const card of creative.cards) {
      const imgRes = await fetch(card.imageUrl);
      if (!imgRes.ok) throw new Error(`Could not fetch the resolved product image for "${card.productName}" from ${card.imageUrl}`);
      const base64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");
      const { hash } = await meta.uploadAdImage(accessToken, adAccountId, base64);
      // Per-card call_to_action, built here (not in the shared CTA block
      // below, which assumes ONE destination link) — each card's button
      // must land on THAT product's own page, verified live: tapping card
      // N lands on product N's page, never a shared/parent link.
      childAttachments.push({
        link: card.link, image_hash: hash, name: card.productName,
        // Completion 2: card description is ad copy the public sees — a
        // price goes there ONLY when sourced (website/catalogue), with
        // its label stripped to the plain amount; "price not listed"
        // cards carry no price text at all, never a placeholder.
        description: card.priceInfo?.status === "sourced" ? `PKR ${card.priceInfo.amount.toLocaleString("en-US")}` : "",
        call_to_action: strategy.cta ? { type: strategy.cta, value: { link: card.link } } : undefined,
      });
    }
    // Parent link_data.link — real data only, never invented: the
    // explicitly confirmed/verified destination_url for this strategy,
    // falling back to the connected store's own real homepage/shop URL
    // (snapshot.business.storeUrl — the same real field destination_url's
    // own suggestion already draws from), falling back to the first
    // card's own link only if neither broader URL is known.
    const parentLink = strategy.destination_url || stored.snapshot?.business?.storeUrl || creative.cards[0].link;
    creativeFields = {
      name: `${strategy.business_goal} — creative`,
      // instagram_user_id alongside page_id when an identity resolved —
      // without it Meta runs the ad under the Page identity only and
      // Instagram placements/identity are not what was approved.
      object_story_spec: { page_id: pageId, ...(instagramId ? { instagram_user_id: instagramId } : {}), link_data: { link: parentLink, child_attachments: childAttachments } },
    };
  } else if (creative.source === "PRODUCT_IMAGE") {
    const imgRes = await fetch(creative.imageUrl);
    if (!imgRes.ok) throw new Error(`Could not fetch the resolved product image from ${creative.imageUrl}`);
    const base64 = Buffer.from(await imgRes.arrayBuffer()).toString("base64");
    const { hash } = await meta.uploadAdImage(accessToken, adAccountId, base64);
    creativeFields = {
      name: `${strategy.business_goal} — creative`,
      object_story_spec: { page_id: pageId, ...(instagramId ? { instagram_user_id: instagramId } : {}), link_data: { image_hash: hash, message: creative.primaryText, name: creative.productName, link: creative.link } },
    };
  } else {
    throw new Error(`Unrecognized resolved creative source "${creative.source}".`);
  }

  // Round 35 fix (live bug — Meta error 100/3858720: "Your campaign
  // objective requires an external website URL. Select a call to action
  // and enter a website URL in the ad creative section."). strategy.cta
  // is ALWAYS resolved (a real field, real per-objective default — see
  // strategySchema.js's CTA_DEFAULT_BY_OBJECTIVE) but was never read HERE
  // for ANY source — every campaign this executor has ever created
  // shipped with no call-to-action at all. Fixed once, after the source-
  // specific branch above, so no future source can add itself without
  // also going through this.
  //
  // Round 46 correction — placement varies by source, presence does not.
  // Verified empirically against the live Meta API (v25.0): a top-level
  // call_to_action IS accepted alongside a bare object_story_id
  // (EXISTING_PAGE_POST) — POSTing {object_story_id,
  // call_to_action:{type:"SHOP_NOW", value:{link:...}}} to .../adcreatives
  // returned a real creative id. But for a link_data creative
  // (PRODUCT_IMAGE), that same top-level placement was REJECTED outright
  // by Meta (error 100/2238146) — not silently ignored; execution failed
  // before the ad was ever created, so no PRODUCT_IMAGE ad has shipped
  // with a missing or broken CTA. Nesting call_to_action inside
  // object_story_spec.link_data instead returned a real creative id.
  // EXISTING_INSTAGRAM_POST has never been verified against live Meta
  // either way — left at its pre-existing top-level placement rather than
  // guessed at; the read-back check below now actually inspects
  // call_to_action for every source, so a wrong placement there will
  // surface as a real, loud verification failure instead of silently
  // passing.
  //
  // destinationLink prefers creative.link (PRODUCT_IMAGE already has a
  // real, resolved product permalink — unaffected by this fix) and falls
  // back to strategy.destination_url (EXISTING_PAGE_POST/
  // EXISTING_INSTAGRAM_POST have no inherent link — see policy.js's
  // verifyDestinationUrl and strategyBuilder.js's needsDestinationUrl,
  // which block execute_strategy from ever reaching here without one when
  // the objective needs it). Never invented here — if both are null (an
  // objective that doesn't need a link at all), the CTA is sent with no
  // value, matching a CTA type that needs none (e.g. CONTACT_US).
  // A CTA value Meta itself rejects surfaces as a normal thrown error from
  // createAdCreative below — metaFetch (api.js) already preserves Meta's
  // real message/code/subcode, and nothing here or in executeCampaignMode's
  // caller catches-and-retries it; the campaign-cleanup catch below
  // rethrows the ORIGINAL error unchanged after best-effort cleanup.
  // Round 48 — a carousel already set its own, PER-CARD call_to_action
  // above (each card needs its OWN link in call_to_action.value, not one
  // shared destination) — this block assumes a single destination for the
  // whole creative, which is never true for a carousel, so it's skipped
  // entirely for that case rather than overwriting/duplicating what the
  // carousel branch already built correctly.
  const destinationLink = creative.link || strategy.destination_url || null;
  if (strategy.cta && creative.layout !== "CAROUSEL") {
    const callToAction = { type: strategy.cta, value: destinationLink ? { link: destinationLink } : undefined };
    if (creative.source === "PRODUCT_IMAGE") {
      creativeFields.object_story_spec.link_data.call_to_action = callToAction;
    } else {
      creativeFields.call_to_action = callToAction;
    }
  }

  logger.info("meta_expert_v2.execute_strategy.creative_request", { strategyId: stored.id, adAccountId, body: creativeFields });
  const adCreative = await meta.createAdCreative(accessToken, adAccountId, creativeFields);
  logger.info("meta_expert_v2.execute_strategy.creative_response", { strategyId: stored.id, adCreative });

  const adFields = { name: strategy.business_goal, adset_id: adSetId, creative: { creative_id: adCreative.id }, status: "PAUSED" };
  logger.info("meta_expert_v2.execute_strategy.ad_request", { strategyId: stored.id, adAccountId, body: adFields });
  const ad = await meta.createAd(accessToken, adAccountId, adFields);
  logger.info("meta_expert_v2.execute_strategy.ad_response", { strategyId: stored.id, ad });

  // Read-back verification (requirement: confirm the created ad actually
  // matches the plan, not just trust the create call's own response) —
  // re-fetches both the ad and its creative directly from Meta and checks
  // them against what this call actually intended, rather than assuming
  // a 200 response means the real stored object is correct.
  const verifyAd = await meta.getAd(accessToken, ad.id);
  if (verifyAd.status !== "PAUSED" || verifyAd.adset_id !== adSetId || verifyAd.campaign_id !== campaignId) {
    throw new Error(`Ad verification failed: readback (status=${verifyAd.status}, adset_id=${verifyAd.adset_id}, campaign_id=${verifyAd.campaign_id}) does not match what was created (expected status=PAUSED, adset_id=${adSetId}, campaign_id=${campaignId}).`);
  }
  const verifyCreative = await meta.getAdCreative(accessToken, adCreative.id);
  if (creative.source === "EXISTING_PAGE_POST" && verifyCreative.object_story_id !== creative.contentId) {
    throw new Error(`Creative verification failed: readback object_story_id (${verifyCreative.object_story_id}) does not match the resolved post (${creative.contentId}).`);
  }
  if (creative.source === "EXISTING_INSTAGRAM_POST" && verifyCreative.object_story_spec?.source_instagram_media_id !== creative.contentId) {
    throw new Error(`Creative verification failed: readback source_instagram_media_id (${verifyCreative.object_story_spec?.source_instagram_media_id}) does not match the resolved post (${creative.contentId}).`);
  }
  // When an Instagram identity was sent (product/carousel alongside
  // page_id, or an existing Instagram post), the read-back — which
  // requests object_story_spec in full (api.js getAdCreative) — must
  // confirm Meta actually stored it, not silently dropped it.
  const sentInstagramId = creativeFields.object_story_spec?.instagram_user_id || null;
  if (sentInstagramId && verifyCreative.object_story_spec?.instagram_user_id !== sentInstagramId) {
    throw new Error(`Creative verification failed: readback instagram_user_id (${verifyCreative.object_story_spec?.instagram_user_id || "none"}) does not match the resolved Instagram identity (${sentInstagramId}) that was sent.`);
  }
  if (creative.source === "PRODUCT_IMAGE" && creative.layout === "CAROUSEL") {
    // Round 48 — every card, not just the first/last, the same "confirm
    // what was actually applied, never just trust the create response"
    // principle as every other source here, extended to a per-card list.
    const verifyChildren = verifyCreative.object_story_spec?.link_data?.child_attachments || [];
    if (verifyChildren.length !== creative.cards.length) {
      throw new Error(`Creative verification failed: readback carousel has ${verifyChildren.length} card(s), expected ${creative.cards.length}.`);
    }
    creative.cards.forEach((card, i) => {
      const child = verifyChildren[i] || {};
      if (child.link !== card.link) {
        throw new Error(`Creative verification failed: card ${i + 1} readback link (${child.link}) does not match the resolved product link (${card.link}).`);
      }
      if (child.name !== card.productName) {
        throw new Error(`Creative verification failed: card ${i + 1} readback name (${child.name}) does not match the resolved product name (${card.productName}).`);
      }
      if (strategy.cta && child.call_to_action?.type !== strategy.cta) {
        throw new Error(`Creative verification failed: card ${i + 1} readback call_to_action (${child.call_to_action?.type || "none"}) does not match the requested CTA (${strategy.cta}).`);
      }
    });
  } else if (creative.source === "PRODUCT_IMAGE" && verifyCreative.object_story_spec?.link_data?.link !== creative.link) {
    throw new Error(`Creative verification failed: readback link (${verifyCreative.object_story_spec?.link_data?.link}) does not match the resolved product link (${creative.link}).`);
  }
  // Round 46 — the read-back previously inspected nothing about
  // call_to_action for any source; that gap is exactly how the
  // PRODUCT_IMAGE placement bug above (top-level, rejected by Meta with
  // error 100/2238146 for link_data creatives) could have gone unverified
  // even after a fix landed. Checked for every source now, not just
  // PRODUCT_IMAGE — EXISTING_INSTAGRAM_POST's top-level placement has
  // never been verified against live Meta either, and this is how that
  // gets found out rather than assumed. Carousel's own CTA (per card) was
  // already verified above — never duplicated/overwritten here.
  if (strategy.cta && creative.layout !== "CAROUSEL") {
    const verifyCtaType = creative.source === "PRODUCT_IMAGE"
      ? verifyCreative.object_story_spec?.link_data?.call_to_action?.type
      : verifyCreative.call_to_action?.type;
    if (verifyCtaType !== strategy.cta) {
      throw new Error(`Creative verification failed: readback call_to_action (${verifyCtaType || "none"}) does not match the requested CTA (${strategy.cta}).`);
    }
  }
  logger.info("meta_expert_v2.execute_strategy.readback_verify", { strategyId: stored.id, adId: ad.id, creativeId: adCreative.id, verifiedAgainstPlan: true });

  return { adId: ad.id, creativeId: adCreative.id, attached: true, skippedReason: null };
}

function loadExecutable(userId, conversationId, strategyId) {
  const stored = strategyId ? getStoredStrategy(userId, strategyId) : getActiveStrategyForConversation(userId, conversationId);
  if (!stored) {
    const err = new Error(strategyId ? `No strategy found with id "${strategyId}" for this account.` : "No current strategy exists for this conversation.");
    err.code = "META_V2_STRATEGY_REQUIRED";
    throw err;
  }
  if (strategyId && stored.conversationId && conversationId && stored.conversationId !== conversationId) {
    const err = new Error(`Strategy "${strategyId}" belongs to a different conversation, not this one — it can't be executed here.`);
    err.code = "META_V2_STRATEGY_REQUIRED";
    throw err;
  }
  if (!EXECUTABLE_STATUSES.has(stored.status)) {
    const err = new Error(stored.status === "executed" ? "This strategy has already been executed — build a new strategy for another campaign." : `This strategy is no longer active (status: ${stored.status}) — build a new strategy.`);
    err.code = "META_V2_STRATEGY_REQUIRED";
    throw err;
  }
  return stored;
}

async function executeCampaignMode(stored, accessToken, userId, currency) {
  const { strategy, resolvedAssets } = stored;
  const instagramId = await resolveInstagramIdForExecution(accessToken, resolvedAssets);
  const targeting = buildV2Targeting(strategy, { instagramId });
  // Fail fast, before any Meta network call (including the campaign
  // create — a broken targeting spec is now caught before that call too,
  // rather than after a campaign already exists that then needs cleanup)
  // — see validateCampaignFieldCombination's own comment above.
  validateCampaignFieldCombination(strategy, resolvedAssets, targeting);
  const minorUnitBudget = toMetaBudgetMinorUnits(strategy.budget_daily, currency);
  // Defense in depth — deriveXIfMissing/normalizeStrategyEnumAliases
  // (strategySchema.js) only run at build/revise TIME. A strategy that
  // was built/revised BEFORE this bid-strategy fix shipped and has sat
  // in 'proposed' since (a real live scenario — the same conversation
  // gets reused across many testing rounds) carries its stale
  // LOWEST_COST_WITH_BID_CAP/COST_CAP value forever, since nothing
  // re-touches an already-stored row until its NEXT build/revise call.
  // The schema now only allows LOWEST_COST_WITHOUT_CAP at all, so any
  // other stored value is unconditionally stale — safe to correct right
  // here, at the one place that actually spends real API calls, rather
  // than let an old row's zombie enum value reach Meta's real API again.
  const safeBidStrategy = strategy.bid_strategy === "LOWEST_COST_WITHOUT_CAP" ? strategy.bid_strategy : "LOWEST_COST_WITHOUT_CAP";
  // Live bug (round 31): approval/budget/Pixel all worked and the request
  // reached Meta, which then rejected it: "Bid amount required... For
  // LOWEST_COST_WITH_BID_CAP you must provide bid_amount... For TARGET_COST
  // you must provide bid_amount..." (Meta error 100/1815857) — even though
  // bid_strategy sent on the ad set below was always LOWEST_COST_WITHOUT_
  // CAP (see safeBidStrategy above), which needs no bid_amount at all. Root
  // cause: the campaign below ALSO carried its own daily_budget, which is
  // what turns on Meta's Campaign Budget Optimization (CBO) — and under
  // CBO, bid_strategy belongs on the CAMPAIGN, not the ad set; Meta ignores
  // whatever bid_strategy an ad set sends in that mode. Since this campaign
  // was never given a bid_strategy of its own, Meta fell back to a capped
  // default at the campaign level with no bid_amount behind it — hence the
  // error, regardless of what the ad set said. Every strategy this executor
  // builds is exactly one ad set per campaign (Step 8/9), so there is no
  // reason to run CBO at all: budget now lives ONLY on the ad set (Ad Set
  // Budget Optimization/ABO), which is where bid_strategy already is —
  // eliminating the CBO/ABO mismatch rather than trying to keep both
  // budget levels and both bid_strategy locations in sync.
  // Live bug (round 31, second recurrence): with CBO genuinely off (no
  // campaign-level daily_budget — confirmed: the bid_amount error is gone,
  // replaced by a DIFFERENT one), Meta now requires
  // is_adset_budget_sharing_enabled to be explicitly declared: "You must
  // specify True or False in the field is_adset_budget_sharing_enabled if
  // you are not using campaign budget... Passing in True will enable your
  // ad sets to share 20% of their budget to optimize overall performance"
  // (Meta error 100/4834011). Explicitly false — each ad set's approved
  // budget must stay exactly what was approved; Meta reallocating a slice
  // of it on its own is exactly the kind of silent-drift a real spend
  // decision must never be subject to unasked.
  const campaignParams = { name: campaignNameForStrategy(strategy), objective: strategy.recommended_objective, status: "PAUSED", isAdsetBudgetSharingEnabled: false };
  // Diagnostic logging (round 31 live bug: the identical Meta error
  // 100/1815857 recurred after the CBO/ABO fix above was deployed, because
  // that fix hadn't actually been deployed yet — see round 31's follow-up
  // commits) — the NEXT live attempt needs real evidence instead of
  // another guess. campaignRequestBody mirrors meta.createCampaign's own
  // body construction exactly (api.js adds special_ad_categories: [] and
  // renames dailyBudget -> daily_budget/isAdsetBudgetSharingEnabled ->
  // is_adset_budget_sharing_enabled; there is no dailyBudget key in
  // campaignParams at all, so no daily_budget reaches this request) —
  // this is genuinely what leaves the server, not an approximation.
  // meta.createAdSet passes its fields argument straight through as the
  // body with no renaming, so adSetParams below IS the real request body.
  // Always-on (not gated by META_EXPERT_V2_TRACE) since this is the one
  // call path that spends real money and needs to be diagnosable from
  // production logs on the very next attempt, not just when tracing is
  // deliberately turned on beforehand.
  const campaignRequestBody = { name: campaignParams.name, objective: campaignParams.objective, status: campaignParams.status, is_adset_budget_sharing_enabled: campaignParams.isAdsetBudgetSharingEnabled, special_ad_categories: [] };
  logger.info("meta_expert_v2.execute_strategy.campaign_request", { strategyId: stored.id, adAccountId: resolvedAssets.adAccountId, body: campaignRequestBody });
  const campaign = await meta.createCampaign(accessToken, resolvedAssets.adAccountId, campaignParams);
  logger.info("meta_expert_v2.execute_strategy.campaign_response", { strategyId: stored.id, campaign });

  const adSetParams = {
    name: `${strategy.business_goal} — ad set`,
    campaign_id: campaign.id,
    daily_budget: minorUnitBudget,
    billing_event: "IMPRESSIONS",
    ...buildOptimizationFields(strategy, resolvedAssets.pixelId),
    bid_strategy: safeBidStrategy,
    targeting,
    status: "PAUSED",
  };
  logger.info("meta_expert_v2.execute_strategy.adset_request", { strategyId: stored.id, adAccountId: resolvedAssets.adAccountId, body: adSetParams });
  // Live gap (round 31): the campaign above is created FIRST — if this ad
  // set creation then fails (exactly what the bid_amount rejection does),
  // nothing previously cleaned it up. A real, empty, PAUSED campaign was
  // left behind on the actual ad account on every single failed attempt —
  // never spending money by itself, but a genuine orphan accumulating with
  // every retry during live testing. Best-effort: on any failure past this
  // point, delete the campaign we just created before rethrowing the
  // original error (never masking it with a cleanup failure) — a cleanup
  // failure is logged, not thrown, since the customer needs the REAL
  // reason execution failed, not a secondary cleanup problem.
  // Live gap (this feature): the ad set above was the last step before —
  // now the creative/ad attach (attachCampaignCreative) runs too, and a
  // failure THERE is exactly as orphan-prone as an ad-set failure (a real
  // campaign + ad set left behind, no ad ever attached). Both now share
  // this ONE try block and the SAME cleanup on any failure past this
  // point, rather than only guarding the ad set creation.
  let adSet;
  let creativeResult;
  try {
    adSet = await meta.createAdSet(accessToken, resolvedAssets.adAccountId, adSetParams);
    logger.info("meta_expert_v2.execute_strategy.adset_response", { strategyId: stored.id, adSet });
    creativeResult = await attachCampaignCreative(stored, accessToken, resolvedAssets.adAccountId, adSet.id, campaign.id, resolvedAssets.pageId, instagramId);
  } catch (err) {
    try {
      await meta.setCampaignStatus(accessToken, campaign.id, "DELETED");
      logger.warn("meta_expert_v2.execute_strategy.orphaned_campaign_cleaned_up", { strategyId: stored.id, campaignId: campaign.id });
    } catch (cleanupErr) {
      logger.error("meta_expert_v2.execute_strategy.orphaned_campaign_cleanup_failed", { strategyId: stored.id, campaignId: campaign.id, cleanupError: cleanupErr.message });
    }
    throw err;
  }

  const executionResult = {
    campaignId: campaign.id, adSetId: adSet.id, adAccountId: resolvedAssets.adAccountId, pageId: resolvedAssets.pageId, status: "PAUSED",
    adId: creativeResult.adId, creativeId: creativeResult.creativeId, creativeAttached: creativeResult.attached, creativeSkippedReason: creativeResult.skippedReason,
  };
  publishEvent(userId, "meta_ads", "meta_ads_event", { eventSubtype: "campaign_created", campaignId: campaign.id, name: strategy.business_goal, source: "meta_expert_v2" });
  if (creativeResult.attached) {
    publishEvent(userId, "meta_ads", "meta_ads_event", { eventSubtype: "ad_created", adId: creativeResult.adId, adSetId: adSet.id, name: strategy.business_goal, source: "meta_expert_v2", format: resolvedAssets.creative?.source || null });
  }
  return executionResult;
}

// Explicit-action mode (Step 10) — a lightweight campaign wrapping a
// SINGLE fixed action (boost an existing post, or run an attached image/
// video) rather than a full multi-decision strategy. Still creates a real
// Campaign + Ad Set first (Meta's structure requires it), then attaches
// the actual creative via the SAME internal tools the explicit-action
// chat flow already uses — called directly, never through LLM dispatch.
//
// Round 37 fix (live production incident: Meta error 100/3858558, "budget
// must be at least PKR250.00" — a PKR 600/day boost reached Meta
// unconverted, read as PKR 6.00). Ad-set creation now goes through the
// RAW meta.createAdSet primitive directly (same primitive
// executeCampaignMode above already uses), not the registered
// meta.create_ad_set TOOL (campaigns.js) — that tool's own
// assertBudgetWithinCap checks the raw number against
// MAX_EXECUTABLE_DAILY_BUDGET in MAJOR units, so handing it an
// already-converted minor-unit number would trip that cap falsely.
// Bypassing it is not a protection loss: executeStrategy's own shared
// pre-check (dailyBudgetAtExecution > MAX_EXECUTABLE_DAILY_BUDGET, major
// units, above, before EITHER mode dispatches) already enforces the
// identical cap — campaign mode has never gone through the V1 tool's own
// check either. campaigns.js itself is untouched by this fix; V1's own
// direct callers of meta.create_ad_set/meta.boost_post/meta.create_image_ad
// are unaffected.
//
// Bundled with the currency fix (never shipped separately — see round-37
// discussion): fixing the units alone would let this request reach Meta
// and spend under Campaign Budget Optimization (a campaign-level
// dailyBudget was being sent to meta.createCampaign below), the exact
// budget structure round 31 deliberately rejected for campaign mode
// after it caused a real bid_amount rejection. No campaign-level budget
// is sent here anymore, and isAdsetBudgetSharingEnabled is now declared
// explicitly false (was previously omitted/left to Meta's default) —
// budget lives ONLY on the ad set (ABO), mirroring executeCampaignMode
// exactly. bid_strategy is set explicitly in code we control
// (LOWEST_COST_WITHOUT_CAP) — the same value the now-bypassed V1 tool
// already hardcoded, so this is not a behavior change, just made visible
// here. optimization_goal was hardcoded LINK_CLICKS unconditionally until
// round 39 — deriving it from the real objective/optimization_event
// remains a separate, tracked gap (dispatch-unification plan, #7); what
// round 39 fixes is narrower: BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST's
// object_story_id creative reuses an EXISTING post, which usually has no
// link of its own, so requesting LINK_CLICKS optimization on it fails at
// Meta with error 100/1815520 ("the link in this ad is either missing or
// invalid for Link Click Ads optimization") the moment the boosted post
// happens to be a plain photo/text post — see explicitActionOptimizationGoal
// below.
function explicitActionOptimizationGoal(actionType) {
  // A boosted existing post (object_story_id creative) structurally has no
  // link field at all (see explicitActionNeedsUnsupportedCta's matching
  // comment, strategyBuilder.js) — POST_ENGAGEMENT is Meta's own correct
  // goal for this shape (exactly what Meta's own "Boost Post" UI defaults
  // to), and never requires a link to exist. USE_ATTACHED_IMAGE/
  // USE_ATTACHED_VIDEO create a genuinely NEW ad via meta.create_image_ad/
  // meta.create_video_ad with a real link (see the destination_url refusal
  // in strategyBuilder.js, round 39) — LINK_CLICKS is the correct goal
  // there, unchanged from before.
  return ["BOOST_FACEBOOK_POST", "BOOST_INSTAGRAM_POST"].includes(actionType) ? "POST_ENGAGEMENT" : "LINK_CLICKS";
}
async function executeExplicitAction(stored, accessToken, userId, conversationId, currency) {
  const { strategy, resolvedAssets } = stored;
  const objective = strategy.recommended_objective || "OUTCOME_ENGAGEMENT";
  // Round 37 defense-in-depth — mirrors the build-time refusal in
  // strategyBuilder.js (explicitActionNeedsUnsupportedCta) so a strategy
  // stored in 'proposed' before that check shipped can't slip through:
  // BOOST_FACEBOOK_POST/BOOST_INSTAGRAM_POST structurally cannot carry a
  // call_to_action/destination link (meta.boost_post has no such
  // parameter), so a sales/purchase-style objective here would reach Meta
  // and fail with the same error 100/3858720 this whole fix exists to
  // avoid. Refused before any Meta call, never attempted.
  if (["BOOST_FACEBOOK_POST", "BOOST_INSTAGRAM_POST"].includes(strategy.action_type)
    && (["PURCHASE", "ADD_TO_CART"].includes(strategy.optimization_event) || strategy.recommended_objective === "OUTCOME_SALES")) {
    const err = new Error(`Boosting an existing post can't be set up for a Sales/Purchase objective yet — Meta requires a destination URL and call-to-action button for that objective, and this app can't attach one to a boosted post today. Build a full campaign strategy instead.`);
    err.code = "META_V2_EXPLICIT_ACTION_CTA_UNSUPPORTED";
    throw err;
  }
  // Placements/targeting are built (and validated) BEFORE the campaign is
  // created: MANUAL placements map onto publisher_platforms + positions
  // exactly as in campaign mode, unknown/MANUAL-without-placements and
  // Instagram-only-without-identity refuse here with nothing created in
  // Meta — never a silent Advantage+ ad set under an approved manual
  // placement. Age/gender ride along when the strategy carries them.
  const instagramId = await resolveInstagramIdForExecution(accessToken, resolvedAssets);
  const explicitTargeting = buildV2Targeting(
    { ...strategy, countries: strategy.countries || ["PK"] },
    { instagramId }
  );
  const campaignParams = { name: campaignNameForStrategy(strategy), objective, status: "PAUSED", isAdsetBudgetSharingEnabled: false };
  // Diagnostic logging (round 31) — see executeCampaignMode's matching log
  // lines above; kept here too so a live report is distinguishable by
  // which of the two modes actually dispatched (see the dispatch log in
  // executeStrategy below), not assumed from the conversation's shape.
  logger.info("meta_expert_v2.execute_strategy.explicit_action.campaign_request", { strategyId: stored.id, adAccountId: resolvedAssets.adAccountId, body: { name: campaignParams.name, objective: campaignParams.objective, status: campaignParams.status, is_adset_budget_sharing_enabled: campaignParams.isAdsetBudgetSharingEnabled, special_ad_categories: [] } });
  const campaign = await meta.createCampaign(accessToken, resolvedAssets.adAccountId, campaignParams);
  logger.info("meta_expert_v2.execute_strategy.explicit_action.campaign_response", { strategyId: stored.id, campaign });
  // Live gap (round 31) — same orphaned-campaign risk as executeCampaignMode
  // above: the campaign is already created by this point, and everything
  // below it (ad set creation, then the boost/create-image-ad call) can
  // still fail. Best-effort cleanup on any failure past this point, same
  // pattern: delete the campaign we just created, log the cleanup
  // outcome, and always rethrow the ORIGINAL error — a cleanup failure
  // must never replace the real reason execution failed.
  let adSet;
  let creativeResult;
  try {
    const adSetParams = {
      name: `${strategy.business_goal} — ad set`,
      campaign_id: campaign.id,
      daily_budget: toMetaBudgetMinorUnits(strategy.budget_daily, currency),
      billing_event: "IMPRESSIONS",
      optimization_goal: explicitActionOptimizationGoal(strategy.action_type),
      bid_strategy: "LOWEST_COST_WITHOUT_CAP",
      targeting: explicitTargeting,
      status: "PAUSED",
    };
    logger.info("meta_expert_v2.execute_strategy.explicit_action.adset_request", { strategyId: stored.id, adAccountId: resolvedAssets.adAccountId, body: adSetParams });
    adSet = await meta.createAdSet(accessToken, resolvedAssets.adAccountId, adSetParams);
    logger.info("meta_expert_v2.execute_strategy.explicit_action.adset_response", { strategyId: stored.id, adSet });
    // meta.create_ad_set's own execute() (campaigns.js) published this
    // event as a side effect — bypassing that tool (see this function's
    // header comment) means replicating the publish explicitly here, so
    // ad_set_created automations don't silently stop firing.
    publishEvent(userId, "meta_ads", "meta_ads_event", { eventSubtype: "ad_set_created", adSetId: adSet.id, campaignId: campaign.id, name: adSetParams.name });

    if (strategy.action_type === "BOOST_FACEBOOK_POST") {
      creativeResult = await getTool("meta.boost_post").execute(
        { adAccountId: resolvedAssets.adAccountId, adSetId: adSet.id, name: strategy.business_goal, postId: resolvedAssets.contentId },
        { userId, conversationId }
      );
    } else if (strategy.action_type === "BOOST_INSTAGRAM_POST") {
      creativeResult = await getTool("meta.boost_post").execute(
        { adAccountId: resolvedAssets.adAccountId, adSetId: adSet.id, name: strategy.business_goal, instagramMediaId: resolvedAssets.contentId, pageId: resolvedAssets.pageId },
        { userId, conversationId }
      );
    } else if (strategy.action_type === "USE_ATTACHED_IMAGE") {
      // Round 39 fix — link: "" (unconditional) previously reached Meta
      // and failed alongside the LINK_CLICKS/POST_ENGAGEMENT gap above
      // (error 100/1815520). strategy.destination_url is now a REQUIRED,
      // build-time-verified real URL for this action_type (see the
      // explicitActionAttachedMediaNeedsLink refusal, strategyBuilder.js,
      // round 39) — reaching execution at all means it's already a real,
      // user-confirmed value, never a guess made here.
      creativeResult = await getTool("meta.create_image_ad").execute(
        {
          adAccountId: resolvedAssets.adAccountId, adSetId: adSet.id, pageId: resolvedAssets.pageId, name: strategy.business_goal,
          imageReferenceId: resolvedAssets.contentId, primaryText: strategy.reasoning_summary, headline: strategy.business_goal, link: strategy.destination_url,
          instagramUserId: instagramId || undefined,
        },
        { userId, conversationId }
      );
    } else {
      const err = new Error(`Explicit action type "${strategy.action_type}" is not yet supported for execution.`);
      err.code = "META_V2_ACTION_NOT_SUPPORTED";
      throw err;
    }
  } catch (err) {
    try {
      await meta.setCampaignStatus(accessToken, campaign.id, "DELETED");
      logger.warn("meta_expert_v2.execute_strategy.orphaned_campaign_cleaned_up", { strategyId: stored.id, campaignId: campaign.id });
    } catch (cleanupErr) {
      logger.error("meta_expert_v2.execute_strategy.orphaned_campaign_cleanup_failed", { strategyId: stored.id, campaignId: campaign.id, cleanupError: cleanupErr.message });
    }
    throw err;
  }

  const executionResult = { campaignId: campaign.id, adSetId: adSet.id, adId: creativeResult.adId, adAccountId: resolvedAssets.adAccountId, pageId: resolvedAssets.pageId, status: "PAUSED" };
  publishEvent(userId, "meta_ads", "meta_ads_event", { eventSubtype: "ad_created", adId: creativeResult.adId, name: strategy.business_goal, source: "meta_expert_v2", format: "explicit_action" });
  return executionResult;
}

export async function executeStrategy({ userId, conversationId, accessToken, strategyId, userMessage }) {
  // Runtime kill switch, checked FIRST and again here (defense in depth —
  // the tool wrapper in server/tools/meta/metaExpertV2.js already checks
  // this too) — this is the one call that spends real ad budget, so
  // "already installed" or "already approved" must never be a way around
  // the flag being off right now.
  assertV2RuntimeEnabled(userId);
  const stored = loadExecutable(userId, conversationId, strategyId);

  // Round 45 — a campaign_edit row (campaignEditor.js) is structurally NOT
  // a campaign/explicit_action strategy at all (no recommended_objective,
  // no creative_strategy, budget/audience changes live under
  // strategy.requestedChanges, not top-level) — every check below this
  // point would either throw a confusing, wrong-sounding error against it
  // (e.g. "no daily budget set" for a budget-only edit that never touches
  // audience) or, worse, silently misinterpret its fields. Refused here,
  // structurally and by name, before any of that: campaign_edit rows are
  // only ever applied via meta_expert_v2.apply_campaign_edit
  // (campaignEditor.js), never execute_strategy.
  if (stored.strategy.mode === "campaign_edit") {
    const err = new Error("This is a campaign EDIT proposal, not a new strategy to execute — call meta_expert_v2.apply_campaign_edit instead.");
    err.code = "META_V2_WRONG_EXECUTION_TOOL";
    throw err;
  }

  // Round 58 / Phase 1 — account health check, re-verified at execute
  // time: a strategy can sit in 'proposed' for days and the account can
  // go unhealthy in between (Nov 6: disabled for a past-due payment).
  // Same cached check as the build hook; skipped when no ad account was
  // resolved (not-connected keeps the existing handling). Blocks with a
  // plain-language error, never a cryptic Meta code.
  if (stored.resolvedAssets?.adAccountId) {
    const health = await checkAccountHealthCached({ userId, accessToken, adAccountId: stored.resolvedAssets.adAccountId, pageId: stored.resolvedAssets.pageId, pixelId: stored.resolvedAssets.pixelId });
    if (!health.ok) {
      const err = new Error(health.issues[0].message);
      err.code = "META_V2_ACCOUNT_UNHEALTHY";
      err.issues = health.issues;
      throw err;
    }
  }

  // Defense in depth — checkV2ExecutionApprovalGate in orchestrator/
  // index.js already blocks this before the tool is even dispatched, but
  // budget_daily is legitimately nullable at build time (schema allows it
  // — "Null if a budget policy/user input is still needed") and this
  // function is also reachable directly (see the kill-switch comment
  // above). Meta's real Ad Set creation has no such flexibility — a null
  // budget reaches Meta's API and comes back as a raw "(#100) Invalid
  // parameter" the customer would otherwise see verbatim.
  const dailyBudgetAtExecution = stored.strategy.budget_daily;
  if (typeof dailyBudgetAtExecution !== "number" || dailyBudgetAtExecution <= 0) {
    const err = new Error("This strategy has no daily budget set — a real budget is required before it can be executed. Build a revised strategy with a budget_daily set.");
    err.code = "META_V2_BUDGET_MISSING";
    throw err;
  }

  // Defense in depth — budget policy is already checked at build time, but
  // a strategy can sit in 'proposed' for a while and the configured
  // maximum could be lowered in between.
  if (dailyBudgetAtExecution > MAX_EXECUTABLE_DAILY_BUDGET) {
    const err = new Error(`This strategy's daily budget (${dailyBudgetAtExecution}) exceeds the current maximum executable daily budget (${MAX_EXECUTABLE_DAILY_BUDGET}) — it cannot be executed as-is. Build a revised strategy with a lower budget.`);
    err.code = "META_V2_BUDGET_LIMIT_EXCEEDED";
    throw err;
  }

  // Defense in depth — checkV2ExecutionApprovalGate in orchestrator/
  // index.js already blocks this before the tool is even dispatched (same
  // reasoning as the budget checks above: this function is also reachable
  // directly). A real unresolved_questions entry (e.g. an ambiguous Pixel
  // with no default — strategyBuilder.js) means resolvedAssets is
  // genuinely incomplete (pixelId null); executing anyway reaches Meta
  // with a broken promoted_object and a confusing rejection instead of
  // this clear one. The approval half of that gate is now also enforced
  // here — see the approval check below; this function never executes on
  // gate trust alone.
  if (Array.isArray(stored.strategy.unresolved_questions) && stored.strategy.unresolved_questions.length > 0) {
    // Round 62 (Nov 20 2026, live approval loop): the user said "approve"
    // while a question was still open, and the approval evaporated — this
    // throw runs BEFORE the approval check below, so the approval was
    // never recorded, and answering the question next turn wiped it for
    // good. Record STRONG approval language ("approve"/"proceed"/"run
    // it" — never a bare "yes", same bar as the executor's own check)
    // against this row's exact fingerprint before refusing: the next
    // revise carries it forward when only the questions changed (see
    // strategyBuilder.js's carry-forward), so the user approves once and
    // the answered strategy executes. The approval binds to THIS row's
    // content — a later material change still invalidates it.
    if (messageIndicatesStrongExecutionApproval(userMessage)) {
      recordStrategyApproval(stored.id, fingerprintStrategy(stored.strategy), "chat-strong-blocked");
    }
    const err = new Error(`This strategy still has an unresolved question: "${stored.strategy.unresolved_questions[0]}" — build a revised strategy answering it before executing.`);
    err.code = "META_V2_UNRESOLVED_QUESTION";
    throw err;
  }

  // Defense in depth — checkV2ExecutionApprovalGate in orchestrator/
  // index.js already blocks this before the tool is even dispatched (same
  // reasoning as the checks above: this function is also reachable
  // directly). A strategy revising an ALREADY-EXECUTED one (see
  // reviseStrategy, strategyBuilder.js, and getExecutedAncestorStrategy,
  // strategyStore.js) must never silently create a SEPARATE, real second
  // campaign — this app has no way to update the campaign that already
  // exists. userMessage is threaded through from the tool wrapper
  // (server/tools/meta/metaExpertV2.js) specifically so the SAME explicit
  // "create a separate campaign" acknowledgment the orchestrator's gate
  // already required is recognized here too — without it, a legitimately
  // approved override would pass that gate only to be unconditionally
  // re-blocked at this second layer with no way through.
  const executedAncestor = getExecutedAncestorStrategy(userId, stored);
  if (executedAncestor && !messageAcknowledgesSeparateCampaign(userMessage)) {
    const campaignId = executedAncestor.executionResult?.campaignId;
    const adSetId = executedAncestor.executionResult?.adSetId;
    // Round 47 fix — this used to say "editing an existing campaign isn't
    // supported yet," which stopped being true once round 45 shipped
    // meta_expert_v2.propose_campaign_edit/apply_campaign_edit. Same
    // reasoning as the orchestrator's own checkV2ExecutionApprovalGate fix
    // (orchestrator/index.js): a false statement in a defense-in-depth
    // check that steers tool selection is worse than the missing feature
    // it used to describe. stored.strategy.mode is never "campaign_edit"
    // here — that's refused earlier, by name, at the top of this function
    // — so this only ever fires for an ORDINARY revision, never a genuine
    // edit proposal.
    const err = new Error(`This strategy revises a campaign that has ALREADY been created in Meta (Campaign ID: ${campaignId}, Ad Set ID: ${adSetId}) — execute_strategy would create a SECOND, real campaign rather than update the one that exists. If the change is to budget and/or audience (gender, age range, countries), call meta_expert_v2.propose_campaign_edit with those same changes instead — that's the real, supported way to apply this to the live campaign. If the change is to the creative, that's not supported here; change it directly in Meta Ads Manager, or explicitly ask to create a separate, additional campaign with these updated settings if that's genuinely what's wanted.`);
    err.code = "META_V2_STRATEGY_REVISES_EXECUTED";
    throw err;
  }

  // Stream B (P0): the executor's OWN approval check — defense in depth that
  // no longer trusts the orchestrator gate alone. The gate
  // (checkV2ExecutionApprovalGate, orchestrator/index.js) is a pre-dispatch
  // nudge; this function is also reachable directly (tool wrapper, resume
  // path, tests), and the gate's per-turn flags (a "yes" already consumed
  // by a destination-URL / pending-creative confirmation) are invisible
  // here. Approval is accepted from exactly two sources, and is always
  // BOUND to this strategy's current fingerprint (invariant I1/I2):
  //
  //   (a) Persisted approval: status 'approved' AND approvalFingerprint
  //       still matches fingerprintStrategy(stored.strategy). This is the
  //       ONLY signal available on the confirmation-card resume path —
  //       resumeAfterConfirmation() re-dispatches with userMessage ===
  //       undefined, so a message-only check would break every card click.
  //       It is recorded by recordStrategyApproval() at card-click /
  //       typed-approve resume time (orchestrator/executor.js, Patch 5b),
  //       never here.
  //   (b) Fresh strong approval in THIS message: messageIndicatesStrong
  //       ExecutionApproval(userMessage) — "approve"/"proceed"/"run it"/
  //       "launch it"/etc. A bare "yes"/"ok"/"sure" is deliberately NOT
  //       enough here: it may have been consumed by a URL/creative
  //       confirmation this turn, and this function cannot tell. Bare
  //       affirmations still work through the normal path — the
  //       orchestrator gate (which CAN see the consumption flags) lets the
  //       model call the tool, runTool() shows the confirmation card, and
  //       the card click records persisted approval via (a).
  //
  // This check runs AFTER the unresolved_questions and executed-ancestor
  // checks above: "approve" must never answer an open business question,
  // and must never silently authorise a second campaign. Nothing below
  // this point may call markStrategyApproved() unconditionally again.
  const currentFingerprint = fingerprintStrategy(stored.strategy);
  const hasPersistedApproval = hasValidApproval(stored);
  const hasFreshStrongApproval = messageIndicatesStrongExecutionApproval(userMessage);
  if (!hasPersistedApproval && !hasFreshStrongApproval) {
    // "Approved, then changed": the revised row itself never carries a stale
    // fingerprint (a revise inserts a NEW row with approvalFingerprint NULL),
    // so the signal lives on the nearest approved ancestor — see
    // findStaleApprovalFingerprint() (strategyStore.js). The same-row case
    // (status 'approved' with a stale fingerprint, e.g. approval recorded
    // then the row's strategy JSON changed in place) is kept as an OR.
    const ancestorFingerprint = findStaleApprovalFingerprint(userId, stored);
    const wasApprovedButChanged =
      (typeof stored.approvalFingerprint === "string" &&
        stored.approvalFingerprint.length > 0 &&
        stored.approvalFingerprint !== currentFingerprint) ||
      (typeof ancestorFingerprint === "string" &&
        ancestorFingerprint.length > 0 &&
        ancestorFingerprint !== currentFingerprint);
    const err = new Error(
      wasApprovedButChanged
        ? "This strategy was approved before, but it has changed since — please review the updated recommendation and approve it again before I create anything."
        : "This strategy has not been approved yet. Present (or re-present) the recommendation and wait for the user to explicitly approve THIS strategy — e.g. \"approve\" or \"proceed\" — before calling execute_strategy again. A bare \"yes\" on its own is not enough here: it may have been confirming something else (a destination URL, a creative choice), so ask for an explicit approval word."
    );
    err.code = "META_V2_APPROVAL_REQUIRED";
    throw err;
  }
  if (hasFreshStrongApproval && !hasPersistedApproval) {
    recordStrategyApproval(stored.id, currentFingerprint, "chat-strong");
  }

  try {
    setStrategyStatus(stored.id, "executing");

    // Re-verify the resolved ids are STILL valid right before spending
    // anything real — time may have passed since the strategy was
    // proposed, access can be revoked in between (Step 8, requirement 2).
    const [adAccounts, pages] = await Promise.all([meta.listAdAccounts(accessToken), meta.listPages(accessToken)]);
    const adAccount = adAccounts.find((a) => a.id === stored.resolvedAssets.adAccountId);
    if (!adAccount) {
      const err = new Error(`The ad account this strategy was built for (${stored.resolvedAssets.adAccountId}) is no longer connected — build a new strategy.`);
      err.code = "META_V2_ASSET_NO_LONGER_CONNECTED";
      throw err;
    }
    if (!pages.some((p) => p.id === stored.resolvedAssets.pageId)) {
      const err = new Error(`The Facebook Page this strategy was built for (${stored.resolvedAssets.pageId}) is no longer connected — build a new strategy.`);
      err.code = "META_V2_ASSET_NO_LONGER_CONNECTED";
      throw err;
    }

    // Hard guard (round 30): the currency this strategy was built/revised
    // against (captured at that time — see assetResolution.js) must still
    // match the ad account's REAL currency right now. executeCampaignMode
    // below already always converts using the FRESH currency fetched here,
    // so the actual Meta charge is never wrong on its own — but a mismatch
    // between what the strategy was built for and what's about to be
    // charged is exactly the class of silent-drift bug that must never
    // reach a real spend decision unexamined (an ad account's billing
    // currency changing between build and execution is rare but real).
    // Skipped only for a strategy stored before this fix shipped (no
    // captured currency to compare against at all) — silently allowed to
    // proceed, not blocked, since blocking retroactively would brick every
    // already-approved strategy with no way to fix itself.
    const builtForCurrency = stored.resolvedAssets.adAccountCurrency;
    if (builtForCurrency && builtForCurrency !== adAccount.currency) {
      const err = new Error(`This strategy was built for a ${builtForCurrency} ad account, but the ad account's real currency is now ${adAccount.currency} — refusing to execute rather than risk spending the wrong amount. Build a new strategy to pick up the current currency.`);
      err.code = "META_V2_CURRENCY_MISMATCH";
      throw err;
    }

    // Diagnostic logging (round 31) — which branch actually ran, so a live
    // report can be checked against the real dispatch instead of assumed.
    logger.info("meta_expert_v2.execute_strategy.dispatch", { strategyId: stored.id, mode: stored.mode, adAccountId: stored.resolvedAssets.adAccountId, adAccountCurrency: adAccount.currency });
    const executionResult = stored.mode === "explicit_action"
      ? await executeExplicitAction(stored, accessToken, userId, conversationId, adAccount.currency)
      : await executeCampaignMode(stored, accessToken, userId, adAccount.currency);

    markStrategyExecuted(stored.id, executionResult);
    // Honest, mode/attach-aware nextStep — never claims an ad exists when
    // creativeAttached is explicitly false (the exact "false completion
    // claim" class of bug this whole feature exists to avoid repeating).
    const nextStep = executionResult.adId
      ? "Campaign, ad set, and ad are created and PAUSED — nothing will spend until you resume it."
      : `Campaign and ad set are created and PAUSED — no ad was attached yet.${executionResult.creativeSkippedReason ? ` ${executionResult.creativeSkippedReason}` : ""}`;
    return { ...executionResult, nextStep };
  } catch (err) {
    // Stream B: the old code kept only Meta 100/3858558 in 'proposed' and
    // burned everything else to 'failed' — including transient Meta errors
    // and validation rejections a single revise_strategy could fix. That
    // forced a full rebuild for a one-field fix and hid the real cause.
    // classifyExecutionFailure() (above) decides: retryable/revisable/
    // unknown keep the strategy 'proposed' so it can be retried or revised;
    // only genuinely terminal failures mark it 'failed'. The strategy's
    // status was set to 'executing' at the top of the try, so every path
    // here must explicitly reset it — never leave a row stuck in
    // 'executing'. The persisted approval (Patch 1) is untouched here:
    // a retry of the same fingerprint reuses it; a revise that changes
    // the fingerprint invalidates it.
    const classification = classifyExecutionFailure(err);
    if (classification.outcome === "terminal") {
      markStrategyFailed(stored.id, classification.reason);
    } else {
      setStrategyStatus(stored.id, "proposed");
      if (classification.outcome === "unknown") {
        logger.error("meta_expert_v2.execute_strategy.unclassified_failure_kept_proposed", {
          strategyId: stored.id, code: err.code ?? null, subcode: err.subcode ?? null, message: err.message,
        });
      } else {
        logger.warn("meta_expert_v2.execute_strategy.failure_kept_proposed", {
          strategyId: stored.id, outcome: classification.outcome, code: err.code ?? null, subcode: err.subcode ?? null,
        });
      }
    }
    if (classification.reason !== err.message) {
      const wrapped = new Error(classification.reason);
      wrapped.code = err.code;
      wrapped.subcode = err.subcode;
      throw wrapped;
    }
    throw err;
  }
}

// Round 65 (Nov 21 2026, live rejected-execution bug): a rejected
// execution card used to mark the strategy 'rejected' — terminal for
// every lookup that matters — so the chat dead-ended and the agent gave
// up. A rejection is a "don't create this (yet)", not a "delete the
// plan": the row is preserved as 'proposed' with any approval cleared,
// so the user can revise it and re-approve. Nothing is created in Meta
// by this — the execution itself was already stopped by the caller.
export function rejectStrategy(userId, conversationId, strategyId) {
  const stored = strategyId ? getStoredStrategy(userId, strategyId) : getActiveStrategyForConversation(userId, conversationId);
  if (stored) preserveStrategyAfterRejection(stored.id);
}
