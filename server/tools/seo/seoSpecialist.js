import { registerTool } from "../registry.js";
import { requireValidToken, getConnection } from "../../integrations/manager.js";
import * as wc from "../../integrations/woocommerce/api.js";
import {
  normalizeProduct, auditProduct, buildPack, auditProducts, auditCategory,
  formatAuditReport, formatPack, matchStoreProduct,
} from "../../agents/seoSpecialist/audit.js";
import { getSeoSettings, setSeoSettings } from "../../agents/seoSpecialist/settings.js";

// SEO Specialist Round 1 tools. Category "seo_specialist" is deliberate:
// the agent template enables ONLY this skill, so its model structurally
// cannot see WooCommerce write tools (update_product etc.) — audit-only
// is enforced by tool visibility, not just instructions. Applying
// approved changes is a later round with its own approval gate.

async function resolveSettings(userId, creds) {
  let settings = getSeoSettings(userId);
  if ((!settings.country || !settings.currency) && creds) {
    try {
      const [code, currency] = await Promise.all([
        settings.country ? null : wc.getStoreCountry(creds.siteUrl, creds.consumerKey, creds.consumerSecret).catch(() => null),
        settings.currency ? null : wc.getStoreCurrency(creds.siteUrl, creds.consumerKey, creds.consumerSecret).catch(() => null),
      ]);
      const country = settings.country || (code
        ? new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) : null);
      if (country || currency) {
        try { settings = setSeoSettings(userId, { country: country || undefined, currency: currency || settings.currency || undefined }); }
        catch { settings = { ...settings, country, currency: currency || settings.currency }; }
      }
    } catch { /* derivation is a bonus; pack still stands, countryNote asks */ }
  }
  return settings;
}
const countryNoteFor = (settings) => settings.country ? null
  : "One quick thing: which country do you sell in? Tell me and I will save it so keywords include it (for example \"Pakistan\").";

function store(userId) {
  const accessToken = requireValidToken(userId, "woocommerce");
  const conn = getConnection(userId, "woocommerce");
  const meta = JSON.parse(conn.meta || "{}");
  if (!meta.siteUrl || !meta.consumerKey) {
    const err = new Error("WooCommerce is connected but missing store details. Reconnect it in Integrations.");
    err.code = "INTEGRATION_NOT_CONNECTED";
    throw err;
  }
  return { siteUrl: meta.siteUrl, consumerKey: meta.consumerKey, consumerSecret: accessToken };
}

registerTool({
  name: "seo_specialist.audit_store",
  description: "Audits products and categories in the connected WooCommerce store (read-only). For one named product pack pass search=<product name>: store is searched FIRST with exact/high-confidence matching; ambiguous variants return needsChoice (ask which, never guess); no match says so plainly. packText is the verified pack built from real store price/size/description. Changes nothing.",
  category: "seo_specialist",
  parameters: {
    type: "object",
    properties: {
      search: { type: "string", description: "Optional product name search to audit a small batch" },
      limit: { type: "number", description: "Max products to audit (default 10, max 25)" },
    },
    required: [],
  },
  requiredPermissions: ["woocommerce.read"],
  requiresConfirmation: false,
  async execute(parameters, context) {
    const { siteUrl, consumerKey, consumerSecret } = store(context.userId);
    const settings = await resolveSettings(context.userId, { siteUrl, consumerKey, consumerSecret });
    const limit = Math.min(Math.max(Number(parameters.limit) || 10, 1), 25);
    const raw = await wc.listProducts(siteUrl, consumerKey, consumerSecret, {
      search: parameters.search || "", per_page: limit, status: "publish",
    });
    // Round 3: named product = store-first high-confidence match.
    if (parameters.search) {
      const match = matchStoreProduct(parameters.search, raw);
      if (match.status === "ambiguous") {
        const names = match.candidates.map((c) => `- ${c.name}${c.size ? ` (${c.size})` : ""}${c.price ? ` — ${c.price}` : ""}`).join("\n");
        return { source: "connected WooCommerce store (real data)", needsChoice: true,
          candidates: match.candidates.map((c) => ({ id: c.id, name: c.name, size: c.size, price: c.price })),
          reportText: `I found more than one close match in your store for "${parameters.search}". Which exact product do you mean?\n${names}`,
          packText: null, changedAnything: false };
      }
      if (match.status === "no_match") {
        return { source: "connected WooCommerce store (real data)", needsChoice: false, packText: null,
          reportText: `I searched your connected store first and found no confident match for "${parameters.search}", so I did not guess a price or size. Check the exact product name, or give me the price/size/description and I will draft from those facts only.`,
          changedAnything: false };
      }
      const product = match.product;
      const pack = buildPack(product, settings);
      return { source: "connected WooCommerce store (real data)", matchedProduct: { id: product.id, name: product.name, size: product.size, price: product.price },
        issues: auditProduct(product), pack, packFacts: { price: product.price, size: product.size, currency: product.currency || settings.currency, country: settings.country, hasDescription: Boolean(product.description) },
        packText: formatPack(pack), reportText: formatPack(pack), countryNote: countryNoteFor(settings), changedAnything: false };
    }
    const audit = auditProducts(raw, settings);
    let categories = [];
    try {
      const rawCats = await wc.listCategories(siteUrl, consumerKey, consumerSecret);
      categories = (rawCats || []).map(auditCategory);
    } catch { /* categories are a bonus; product audit still stands */ }
    return {
      source: "connected WooCommerce store (real data)",
      reportText: formatAuditReport(audit, { sourceLabel: "your connected store", categories }),
      audited: audit.audited,
      issueTotals: audit.issueTotals,
      products: audit.results.map((r) => ({
        id: r.product.id, name: r.product.name, permalink: r.product.permalink,
        issues: r.issues, pack: r.pack, packText: formatPack(r.pack),
      })),
      categories,
      // Single-product pack request: verified pack at top level so the
      // verbatim gate can deliver it exactly as generated.
      packText: audit.results.length === 1 ? formatPack(audit.results[0].pack) : null,
      changedAnything: false,
    };
  },
});

registerTool({
  name: "seo_specialist.audit_product",
  description: "Pack for ONE named product. Searches the connected WooCommerce store FIRST (exact/high-confidence match uses real price/size/description; ambiguous returns needsChoice). Only with no store/no match does it use chat-stated facts, and says so plainly. Never invents price/size.",
  category: "seo_specialist",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string" },
      price: { type: "string", description: "Only if the user stated it" },
      size: { type: "string", description: "Only if the user stated it" },
      brand: { type: "string" },
      category: { type: "string" },
      description: { type: "string", description: "Existing description text if the user provided it" },
    },
    required: ["name"],
  },
  requiredPermissions: [],
  requiresConfirmation: false,
  async execute(parameters, context) {
    let settings = getSeoSettings(context.userId);
    // Round 3 store-first: a named product that exists in the connected
    // store must use real store facts, not chat-only blanks (live bug:
    // Cetaphil 124ml/Rs 2,200 in store, pack said not listed).
    try {
      const { siteUrl, consumerKey, consumerSecret } = store(context.userId);
      settings = await resolveSettings(context.userId, { siteUrl, consumerKey, consumerSecret });
      const raw = await wc.listProducts(siteUrl, consumerKey, consumerSecret, {
        search: parameters.name, per_page: 10, status: "publish",
      });
      const match = matchStoreProduct(parameters.name, raw);
      if (match.status === "ambiguous") {
        const names = match.candidates.map((c) => `- ${c.name}${c.size ? ` (${c.size})` : ""}${c.price ? ` — ${c.price}` : ""}`).join("\n");
        return { source: "connected WooCommerce store (real data)", needsChoice: true,
          candidates: match.candidates.map((c) => ({ id: c.id, name: c.name, size: c.size, price: c.price })),
          reportText: `More than one close match in your store for "${parameters.name}". Which exact product?\n${names}`,
          packText: null, changedAnything: false };
      }
      if (match.status === "matched") {
        const product = match.product;
        const pack = buildPack(product, settings);
        return { source: "connected WooCommerce store (real data)",
          matchedProduct: { id: product.id, name: product.name, size: product.size, price: product.price },
          issues: auditProduct(product), pack,
          packFacts: { price: product.price, size: product.size, currency: product.currency || settings.currency, country: settings.country, hasDescription: Boolean(product.description) },
          packText: formatPack(pack), countryNote: countryNoteFor(settings), changedAnything: false };
      }
    } catch (err) {
      if (err.code !== "INTEGRATION_NOT_CONNECTED") throw err;
      // fall through to chat facts with plain statement below
    }
    const product = normalizeProduct({
      name: parameters.name,
      price: parameters.price || null,
      size: parameters.size || null,
      brand: parameters.brand || null,
      categories: parameters.category ? [parameters.category] : [],
      description: parameters.description || "",
      currency: settings.currency,
    });
    const issues = auditProduct(product);
    const pack = buildPack(product, settings);
    const sourceNote = "Note: no confident match in your connected store (or WooCommerce is not connected), so this draft uses only facts stated in chat — price/size were not guessed.";
    return {
      source: "product entered in chat (no store match)",
      sourceNote,
      issues,
      pack,
      packFacts: { price: product.price, size: product.size, currency: settings.currency, country: settings.country, hasDescription: Boolean(product.description) },
      packText: `${sourceNote}\n\n${formatPack(pack)}`,
      countryNote: countryNoteFor(settings),
      changedAnything: false,
    };
  },
});

registerTool({
  name: "seo_specialist.get_settings",
  description: "Reads this user's saved SEO settings (store name, country, currency) used in draft packs.",
  category: "seo_specialist",
  parameters: { type: "object", properties: {}, required: [] },
  requiredPermissions: [],
  requiresConfirmation: false,
  async execute(_parameters, context) {
    return getSeoSettings(context.userId);
  },
});

registerTool({
  name: "seo_specialist.set_settings",
  description: "Saves this user's SEO settings (store name, country, currency) — only values the user actually stated.",
  category: "seo_specialist",
  parameters: {
    type: "object",
    properties: {
      storeName: { type: "string" },
      country: { type: "string" },
      currency: { type: "string" },
    },
    required: [],
  },
  requiredPermissions: [],
  requiresConfirmation: false,
  async execute(parameters, context) {
    return setSeoSettings(context.userId, parameters);
  },
});
