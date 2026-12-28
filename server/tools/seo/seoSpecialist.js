import { registerTool } from "../registry.js";
import { requireValidToken, getConnection } from "../../integrations/manager.js";
import * as wc from "../../integrations/woocommerce/api.js";
import {
  normalizeProduct, auditProduct, buildPack, auditProducts, auditCategory,
  formatAuditReport, formatPack,
} from "../../agents/seoSpecialist/audit.js";
import { getSeoSettings, setSeoSettings } from "../../agents/seoSpecialist/settings.js";

// SEO Specialist Round 1 tools. Category "seo_specialist" is deliberate:
// the agent template enables ONLY this skill, so its model structurally
// cannot see WooCommerce write tools (update_product etc.) — audit-only
// is enforced by tool visibility, not just instructions. Applying
// approved changes is a later round with its own approval gate.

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
  description: "Audits products and categories in the connected WooCommerce store (read-only): missing SEO title/meta, thin descriptions, missing alt text, messy slugs, missing price/size. Returns issue report plus ready-to-paste Rank Math draft packs (title<=60, meta<=160, clean slug, FAQ, alt text). When the user asks for one product pack, pass search=<product name>; if one product matches, top-level packText is the verified pack and must be presented word for word. Changes nothing.",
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
    const settings = getSeoSettings(context.userId);
    const limit = Math.min(Math.max(Number(parameters.limit) || 10, 1), 25);
    const raw = await wc.listProducts(siteUrl, consumerKey, consumerSecret, {
      search: parameters.search || "", per_page: limit, status: "publish",
    });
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
  description: "Audits ONE product the user entered in chat (name, and only the price/size/brand/description they actually stated) and returns a ready-to-paste Rank Math pack in packText (title<=60, meta<=160, clean slug, FAQ, alt text). Present packText word for word. Missing price/size are flagged, never invented.",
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
    const settings = getSeoSettings(context.userId);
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
    return {
      source: "product entered in chat",
      issues,
      pack,
      packText: formatPack(pack),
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
