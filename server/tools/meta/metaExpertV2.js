// Meta Ads Expert V2 — the ONLY tools this agent's LLM can see: the
// original four (Step 9) plus propose_campaign_edit/apply_campaign_edit
// (round 45, editing an existing campaign). Registered under category
// "meta_expert_v2" — an agent installed
// from the "Meta Ads Manager V2" template (server/orchestrator/
// agentLibrary.js) has ONLY this skill enabled, never "meta_ads" (the raw
// mutation tools' category) — so listToolsForSkills() (server/tools/
// registry.js) structurally cannot return meta.create_campaign,
// meta.boost_post, etc. to this agent's model at all. Those tools remain
// fully reusable as INTERNAL backend primitives (server/agents/
// metaExpertV2/executor.js calls their own execute() functions directly),
// just never dispatched from an LLM tool call for this agent.
import { registerTool } from "../registry.js";
import { registerOnRejectedHandler } from "../../orchestrator/executor.js";
import { requireValidToken } from "../../integrations/manager.js";
import { gatherBusinessSnapshot } from "../../agents/metaExpertV2/businessSnapshot.js";
import { buildStrategy, reviseStrategy } from "../../agents/metaExpertV2/strategyBuilder.js";
import { executeStrategy, rejectStrategy } from "../../agents/metaExpertV2/executor.js";
import { proposeCampaignEdit, applyCampaignEdit } from "../../agents/metaExpertV2/campaignEditor.js";
import { gatherPerformanceBreakdown } from "../../agents/metaExpertV2/performanceBreakdown.js";
import { gatherDailyCheckin } from "../../agents/metaExpertV2/dailyCheckin.js";
import { getActiveStrategyForConversation, getMostRecentStrategyForConversation, preserveStrategyAfterRejection } from "../../agents/metaExpertV2/strategyStore.js";
import { INTERNAL_STRATEGY_SCHEMA } from "../../agents/metaExpertV2/strategySchema.js";
import { MANUAL_PLACEMENT_VALUES } from "../../agents/metaExpertV2/placements.js";
import { assertV2RuntimeEnabled } from "../../agents/metaExpertV2/runtimeGate.js";
import { getTargetCostPerOrder, setTargetCostPerOrder, userMessageStatesTarget, proposeScalePause, applyScalePause } from "../../agents/metaExpertV2/scalePauseRules.js";

function token(context) {
  return requireValidToken(context.userId, "meta_ads");
}

registerTool({
  name: "meta_expert_v2.get_business_snapshot",
  description:
    "Gathers the CURRENT trusted Business Snapshot — real, live commerce platform data (products, categories, pricing), Meta assets (ad accounts, Pages, Pixels, catalogs, Instagram) with their saved defaults, Meta account history (campaigns, spend, ROAS/CPA/CTR when available), and recent Facebook/Instagram post content. ALWAYS call this before meta_expert_v2.build_strategy — never invent business facts, and never answer an account-specific question (Pixel connected? current budget? campaign results? which post/Reel/product is best?) from earlier conversation turns; call this again to get the CURRENT answer. Every field distinguishes a real known fact from something not_connected (normal, expected) or fetch_failed (connected, but the call itself failed) or ambiguous (more than one real option, no deterministic default) — never collapse these into a single true/false. " +
    "recentContent.facebookPosts/instagramPosts each carry a top-level hasMore (round 50) — true when more recent content exists beyond the items shown here (a real, bounded fetch, never the complete history); never imply or claim these items are the only recent content available when hasMore is true. " +
    "recentContent.facebookPosts/instagramPosts each contain items with: id, platform, contentType (reel/video/image/carousel/link_share/unknown — read off real media data, never guessed), captionExcerpt, publishedDate, permalink, mediaType, engagement ({status:'exists', likes/comments/shares} only when the platform actually returned real counts, else {status:'unavailable'}), reachImpressions and videoViews (always {status:'unavailable'} in this version — never actually fetched, so never claim a reach/impressions/view number), linkedProduct (a real WooCommerce/Shopify product matched to the caption by token — the caption need not contain the product’s full name word-for-word — null if none matched, never guessed), priceInfo ({status:'sourced'|'not_listed', amount, source:'website'|'caption'|null, display} — the ONLY price you may state for this post, quoted via display), and eligibleForPromotion (a real permalink exists). " +
    "business.sampleProducts each contain id, name, price (null when the store has no price set — never quote a number then), priceInfo ({status, amount, source, display} — quote display verbatim), category, imageUrl (null if the product genuinely has no image — never usable as a PRODUCT_IMAGE candidate then), permalink, and shortDescription (the product's own real description, when it has one — this is the ONLY source ever used for a PRODUCT_IMAGE ad's primary text; if it's null, the customer is asked for that text directly, never invented by you). " +
    "When build_strategy/revise_strategy resolves creative_strategy against real candidates and there's more than one eligible option, you'll get a real question back naming the real candidates by id — relay it plainly and pass the user's answer back via content_selector (position or confirmedId), never invent which one they meant. " +
    "When selecting or describing specific creative (a Reel, post, or product) for an ad: NEVER invent a publication date, engagement level, ROAS/CPA, \"high performing\"/\"proven effectiveness\" framing, content format, linked product, or trend position that isn't literally present in this data. PRICES: every post/product carries priceInfo with the source labelled — quote priceInfo.display verbatim (website price; caption price labelled possibly outdated; or price not listed). NEVER invent, default, round to a uniform number, or reuse one item's price for another; when priceInfo says price not listed, say exactly that and ask the user for the price. Same for discounts/specs/claims: only what current snapshot data or the user's own words state — a stale caption offer (e.g. an old sale) is never current ad copy. A price may be written either way round (\"Rs 1,299\" or \"1,299 PKR\") — what must match is the number. If engagement.status is 'unavailable' for the content you're selecting, you may NOT call it high-performing or proven — say so plainly and choose based on clearly-labeled factors instead (recency, product relevance, format suitability, promotional clarity, offer strength, visual/video availability), phrased as \"Based on content relevance and format...\", never \"This is your highest-performing post.\" If engagement.status is 'exists', you may cite the real numbers. " +
    "Read the returned audienceEvidenceHint field before calling build_strategy — it tells you plainly whether this business has real data (store products/categories/pricing, or Meta campaign history) that build_strategy REQUIRES you to use to narrow gender/age instead of defaulting to ALL genders 18-65, versus a business with none yet where a generic audience is honest as-is. " +
    "Each recentContent item also carries caption (the post's FULL caption text — use captionExcerpt for display, and never claim a product is/ isn't mentioned based on the 140-char excerpt alone) and linkedProduct (a real store product matched to the full caption by token — the caption need not contain the product’s full name word-for-word — or null if none matched, never guessed). When the user's message names a real store product, the snapshot searches back through older posts for it (up to 100 posts per platform): a match found deeper appears in items marked foundByProductSearch:true, and recentContent.*.productSearch reports { searched, requestedProduct, matched, postsScanned, pagesFetched, reachedBound } — quote postsScanned honestly if no match was found, and never present one of the 5 newest posts as if it were about the requested product when productSearch.matched is false. " +
    "A Pixel's name is arbitrary text set in Meta and may itself be a URL (a real Pixel was once named \"https://beautybees.pk/\") — the Pixel's identifier is ONLY its numeric id field. Never present a Pixel name, a store URL, or a destination URL as a Pixel ID; if you cannot state the numeric id, say no Pixel is connected/resolved.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: {}, required: [] },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    // Stream A — the snapshot call's own message is the only product
    // signal available at snapshot time; passing it lets
    // gatherBusinessSnapshot search deeper than the 5 newest posts when
    // the user named a real product. context.userMessage is the raw
    // message that triggered this call — never a model paraphrase.
    return gatherBusinessSnapshot(context.userId, { userMessage: context.userMessage });
  },
});

// The strategy schema is exposed as this tool's own parameters — same "the
// tool's parameters ARE the schema" idea the original planner used, one
// generation attempt only (Step 7: no repair-retry loop). Reference
// assets SEMANTICALLY ("default_ad_account", "default_facebook_page",
// "default_pixel", "default_catalog") unless the user already specified a
// real one this conversation.
registerTool({
  name: "meta_expert_v2.build_strategy",
  description:
    "Builds and validates a NEW Meta Ads strategy from the business snapshot already gathered (call meta_expert_v2.get_business_snapshot first). This does NOT create anything in Meta — it's a validated, stored recommendation presented to the user for approval before meta_expert_v2.execute_strategy ever runs. The backend automatically normalizes harmless issues (enum spelling drift, a missing CTA, an over-cap heuristic budget) before validating. You get one build per distinct campaign request in this conversation. If it returns valid:false, fix what it names only if the fix is yours to make from data you already have; otherwise present the blocker to the user. Changes to an already-built strategy go through revise_strategy, never a second build_strategy call. The result lists every currently-failing field (not just one) so you can fix them all at once. A rejection is almost always something YOU can fix from data you already have (audience_reasoning, reasoning_summary, locations, targeting, creative details, etc. are your own analysis to produce, never a fact to ask the user for) — only present something to the user when the actual blocker is a fact only they can supply: a specific budget amount, explicit approval, or a genuinely ambiguous choice between multiple real options with no safe default. Once this tool has returned valid:true for a conversation, do not call it again for the same request — use meta_expert_v2.revise_strategy for any change. A repeat call with an identical recommendation returns the existing strategy instead of building a new one. Never surface an internal field name to the user. Set mode to \"explicit_action\" for a single fixed action (\"boost my latest reel\", \"use this photo as an ad\") instead of a full campaign strategy — in that mode only business_goal/action_type/content_selector/budget fields matter; audience/placements/creative_strategy are not required. Asset fields (ad_account/facebook_page/pixel/catalog/instagram_identity) are semantic refs the backend resolves automatically (saved default, or the single connected one) — a REAL id is only ever honored as the user's explicit choice when its field name is also listed in explicitAssetChanges. Full field contract: " +
    JSON.stringify(INTERNAL_STRATEGY_SCHEMA.required),
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["campaign", "explicit_action"], description: "Defaults to \"campaign\" if omitted." },
      business_goal: { type: "string" },
      goal_alignment: {
        type: "object",
        description: "Required whenever the literal request and the likely real business outcome could genuinely differ (e.g. user says 'traffic' but this is clearly an e-commerce business with real purchase tracking). Set recommendation_differs_from_literal_request=true and recommend the objective that actually serves the business — the backend rejects a silently-built Traffic strategy for that kind of business regardless of what you say here.",
        properties: { literal_request: { type: "string" }, likely_business_outcome: { type: "string" }, recommendation_differs_from_literal_request: { type: "boolean" } },
      },
      recommended_objective: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.recommended_objective.enum },
      optimization_event: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.optimization_event.enum },
      conversion_location: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.conversion_location.enum },
      audience_strategy: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.audience_strategy.enum, description: "What the audience was actually derived from — HEURISTIC is only honest when no real store/account data exists." },
      gender: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.gender.enum },
      age_min: { type: "number" },
      age_max: { type: "number" },
      audience_reasoning: { type: "string", description: "REQUIRED whenever gender is ALL and age_min<=18 and age_max>=65 (a fully generic audience) — the backend REJECTS the whole strategy without this. Never leave a generic audience unexplained: either write a real, specific reason no narrower targeting applies (e.g. \"No store/account data exists yet to narrow by\"), or — if real WooCommerce/Meta data IS available — narrow gender/age_min/age_max using it instead of defaulting to generic." },
      locations: { type: "array", items: { type: "string" } },
      countries: { type: "array", items: { type: "string" }, description: "ISO 3166-1 alpha-2 country codes, e.g. [\"PK\"]." },
      targeting_approach: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.targeting_approach.enum },
      placements: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.placements.enum },
      manual_placements: { type: "array", items: { type: "string", enum: MANUAL_PLACEMENT_VALUES }, description: "Required when placements is MANUAL. Typed values only (FACEBOOK/INSTAGRAM alone = that whole platform); these are sent to Meta as publisher_platforms + facebook_positions/instagram_positions. Instagram-only placements require a resolved Instagram identity." },
      creative_strategy: {
        type: "object",
        description:
          "The backend rejects a description that calls content \"high performing\"/\"proven effective\" unless the selected content's real engagement data (from get_business_snapshot) actually supports it — use \"Based on content relevance and format...\" framing when no such data exists. Separately, source EXISTING_PAGE_POST/EXISTING_INSTAGRAM_POST is REJECTED unless that platform's recentContent in the snapshot is actually usable (status 'exists' with real items) — if Facebook post fetching failed and/or no usable Instagram content exists, do NOT claim an existing Meta creative (and never describe a WooCommerce/Shopify product as if it were one). Use source PRODUCT_IMAGE instead and say plainly: \"I couldn't verify a usable existing Reel/post, so I recommend creating a new product-led creative around [product] based on WooCommerce relevance.\" " +
          "When the request names a specific real product (in the user's message, the goal, or this description), the creative MUST be a real post actually about that product: the backend searches older posts for it, restricts candidates to matching posts, and asks a real question if none exists — never relabel or substitute a post about a different product. creative_strategy.postId/caption/linkedProduct are backend-populated from the resolved post; do not fill them in yourself. " +
          "layout (round 48) is optional, defaults to SINGLE — set to CAROUSEL (source must be PRODUCT_IMAGE) for one ad with up to 10 cards, each a different real product. Omit content_selector.positions/confirmedIds on the FIRST build to get a deterministic default proposal (your most recently added products with a real image) — the backend states that rule in the recommendation text itself; never claim a performance ranking you have no data for. To adjust afterward (replace one card, reorder, pick your own set), resend the COMPLETE ordered list every time via content_selector.positions or content_selector.confirmedIds (one entry per card, in card order) — never a sparse/partial edit. Entries identical to what's already stored are trusted as already-confirmed; any entry that's actually NEW is independently checked against the user's own current words, so it must be traceable to something they actually said (a real id, or the product's own name) this turn.",
        properties: {
          source: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.creative_strategy.properties.source.enum },
          description: { type: "string" },
          layout: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.creative_strategy.properties.layout.enum },
        },
      },
      budget_daily: { type: "number", description: "Omit if a budget policy/user input is still needed — never invent a number." },
      budget_basis: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.budget_basis.enum, description: "USER_PROVIDED must be genuinely stated by the user this conversation — the backend independently verifies it against their actual message text and downgrades the claim if it can't." },
      bid_strategy: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.bid_strategy.enum },
      cta: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.cta.enum },
      destination_url: { type: "string", description: "The ad's real destination URL — ONLY transcribe this from the user's OWN words this turn (a URL they typed, or an explicit 'yes'/'use that' confirming a URL you already showed them). Never invent one, never assume the connected store's URL without asking first — the backend independently verifies this against their actual message text and clears an unconfirmed claim." },
      campaign_status: { type: "string", enum: ["PAUSED"] },
      reasoning_summary: { type: "string" },
      evidence_used: { type: "array", items: { type: "string" }, description: "Concrete facts actually pulled from the business snapshot — never a vague restatement, never a claim the snapshot didn't actually return." },
      assumptions: { type: "array", items: { type: "string" } },
      unresolved_questions: { type: "array", items: { type: "string" }, description: "Genuine unresolved BUSINESS decisions only — never a technical/asset question." },
      approval_required: { type: "boolean" },
      facebook_page: { type: "object", properties: { ref: { type: "string" } } },
      instagram_identity: { type: ["object", "null"], properties: { ref: { type: "string" } } },
      ad_account: { type: "object", properties: { ref: { type: "string" } } },
      pixel: { type: ["object", "null"], properties: { ref: { type: "string" } } },
      catalog: { type: ["object", "null"], properties: { ref: { type: "string" } } },
      action_type: { type: "string", enum: INTERNAL_STRATEGY_SCHEMA.properties.action_type.enum, description: "Only for mode \"explicit_action\"." },
      content_selector: {
        type: "object",
        description: "For explicit_action mode: which content to boost. For campaign mode with creative_strategy.source EXISTING_PAGE_POST/EXISTING_INSTAGRAM_POST/PRODUCT_IMAGE (layout SINGLE): which real candidate (from a prior tool result naming real candidates by id) to attach as the ad's creative. Refer to content ORDINALLY — { position: 1 } means the most recent/first item already shown — or by confirmedId, a real id already shown this conversation. Never invent a raw id. primaryTextAnswer is ONLY for a PRODUCT_IMAGE product with no real description to pull from automatically — transcribe EXACTLY what the user typed as the ad's primary text when they were asked; never write or improve it yourself. positions/confirmedIds (round 48) are ONLY for creative_strategy.layout CAROUSEL — the complete ordered card list (one entry per card); see creative_strategy's own description for the full-list-resend contract.",
        properties: {
          position: { type: "integer" }, confirmedId: { type: "string" }, attachedMediaRef: { type: "string" }, primaryTextAnswer: { type: "string" },
          positions: { type: "array", items: { type: "integer" }, description: "Carousel only — one list position per card, in card order." },
          confirmedIds: { type: "array", items: { type: "string" }, description: "Carousel only — one real, already-shown product id per card, in card order." },
        },
      },
      explicitAssetChanges: {
        type: "array",
        items: { type: "string", enum: ["ad_account", "facebook_page", "pixel", "catalog", "instagram_identity"] },
        description: "List an asset field here ONLY when the user's OWN words this turn explicitly asked to use a specific real asset for that field. Never just because you happen to be setting a real id there.",
      },
    },
    required: [],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    const { explicitAssetChanges, ...strategy } = parameters;
    const result = await buildStrategy({ userId: context.userId, conversationId: context.conversationId, accessToken: token(context), strategy, userMessage: context.userMessage, explicitAssetChanges });
    // allIssues (every currently-failing field, not just the first) is
    // included so the orchestrator's retry-feedback message (round 28 fix)
    // can show the model everything wrong in one pass instead of the model
    // discovering issues one at a time across separate attempts.
    if (!result.ok) return { valid: false, issue: result.unresolved.issue, field: result.unresolved.field, allIssues: result.unresolved.allIssues };
    return { valid: true, strategyId: result.strategyId, recommendationText: result.recommendationText };
  },
});

registerTool({
  name: "meta_expert_v2.revise_strategy",
  description:
    "Revises the active strategy for this conversation — send ONLY requestedChanges containing the fields actually changing (e.g. just { gender, age_min, age_max, audience_strategy, audience_reasoning } for an audience change). Every field you omit is carried forward automatically from the prior strategy. The backend REJECTS a revision that claims to reconsider a field but leaves its value identical to before — cosmetic prose alone never counts as a real revision. strategyId is optional (omit to revise the current active strategy for this conversation). Set freshResearchRequired=true only when the change genuinely needs new facts (the user asked you to re-check WooCommerce/Meta data) — most revisions (narrower audience, different budget) don't need it. Asset fields are protected even more strictly here: they are reused from the prior strategy's ALREADY-RESOLVED real ids unless the user explicitly asked to change that specific asset AND you list it in explicitAssetChanges.",
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: {
      strategyId: { type: "string", description: "Optional — omit to use the current active strategy for this conversation." },
      requestedChanges: { type: "object", description: "Partial strategy fields — ONLY what's actually changing this turn." },
      freshResearchRequired: { type: "boolean" },
      explicitAssetChanges: { type: "array", items: { type: "string", enum: ["ad_account", "facebook_page", "pixel", "catalog", "instagram_identity"] } },
    },
    required: [],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    // Round 37 fix — getActiveStrategyForConversation only ever finds a
    // proposed/approved strategy, so once one is executed this fell
    // through to the "no active strategy" error below, whose own text
    // sends the model to build_strategy — a from-scratch build that loses
    // every previously-resolved field (see reviseStrategy's matching
    // comment, strategyBuilder.js, for the full mechanism). Falling back
    // to getMostRecentStrategyForConversation (no status filter) lets the
    // model's ordinary "omit strategyId" behavior still find the executed
    // strategy to revise from; reviseStrategy() itself is still the real
    // gate on which statuses are actually revisable (now proposed/
    // approved/executed), so a genuinely dead strategy (rejected/failed/
    // superseded) surfaces its own honest rejection either way.
    const strategyId = parameters.strategyId
      || getActiveStrategyForConversation(context.userId, context.conversationId)?.id
      || getMostRecentStrategyForConversation(context.userId, context.conversationId)?.id;
    if (!strategyId) {
      const err = new Error("No active strategy exists for this conversation to revise — call meta_expert_v2.build_strategy first.");
      err.code = "META_V2_STRATEGY_REQUIRED";
      throw err;
    }
    const result = await reviseStrategy({
      userId: context.userId, conversationId: context.conversationId, accessToken: token(context), strategyId,
      requestedChanges: parameters.requestedChanges || {}, freshResearchRequired: Boolean(parameters.freshResearchRequired),
      explicitAssetChanges: parameters.explicitAssetChanges, userMessage: context.userMessage,
    });
    if (!result.ok) return { valid: false, issue: result.unresolved.issue, field: result.unresolved.field, allIssues: result.unresolved.allIssues };
    return { valid: true, strategyId: result.strategyId, recommendationText: result.recommendationText };
  },
});

registerTool({
  name: "meta_expert_v2.execute_strategy",
  description:
    "Executes a previously built and user-APPROVED strategy — creates the real Meta Campaign, Ad Set, and (when a creative was resolved — see build_strategy/revise_strategy's content_selector) the actual Ad, all PAUSED. If the strategy's creative_strategy.source needed a real candidate picked and that's still ambiguous, this call is blocked by the same approval gate as everything else — the strategy's own unresolved_questions already asked for it; get that answer via revise_strategy first. NEVER the first tool you call for a request like 'create the best campaign' — that means build a strategy first and present it. Only call this after the user has EXPLICITLY approved the CURRENT strategy in their own words this turn ('approve', 'proceed', 'run it', 'yes, create it') — the backend enforces this and blocks the call before it reaches Meta otherwise. strategyId is optional — omit it to use the current active strategy for this conversation.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: { strategyId: { type: "string", description: "Optional — omit to use the current active strategy." } }, required: [] },
  requiredPermissions: ["meta.write"],
  requiresConfirmation: true,
  async execute(parameters, context) {
    // Checked here (the tool-invocation boundary) AND again inside
    // executeStrategy() itself (server/agents/metaExpertV2/executor.js) as
    // defense in depth — this is the one call that actually spends real ad
    // budget, so "the runtime flag is off" must block it from every angle,
    // not just the one the LLM happens to go through.
    assertV2RuntimeEnabled(context.userId);
    // userMessage threaded through (round 37) so executeStrategy's own
    // defense-in-depth check for a revision-of-an-executed-strategy can
    // recognize the SAME explicit "create a separate campaign" override
    // checkV2ExecutionApprovalGate (orchestrator/index.js) already
    // checked — without it, that override would pass the orchestrator's
    // gate only to be unconditionally re-blocked here with no way through.
    return executeStrategy({ userId: context.userId, conversationId: context.conversationId, accessToken: token(context), strategyId: parameters.strategyId, userMessage: context.userMessage });
  },
});

registerOnRejectedHandler("meta_expert_v2.execute_strategy", async (parameters, { userId, conversationId }) => {
  rejectStrategy(userId, conversationId, parameters.strategyId);
});

// Round 45 — editing an EXISTING, already-executed campaign. Replaces the
// round-37 placeholder (execute_strategy/executor.js's
// META_V2_STRATEGY_REVISES_EXECUTED refusal, "editing an existing campaign
// isn't supported yet" — still fully in place, this is additive alongside
// it) for the one thing that placeholder always pointed users away from:
// budget and audience changes on a campaign that's already live in Meta.
// Two-step, same shape as build_strategy -> execute_strategy: propose the
// diff, get a SEPARATE explicit approval, then apply it. See
// campaignEditor.js for the full flow (live read-back before AND after
// applying, per-field drift refusal, no-op guard, verbatim Meta errors).
registerTool({
  name: "meta_expert_v2.propose_campaign_edit",
  description:
    "Proposes a change to the budget and/or audience (gender, age range, countries) of a campaign that's ALREADY been created in Meta (via execute_strategy). This does NOT change anything in Meta yet — it computes the diff against what's actually live, stores it, and returns a plain-language summary for the user to approve. NEVER for a creative change — Meta ad creatives are effectively immutable once live, so a creative change needs a brand-new campaign, not an edit; refuse those requests and suggest building a new strategy instead. targetStrategyId is optional — omit it to target the most recent campaign THIS conversation created. requestedChanges may include ONLY: budget_daily (a number), gender (ALL/MALE/FEMALE), age_min, age_max, countries (ISO 3166-1 alpha-2 codes). Only include the fields actually changing.",
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: {
      targetStrategyId: { type: "string", description: "Optional — the id of the EXECUTED strategy whose live campaign should be edited. Omit to target the most recent one this conversation created." },
      requestedChanges: {
        type: "object",
        description: "Only budget_daily/gender/age_min/age_max/countries — never a creative field.",
        properties: {
          budget_daily: { type: "number" },
          gender: { type: "string", enum: ["ALL", "MALE", "FEMALE"] },
          age_min: { type: "number" },
          age_max: { type: "number" },
          countries: { type: "array", items: { type: "string" } },
        },
      },
    },
    required: [],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    const result = await proposeCampaignEdit({
      userId: context.userId, conversationId: context.conversationId, accessToken: token(context),
      targetStrategyId: parameters.targetStrategyId, requestedChanges: parameters.requestedChanges || {}, userMessage: context.userMessage,
    });
    if (!result.ok) return { valid: false, issue: result.unresolved.issue, field: result.unresolved.field, allIssues: result.unresolved.allIssues };
    return { valid: true, strategyId: result.strategyId, recommendationText: result.recommendationText };
  },
});

registerTool({
  name: "meta_expert_v2.apply_campaign_edit",
  description:
    "Applies a previously proposed, user-APPROVED campaign edit (see propose_campaign_edit) to the real, live Meta ad set. Re-verifies the campaign and ad set are still exactly what the edit was proposed against before applying anything — if a human changed the SAME field(s) directly in Ads Manager since, this is refused rather than silently overwritten (a different field they didn't ask to change is never a reason to refuse). The campaign always stays PAUSED — this never resumes it. Only call this after the user has EXPLICITLY approved THIS edit in their own words this turn ('approve', 'yes, apply it') — the backend enforces this and blocks the call otherwise. strategyId is optional — omit it to use the current active campaign-edit proposal for this conversation.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: { strategyId: { type: "string", description: "Optional — omit to use the current active campaign edit proposal." } }, required: [] },
  requiredPermissions: ["meta.write"],
  requiresConfirmation: true,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    return applyCampaignEdit({ userId: context.userId, conversationId: context.conversationId, accessToken: token(context), strategyId: parameters.strategyId, userMessage: context.userMessage });
  },
});

// Round 65 (Nov 21 2026, live rejected-execution bug): the same
// preserve-instead-of-burn rule as execute_strategy's own handler
// above. Rejecting an edit card must not apply anything (it doesn't —
// the tool never ran) and must not throw the proposal away either: the
// row stays 'proposed' with any approval cleared, so the user can
// re-approve the same edit afterwards.
registerOnRejectedHandler("meta_expert_v2.apply_campaign_edit", async (parameters, { userId, conversationId }) => {
  const active = parameters.strategyId ? null : getActiveStrategyForConversation(userId, conversationId);
  const strategyId = parameters.strategyId || active?.id;
  if (strategyId) preserveStrategyAfterRejection(strategyId);
});

// Phase 3A (round 53, routing extended round 54) — read-only. No
// diagnosis, no recommendations, no actions: that's 3B/3C. This answers
// "how is campaign X doing," "which ad set is spending the most /
// converting worst," and "how did last week compare to the week before"
// with real per-ad-set/per-ad numbers.
registerTool({
  name: "meta_expert_v2.get_performance_breakdown",
  description:
    "Reads real Meta performance broken down by ad set (and, when scoped to one campaign, by ad too), over a date range (default last 7 days). Whenever the user names a period or dates in their own words ('last week', 'yesterday', 'last month', '5 December', 'Oct 3 to Oct 9', 'the week before'), pass their exact phrase as period and let the server resolve it — NEVER convert a phrase into since/until dates yourself and never guess a year (a guessed year is a confirmed live failure: Meta rejected the call, or returned the wrong year). Only pass since+until when you already hold real YYYY-MM-DD dates from a previous tool result. Never call with no dates and let last_7d stand in for the period they meant. campaignId is OPTIONAL: pass it to scope to one specific campaign; omit it and the backend resolves automatically — exactly one ACTIVE campaign is used automatically, 2+ active campaigns returns a real account-wide ad-set breakdown (scope:\"account_wide\" in the result) instead of asking which, 0 active campaigns is refused unless the account has exactly one campaign of any status (which is then used) — otherwise name one, including a paused one. Never guess or invent a campaignId yourself — omit the field and let the backend resolve it. " +
    "Returns REAL totals (spend, clicks, impressions, reach, purchases, revenue) for every ad set/ad, with blended rates (CPA, ROAS, CTR, CPM, CPC, frequency, CVR as purchases/clicks in %, AOV as revenue/purchases) computed from those totals — report CVR and AOV whenever purchases/revenue are present; never average per-entity rates yourself; a rate is never the average of rates when the denominators differ (a confirmed live bug once already, at the account level — do not reintroduce it at this one). " +
    "Every ad set (and ad) carries its own real campaignId/campaignName — in an account-wide breakdown this is the ONLY way to know which campaign a given ad set belongs to; never present an ad set's numbers without naming its real campaign, and never substitute a campaign's own data as if it were an ad set's (a confirmed live bug). " +
    "An ad set/ad with noActivityInRange:true had NO recorded activity in this exact range — Meta returns no row at all for it, confirmed live; never report it as having spent zero, say it had no activity in the range instead. " +
    "dateRange.label (and comparison.currentRange.label/priorRange.label when compareToPriorPeriod is used) is the ONLY honest way to describe the period — it is computed from the REAL resolved dates (dateRange.resolvedSince/resolvedUntil), never the requested preset string. Relay this label, or the exact same dates/day-count, verbatim — NEVER say \"last week\"/\"the week before\"/\"week over week\" unless the label itself says the real span is 7 days (a confirmed live bug: a real 30-day window was described to the customer as \"last week\"). " +
    "topAdSetsBySpend/worstAdSetsByCpa (and the ad-level equivalents, campaign-scoped only) are plain sorts of real numbers, already computed — use them to answer 'which is spending the most / converting worst' directly, lead with 2-3 numbers per entity rather than listing every field for every ad set/ad, and never phrase any of this as a recommendation to act (no 'you should pause this' — a later capability, not this one). Pass compareToPriorPeriod:true for a 'this period vs the one before' comparison — requires a resolved single campaign (an explicit campaignId or campaignName, or exactly one active campaign); campaign-level totals/rates and plain percent deltas only; comparison.unavailable:true means the current period itself had no activity to compare from. " +
    "When the campaign had no activity in the requested range, the result carries dateRange.activityWindow (the campaign's real most recent activity window) — quote its label and comparison.unavailable.reason verbatim and offer to pull that window by its dates; never stop at 'no recorded activity' with no next step. When dateRange.requestedExplicitRange is false, say plainly that the numbers are the last 7 days (dateRange.defaultedTo), never 'last week' as if the user had asked for that week. If dateRange.fallbackNote is present, relay it: the user's phrase was not recognised and the last 7 days were used instead.",
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: {
      campaignId: { type: "string", description: "Optional — a specific campaign's real id (from get_business_snapshot's existingCampaigns, or one already named this conversation). Omit it to let the backend resolve the right scope automatically — never guess an id." },
      campaignName: { type: "string", description: "Optional — a specific campaign's real NAME as the user wrote it (e.g. \"BeautyBees – Website Sales\"). Use this when the user names a campaign but you do not know its id. Resolves regardless of status — a paused campaign's history is real and reportable. Never guess an id; if you know neither the id nor the exact name, omit both and let the backend resolve." },
      period: { type: "string", description: "The user's own period phrase, verbatim (e.g. \"last week\", \"yesterday\", \"last month\", \"5 December\", \"Oct 3 to Oct 9\"). The server resolves it to real dates in Asia/Karachi — a date with no year means its most recent occurrence. Never convert it into dates yourself." },
      datePreset: { type: "string", description: "Meta date preset, e.g. last_7d (the default), last_30d, last_90d, this_month, last_month. Ignored if period or since/until are given." },
      since: { type: "string", description: "YYYY-MM-DD — custom range start, only when you already hold a real date from a previous tool result. Must be paired with until. For anything the user said in words, use period instead." },
      until: { type: "string", description: "YYYY-MM-DD — custom range end, only when you already hold a real date from a previous tool result. Must be paired with since." },
      compareToPriorPeriod: { type: "boolean", description: "When true, also returns campaign-level totals/rates for the immediately preceding period of equal length. Needs a resolved single campaign." },
    },
    required: [],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    return gatherPerformanceBreakdown(token(context), {
      userId: context.userId,
      campaignId: parameters.campaignId,
      campaignName: parameters.campaignName,
      datePreset: parameters.datePreset,
      since: parameters.since,
      until: parameters.until,
      period: parameters.period,
      compareToPriorPeriod: Boolean(parameters.compareToPriorPeriod),
    });
  },
});

// Phase 2 (daily check-in, roadmap p.3) — read-only, like
// get_performance_breakdown. The user asks "daily check-in" / "morning
// report" / "how are my ads doing" and gets a short report in plain
// words: yesterday, the last 7 days with explicit dates, the best and
// worst ad sets named, and one "today I recommend..." line. That line
// is a RECOMMENDATION only — this tool never pauses, resumes, scales,
// or changes a budget, and it never creates or approves anything; a
// fix it mentions still needs the user to ask for it and approve it.
// Dates are resolved server-side in Asia/Karachi from the real current
// date — there are NO date parameters on this tool, so the model can
// never send a guessed year to Meta (the confirmed live #3018 failure
// from "Oct 3 to Oct 9" with no year). "period" is only ever the user's
// own vague phrase ("last week", "yesterday"), passed through verbatim
// and resolved by the server; for an explicit date range, use
// get_performance_breakdown instead. Present reportText to the user
// EXACTLY as returned — never re-derive, round, or reword its numbers,
// and never add a recommendation of your own beyond it. If the report
// says there was no activity, say that plainly — never fill the gap
// with older numbers as if they were current. Round 67: the tool
// returns ONLY the report (reportText first) — live, Nov 21 2026, the
// full structured object was paraphrased into a summary with no
// numbers, so the model now has nothing else to summarize from.
registerTool({
  name: "meta_expert_v2.get_daily_checkin",
  description:
    "Your reply to the user must be the returned reportText, copied word for word — nothing before it, nothing after it, no summary, no rewording, no extra recommendation of your own. Do not call get_business_snapshot or any other tool after this one; the report is complete. Returns the daily check-in report for the user's Meta ads: yesterday, the last 7 days (explicit dates, Asia/Karachi), best and worst ad sets named, one 'today I recommend...' line, and an account-health line. Call it when the user asks for a daily check-in, a morning report, or 'how are my ads doing'. READ-ONLY: it never pauses, resumes, scales, spends, or changes anything — the recommendation line is words only. All dates are resolved server-side, so never pass dates yourself; if the user named a vague period ('last week', 'yesterday', 'today', 'this month'), pass their exact phrase as period and let the server resolve it — never convert a phrase into dates yourself. For an explicit date range ('Oct 3 to Oct 9'), use get_performance_breakdown instead. Pass campaignName only when the user names one campaign; omit it for the whole ad account. Present the returned reportText to the user exactly as it is — do not re-derive, round, or reword its numbers, and do not add recommendations of your own. If the report says there was no activity, say that plainly and never fill the gap with older numbers as if they were current.",
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: {
      campaignName: { type: "string", description: "Optional — one specific campaign's real NAME as the user wrote it (e.g. \"BeautyBees – Website Sales\"). Omit it for the whole ad account." },
      period: { type: "string", description: "Optional — the user's own period phrase, verbatim (e.g. \"last week\", \"yesterday\", \"today\", \"this month\", \"last 30 days\", \"5 December\", \"Oct 3 to Oct 9\"). Omit it for the default last 7 days. Never convert it into dates yourself — the server resolves it, and a date with no year means its most recent occurrence." },
    },
    required: [],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    const checkin = await gatherDailyCheckin(token(context), {
      userId: context.userId,
      campaignName: parameters.campaignName,
      period: parameters.period,
    });
    // The model is given the report text FIRST and nothing else to
    // summarize from. Live, Nov 21 2026: the tool returned the whole
    // structured check-in object (every ad set, every period, the full
    // campaign roster), and the model paraphrased it into a vague
    // summary with no numbers at all, then called get_business_snapshot
    // and wrote its own version. reportText IS the verified answer —
    // the model must quote it, not re-derive it — so the tool result
    // the model sees is trimmed to the report itself. The full
    // structured check-in is unchanged for gatherDailyCheckin callers
    // (tests, future tools); only the model's view is report-first.
    return {
      reportText: checkin.reportText,
      generatedOn: checkin.generatedOn,
      scopeLabel: checkin.scopeLabel,
    };
  },
});

// Phase 3 (scale/pause rules) — judged against the USER'S OWN target
// cost per order, stored per user/business, never a platform default.
registerTool({
  name: "meta_expert_v2.get_target_cost_per_order",
  description:
    "Returns the user's saved target cost per order for scale/pause rules, or null if they have not set one yet. Call this before proposing scale/pause changes. If it is null, ask the user ONE plain question — what is your target cost per order? (every business has its own number; e.g. 500 profit per order suggests a target around 300) — then save their stated number with meta_expert_v2.set_target_cost_per_order. Never invent or assume a target.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: {}, required: [] },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    return { targetCostPerOrder: getTargetCostPerOrder(context.userId) };
  },
});

registerTool({
  name: "meta_expert_v2.set_target_cost_per_order",
  description:
    "Saves the user's target cost per order for scale/pause rules. ONLY call this with a number the user actually stated in their own message this turn — the backend verifies the number appears in their words and refuses anything you invented or inferred. Use it when they answer the target question or explicitly ask to change their target. Pass targetCostPerOrder as a plain number in the ad account's currency.",
  category: "meta_expert_v2",
  parameters: {
    type: "object",
    properties: { targetCostPerOrder: { type: "number", description: "The exact number the user stated, e.g. 300." } },
    required: ["targetCostPerOrder"],
  },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    const target = Number(parameters.targetCostPerOrder);
    if (!Number.isFinite(target) || target <= 0) return { valid: false, issue: "Target cost per order must be a real, positive number." };
    if (!userMessageStatesTarget(context.userMessage, target)) {
      return { valid: false, issue: "That target number does not appear in the user's own message — ask them for their target cost per order and save only the number they state." };
    }
    if (!setTargetCostPerOrder(context.userId, target)) return { valid: false, issue: "Meta Ads is not connected, so there is nowhere to save the target yet." };
    return { valid: true, targetCostPerOrder: target };
  },
});

registerTool({
  name: "meta_expert_v2.propose_scale_pause",
  description:
    "Runs the scale/pause rules over the last 7 days against the user's OWN saved target cost per order and stores a proposal: scale winners (cost per order at/below 0.8x target, 5+ orders) by +20% daily budget, pause losers (spend at least 3x target with 0 orders, or cost per order above 1.5x target). This changes NOTHING in Meta — present the returned recommendationText and wait for explicit approval before meta_expert_v2.apply_scale_pause. If no target is saved, it returns the one question to ask the user instead. Call it when the user asks to scale winners, pause losers, run the scale/pause check, or replies \"propose these\" to a daily check-in. Never invent a target, a budget, or a verdict yourself.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: {}, required: [] },
  requiredPermissions: ["meta.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    const result = await proposeScalePause({ userId: context.userId, conversationId: context.conversationId, accessToken: token(context) });
    return { valid: result.ok, needsTarget: Boolean(result.needsTarget), strategyId: result.strategyId || null, actionable: result.actionable ?? null, recommendationText: result.recommendationText };
  },
});

registerTool({
  name: "meta_expert_v2.apply_scale_pause",
  description:
    "Applies a previously proposed, user-APPROVED scale/pause batch to the real Meta ad sets (budget +20% on winners, pause losers), re-verifying every ad set live first and refusing the whole batch on any drift. Only call this after the user has EXPLICITLY approved THIS proposal in their own words this turn ('approve', 'yes, apply it') — the backend enforces this and blocks the call otherwise. strategyId is optional — omit it to use the current active scale/pause proposal for this conversation.",
  category: "meta_expert_v2",
  parameters: { type: "object", properties: { strategyId: { type: "string", description: "Optional — omit to use the current active scale/pause proposal." } }, required: [] },
  requiredPermissions: ["meta.write"],
  requiresConfirmation: true,
  async execute(parameters, context) {
    assertV2RuntimeEnabled(context.userId);
    return applyScalePause({ userId: context.userId, conversationId: context.conversationId, accessToken: token(context), strategyId: parameters.strategyId, userMessage: context.userMessage });
  },
});

registerOnRejectedHandler("meta_expert_v2.apply_scale_pause", async (parameters, { userId, conversationId }) => {
  const active = parameters.strategyId ? null : getActiveStrategyForConversation(userId, conversationId);
  const strategyId = parameters.strategyId || active?.id;
  if (strategyId) preserveStrategyAfterRejection(strategyId);
});
