// SEO Specialist Round 1 — audit-only, deterministic.
//
// Reads real product/category data (connected WooCommerce store, or a
// product the user entered in chat) and produces:
//   1. an issue list (missing/weak title, meta, slug, alt text, thin copy)
//   2. a ready-to-paste Rank Math style pack per product
//
// Safety rules, same standard as Meta Ads price grounding:
//   - NEVER invent a price, size, ingredient, benefit claim or offer.
//     Only facts present in the source data are used; anything missing
//     is flagged in `missingFacts` and written as "not listed".
//   - Nothing is published or written back. Round 1 is read + draft only.
//     Applying changes is a later round and will be approval-gated.

const SIZE_RE = /\b(\d+(?:\.\d+)?)\s?(ml|g|kg|l|oz|pcs?|pack|tablets?|capsules?)\b/i;

export function stripHtml(html) {
  return String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

function truncate(text, max) {
  const t = String(text || "").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trim() + "…";
}

// Normalize a WooCommerce REST product OR a user-entered product object
// into the one shape the audit uses. Unknown facts stay null — never filled.
export function normalizeProduct(raw = {}) {
  const attrs = Array.isArray(raw.attributes) ? raw.attributes : [];
  const attrValue = (names) => {
    const hit = attrs.find((a) => names.includes(String(a?.name || "").toLowerCase()));
    const v = hit?.options?.[0] ?? hit?.option ?? null;
    return v ? String(v).trim() : null;
  };
  const name = String(raw.name || raw.title || "").trim();
  const priceRaw = raw.price ?? raw.regular_price ?? raw.regularPrice ?? null;
  const price = priceRaw === null || priceRaw === "" || Number(priceRaw) === 0 ? null : String(priceRaw);
  const sizeFromName = name.match(SIZE_RE)?.[0] || null;
  const size = raw.size || attrValue(["size", "volume", "weight", "pack size"]) || sizeFromName;
  const brand = raw.brand || attrValue(["brand"]) || null;
  const categories = (raw.categories || []).map((c) => (typeof c === "string" ? c : c?.name)).filter(Boolean);
  const tags = (raw.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean);
  const images = (raw.images || []).map((i) =>
    typeof i === "string" ? { src: i, alt: "" } : { src: i?.src || null, alt: String(i?.alt || "") }
  );
  if (!images.length && raw.imageUrl) images.push({ src: raw.imageUrl, alt: raw.imageAlt || "" });
  // Rank Math / Yoast fields arrive via meta_data when present.
  const meta = {};
  for (const m of raw.meta_data || []) if (m?.key) meta[m.key] = m.value;
  return {
    id: raw.id ?? null,
    name,
    brand,
    size: size ? String(size).trim() : null,
    price,
    currency: raw.currency || null,
    slug: raw.slug || null,
    permalink: raw.permalink || raw.url || null,
    status: raw.status || null,
    stockStatus: raw.stock_status || raw.stockStatus || null,
    categories,
    tags,
    images,
    description: stripHtml(raw.description),
    shortDescription: stripHtml(raw.short_description ?? raw.shortDescription),
    seoTitle: meta.rank_math_title || meta._yoast_wpseo_title || raw.seoTitle || null,
    seoMeta: meta.rank_math_description || meta._yoast_wpseo_metadesc || raw.seoMeta || null,
    focusKeyword: meta.rank_math_focus_keyword || meta._yoast_wpseo_focuskw || raw.focusKeyword || null,
  };
}

export function focusKeywordFor(product) {
  if (product.focusKeyword) return String(product.focusKeyword).trim().toLowerCase();
  // What a shopper types: product name without marketing punctuation,
  // size kept (shoppers search "cetaphil cleanser 124ml").
  return product.name.toLowerCase().replace(/[®™|–—]/g, " ").replace(/\s+/g, " ").trim();
}

export function auditProduct(product) {
  const issues = [];
  const add = (code, severity, message) => issues.push({ code, severity, message });
  if (!product.name) add("missing_name", "high", "Product has no name.");
  if (!product.seoTitle) add("missing_seo_title", "high", "No SEO title set — Google will guess one from the page.");
  else if (product.seoTitle.length > 60) add("seo_title_long", "medium", `SEO title is ${product.seoTitle.length} characters — over 60 gets cut off in Google.`);
  if (!product.seoMeta) add("missing_meta", "high", "No meta description — Google will pull random page text.");
  else if (product.seoMeta.length > 160) add("meta_long", "medium", `Meta description is ${product.seoMeta.length} characters — over 160 gets cut off.`);
  else if (product.seoMeta.length < 70) add("meta_short", "low", "Meta description is very short — room to say more.");
  if (!product.focusKeyword) add("missing_focus_keyword", "medium", "No focus keyword set in Rank Math.");
  const expectedSlug = slugify(product.name);
  if (!product.slug) add("missing_slug", "medium", "No URL slug recorded.");
  else if (product.slug !== expectedSlug && product.slug.length > expectedSlug.length + 15)
    add("slug_messy", "low", `Slug "${product.slug}" is long/messy — cleaner: "${expectedSlug}". Changing a live slug needs a redirect.`);
  const descWords = product.description ? product.description.split(/\s+/).length : 0;
  if (!product.description) add("missing_description", "high", "No product description — thin page, hard for Google to rank.");
  else if (descWords < 50) add("thin_description", "medium", `Description is only ${descWords} words — aim for 100+ useful words.`);
  if (!product.shortDescription) add("missing_short_description", "medium", "No short description (shows near price/add-to-cart and feeds snippets).");
  if (!product.images.length) add("missing_image", "high", "No product image.");
  else if (product.images.some((i) => !i.alt.trim())) add("missing_alt_text", "medium", "At least one image has no alt text.");
  if (!product.price) add("missing_price", "high", "Price not listed in store data — flagged, never guessed.");
  if (!product.size) add("missing_size", "medium", "Size not listed in store data — confirm from the actual pack before publishing.");
  if (!product.categories.length) add("missing_category", "medium", "Product is not in any category.");
  if (!product.tags.length) add("missing_tags", "low", "No product tags.");
  return issues;
}

// Ready-to-paste pack. Built ONLY from source facts. Where a fact is
// missing the pack says so instead of filling the gap.
export function buildPack(product, settings = {}) {
  const keyword = focusKeywordFor(product);
  const storeName = settings.storeName || null;
  const country = settings.country || null;
  const currency = product.currency || settings.currency || null;
  const missingFacts = [];
  if (!product.price) missingFacts.push("price");
  if (!product.size) missingFacts.push("size");
  if (!product.brand) missingFacts.push("brand");

  const titleBase = product.name;
  const seoTitle = truncate(storeName ? `${titleBase} | ${storeName}` : titleBase, 60);

  const pricePart = product.price
    ? ` Price: ${currency ? currency + " " : ""}${product.price}.`
    : "";
  const catPart = product.categories.length ? ` Shop ${product.categories[0].toLowerCase()}${country ? ` in ${country}` : ""}.` : "";
  const metaSource = product.shortDescription || product.description;
  const seoMeta = truncate(
    metaSource && metaSource.length >= 70
      ? metaSource
      : `Buy ${keyword} online${country ? ` in ${country}` : ""}.${pricePart}${catPart} Check size and details before ordering.`,
    160
  );

  const slug = slugify(product.name);
  const tagSet = new Set(product.tags.map((t) => t.toLowerCase()));
  if (product.brand) tagSet.add(product.brand.toLowerCase());
  for (const c of product.categories) tagSet.add(c.toLowerCase());
  tagSet.add(keyword);
  const tags = [...tagSet].slice(0, 7);

  const factLine = [
    product.brand ? `Brand: ${product.brand}` : null,
    product.size ? `Size: ${product.size}` : "Size: not listed — confirm from the pack",
    product.price ? `Price: ${currency ? currency + " " : ""}${product.price}` : "Price: not listed",
    product.categories.length ? `Category: ${product.categories.join(", ")}` : null,
  ].filter(Boolean);

  const shortDescription = truncate(
    product.shortDescription ||
      `${product.name}${product.size ? ` (${product.size})` : ""}${product.categories.length ? ` — ${product.categories[0]}` : ""}.${pricePart}`,
    300
  );

  const existing = product.description;
  const longDescription = [
    `${keyword} — ${product.name}${product.size ? `, ${product.size}` : ""}.`,
    existing || "Product details will be added here once confirmed from the pack. Do not publish invented benefits, ingredients or claims.",
    "",
    `Benefits of ${keyword}`,
    existing
      ? "See the product details above. Only benefits stated by the brand or on the pack should be listed here."
      : "Benefits not listed yet — add only what the brand/pack actually states.",
    "",
    "How to use",
    "Use as directed on the product packaging. If the pack gives specific instructions, replace this line with those exact instructions.",
    "",
    factLine.join("\n"),
  ].join("\n");

  const faq = [
    {
      q: `What size is ${product.name}?`,
      a: product.size ? `The listed size is ${product.size}.` : "Size is not listed yet — please confirm before ordering.",
    },
    {
      q: `What is the price of ${product.name}?`,
      a: product.price
        ? `The listed price is ${currency ? currency + " " : ""}${product.price}.`
        : "Price is not listed yet — please ask the store to confirm.",
    },
    {
      q: `Where can I buy ${keyword}${country ? ` in ${country}` : ""}?`,
      a: storeName ? `You can order it from ${storeName} while stock lasts.` : "You can order it from this store while stock lasts.",
    },
  ];

  const altText = `${product.name}${product.size ? ` ${product.size}` : ""}${product.brand ? ` by ${product.brand}` : ""} product photo`;

  return {
    productName: product.name,
    focusKeyword: keyword,
    seoTitle,
    seoMeta,
    slug,
    tags,
    shortDescription,
    longDescription,
    faq,
    altText,
    missingFacts,
    needsConfirmation: missingFacts.length
      ? `Confirm before publishing: ${missingFacts.join(", ")}. These were not in the store data and were not guessed.`
      : null,
  };
}

export function auditCategory(raw = {}) {
  const name = String(raw.name || "").trim();
  const description = stripHtml(raw.description);
  const issues = [];
  if (!description) issues.push({ code: "missing_category_description", severity: "medium", message: `Category "${name}" has no description — Google sees only product names.` });
  else if (description.split(/\s+/).length < 30) issues.push({ code: "thin_category_description", severity: "low", message: `Category "${name}" description is very short.` });
  if (raw.count === 0) issues.push({ code: "empty_category", severity: "medium", message: `Category "${name}" has no products.` });
  return { id: raw.id ?? null, name, slug: raw.slug || slugify(name), productCount: raw.count ?? null, issues };
}

export function auditProducts(rawProducts, settings = {}) {
  const products = (rawProducts || []).map(normalizeProduct);
  const results = products.map((p) => ({ product: p, issues: auditProduct(p), pack: buildPack(p, settings) }));
  const bySeverity = { high: 0, medium: 0, low: 0 };
  for (const r of results) for (const i of r.issues) bySeverity[i.severity]++;
  return {
    audited: results.length,
    issueTotals: bySeverity,
    productsWithHighIssues: results.filter((r) => r.issues.some((i) => i.severity === "high")).length,
    results,
  };
}

export function formatAuditReport(audit, { sourceLabel, categories = [] } = {}) {
  const lines = [];
  lines.push(`SEO audit (${sourceLabel}) — audit only, nothing was changed or published.`);
  lines.push(`Products checked: ${audit.audited}. Issues: ${audit.issueTotals.high} high, ${audit.issueTotals.medium} medium, ${audit.issueTotals.low} low.`);
  for (const r of audit.results) {
    lines.push("");
    lines.push(`— ${r.product.name || "(unnamed product)"}`);
    if (!r.issues.length) lines.push("  No issues found.");
    for (const i of r.issues) lines.push(`  [${i.severity}] ${i.message}`);
    lines.push(`  Draft pack ready: focus keyword "${r.pack.focusKeyword}", SEO title "${r.pack.seoTitle}", slug "${r.pack.slug}".`);
    if (r.pack.needsConfirmation) lines.push(`  ${r.pack.needsConfirmation}`);
  }
  const catIssues = categories.flatMap((c) => c.issues);
  if (categories.length) {
    lines.push("");
    lines.push(`Categories checked: ${categories.length}. Category issues: ${catIssues.length}.`);
    for (const i of catIssues) lines.push(`  [${i.severity}] ${i.message}`);
  }
  lines.push("");
  lines.push("Next step: review a draft pack, confirm any missing price/size, then paste into Rank Math yourself. Automatic applying comes in a later round, only after your approval.");
  return lines.join("\n");
}

export function formatPack(pack) {
  const lines = [
    `Product: ${pack.productName}`,
    `Focus keyword: ${pack.focusKeyword}`,
    `SEO title: ${pack.seoTitle}`,
    `Meta description: ${pack.seoMeta}`,
    `Slug: ${pack.slug}`,
    `Tags: ${pack.tags.join(", ")}`,
    "",
    "Short description:",
    pack.shortDescription,
    "",
    "Long description:",
    pack.longDescription,
    "",
    "FAQ:",
    ...pack.faq.flatMap((f) => [`Q: ${f.q}`, `A: ${f.a}`]),
    "",
    `Image alt text: ${pack.altText}`,
  ];
  if (pack.needsConfirmation) lines.push("", pack.needsConfirmation);
  return lines.join("\n");
}
