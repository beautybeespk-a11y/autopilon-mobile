// Standard Meta (Facebook) OAuth2 authorization-code flow for the Marketing API.
// No credentials are hardcoded — every value comes from env vars the user sets
// after creating their own Meta App at developers.facebook.com.

// Same META_API_VERSION default as integrations/meta/api.js — kept in
// sync deliberately: OAuth and Graph API calls sharing one env var but
// different hardcoded fallbacks would silently diverge if only one file
// were bumped.
const API_VERSION = process.env.META_API_VERSION || "v25.0";

export function metaOAuthStatus() {
  const hasAppId = Boolean(process.env.META_APP_ID);
  const hasSecret = Boolean(process.env.META_APP_SECRET);
  const hasRedirect = Boolean(process.env.META_REDIRECT_URI);
  const configured = hasAppId && hasSecret && hasRedirect;
  return {
    configured,
    reason: configured
      ? null
      : `Missing: ${[!hasAppId && "META_APP_ID", !hasSecret && "META_APP_SECRET", !hasRedirect && "META_REDIRECT_URI"].filter(Boolean).join(", ")}`,
  };
}

// pages_show_list: lists which Pages the account manages (meta.list_pages).
// pages_read_engagement: read a Page's own posts (meta.list_page_posts) —
// pages_show_list alone only says WHICH pages exist, not their content.
//
// instagram_basic is ENV-GATED, never requested unconditionally — real
// production error, confirmed live: "Invalid Scopes: instagram_basic"
// (Facebook rejects the WHOLE authorization request if any one requested
// scope is invalid for this app, so this alone was blocking reconnection
// entirely, not just Instagram). The scope only becomes valid once the
// Instagram use case/product is attached to the app in the Meta developer
// console (developers.facebook.com) AND the permissions are added to that
// use case. Only AFTER those console steps may the operator set
// META_INSTAGRAM_SCOPE_ENABLED=true; until then the default (off) keeps
// reconnect working exactly as before, and Instagram reads fail with a
// clear "reconnect / not available" reason instead of pretending to work.
// pages_read_user_content is deliberately NOT requested: confirmed live
// Dec 23 2026, it is not present in this app's Meta console use cases, so
// requesting it made Facebook reject reconnect with "Invalid Scopes:
// pages_read_user_content" even though instagram_basic was valid. Code
// paths that could use it (e.g. comment counts) already degrade to
// "unavailable" instead of failing; only re-add it after it is attached
// to a use case in the console AND verified on a real reconnect.
//
// business_management: lets meta.list_pages fall back to reading Pages
// through a Business Portfolio (owned_pages) when /me/accounts comes back
// empty — confirmed live as the common case for a real business account,
// not an edge case. See the fallback's own comment in integrations/meta/api.js.
//
// pages_manage_ads: create an ad creative from an EXISTING Page post
// (object_story_id) — the permission Meta requires for POST
// /act_{ad-account}/adcreatives with an existing-post creative. ads_management
// alone only gets campaigns and ad sets through: confirmed live Nov 6 2026,
// the approved Test 1 paused campaign failed twice with Meta error
// 200/1487194 ("Permission Error") at exactly that call, while the token
// (valid, long-lived) held all five scopes above. pages_manage_ads is a
// standard permission, available with Standard Access for app roles — BUT
// requesting it DOES risk the whole-request rejection the instagram_basic
// lesson warns about when the scope is not attached to the app in the Meta
// developer console: confirmed live Nov 6 2026, the first reconnect after
// this change failed with "Invalid Scopes" until the scope was added to the
// app's "Create & manage ads" use case there, and only then did reconnect
// succeed. It also only takes effect on a fresh reconnect; tokens issued
// before this change need one more reconnect.
// The always-on base scopes. SCOPES is kept as the name for this base list
// (existing importers), but NOTHING should request SCOPES directly any
// more — getRequestedScopes() below is the single source every caller
// (authorization URL, integration requiredScopes, account-health check,
// debug diagnostic) derives from, so the env gate can never drift between
// "what we ask Meta for" and "what we later check was granted".
export const BASE_SCOPES = ["ads_read", "ads_management", "pages_show_list", "pages_read_engagement", "business_management", "pages_manage_ads"];
export const SCOPES = BASE_SCOPES;
export const INSTAGRAM_SCOPES = ["instagram_basic"];

export function instagramScopeEnabled(env = process.env) {
  return String(env?.META_INSTAGRAM_SCOPE_ENABLED || "").trim().toLowerCase() === "true";
}

export function getRequestedScopes(env = process.env) {
  const scopes = instagramScopeEnabled(env) ? [...BASE_SCOPES, ...INSTAGRAM_SCOPES] : [...BASE_SCOPES];
  return [...new Set(scopes)];
}

export function buildAuthorizationUrl(state) {
  const status = metaOAuthStatus();
  if (!status.configured) {
    const err = new Error("Meta integration is not configured");
    err.code = "META_NOT_CONFIGURED";
    err.detail = status.reason;
    throw err;
  }
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID,
    redirect_uri: process.env.META_REDIRECT_URI,
    state,
    scope: getRequestedScopes().join(","),
    response_type: "code",
  });
  return `https://www.facebook.com/${API_VERSION}/dialog/oauth?${params.toString()}`;
}

export async function exchangeCodeForToken(code) {
  const params = new URLSearchParams({
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    redirect_uri: process.env.META_REDIRECT_URI,
    code,
  });
  const res = await fetch(`https://graph.facebook.com/${API_VERSION}/oauth/access_token?${params.toString()}`);
  if (!res.ok) throw new Error(`Meta token exchange failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  // Meta's short-lived user tokens can be exchanged for a long-lived one —
  // do that immediately so the connection doesn't expire in ~1-2 hours.
  return exchangeForLongLivedToken(data.access_token);
}

async function exchangeForLongLivedToken(shortLivedToken) {
  const params = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: process.env.META_APP_ID,
    client_secret: process.env.META_APP_SECRET,
    fb_exchange_token: shortLivedToken,
  });
  const res = await fetch(`https://graph.facebook.com/${API_VERSION}/oauth/access_token?${params.toString()}`);
  if (!res.ok) throw new Error(`Meta long-lived token exchange failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const expiresAt = data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null;
  // Ask Meta what was ACTUALLY granted (the user can decline individual
  // permissions on the consent screen) instead of storing the requested
  // list as if it were the grant — the old behaviour made a declined
  // permission indistinguishable from a granted one everywhere downstream.
  const requestedScopes = getRequestedScopes();
  const permissions = await fetchGrantedPermissions(data.access_token, requestedScopes);
  return {
    accessToken: data.access_token,
    expiresAt,
    // scopes = granted scopes only (what the integrations.scopes column
    // has always claimed to hold). Empty when the permissions read itself
    // failed — permissionsVerified:false says why, never a guessed grant.
    scopes: permissions.grantedScopes,
    requestedScopes,
    declinedScopes: permissions.declinedScopes,
    missingScopes: permissions.missingScopes,
    permissionsVerified: permissions.verified,
    permissionsError: permissions.error,
  };
}

// Pure parse of GET /me/permissions' real shape:
// { data: [{ permission: "ads_read", status: "granted" | "declined" }] }.
// missingScopes = requested but not granted (declined, or never presented
// because the app/use case doesn't carry it yet).
export function parseGrantedPermissions(payload, requestedScopes = getRequestedScopes()) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const grantedScopes = rows.filter((r) => r?.status === "granted").map((r) => r.permission).filter(Boolean);
  const declinedScopes = rows.filter((r) => r?.status === "declined").map((r) => r.permission).filter(Boolean);
  const granted = new Set(grantedScopes);
  const missingScopes = requestedScopes.filter((s) => !granted.has(s));
  return { grantedScopes, declinedScopes, missingScopes };
}

export async function fetchGrantedPermissions(accessToken, requestedScopes = getRequestedScopes()) {
  try {
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/me/permissions`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      return { verified: false, grantedScopes: [], declinedScopes: [], missingScopes: [...requestedScopes], error: data?.error?.message || `Meta permissions check failed (${res.status})` };
    }
    return { verified: true, error: null, ...parseGrantedPermissions(data, requestedScopes) };
  } catch (err) {
    // A failed permissions READ must not fail the whole connect — the
    // token itself is valid; accountHealth re-checks scopes live before
    // any build/execute. Surface the unverified state honestly instead.
    return { verified: false, grantedScopes: [], declinedScopes: [], missingScopes: [...requestedScopes], error: err.message };
  }
}

// Phase 18.2 §2/§3 — Meta SUPPORTS real revocation via DELETE /me/permissions,
// which de-authorizes this app for the user (revokes the whole grant, not
// just one token — Meta has no separate access/refresh-token pair to
// revoke individually the way Google does). Sent as an Authorization:
// Bearer header rather than the ?access_token= query param the rest of
// this app's Meta client (integrations/meta/api.js) uses — deliberately,
// same reasoning as the Phase 18.1 WooCommerce fix: Graph API documents
// both forms as equivalent, and a header keeps the token out of any
// access/proxy log this specific call might pass through. Not a
// retrofit of every existing Meta API call (out of this phase's scope,
// see PHASE18_2_NOTES.md) — just how this new code is written.
// Phase 18.2 §16 — bounded wait, same reasoning as gmail/oauth.js's
// revokeToken(): this new revoke call gets a timeout even though the
// rest of this app's fetch() calls (pre-existing, out of this phase's
// scope) don't.
const REVOKE_TIMEOUT_MS = 10_000;

export async function revokeToken(accessToken) {
  if (!accessToken) return { revoked: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REVOKE_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`https://graph.facebook.com/${API_VERSION}/me/permissions`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    });
  } catch (err) {
    const wrapped = new Error(err.name === "AbortError" ? "Meta token revocation timed out" : `Meta token revocation failed: ${err.message}`);
    wrapped.code = err.name === "AbortError" ? "TIMEOUT" : "NETWORK_ERROR";
    throw wrapped;
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    const err = new Error(data?.error?.message || `Meta token revocation failed (${res.status})`);
    err.code = data?.error?.code || res.status;
    throw err;
  }
  return { revoked: true };
}
