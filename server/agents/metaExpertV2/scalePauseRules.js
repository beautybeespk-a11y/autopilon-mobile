// Meta Ads Expert V2 — Phase 3 (scale/pause rules).
//
// The senior-media-buyer loop: judge each RUNNING ad set against the
// USER'S OWN target cost per order, propose scaling winners and pausing
// losers, and apply NOTHING without explicit approval.
//
// The target is PER USER, never hardcoded and never a platform-wide
// number (Moazzam, Dec 23 2026: "every user has their own numbers to
// target"). It lives in the Meta connection's meta.defaults (the same
// per-user/business store as the default ad account/Page/Pixel), so:
//   * the agent asks once in chat when it is missing and saves the
//     user's own stated number (verified against their message);
//   * the Integrations settings field can set/change/clear it
//     deliberately (routes/metaAuth.js /target-cost-per-order);
//   * disconnecting Meta clears it with every other default.
//
// Rules (deterministic, last 7 days ending yesterday, Asia/Karachi —
// the same window the daily check-in reports, so a proposal can never
// rest on numbers the report did not show):
//   * SCALE +20% daily budget: cost per order at or below 0.8x target,
//     at least 5 orders, spend at least 2x target. Proposed budget is
//     capped at MAX_EXECUTABLE_DAILY_BUDGET; above
//     MAX_SUGGESTED_DAILY_BUDGET it is flagged in the proposal text.
//   * PAUSE: spend at least 3x target AND (0 orders, or cost per order
//     above 1.5x target). 3x target with no orders means three target
//     orders' worth of money bought nothing — a pattern, not bad luck.
//   * HOLD: everything else, including too little data to judge. A
//     small sample is never dressed up as a verdict.
// Only ACTIVE ad sets with their own daily budget can scale (a
// campaign-budget/lifetime ad set has no daily budget to raise — it is
// reported as hold with that reason, never silently skipped); only
// ACTIVE ad sets can pause.
//
// Approval discipline mirrors campaign_edit exactly: propose stores a
// 'proposed' row (mode "scale_pause") and changes nothing in Meta;
// apply requires explicit strong approval (persisted card approval or
// fresh approval language), re-reads every ad set live, refuses on
// drift (budget/status changed since the proposal), applies, then
// reads back and verifies before calling it done. The daily check-in
// stays READ-ONLY (PR #18): it renders these proposals as a separated
// section of words and stores nothing — the user replies, the model
// calls propose_scale_pause, presents it, and only a separate approval
// applies it.
import * as meta from "../../integrations/meta/api.js";
import { resolveAdAccountId } from "../../tools/shared/metaAdAccountId.js";
import { getConnection, updateConnectionMeta } from "../../integrations/manager.js";
import { toMetaBudgetMinorUnits } from "./executor.js";
import { MAX_SUGGESTED_DAILY_BUDGET, MAX_EXECUTABLE_DAILY_BUDGET, messageIndicatesStrongExecutionApproval, fingerprintStrategy } from "./policy.js";
import {
  insertStrategy, getStoredStrategy, getActiveStrategyForConversation,
  EXECUTABLE_STATUSES, recordStrategyApproval, hasValidApproval, setStrategyStatus,
  markStrategyExecuted, markStrategyFailed,
} from "./strategyStore.js";
import { assertV2RuntimeEnabled } from "./runtimeGate.js";
import { resolveCheckinWindows, formatRangeHuman } from "./relativeDates.js";
import { ratesFromTotals } from "./performanceBreakdown.js";
import { publishEvent } from "../../automation/triggers.js";
import { logger } from "../../config/logger.js";

export const SCALE_CPA_RATIO = 0.8; // at/below 80% of target = winner worth scaling
export const PAUSE_CPA_RATIO = 1.5; // above 150% of target = loser worth pausing
export const SCALE_MIN_ORDERS = 5;
export const SCALE_MIN_SPEND_TARGET_MULTIPLE = 2;
export const PAUSE_MIN_SPEND_TARGET_MULTIPLE = 3;
export const SCALE_BUDGET_INCREASE = 0.2;

function formatMoney(amount, currency) {
  if (amount == null) return null;
  const num = Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${num}` : num;
}

// --- Per-user target -------------------------------------------------------

export function getTargetCostPerOrder(userId) {
  try {
    const conn = getConnection(userId, "meta_ads");
    const value = JSON.parse(conn?.meta || "{}").defaults?.targetCostPerOrder;
    const num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}

// Explicit set/clear — settings route and the chat tool (which verifies
// the number against the user's own message first) both land here.
// Returns false when there is no Meta connection to attach it to.
export function setTargetCostPerOrder(userId, value) {
  const conn = getConnection(userId, "meta_ads");
  if (!conn) return false;
  const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
  const next = value == null ? null : Number(value);
  if (next != null && (!Number.isFinite(next) || next <= 0)) return false;
  const updated = updateConnectionMeta(userId, "meta_ads", { defaults: { ...currentDefaults, targetCostPerOrder: next } });
  return Boolean(updated);
}

// The number the user actually stated must appear in their own message
// (same verify-against-their-words discipline as budget_basis
// USER_PROVIDED) — the model can never save a target it invented.
export function userMessageStatesTarget(userMessage, target) {
  if (typeof userMessage !== "string" || !Number.isFinite(Number(target))) return false;
  const cleaned = userMessage.replace(/,/g, "");
  const wanted = Number(target);
  for (const m of cleaned.matchAll(/\d+(?:\.\d+)?/g)) {
    if (Number(m[0]) === wanted) return true;
  }
  return false;
}

// --- Pure rule evaluation --------------------------------------------------
// entities: [{ id, name, campaignId, campaignName, status, dailyBudgetMajor
// (number|null), totals: {spend, purchases}, rates: {cpa} }]
// Returns one verdict per entity: { ...entity, verdict, reason,
// proposedDailyBudget? } — deterministic, no I/O, unit-tested directly.
export function evaluateScalePause(entities, targetCostPerOrder) {
  const target = Number(targetCostPerOrder);
  if (!Number.isFinite(target) || target <= 0) return [];
  return (entities || []).map((e) => {
    const spend = Number(e.totals?.spend) || 0;
    const orders = Number(e.totals?.purchases) || 0;
    const cpa = e.rates?.cpa ?? (orders > 0 ? spend / orders : null);
    const base = { ...e, spend, orders, cpa };
    if (e.status !== "ACTIVE") {
      return { ...base, verdict: "hold", reason: `not running (status ${e.status || "unknown"}) — only running ad sets are scaled or paused` };
    }
    if (spend >= PAUSE_MIN_SPEND_TARGET_MULTIPLE * target && orders === 0) {
      return { ...base, verdict: "pause", reason: `spent ${spend.toFixed(2)} (at least ${PAUSE_MIN_SPEND_TARGET_MULTIPLE}x your target) with 0 orders` };
    }
    if (spend >= PAUSE_MIN_SPEND_TARGET_MULTIPLE * target && cpa != null && cpa > PAUSE_CPA_RATIO * target) {
      return { ...base, verdict: "pause", reason: `cost per order ${cpa.toFixed(2)} is above ${PAUSE_CPA_RATIO}x your target on ${orders} orders` };
    }
    if (cpa != null && cpa <= SCALE_CPA_RATIO * target && orders >= SCALE_MIN_ORDERS && spend >= SCALE_MIN_SPEND_TARGET_MULTIPLE * target) {
      if (e.dailyBudgetMajor == null || !(e.dailyBudgetMajor > 0)) {
        return { ...base, verdict: "hold", reason: "winner by cost per order, but it has no daily budget of its own to raise (campaign/lifetime budget) — scale it in Ads Manager or ask me to rebuild it with a daily budget" };
      }
      const proposed = Math.min(Math.round(e.dailyBudgetMajor * (1 + SCALE_BUDGET_INCREASE)), MAX_EXECUTABLE_DAILY_BUDGET);
      if (proposed <= e.dailyBudgetMajor) {
        return { ...base, verdict: "hold", reason: `winner by cost per order, but its daily budget is already at the maximum executable ${MAX_EXECUTABLE_DAILY_BUDGET}/day` };
      }
      return {
        ...base, verdict: "scale", proposedDailyBudget: proposed,
        aboveSuggestedMax: proposed > MAX_SUGGESTED_DAILY_BUDGET,
        reason: `cost per order ${cpa.toFixed(2)} is at or below ${SCALE_CPA_RATIO}x your target on ${orders} orders`,
      };
    }
    return { ...base, verdict: "hold", reason: orders === 0 ? "not enough spend yet to judge (no orders, below the pause threshold)" : "near your target or not enough orders yet — hold and re-check" };
  });
}

export function renderScalePauseLines(verdicts, { target, currency, windowLabel }) {
  const actionable = verdicts.filter((v) => v.verdict === "scale" || v.verdict === "pause");
  const lines = [`Scale/pause check (${windowLabel}, your target ${formatMoney(target, currency)} per order):`];
  if (!actionable.length) {
    lines.push("No ad set needs scaling or pausing right now — winners are not proven enough yet and nothing is losing past your pause line. Hold everything and re-check tomorrow.");
    return lines;
  }
  for (const v of actionable) {
    const where = v.campaignName ? ` (${v.campaignName})` : "";
    if (v.verdict === "scale") {
      lines.push(`Scale: ${v.name}${where} — ${formatMoney(v.spend, currency)} spent, ${v.orders} orders, ${formatMoney(v.cpa, currency)} per order. Proposal: raise its daily budget from ${formatMoney(v.dailyBudgetMajor, currency)} to ${formatMoney(v.proposedDailyBudget, currency)} (+20%)${v.aboveSuggestedMax ? ` — note this is above the usual suggested maximum of ${formatMoney(MAX_SUGGESTED_DAILY_BUDGET, currency)}/day` : ""}.`);
    } else {
      lines.push(`Pause: ${v.name}${where} — ${formatMoney(v.spend, currency)} spent, ${v.orders} orders${v.cpa == null ? ", no orders at all" : `, ${formatMoney(v.cpa, currency)} per order`}. Proposal: pause this ad set.`);
    }
  }
  lines.push("Nothing has been changed. Reply \"propose these\" and I will prepare them for your approval — each one still needs your explicit approval before anything is applied.");
  return lines;
}

// --- Live gather (shared by check-in section + propose tool) ---------------
// entitiesForWindow: the check-in's already-fetched main-window ad sets
// (optional). Live ad-set status/budget always comes from listAdSets —
// insights rows carry neither, and a proposal must rest on what is
// actually running now, not on last week's status.
export async function gatherScalePauseVerdicts(accessToken, { userId, entitiesForWindow = null, now = new Date() } = {}) {
  const target = getTargetCostPerOrder(userId);
  const windows = resolveCheckinWindows(now);
  const window = windows.last7Days;
  const windowLabel = `last 7 days, ${formatRangeHuman(window.since, window.until)}`;
  if (target == null) return { target: null, verdicts: [], window, windowLabel, currency: null, adAccountId: null };

  const adAccountId = await resolveAdAccountId({ userId, accessToken, providedAdAccountId: undefined });
  let currency = null;
  try {
    currency = (await meta.getAdAccount(accessToken, adAccountId))?.currency || null;
  } catch (err) {
    logger.warn("meta_expert_v2.scale_pause.currency_open", { adAccountId, error: String(err?.message || err) });
  }
  const liveAdSets = (await meta.listAdSets(accessToken, adAccountId)) || [];
  const liveById = new Map(liveAdSets.map((a) => [String(a.id), a]));

  let entities = entitiesForWindow;
  if (!entities) {
    const rows = (await meta.getAccountAdSetLevelInsights(accessToken, adAccountId, { since: window.since, until: window.until })) || [];
    entities = rows.map((row) => {
      const totals = { spend: Number(row.spend) || 0, purchases: row.purchases ?? 0, clicks: Number(row.clicks) || 0, impressions: Number(row.impressions) || 0, reach: Number(row.reach) || 0, revenue: row.revenue ?? 0 };
      return { id: row.adset_id, name: row.adset_name, campaignId: row.campaign_id || null, campaignName: row.campaign_name || null, totals, rates: ratesFromTotals(totals) };
    });
  }
  // Currency minor units -> major for the budget the user recognises.
  const divisor = currency && ["JPY", "KRW", "VND"].includes(currency) ? 1 : 100;
  const enriched = entities.map((e) => {
    const live = liveById.get(String(e.id));
    return {
      ...e,
      status: live?.status || null,
      campaignId: e.campaignId || live?.campaign_id || null,
      dailyBudgetMajor: live?.daily_budget != null ? Number(live.daily_budget) / divisor : null,
      dailyBudgetMinor: live?.daily_budget != null ? Number(live.daily_budget) : null,
    };
  });
  return { target, verdicts: evaluateScalePause(enriched, target), window, windowLabel, currency, adAccountId };
}

// --- Propose / apply (approval-gated, campaign_edit discipline) ------------

export async function proposeScalePause({ userId, conversationId, accessToken }) {
  assertV2RuntimeEnabled(userId);
  const gathered = await gatherScalePauseVerdicts(accessToken, { userId });
  if (gathered.target == null) {
    return {
      ok: false, needsTarget: true,
      recommendationText: "I don't have your target cost per order yet, and scale/pause rules are judged against YOUR number, never a platform default. What is your target cost per order? (For example, if you make 500 profit per order, a target around 300 keeps healthy margin.) Tell me the number and I will save it for your business and run the check.",
    };
  }
  const actionable = gathered.verdicts.filter((v) => v.verdict === "scale" || v.verdict === "pause");
  if (!actionable.length) {
    return {
      ok: true, strategyId: null, actionable: 0,
      recommendationText: renderScalePauseLines(gathered.verdicts, gathered).join("\n"),
    };
  }
  const actions = actionable.map((v) => ({
    adSetId: String(v.id), adSetName: v.name, campaignId: v.campaignId || null, campaignName: v.campaignName || null,
    verdict: v.verdict, spend: v.spend, orders: v.orders, cpa: v.cpa,
    currentDailyBudget: v.dailyBudgetMajor ?? null,
    currentDailyBudgetMinor: v.dailyBudgetMinor ?? null,
    proposedDailyBudget: v.proposedDailyBudget ?? null,
    reason: v.reason,
  }));
  const lines = renderScalePauseLines(gathered.verdicts, gathered);
  // The check-in wording invites "propose these"; a stored proposal
  // instead asks for the approval that applies it.
  lines[lines.length - 1] = "Reply \"approve\" to apply exactly these changes, or tell me which ones to skip. Nothing is applied without your approval.";
  const recommendationText = lines.join("\n");
  const strategy = {
    mode: "scale_pause",
    targetCostPerOrder: gathered.target,
    window: gathered.window,
    actions,
    reasoning_summary: `Scale/pause proposals judged against the user's own target of ${gathered.target} per order over ${gathered.windowLabel}.`,
    unresolved_questions: [],
    approval_required: true,
  };
  const stored = insertStrategy({
    userId, conversationId, mode: "scale_pause", strategy,
    resolved: { targetAdAccountId: gathered.adAccountId, currency: gathered.currency },
    names: {}, recommendationText,
  });
  return { ok: true, strategyId: stored.id, actionable: actions.length, recommendationText };
}

export async function applyScalePause({ userId, conversationId, accessToken, strategyId, userMessage }) {
  assertV2RuntimeEnabled(userId);
  const stored = strategyId ? getStoredStrategy(userId, strategyId) : getActiveStrategyForConversation(userId, conversationId);
  if (!stored) {
    const err = new Error(strategyId ? `No strategy found with id "${strategyId}" for this account.` : "No pending scale/pause proposal exists for this conversation.");
    err.code = "META_V2_STRATEGY_REQUIRED";
    throw err;
  }
  if (stored.strategy?.mode !== "scale_pause") {
    const err = new Error("This strategy isn't a scale/pause proposal — call meta_expert_v2.propose_scale_pause first.");
    err.code = "META_V2_WRONG_APPLY_TOOL";
    throw err;
  }
  if (!EXECUTABLE_STATUSES.has(stored.status)) {
    const err = new Error(stored.status === "executed" ? "These scale/pause changes have already been applied." : `This proposal is no longer active (status: ${stored.status}) — propose again.`);
    err.code = "META_V2_STRATEGY_REQUIRED";
    throw err;
  }
  // Same two approval sources as apply_campaign_edit: persisted card
  // approval bound to this exact content, or fresh strong approval in
  // this message. A bare "yes" is never enough.
  const hasPersistedApproval = hasValidApproval(stored);
  const hasFreshStrongApproval = messageIndicatesStrongExecutionApproval(userMessage);
  if (!hasPersistedApproval && !hasFreshStrongApproval) {
    const err = new Error("These scale/pause changes have not been explicitly approved in the user's latest message — ask for clear approval language (e.g. \"approve\" or \"yes, apply it\") before applying them.");
    err.code = "META_V2_EDIT_NOT_APPROVED";
    throw err;
  }
  if (hasFreshStrongApproval && !hasPersistedApproval) {
    recordStrategyApproval(stored.id, fingerprintStrategy(stored.strategy), "chat-strong");
  }

  const currency = stored.resolvedAssets?.currency || null;
  const actions = stored.strategy.actions || [];
  setStrategyStatus(stored.id, "executing");
  try {
    // Drift check EVERY action before mutating ANY: budget/status must
    // still be exactly what the proposal was computed against. One
    // drifted ad set refuses the whole batch rather than applying a
    // partial, stale plan.
    const liveById = new Map();
    for (const action of actions) {
      const live = await meta.getAdSet(accessToken, action.adSetId);
      liveById.set(action.adSetId, live);
      if (live.status !== "ACTIVE") {
        const err = new Error(`"${action.adSetName}" is currently "${live.status}" in Meta, not ACTIVE — it changed since this proposal was made. Propose again to work from the current state. Nothing was changed.`);
        err.code = "META_V2_EDIT_DRIFT_STATUS";
        throw err;
      }
      if (action.verdict === "scale" && Number(live.daily_budget) !== Number(action.currentDailyBudgetMinor)) {
        const err = new Error(`The live daily budget of "${action.adSetName}" has changed since this proposal was made — someone may have changed it directly in Ads Manager. Propose again to work from the current value. Nothing was changed.`);
        err.code = "META_V2_EDIT_DRIFT_BUDGET";
        throw err;
      }
    }

    const applied = [];
    for (const action of actions) {
      const fields = action.verdict === "scale"
        ? { daily_budget: toMetaBudgetMinorUnits(action.proposedDailyBudget, currency) }
        : { status: "PAUSED" };
      logger.info("meta_expert_v2.apply_scale_pause.request", { strategyId: stored.id, adSetId: action.adSetId, verdict: action.verdict, body: fields });
      await meta.updateAdSet(accessToken, action.adSetId, fields);
      const verify = await meta.getAdSet(accessToken, action.adSetId);
      if (action.verdict === "scale" && Number(verify.daily_budget) !== Number(fields.daily_budget)) {
        const err = new Error(`Meta accepted the budget update for "${action.adSetName}", but the read-back shows ${verify.daily_budget}, not ${fields.daily_budget}. Do not assume it applied — check Ads Manager directly.`);
        err.code = "META_V2_EDIT_VERIFY_FAILED";
        throw err;
      }
      if (action.verdict === "pause" && verify.status !== "PAUSED") {
        const err = new Error(`Meta accepted the pause for "${action.adSetName}", but the read-back shows status "${verify.status}", not PAUSED. Do not assume it applied — check Ads Manager directly.`);
        err.code = "META_V2_EDIT_VERIFY_FAILED";
        throw err;
      }
      applied.push({ adSetId: action.adSetId, adSetName: action.adSetName, verdict: action.verdict, proposedDailyBudget: action.proposedDailyBudget, previousDailyBudget: action.currentDailyBudget });
    }

    const executionResult = { applied, targetCostPerOrder: stored.strategy.targetCostPerOrder, window: stored.strategy.window };
    markStrategyExecuted(stored.id, executionResult);
    publishEvent(userId, "meta_ads", "meta_ads_event", { eventSubtype: "scale_pause_applied", applied, source: "meta_expert_v2" });
    return executionResult;
  } catch (err) {
    markStrategyFailed(stored.id, err.message);
    throw err;
  }
}
