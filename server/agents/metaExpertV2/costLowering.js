// Meta Ads Expert V2 — Phase 3.1 (target is a ceiling, aim lower).
//
// Moazzam, Dec 23 2026: "it should try to come up with lower than that
// by using his strategies." The user's target cost per order is the
// MAXIMUM acceptable, never the goal. A senior media buyer who hits
// target and stops is leaving margin on the table; this module is the
// deterministic part of pushing BELOW target.
//
// What it does, inside the daily check-in (report-first, PR #18 —
// this section renders AFTER the report, recommendation, and the
// Phase 3 scale/pause section, and stores/changes nothing):
//   * States where blended cost per order sits vs the user's ceiling
//     (below / at / above, by how much) and its direction vs the
//     prior equal-length window, when both windows have real orders.
//   * Proposes concrete cost-lowering strategies ONLY when the data
//     supports them — every line names the real numbers it rests on:
//       - budget shift toward the proven cheaper ad set (executable
//         via the existing Phase 3 propose/approve flow);
//       - creative fatigue (high frequency + CTR decay vs prior
//         window) -> refresh creative, small controlled test;
//       - zero-order click burn -> pause/fix via Phase 3, labelled;
//       - weak click-to-order conversion -> offer/landing advice,
//         explicitly advice-only (the agent cannot edit the store);
//       - single-source-of-orders risk -> capped test of a new
//         audience/product/creative, budget capped at 1x target/day.
//   * If the sample is too small, says so plainly and proposes
//     nothing — a strategy invented from noise is worse than none.
//
// Every executable item is labelled as needing approval and routes
// through propose_scale_pause / build_strategy; advice-only items are
// labelled advice-only. No invented metrics, no external benchmarks.

export const FATIGUE_FREQUENCY = 2.5; // avg times each person saw the ad
export const FATIGUE_CTR_DECAY = 0.2; // CTR down 20%+ vs prior window
export const SHIFT_CPA_RATIO = 1.25; // best at least 20% cheaper than worst
export const ZERO_ORDER_CLICKS = 50; // same sample rule as the check-in
export const WEAK_CVR_CLICKS = 100;
export const WEAK_CVR_PCT = 1; // under 1% of clicks ordering
export const MIN_ORDERS_TO_JUDGE = 5;
export const TEST_BUDGET_TARGET_MULTIPLE = 1; // capped test: 1x target/day

function formatMoney(amount, currency) {
  if (amount == null) return null;
  const num = Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${currency} ${num}` : num;
}
function fmtNum(n) { return Number(n).toLocaleString("en-US"); }

// main/prior: check-in period summaries { hasActivity, totals, rates,
// adSets: [{id,name,campaignName,totals,rates}] }. target: user's own
// ceiling. verdicts: Phase 3 verdicts (optional, for cross-reference).
// Returns { lines, position, strategies } — lines empty when the
// section should not render at all (no activity / no target).
export function buildLowerCostSection({ main, prior, target, currency, verdicts = [] } = {}) {
  const t = Number(target);
  if (!main?.hasActivity || !Number.isFinite(t) || t <= 0) {
    return { lines: [], position: null, strategies: [] };
  }
  const spend = main.totals.spend;
  const orders = main.totals.purchases;
  const cpa = main.rates.cpa;
  const lines = [`Lower your cost per order (your ceiling is ${formatMoney(t, currency)} per order — the goal is to come in under it, not just hit it):`];
  const strategies = [];

  // --- Position vs ceiling + direction -------------------------------
  let position = null;
  if (cpa == null) {
    position = "above";
    lines.push(`${formatMoney(spend, currency)} spent with 0 orders in this window, so there is no cost per order yet — every rupee of that spend is above your ceiling until orders come.`);
  } else {
    const ratio = cpa / t;
    position = ratio < 0.9 ? "below" : ratio <= 1.1 ? "at" : "above";
    const pct = Math.abs((1 - ratio) * 100).toFixed(0);
    const where = position === "below"
      ? `${pct}% under your ceiling`
      : position === "at"
        ? "right at your ceiling — acceptable, but there is margin to win back"
        : `${pct}% over your ceiling`;
    let direction = "";
    const priorCpa = prior?.hasActivity ? prior.rates.cpa : null;
    if (priorCpa != null && priorCpa > 0) {
      const change = ((cpa - priorCpa) / priorCpa) * 100;
      direction = Math.abs(change) < 5
        ? ` Direction: flat vs the prior window (${formatMoney(priorCpa, currency)} per order).`
        : ` Direction: ${change < 0 ? "improving" : "getting worse"} — ${Math.abs(change).toFixed(0)}% ${change < 0 ? "cheaper" : "more expensive"} than the prior window (${formatMoney(priorCpa, currency)} per order).`;
    }
    lines.push(`Cost per order is ${formatMoney(cpa, currency)} on ${fmtNum(orders)} orders — ${where}.${direction}`);
  }

  // --- Too little data: say so, propose nothing ----------------------
  if (orders < MIN_ORDERS_TO_JUDGE && spend < 3 * t) {
    lines.push(`Not enough data yet to propose cost-lowering moves honestly (${fmtNum(orders)} orders, ${formatMoney(spend, currency)} spent). Let it gather more orders first — I will not invent a strategy from a small sample.`);
    return { lines, position, strategies };
  }

  const adSets = main.adSets || [];
  const withOrders = adSets.filter((e) => e.rates.cpa != null).sort((a, b) => a.rates.cpa - b.rates.cpa);
  const best = withOrders[0] || null;
  const worst = withOrders.length > 1 ? withOrders[withOrders.length - 1] : null;

  // 1) Budget shift: proven cheaper ad set vs expensive one.
  if (best && worst && best.id !== worst.id && best.totals.purchases >= 3
      && best.rates.cpa * SHIFT_CPA_RATIO <= worst.rates.cpa && worst.totals.spend > 0) {
    const share = ((worst.totals.spend / spend) * 100).toFixed(0);
    strategies.push({
      kind: "budget_shift", executable: true,
      text: `Shift budget to the cheaper orders [needs your approval]: ${best.name} gets orders at ${formatMoney(best.rates.cpa, currency)} (${fmtNum(best.totals.purchases)} orders) while ${worst.name} costs ${formatMoney(worst.rates.cpa, currency)} and took ${share}% of spend (${formatMoney(worst.totals.spend, currency)}). Moving budget toward ${best.name} is the fastest honest way under your ceiling — reply "propose these" and the scale/pause proposal will carry it for your approval.`,
    });
  }

  // 2) Zero-order click burn not already a Phase 3 pause.
  const pauseIds = new Set(verdicts.filter((v) => v.verdict === "pause").map((v) => String(v.id)));
  const burn = adSets
    .filter((e) => e.totals.purchases === 0 && e.totals.clicks >= ZERO_ORDER_CLICKS && !pauseIds.has(String(e.id)))
    .sort((a, b) => b.totals.spend - a.totals.spend)[0];
  if (burn) {
    strategies.push({
      kind: "zero_order_burn", executable: true,
      text: `Stop the leak [needs your approval]: ${burn.name} spent ${formatMoney(burn.totals.spend, currency)} on ${fmtNum(burn.totals.clicks)} clicks with 0 orders. That spend is pure cost per order. Pausing it, or rebuilding it with a fresh creative, protects your ceiling — tell me which and I will propose it.`,
    });
  }

  // 3) Creative fatigue: frequency high AND CTR decaying vs prior.
  const freq = main.rates.frequency;
  const ctr = main.rates.ctr;
  const priorCtr = prior?.hasActivity ? prior.rates.ctr : null;
  if (freq != null && freq >= FATIGUE_FREQUENCY && ctr != null && priorCtr != null && priorCtr > 0
      && ctr <= priorCtr * (1 - FATIGUE_CTR_DECAY)) {
    strategies.push({
      kind: "creative_fatigue", executable: true,
      text: `Refresh the creative [needs your approval]: people have seen these ads ${freq.toFixed(1)} times on average and click rate fell from ${priorCtr.toFixed(2)}% to ${ctr.toFixed(2)}% vs the prior window — classic fatigue, and tired creative is how cost per order creeps up. A fresh creative test, capped at ${formatMoney(TEST_BUDGET_TARGET_MULTIPLE * t, currency)}/day, is the professional move before costs rise further.`,
    });
  }

  // 4) Weak click-to-order conversion: offer/landing, advice only.
  const clicks = main.totals.clicks;
  const cvr = main.rates.cvr;
  if (clicks >= WEAK_CVR_CLICKS && cvr != null && cvr < WEAK_CVR_PCT) {
    strategies.push({
      kind: "conversion_advice", executable: false,
      text: `Fix the landing side [advice only — I cannot edit your store]: ${fmtNum(clicks)} clicks produced ${fmtNum(orders)} orders (${cvr.toFixed(2)}% of clicks). The ads are earning the click; the product page, price, delivery charge, or checkout is losing the order. Improving that conversion lowers cost per order without spending a rupee more on ads.`,
    });
  }

  // 5) Single source of orders / at-or-above ceiling: capped test.
  if (strategies.length < 3 && orders >= MIN_ORDERS_TO_JUDGE
      && (withOrders.length === 1 || position === "above" || position === "at")) {
    const reason = withOrders.length === 1
      ? `all ${fmtNum(orders)} orders came from one ad set (${best.name}) — one tired creative away from costs jumping`
      : `cost per order is ${position === "above" ? "over" : "only at"} your ceiling, so the current setup alone will not push it lower`;
    strategies.push({
      kind: "capped_test", executable: true,
      text: `Run one small controlled test [needs your approval]: ${reason}. Test one new angle — a different product, audience, or creative — capped at ${formatMoney(TEST_BUDGET_TARGET_MULTIPLE * t, currency)}/day for 3 days, judged against your ceiling. Winners get scaled, losers get paused; the cap means the test itself cannot hurt your margin. Tell me which product to test and I will build it paused for your approval.`,
    });
  }

  if (!strategies.length) {
    lines.push(position === "below"
      ? "No cost-lowering move is supported by the data right now — you are under your ceiling and nothing is leaking. Hold, keep the winners running, and I will flag the first real opening."
      : "No specific cost-lowering move is supported by the data yet. Hold and re-check tomorrow rather than changing things on noise.");
    return { lines, position, strategies };
  }
  for (const s of strategies.slice(0, 3)) lines.push(s.text);
  lines.push("Nothing here has been changed. Executable items still need your explicit approval before anything is applied; advice-only items are yours to act on in your store.");
  return { lines, position, strategies: strategies.slice(0, 3) };
}
