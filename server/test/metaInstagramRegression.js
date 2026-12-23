// Instagram code-side fixes — regression checks.
//
// Covers: env-gated instagram_basic scope (default OFF preserves the
// working reconnect; an invalid scope breaks the WHOLE OAuth request),
// granted/declined scope read-back at callback time, single-source scope
// derivation (requiredScopes + debug diagnostic), Meta error 10/200
// permission classification, Instagram identity resolution (Page-linked
// preferred, explicit ambiguity, missing-scope vs not-linked vs
// fetch-error), and typed manual placements mapping/rejection.
//
//   node test/metaInstagramRegression.js
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.DB_PATH = process.env.DB_PATH || "/tmp/meta-instagram-regression.sqlite";
process.env.BYOK_ENCRYPTION_KEY = process.env.BYOK_ENCRYPTION_KEY || "test-byok-encryption-key-for-meta-instagram-test";
process.env.META_APP_ID = "test-app-id";
process.env.META_APP_SECRET = "test-app-secret";
process.env.META_REDIRECT_URI = "https://example.com/oauth/meta/callback";
delete process.env.META_INSTAGRAM_SCOPE_ENABLED;

const oauth = await import("../integrations/meta/oauth.js");
const meta = await import("../integrations/meta/api.js");
const { buildPlacementTargeting, normalizeManualPlacements, isInstagramOnlyPlacements, MANUAL_PLACEMENT_VALUES } =
  await import("../agents/metaExpertV2/placements.js");
const { classifyExecutionFailure, buildV2Targeting } = await import("../agents/metaExpertV2/executor.js");
const { validateStrategyStructure, validateStrategyAgainstContext, normalizeStrategyEnumAliases } =
  await import("../agents/metaExpertV2/strategySchema.js");
await import("../integrations/meta/index.js");
const { getIntegrationDefinition } = await import("../integrations/manager.js");

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.stack || err.message });
    console.log(`FAIL  ${name} — ${err.message}`);
  }
}

const originalFetch = global.fetch;
function jsonResponse(body, status = 200) {
  return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
}

const BASE = ["ads_read", "ads_management", "pages_show_list", "pages_read_engagement", "business_management", "pages_manage_ads"];

// --- Env-gated scope -------------------------------------------------------
await check("[IG scope] default (flag unset) requests exactly the base scopes — no instagram_basic, reconnect preserved", () => {
  assert.deepEqual(oauth.getRequestedScopes({}), BASE);
  assert.deepEqual(oauth.getRequestedScopes({ META_INSTAGRAM_SCOPE_ENABLED: "false" }), BASE);
  assert.deepEqual(oauth.getRequestedScopes({ META_INSTAGRAM_SCOPE_ENABLED: "yes" }), BASE, "only the exact value 'true' enables the gate");
  const url = new URL(oauth.buildAuthorizationUrl("state-1"));
  assert.deepEqual(url.searchParams.get("scope").split(","), BASE);
});

await check("[IG scope] META_INSTAGRAM_SCOPE_ENABLED=true adds instagram_basic only — never pages_read_user_content (invalid in console, breaks reconnect)", () => {
  assert.deepEqual(
    oauth.getRequestedScopes({ META_INSTAGRAM_SCOPE_ENABLED: "true" }),
    [...BASE, "instagram_basic"]
  );
  process.env.META_INSTAGRAM_SCOPE_ENABLED = "true";
  try {
    const url = new URL(oauth.buildAuthorizationUrl("state-2"));
    const scopes = url.searchParams.get("scope").split(",");
    assert.ok(scopes.includes("instagram_basic"));
    assert.ok(!scopes.includes("pages_read_user_content"), "pages_read_user_content must NEVER be requested — not in the app console use cases, Facebook rejects the whole reconnect");
    assert.equal(new Set(scopes).size, scopes.length, "no duplicate scopes");
  } finally {
    delete process.env.META_INSTAGRAM_SCOPE_ENABLED;
  }
});

await check("[IG scope] requiredScopes and the debug diagnostic derive from the single getRequestedScopes source", () => {
  const def = getIntegrationDefinition("meta_ads");
  assert.deepEqual(def.requiredScopes, oauth.getRequestedScopes(), "integration requiredScopes must equal the requested scopes (flag off in this process)");
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "debugMetaToken.js");
  const source = fs.readFileSync(scriptPath, "utf8");
  assert.match(source, /getRequestedScopes\(\)/, "debugMetaToken.js must derive REQUIRED_SCOPES from getRequestedScopes()");
  assert.doesNotMatch(source, /const REQUIRED_SCOPES = \[/, "debugMetaToken.js must not re-declare a literal scope list that can drift");
  const indexSource = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "integrations", "meta", "index.js"), "utf8");
  assert.match(indexSource, /requiredScopes: getRequestedScopes\(\)/);
});

// --- Granted scopes --------------------------------------------------------
await check("[IG granted scopes] parseGrantedPermissions separates granted / declined / missing", () => {
  const parsed = oauth.parseGrantedPermissions(
    { data: [
      { permission: "ads_read", status: "granted" },
      { permission: "ads_management", status: "granted" },
      { permission: "instagram_basic", status: "declined" },
    ] },
    [...BASE, "instagram_basic"]
  );
  assert.deepEqual(parsed.grantedScopes, ["ads_read", "ads_management"]);
  assert.deepEqual(parsed.declinedScopes, ["instagram_basic"]);
  assert.ok(parsed.missingScopes.includes("instagram_basic"));
  assert.ok(!parsed.missingScopes.includes("pages_read_user_content"), "never requested, so never reported missing");
  assert.ok(!parsed.missingScopes.includes("ads_read"));
});

await check("[IG granted scopes] OAuth callback exchange reads /me/permissions and returns granted (not requested) scopes", async () => {
  process.env.META_INSTAGRAM_SCOPE_ENABLED = "true";
  const seen = [];
  global.fetch = async (url, options = {}) => {
    const u = new URL(url);
    seen.push(u.pathname);
    if (u.pathname.endsWith("/oauth/access_token") && u.searchParams.get("grant_type") === "fb_exchange_token") {
      return jsonResponse({ access_token: "long-lived-token", expires_in: 5184000 });
    }
    if (u.pathname.endsWith("/oauth/access_token")) return jsonResponse({ access_token: "short-lived-token" });
    if (u.pathname.endsWith("/me/permissions")) {
      assert.equal(options.headers.authorization, "Bearer long-lived-token");
      return jsonResponse({ data: [
        ...BASE.map((permission) => ({ permission, status: "granted" })),
        { permission: "instagram_basic", status: "declined" },
      ] });
    }
    return jsonResponse({ error: { message: `unmocked ${u.pathname}` } }, 400);
  };
  try {
    const result = await oauth.exchangeCodeForToken("auth-code");
    assert.equal(result.accessToken, "long-lived-token");
    assert.equal(result.permissionsVerified, true);
    assert.ok(!result.scopes.includes("instagram_basic"), "declined scope must NOT be stored as granted");
    assert.ok(result.scopes.includes("pages_read_engagement"), "base scopes still granted alongside the Instagram gate");
    assert.ok(!result.requestedScopes.includes("pages_read_user_content"), "pages_read_user_content must never be requested");
    assert.deepEqual(result.declinedScopes, ["instagram_basic"]);
    assert.deepEqual(result.missingScopes, ["instagram_basic"]);
    assert.ok(result.requestedScopes.includes("instagram_basic"));
    assert.ok(seen.some((p) => p.endsWith("/me/permissions")), "callback must actually fetch /me/permissions");
  } finally {
    global.fetch = originalFetch;
    delete process.env.META_INSTAGRAM_SCOPE_ENABLED;
  }
});

await check("[IG granted scopes] a failed permissions read does not fail the connect, but is surfaced unverified", async () => {
  global.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/oauth/access_token") && u.searchParams.get("grant_type") === "fb_exchange_token") {
      return jsonResponse({ access_token: "long-lived-token", expires_in: 5184000 });
    }
    if (u.pathname.endsWith("/oauth/access_token")) return jsonResponse({ access_token: "short-lived-token" });
    if (u.pathname.endsWith("/me/permissions")) return jsonResponse({ error: { message: "permissions exploded" } }, 500);
    return jsonResponse({ error: { message: "unmocked" } }, 400);
  };
  try {
    const result = await oauth.exchangeCodeForToken("auth-code");
    assert.equal(result.accessToken, "long-lived-token");
    assert.equal(result.permissionsVerified, false);
    assert.deepEqual(result.scopes, [], "unverified grant must not be stored as if granted");
    assert.match(result.permissionsError, /permissions exploded/);
  } finally {
    global.fetch = originalFetch;
  }
});

// --- Error classification --------------------------------------------------
await check("[IG errors] Meta codes 10 and 200 classify as permission/reconnect, keeping the strategy proposed", () => {
  for (const code of [10, 200]) {
    const err = Object.assign(new Error("(#200) Permission Error"), { code, subcode: 1487194 });
    const classified = classifyExecutionFailure(err);
    assert.equal(classified.outcome, "permission", `code ${code} must be permission, got ${classified.outcome}`);
    assert.match(classified.reason, /reconnect your Meta account and approve all permissions/i);
    assert.match(classified.reason, /retry this same approved strategy/i);
  }
  const placementErr = Object.assign(new Error("Unknown manual placement"), { code: "META_V2_INVALID_PLACEMENTS" });
  assert.equal(classifyExecutionFailure(placementErr).outcome, "revisable");
  const identityErr = Object.assign(new Error("Instagram-only, no identity"), { code: "META_V2_INSTAGRAM_IDENTITY_REQUIRED" });
  assert.equal(classifyExecutionFailure(identityErr).outcome, "revisable");
});

// --- Identity resolution ---------------------------------------------------
function identityFetch({ pageIg = null, pageError = null, businesses = [], igByBusiness = {} } = {}) {
  return async (url) => {
    const u = new URL(url);
    const p = u.pathname.replace(/^\/v[\d.]+/, "");
    if (p === "/111" && (u.searchParams.get("fields") || "").startsWith("instagram_business_account")) {
      if (pageError) return jsonResponse({ error: pageError }, 400);
      return jsonResponse(pageIg ? { instagram_business_account: pageIg } : {});
    }
    if (p === "/me/businesses") return jsonResponse({ data: businesses });
    const bizMatch = p.match(/^\/(biz\w+)\/instagram_accounts$/);
    if (bizMatch) return jsonResponse({ data: igByBusiness[bizMatch[1]] || [] });
    return jsonResponse({ error: { message: `unmocked ${p}` } }, 400);
  };
}

await check("[IG identity] Page-linked account is preferred (with username) even when portfolios hold others", async () => {
  global.fetch = identityFetch({
    pageIg: { id: "ig_page", username: "beautybeespk" },
    businesses: [{ id: "biz1" }],
    igByBusiness: { biz1: [{ id: "ig_other", username: "other" }, { id: "ig_third", username: "third" }] },
  });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "exists");
    assert.equal(identity.accountId, "ig_page");
    assert.equal(identity.username, "beautybeespk");
    assert.equal(identity.source, "page");
  } finally { global.fetch = originalFetch; }
});

await check("[IG identity] multiple portfolio accounts with no Page link are ambiguous — never a silent first match", async () => {
  global.fetch = identityFetch({
    businesses: [{ id: "biz1" }, { id: "biz2" }],
    igByBusiness: { biz1: [{ id: "ig_a", username: "alpha" }], biz2: [{ id: "ig_b", username: "beta" }] },
  });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "ambiguous");
    assert.equal(identity.accountId, null);
    assert.deepEqual(identity.candidates.map((c) => c.username), ["alpha", "beta"]);
    assert.match(identity.reason, /will not guess/i);
    assert.equal(await meta.getInstagramAccountId("tok", "111"), null, "wrapper must not first-match an ambiguous identity");
    const preferred = await meta.resolveInstagramIdentity("tok", "111", { preferredInstagramId: "ig_b" });
    assert.equal(preferred.status, "exists");
    assert.equal(preferred.accountId, "ig_b");
    assert.equal(preferred.username, "beta");
  } finally { global.fetch = originalFetch; }
});

await check("[IG identity] single portfolio account resolves; none anywhere is not-linked with link guidance", async () => {
  global.fetch = identityFetch({ businesses: [{ id: "biz1" }], igByBusiness: { biz1: [{ id: "ig_only", username: "onlyone" }] } });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "exists");
    assert.equal(identity.accountId, "ig_only");
    assert.equal(identity.username, "onlyone");
  } finally { global.fetch = originalFetch; }

  global.fetch = identityFetch({ businesses: [] });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "none_available");
    assert.match(identity.reason, /No Instagram Business Account is linked/i);
    assert.match(identity.reason, /Business Settings/i);
  } finally { global.fetch = originalFetch; }
});

await check("[IG identity] permission refusal is missing_scope with reconnect guidance; other failures are fetch_failed", async () => {
  global.fetch = identityFetch({ pageError: { message: "(#200) requires instagram_basic permission", code: 200 }, businesses: [] });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "missing_scope");
    assert.match(identity.reason, /Reconnect your Meta account and approve the Instagram permission/i);
  } finally { global.fetch = originalFetch; }

  global.fetch = identityFetch({ pageError: { message: "An unknown error occurred", code: 1 }, businesses: [] });
  try {
    const identity = await meta.resolveInstagramIdentity("tok", "111");
    assert.equal(identity.status, "fetch_failed");
    assert.match(identity.reason, /temporary/i);
    assert.doesNotMatch(identity.reason, /Reconnect/i);
  } finally { global.fetch = originalFetch; }
});

// --- Placements ------------------------------------------------------------
await check("[placements] typed mapping to publisher_platforms + facebook/instagram positions", () => {
  assert.deepEqual(buildPlacementTargeting({ placements: "ADVANTAGE_PLUS" }), {});
  assert.deepEqual(buildPlacementTargeting({}), {}, "omitted placements (explicit action) stays Advantage+");
  assert.deepEqual(
    buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["FACEBOOK_FEED", "INSTAGRAM_REELS", "INSTAGRAM_STORY"] }, { instagramId: "ig1" }),
    { publisher_platforms: ["facebook", "instagram"], facebook_positions: ["feed"], instagram_positions: ["reels", "story"] }
  );
  assert.deepEqual(
    buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["INSTAGRAM"] }, { instagramId: "ig1" }),
    { publisher_platforms: ["instagram"] },
    "platform-wide INSTAGRAM omits the position list (all positions)"
  );
  assert.deepEqual(
    buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["Facebook Feed", "INSTAGRAM_FEED"] }, { instagramId: "ig1" }),
    { publisher_platforms: ["facebook", "instagram"], facebook_positions: ["feed"], instagram_positions: ["stream"] },
    "naming drift normalizes to canonical typed values"
  );
  const targeting = buildV2Targeting(
    { countries: ["PK"], age_min: 21, age_max: 44, gender: "FEMALE", placements: "MANUAL", manual_placements: ["INSTAGRAM_REELS"] },
    { instagramId: "ig1" }
  );
  assert.deepEqual(targeting.publisher_platforms, ["instagram"]);
  assert.deepEqual(targeting.instagram_positions, ["reels"]);
  assert.equal(targeting.targeting_automation.advantage_audience, 0);
});

await check("[placements] unknown values and MANUAL-without-placements are rejected, never silent Advantage+", () => {
  assert.throws(
    () => buildPlacementTargeting({ placements: "MANUAL", manual_placements: [] }),
    (err) => err.code === "META_V2_INVALID_PLACEMENTS" && /silently run Advantage\+/.test(err.message)
  );
  assert.throws(
    () => buildPlacementTargeting({ placements: "MANUAL" }),
    (err) => err.code === "META_V2_INVALID_PLACEMENTS"
  );
  assert.throws(
    () => buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["TIKTOK_FEED"] }),
    (err) => err.code === "META_V2_INVALID_PLACEMENTS" && /TIKTOK_FEED/.test(err.message) && err.message.includes("INSTAGRAM_REELS")
  );
  assert.throws(
    () => buildPlacementTargeting({ placements: "SOMEWHERE" }),
    (err) => err.code === "META_V2_INVALID_PLACEMENTS"
  );
  assert.deepEqual(normalizeManualPlacements(["INSTAGRAM_REELS", "instagram reels", "NOPE"]).unknown, ["NOPE"]);
  assert.ok(MANUAL_PLACEMENT_VALUES.includes("INSTAGRAM_STREAM"));
});

await check("[placements] Instagram-only requires a resolved Instagram identity", () => {
  assert.equal(isInstagramOnlyPlacements({ placements: "MANUAL", manual_placements: ["INSTAGRAM_REELS", "INSTAGRAM_STORY"] }), true);
  assert.equal(isInstagramOnlyPlacements({ placements: "MANUAL", manual_placements: ["INSTAGRAM_REELS", "FACEBOOK_FEED"] }), false);
  assert.throws(
    () => buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["INSTAGRAM_REELS"] }),
    (err) => err.code === "META_V2_INSTAGRAM_IDENTITY_REQUIRED" && /Instagram-only/.test(err.message)
  );
  // Mixed placements without an identity still build (Page identity runs
  // them); only IG-only is a hard identity requirement.
  assert.deepEqual(
    buildPlacementTargeting({ placements: "MANUAL", manual_placements: ["FACEBOOK_FEED", "INSTAGRAM_REELS"] }),
    { publisher_platforms: ["facebook", "instagram"], facebook_positions: ["feed"], instagram_positions: ["reels"] }
  );
});

await check("[placements] schema validation rejects unknown/MANUAL-empty at build time and IG-only without identity in context", () => {
  const base = {
    business_goal: "Sales", recommended_objective: "OUTCOME_SALES", optimization_event: "PURCHASE",
    conversion_location: "WEBSITE", audience_strategy: "PRODUCT_CATEGORY", gender: "FEMALE",
    age_min: 21, age_max: 44, locations: ["Pakistan"], countries: ["PK"],
    targeting_approach: "BROAD_WITH_TEST", placements: "MANUAL", manual_placements: ["MYSPACE_FEED"],
    creative_strategy: { source: "PRODUCT_IMAGE", description: "Product ad" },
    budget_daily: 500, budget_basis: "HEURISTIC_STARTING_TEST", bid_strategy: "LOWEST_COST_WITHOUT_CAP",
    cta: "SHOP_NOW", campaign_status: "PAUSED", reasoning_summary: "Because.",
    evidence_used: [], assumptions: [], approval_required: true,
    facebook_page: { ref: "default_facebook_page" }, ad_account: { ref: "default_ad_account" },
  };
  const unknown = validateStrategyStructure(base);
  assert.equal(unknown.valid, false);
  assert.ok(unknown.errors.some((e) => e.field === "manual_placements" && /MYSPACE_FEED/.test(e.message)));

  const empty = validateStrategyStructure({ ...base, manual_placements: [] });
  assert.equal(empty.valid, false);
  assert.ok(empty.errors.some((e) => e.field === "manual_placements"));

  const explicitEmpty = validateStrategyStructure({
    mode: "explicit_action", business_goal: "Boost", action_type: "BOOST_FACEBOOK_POST",
    budget_basis: "USER_PROVIDED", campaign_status: "PAUSED", reasoning_summary: "Boost it.",
    evidence_used: [], assumptions: [], approval_required: true,
    facebook_page: { ref: "default_facebook_page" }, ad_account: { ref: "default_ad_account" },
    content_selector: { position: 1 }, placements: "MANUAL", manual_placements: [],
  });
  assert.equal(explicitEmpty.valid, false);
  assert.ok(explicitEmpty.errors.some((e) => e.field === "manual_placements"));

  const igOnly = { ...base, manual_placements: ["INSTAGRAM_REELS"] };
  const noIdentity = validateStrategyAgainstContext(igOnly, { resolvedAdAccountId: "act_1", resolvedPageId: "111", resolvedPixelId: "px1", resolvedInstagramId: null });
  assert.equal(noIdentity.valid, false);
  assert.ok(noIdentity.errors.some((e) => e.field === "manual_placements" && /Instagram-only/.test(e.message)));
  const withIdentity = validateStrategyAgainstContext(igOnly, { resolvedAdAccountId: "act_1", resolvedPageId: "111", resolvedPixelId: "px1", resolvedInstagramId: "ig1" });
  assert.equal(withIdentity.valid, true, JSON.stringify(withIdentity.errors));

  const { strategy: normalized } = normalizeStrategyEnumAliases({ manual_placements: ["Instagram Reels", "FACEBOOK_FEED"] });
  assert.deepEqual(normalized.manual_placements, ["INSTAGRAM_REELS", "FACEBOOK_FEED"]);
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} Instagram checks passed.`);
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
