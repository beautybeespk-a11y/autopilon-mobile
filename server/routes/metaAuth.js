import { Router } from "express";
import { requireAuth, secureRandomToken, logActivity } from "../middleware.js";
import db from "../db.js";
import { buildAuthorizationUrl, exchangeCodeForToken, metaOAuthStatus, revokeToken } from "../integrations/meta/oauth.js";
import { saveConnection, disconnectIntegration, connectionHealth, getConnection, requireValidToken, updateConnectionMeta } from "../integrations/manager.js";
import * as meta from "../integrations/meta/api.js";
import { isPlausibleAdAccountId } from "../tools/shared/metaAdAccountId.js";
import { isPlausibleMetaId } from "../tools/shared/metaPageId.js";
import { isPlausiblePixelId } from "../tools/shared/metaPixelId.js";
import { normalizeCheckinPushSettings } from "../orchestrator/checkinPush.js";

const router = Router();

router.get("/status", requireAuth, (req, res) => {
  res.json({ ...metaOAuthStatus(), connection: connectionHealth(req.session.userId, "meta_ads") });
});

// Starts the OAuth flow. A random `state` is stashed in the session and
// checked on callback — standard CSRF protection for the redirect flow.
router.get("/connect", requireAuth, (req, res) => {
  try {
    const state = secureRandomToken();
    req.session.metaOAuthState = state;
    const url = buildAuthorizationUrl(state);
    res.redirect(url);
  } catch (err) {
    res.status(503).json({ error: "Meta integration is not configured", detail: err.detail || err.message });
  }
});

router.get("/callback", requireAuth, async (req, res) => {
  const { code, state, error, error_description } = req.query;
  if (error) {
    return res.redirect(`/app/integrations?meta_error=${encodeURIComponent(error_description || error)}`);
  }
  if (!state || state !== req.session.metaOAuthState) {
    return res.redirect("/app/integrations?meta_error=Invalid%20OAuth%20state");
  }
  delete req.session.metaOAuthState;

  try {
    const { accessToken, expiresAt, scopes, requestedScopes, declinedScopes, missingScopes, permissionsVerified, permissionsError } = await exchangeCodeForToken(code);
    // Preserve the existing meta blob (saved defaults: ad account / Page /
    // Pixel / target cost / check-in push) — saveConnection replaces meta
    // wholesale, so reconnecting must merge, never wipe the user's
    // defaults. The granted/declined scope record rides alongside them:
    // `scopes` (the column) holds GRANTED scopes only, and declined /
    // missing permissions are stored explicitly so a declined Instagram
    // permission is visible later instead of looking like a grant.
    const existingMeta = JSON.parse(getConnection(req.session.userId, "meta_ads")?.meta || "{}");
    saveConnection(req.session.userId, "meta_ads", {
      accessToken, expiresAt, scopes,
      meta: {
        ...existingMeta,
        oauthPermissions: {
          requestedScopes, grantedScopes: scopes, declinedScopes, missingScopes,
          permissionsVerified, permissionsError: permissionsError || null,
          checkedAt: new Date().toISOString(),
        },
      },
    });
    logActivity(db, req.session.userId, "integration_connected", "Connected Meta Ads");
    if (!permissionsVerified) {
      const warning = `Meta Ads connected, but Autopilon could not verify which permissions Meta granted (${permissionsError || "permissions check failed"}). If Instagram or ads features misbehave, reconnect and approve all permissions.`;
      return res.redirect(`/app/integrations?meta_connected=1&meta_warning=${encodeURIComponent(warning)}`);
    }
    if (missingScopes?.length) {
      const declinedNote = declinedScopes?.length ? ` Declined: ${declinedScopes.join(", ")}.` : "";
      const warning = `Meta Ads connected, but these permissions were not granted: ${missingScopes.join(", ")}.${declinedNote} Features that need them (for example Instagram) will not work until you reconnect and approve all permissions.`;
      return res.redirect(`/app/integrations?meta_connected=1&meta_warning=${encodeURIComponent(warning)}`);
    }
    res.redirect("/app/integrations?meta_connected=1");
  } catch (err) {
    logActivity(db, req.session.userId, "integration_connection_failed", `Meta Ads connection failed: ${err.message}`, { req, result: "failure" });
    res.redirect(`/app/integrations?meta_error=${encodeURIComponent(err.message)}`);
  }
});

// Phase 18.2 §2: real de-authorization before local wipe, same reasoning
// as gmailAuth.js. Meta has no separate access/refresh token to revoke
// individually — DELETE /me/permissions revokes the whole app grant.
router.post("/disconnect", requireAuth, async (req, res) => {
  const conn = getConnection(req.session.userId, "meta_ads");
  const tokenToRevoke = conn?.accessToken || null;
  let revocationError = null;
  if (tokenToRevoke) {
    try {
      await revokeToken(tokenToRevoke);
    } catch (err) {
      revocationError = err.message;
      logActivity(db, req.session.userId, "integration_revocation_failed", `Meta Ads token revocation with Meta failed: ${err.message}`, { req, result: "failure" });
    }
  }
  disconnectIntegration(req.session.userId, "meta_ads");
  logActivity(db, req.session.userId, "integration_disconnected", "Disconnected Meta Ads");
  res.json({ ok: true, revoked: tokenToRevoke ? !revocationError : null, revocationError });
});

// Integrations → Meta Ads' ad account selector: the real connected
// accounts (name + id, requirement 8) plus whichever one (if any) is
// currently saved as the Default Ad Account — read straight from the same
// `integrations.meta` JSON blob resolveAdAccountId() itself reads
// (server/tools/shared/metaAdAccountId.js), so the UI and the resolver can
// never disagree about what "the default" currently is.
router.get("/ad-accounts", requireAuth, async (req, res) => {
  try {
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const accounts = await meta.listAdAccounts(accessToken);
    const conn = getConnection(req.session.userId, "meta_ads");
    const savedDefault = JSON.parse(conn?.meta || "{}").defaults?.adAccountId || null;
    // Same self-healing the resolver does: don't show a default in the UI
    // that no longer corresponds to a real connected account.
    const defaultAdAccountId = savedDefault && accounts.some((a) => a.id === savedDefault) ? savedDefault : null;
    res.json({ accounts, defaultAdAccountId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Sets (or clears, with adAccountId: null) the Default Ad Account. Always
// re-verifies the id against a fresh meta.listAdAccounts() call before
// saving — never trusts a client-supplied id just because it's shaped
// like one, same principle resolveAdAccountId() applies to a tool call.
router.post("/default-ad-account", requireAuth, async (req, res) => {
  const { adAccountId } = req.body || {};
  // updateConnectionMeta() merges shallowly at the top level — writing
  // `defaults` wholesale would silently drop any other key already inside
  // it (e.g. a future defaultPageId), so the existing `defaults` object is
  // read and spread first rather than replaced outright.
  const setDefault = (value) => {
    const conn = getConnection(req.session.userId, "meta_ads");
    const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
    return updateConnectionMeta(req.session.userId, "meta_ads", { defaults: { ...currentDefaults, adAccountId: value } });
  };
  try {
    if (adAccountId === null || adAccountId === undefined) {
      const updated = setDefault(null);
      if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
      return res.json({ defaultAdAccountId: null });
    }
    if (!isPlausibleAdAccountId(adAccountId)) {
      return res.status(400).json({ error: `"${adAccountId}" is not a valid Meta ad account id.` });
    }
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const accounts = await meta.listAdAccounts(accessToken);
    const match = accounts.find((a) => a.id === adAccountId);
    if (!match) {
      return res.status(404).json({ error: `"${adAccountId}" is not one of this account's connected Meta ad accounts.`, accounts });
    }
    const updated = setDefault(match.id);
    if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
    logActivity(db, req.session.userId, "integration_updated", `Set Default Ad Account for Meta Ads: ${match.name} (${match.id})`);
    res.json({ defaultAdAccountId: match.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Same pattern as /ad-accounts above, for Facebook Pages — confirmed live
// (round 5): with no way to set a default Page at all, every fresh
// conversation forced the Meta Ads Expert planner to re-guess among
// multiple real Pages, and it guessed the wrong one at least once. This
// closes the gap the /ad-accounts route comment already anticipated
// ("a future defaultPageId").
router.get("/pages", requireAuth, async (req, res) => {
  try {
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const pages = await meta.listPages(accessToken);
    const conn = getConnection(req.session.userId, "meta_ads");
    const savedDefault = JSON.parse(conn?.meta || "{}").defaults?.pageId || null;
    const defaultPageId = savedDefault && pages.some((p) => p.id === savedDefault) ? savedDefault : null;
    res.json({ pages, defaultPageId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Sets (or clears, with pageId: null) the Default Facebook Page. Always
// re-verifies the id against a fresh meta.listPages() call before saving —
// same "never trust shape alone" principle as /default-ad-account.
router.post("/default-page", requireAuth, async (req, res) => {
  const { pageId } = req.body || {};
  const setDefault = (value) => {
    const conn = getConnection(req.session.userId, "meta_ads");
    const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
    return updateConnectionMeta(req.session.userId, "meta_ads", { defaults: { ...currentDefaults, pageId: value } });
  };
  try {
    if (pageId === null || pageId === undefined) {
      const updated = setDefault(null);
      if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
      return res.json({ defaultPageId: null });
    }
    if (!isPlausibleMetaId(pageId)) {
      return res.status(400).json({ error: `"${pageId}" is not a valid Facebook Page id.` });
    }
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const pages = await meta.listPages(accessToken);
    const match = pages.find((p) => p.id === pageId);
    if (!match) {
      return res.status(404).json({ error: `"${pageId}" is not one of this account's connected Facebook Pages.`, pages });
    }
    const updated = setDefault(match.id);
    if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
    logActivity(db, req.session.userId, "integration_updated", `Set Default Facebook Page for Meta Ads: ${match.name} (${match.id})`);
    res.json({ defaultPageId: match.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Same pattern as /ad-accounts and /pages above, for Meta Pixels — Round 14
// (live production trace), requirement 3: "if multiple usable Pixels exist
// and one is stored/default → use the default." Unlike Pages (account-wide),
// Pixels are scoped to a SPECIFIC ad account, so this needs one to list
// against — defaults to the saved Default Ad Account, or falls back to the
// account's only connected ad account, when the caller doesn't supply
// adAccountId explicitly.
router.get("/pixels", requireAuth, async (req, res) => {
  try {
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const conn = getConnection(req.session.userId, "meta_ads");
    const defaults = JSON.parse(conn?.meta || "{}").defaults || {};
    let adAccountId = req.query.adAccountId || defaults.adAccountId || null;
    if (!adAccountId) {
      const accounts = await meta.listAdAccounts(accessToken);
      if (accounts.length === 1) adAccountId = accounts[0].id;
    }
    if (!adAccountId) {
      return res.status(400).json({ error: "No ad account specified and none could be inferred — pass ?adAccountId= or set a Default Ad Account first." });
    }
    const pixels = await meta.listPixels(accessToken, adAccountId);
    const savedDefault = defaults.pixelId || null;
    const defaultPixelId = savedDefault && pixels.some((p) => p.id === savedDefault) ? savedDefault : null;
    res.json({ adAccountId, pixels, defaultPixelId });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Sets (or clears, with pixelId: null) the Default Pixel. Always re-verifies
// the id against a fresh meta.listPixels() call for the relevant ad account
// before saving — same "never trust shape alone" principle as
// /default-ad-account and /default-page.
router.post("/default-pixel", requireAuth, async (req, res) => {
  const { pixelId, adAccountId: bodyAdAccountId } = req.body || {};
  const setDefault = (value) => {
    const conn = getConnection(req.session.userId, "meta_ads");
    const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
    return updateConnectionMeta(req.session.userId, "meta_ads", { defaults: { ...currentDefaults, pixelId: value } });
  };
  try {
    if (pixelId === null || pixelId === undefined) {
      const updated = setDefault(null);
      if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
      return res.json({ defaultPixelId: null });
    }
    if (!isPlausiblePixelId(pixelId)) {
      return res.status(400).json({ error: `"${pixelId}" is not a valid Meta Pixel id.` });
    }
    const accessToken = requireValidToken(req.session.userId, "meta_ads");
    const conn = getConnection(req.session.userId, "meta_ads");
    const defaults = JSON.parse(conn?.meta || "{}").defaults || {};
    const adAccountId = bodyAdAccountId || defaults.adAccountId || null;
    if (!adAccountId) {
      return res.status(400).json({ error: "adAccountId is required (or set a Default Ad Account first)." });
    }
    const pixels = await meta.listPixels(accessToken, adAccountId);
    const match = pixels.find((p) => p.id === pixelId);
    if (!match) {
      return res.status(404).json({ error: `"${pixelId}" is not one of ad account ${adAccountId}'s connected Pixels.`, pixels });
    }
    const updated = setDefault(match.id);
    if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
    logActivity(db, req.session.userId, "integration_updated", `Set Default Pixel for Meta Ads: ${match.name} (${match.id})`);
    res.json({ defaultPixelId: match.id });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Phase 3 (scale/pause rules) — the user's OWN target cost per order,
// per user/business, never a platform default. GET reads it from the
// same meta.defaults the agent reads; POST sets/clears it deliberately
// from settings (chat can also save the number the user states —
// scalePauseRules.js verifies it against their own words first).
router.get("/target-cost-per-order", requireAuth, (req, res) => {
  const conn = getConnection(req.session.userId, "meta_ads");
  const value = JSON.parse(conn?.meta || "{}").defaults?.targetCostPerOrder;
  const num = Number(value);
  res.json({ targetCostPerOrder: Number.isFinite(num) && num > 0 ? num : null });
});

router.post("/target-cost-per-order", requireAuth, (req, res) => {
  const { targetCostPerOrder } = req.body || {};
  const setDefault = (value) => {
    const conn = getConnection(req.session.userId, "meta_ads");
    const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
    return updateConnectionMeta(req.session.userId, "meta_ads", { defaults: { ...currentDefaults, targetCostPerOrder: value } });
  };
  if (targetCostPerOrder === null || targetCostPerOrder === undefined || targetCostPerOrder === "") {
    const updated = setDefault(null);
    if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
    return res.json({ targetCostPerOrder: null });
  }
  const num = Number(targetCostPerOrder);
  if (!Number.isFinite(num) || num <= 0) {
    return res.status(400).json({ error: "Target cost per order must be a real, positive number." });
  }
  const updated = setDefault(num);
  if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
  logActivity(db, req.session.userId, "integration_updated", `Set target cost per order for Meta Ads scale/pause rules: ${num}`);
  res.json({ targetCostPerOrder: num });
});

// Daily check-in push settings — per user, stored with the other Meta
// defaults. Default: on, 09:00 Asia/Karachi. POST { enabled, hour,
// timezone } (any subset) to change or opt out.
router.get("/checkin-push", requireAuth, (req, res) => {
  const conn = getConnection(req.session.userId, "meta_ads");
  const raw = JSON.parse(conn?.meta || "{}").defaults?.checkinPush;
  res.json({ checkinPush: normalizeCheckinPushSettings(raw) });
});

router.post("/checkin-push", requireAuth, (req, res) => {
  const conn = getConnection(req.session.userId, "meta_ads");
  if (!conn) return res.status(400).json({ error: "Meta Ads is not connected." });
  const currentDefaults = JSON.parse(conn?.meta || "{}").defaults || {};
  const merged = { ...normalizeCheckinPushSettings(currentDefaults.checkinPush), ...(req.body || {}) };
  const checkinPush = normalizeCheckinPushSettings(merged);
  const updated = updateConnectionMeta(req.session.userId, "meta_ads", { defaults: { ...currentDefaults, checkinPush } });
  if (!updated) return res.status(400).json({ error: "Meta Ads is not connected." });
  logActivity(db, req.session.userId, "integration_updated", `Daily check-in push: ${checkinPush.enabled ? `on at ${checkinPush.hour}:00 ${checkinPush.timezone}` : "off"}`);
  res.json({ checkinPush });
});

export default router;
