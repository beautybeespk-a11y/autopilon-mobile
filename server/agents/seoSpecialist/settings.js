// Per-user SEO settings, stored in the WooCommerce connection meta —
// same pattern as Meta's per-user target cost per order. Every business
// has its own store name/country/currency; never hardcode one user's.
import { getConnection, updateConnectionMeta } from "../../integrations/manager.js";

export function getSeoSettings(userId) {
  const conn = getConnection(userId, "woocommerce");
  const meta = JSON.parse(conn?.meta || "{}");
  const seo = meta.defaults?.seo || {};
  return {
    storeName: seo.storeName || null,
    country: seo.country || null,
    currency: seo.currency || null,
    storeConnected: Boolean(conn && conn.status === "connected"),
  };
}

export function setSeoSettings(userId, patch) {
  const conn = getConnection(userId, "woocommerce");
  if (!conn) {
    const err = new Error("Connect WooCommerce in Integrations first, then SEO settings can be saved.");
    err.code = "INTEGRATION_NOT_CONNECTED";
    throw err;
  }
  const meta = JSON.parse(conn.meta || "{}");
  const current = meta.defaults?.seo || {};
  const next = { ...current };
  for (const key of ["storeName", "country", "currency"]) {
    if (patch[key] !== undefined) next[key] = patch[key] ? String(patch[key]).trim() : null;
  }
  updateConnectionMeta(userId, "woocommerce", {
    defaults: { ...(meta.defaults || {}), seo: next },
  });
  return getSeoSettings(userId);
}
