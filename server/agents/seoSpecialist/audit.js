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

const cleanWords = (text) => String(text || "")
  .replace(/[®™|–—]/g, " ")
  .replace(/\s+/g, " ")
  .trim()
  .split(" ")
  .filter(Boolean);

// Word-boundary fit: never cuts a word in half and never adds an
// ellipsis (Round 2 live pack had a slug ending "...benzoyl-peroxide-f"
// and title/meta far over the limits the audit itself flags).
function fitWords(text, max) {
  const words = cleanWords(text);
  let out = "";
  for (const w of words) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  return out || (words[0] || "").slice(0, max);
}

export function slugify(text, max = 60) {
  const tokens = String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .split("-")
    .filter(Boolean);
  let out = "";
  for (const token of tokens) {
    const next = out ? `${out}-${token}` : token;
    if (next.length > max) break; // complete words only, no partial token
    out = next;
  }
  return out;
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

const FILLER_WORDS = new Set([
  "gentle", "complexion", "clearing", "professional", "premium", "advanced",
  "ultimate", "perfect", "new", "best", "original", "authentic", "the", "for",
  "and", "with", "extra", "super", "ultra",
]);

function nameTokens(product) {
  const size = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  return cleanWords(product.name)
    .map((w) => w.toLowerCase().replace(/[^a-z0-9.]/g, ""))
    .filter((w) => w && w !== size && !SIZE_RE.test(w));
}

// Concise shopper keyword: brand/core + product type + size + country
// (country only from per-user settings, never hardcoded). A stored
// keyword is kept only when it is already concise; the live Round 1
// pack used the full 8-word product name with no buying intent.
export function focusKeywordFor(product, settings = {}) {
  const country = settings.country ? String(settings.country).trim().toLowerCase() : null;
  const stored = product.focusKeyword ? String(product.focusKeyword).trim().toLowerCase() : null;
  if (stored && stored.length <= 45 && stored.split(/\s+/).length <= 6) {
    return country && !stored.includes(country) ? fitWords(`${stored} ${country}`, 60) : stored;
  }
  const tokens = nameTokens(product);
  const brandTokens = product.brand ? cleanWords(product.brand).map((w) => w.toLowerCase()) : tokens.slice(0, 1);
  const rest = tokens.filter((t) => !brandTokens.includes(t) && !FILLER_WORDS.has(t));
  // Keep first distinctive token(s) plus the product-type noun (last token).
  const core = [...brandTokens];
  for (const t of rest.slice(0, 2)) if (!core.includes(t)) core.push(t);
  const type = rest[rest.length - 1];
  if (type && !core.includes(type)) core.push(type);
  const size = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  return fitWords([...core, size, country].filter(Boolean).join(" "), 60);
}

function coreProductName(product) {
  const size = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  const words = cleanWords(product.name).filter(
    (w) => w.toLowerCase().replace(/\s+/g, "") !== size && !SIZE_RE.test(w)
  );
  return words.join(" ");
}

// Title <=60 keeping brand + core + size; store name only if it fits.
function buildSeoTitle(product, settings) {
  const size = product.size || null;
  const core = coreProductName(product);
  const candidates = [
    settings.storeName ? `${core}${size ? ` ${size}` : ""} | ${settings.storeName}` : null,
    `${core}${size ? ` ${size}` : ""}`,
    core,
  ].filter(Boolean);
  for (const c of candidates.slice(0, 2)) if (c.length <= 60) return c;
  // Prefer a shortened core WITH size over the full core without it:
  // shoppers search size. Drop middle words, keep brand + type noun.
  const words = cleanWords(core);
  const suffix = size ? ` ${size}` : "";
  let kept = words.slice();
  while (kept.length > 2 && `${kept.join(" ")}${suffix}`.length > 60) {
    kept.splice(kept.length - 2, 1);
  }
  let title = `${kept.join(" ")}${suffix}`;
  if (title.length <= 60) return title;
  if (candidates[2] && candidates[2].length <= 60) return candidates[2];
  return fitWords(title, 60);
}

function sentences(text) {
  return String(text || "").match(/[^.!?]+[.!?]+/g)?.map((s) => s.trim()) || (text ? [String(text).trim()] : []);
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

// Ready-to-paste pack. Built ONLY from source facts. Round 2 quality
// rules are enforced here in code, not left to the model: title <=60,
// meta <=160, clean complete-word slug, FAQ + alt text always present,
// keyword in first line and benefits heading, overlong store copy is
// shortened/rewritten deterministically — never copied verbatim.
export function buildPack(product, settings = {}) {
  const keyword = focusKeywordFor(product, settings);
  const storeName = settings.storeName || null;
  const country = settings.country || null;
  const currency = product.currency || settings.currency || null;
  const missingFacts = [];
  if (!product.price) missingFacts.push("price");
  if (!product.size) missingFacts.push("size");
  if (!product.brand) missingFacts.push("brand");
  const category = product.categories[0] || null;
  const priceLabel = product.price ? `${currency ? currency + " " : ""}${product.price}` : null;

  const seoTitle = buildSeoTitle(product, settings);

  // Meta from real store material first (Round 3): a benefit sentence
  // from the description beats generic filler like "Shop cleanser."
  const descSentencesEarly = sentences(product.description).filter((x) => x.length >= 25);
  const benefitSentence = descSentencesEarly.find((x) =>
    /\b(helps?|clears?|removes?|targets?|reduces?|hydrates?|brightens?|soothes?|protects?|prevents?)\b/i.test(x));
  const metaParts = [
    `Buy ${keyword} online${country ? ` in ${country}` : ""}.`,
    benefitSentence ? fitWords(benefitSentence.replace(/\.$/, ""), 62) + "." : null,
    priceLabel ? `Listed price: ${priceLabel}.` : "Price not listed — confirm before ordering.",
    product.size ? `Size: ${product.size}.` : null,
    storeName ? `Order from ${storeName}.` : null,
  ].filter(Boolean);
  let seoMeta = "";
  for (const part of metaParts) {
    const next = seoMeta ? `${seoMeta} ${part}` : part;
    if (next.length > 160) break;
    seoMeta = next;
  }
  if (seoMeta.length > 160) seoMeta = fitWords(seoMeta, 160);

  // Slug: complete words, size token reserved so it is never dropped
  // or cut into a partial token.
  const slugWords = keyword.split(" ").filter((w) => w !== String(country || "").toLowerCase());
  const slug = slugify(slugWords.join(" "), 60);

  const tagSet = new Set();
  const addTag = (t) => { const v = String(t || "").trim().toLowerCase(); if (v && v.length <= 45) tagSet.add(v); };
  addTag(keyword);
  if (product.brand && category) addTag(`${product.brand} ${category}`);
  if (category && country) addTag(`${category} ${country}`);
  if (product.brand && product.size) addTag(`${product.brand} ${product.size}`);
  for (const t of product.tags) addTag(t);
  for (const c of product.categories) addTag(c);
  if (product.brand) addTag(product.brand);
  if (category) addTag(`buy ${category}${country ? ` ${country}` : ""}`);
  addTag(coreProductName(product).toLowerCase());
  if (storeName && category) addTag(`${category} ${storeName}`);
  const tags = [...tagSet].slice(0, 7);

  const factLine = [
    product.brand ? `Brand: ${product.brand}` : "Brand: not listed — confirm from the pack",
    product.size ? `Size: ${product.size}` : "Size: not listed — confirm from the pack",
    priceLabel ? `Price: ${priceLabel} (listed store price)` : "Price: not listed",
    category ? `Category: ${product.categories.join(", ")}` : "Category: not listed",
  ];

  const shortDescription = (
    `${keyword} — ${product.name}` +
    `${category ? ` in ${category}` : ""}.` +
    `${priceLabel ? ` Listed price: ${priceLabel}.` : " Price not listed — confirm before ordering."}` +
    `${country ? ` Available to order${storeName ? ` from ${storeName}` : ""} in ${country}.` : ""}`
  ).slice(0, 300);

  // Existing copy: at most two sentences, shortened — never the whole
  // overlong description copied into the pack.
  const existingSentences = sentences(product.description).filter((x) => x.length >= 25);
  const detailText = existingSentences.length
    ? fitWords(existingSentences.slice(0, 2).join(" "), 420)
    : "Product details are not listed yet. Add only benefits, ingredients and claims stated by the brand or on the pack — do not publish invented details.";
  const howSentences = existingSentences.filter((x) =>
    /\b(use|apply|massage|rinse|spray|take|wear|wet|follow with)\b/i.test(x) && x.length <= 260).slice(0, 3);
  const howToUse = howSentences.length ? howSentences.join(" ") :
    "How to use is not listed yet — copy the exact directions from the product packaging before publishing.";
  // Real benefit bullets from store sentences (Round 3) — placeholder
  // only when the store truly gives no material.
  const benefitSentences = existingSentences.filter((x) =>
    /\b(helps?|clears?|removes?|targets?|reduces?|hydrates?|brightens?|soothes?|protects?|prevents?|unclog|gentle|non-stripping)\b/i.test(x)
    && !howSentences.includes(x)).slice(0, 4);
  const benefitsText = benefitSentences.length
    ? benefitSentences.map((x) => `- ${fitWords(x.replace(/\.$/, ""), 160)}`).join("\n")
    : (existingSentences.length
      ? "Only benefits stated in the product details above or on the pack should be listed here. Confirm each benefit against the pack before publishing."
      : "Benefits not listed yet — add only what the brand or pack actually states.");

  const longDescription = [
    `${keyword} — ${product.name}.`,
    detailText,
    "",
    `Benefits of ${keyword}`,
    benefitsText,
    "",
    "How to use",
    howToUse,
    "",
    factLine.join("\n"),
  ].join("\n");

  const faq = [
    {
      q: `What size is ${product.name}?`,
      a: product.size ? `The listed size is ${product.size}.` : "Size is not listed yet — please confirm from the pack before ordering.",
    },
    {
      q: `What is the price of ${keyword}?`,
      a: priceLabel ? `The listed store price is ${priceLabel}.` : "Price is not listed yet — please ask the store to confirm.",
    },
    ...(benefitSentences.length ? [{
      q: `What does ${keyword} help with?`,
      a: fitWords(benefitSentences[0], 220),
    }] : []),
    ...(howSentences.length ? [{
      q: `How do I use ${keyword}?`,
      a: fitWords(howToUse, 260),
    }] : []),
    {
      q: `Where can I buy ${keyword}${country ? ` in ${country}` : ""}?`,
      a: storeName
        ? `You can order it from ${storeName}${country ? ` in ${country}` : ""} while stock lasts.`
        : `You can order it from this store${country ? ` in ${country}` : ""} while stock lasts.`,
    },
  ];

  const altBase = product.name.toLowerCase().includes(String(product.size || "").toLowerCase())
    ? product.name
    : `${product.name}${product.size ? ` ${product.size}` : ""}`;
  const altText = fitWords(`${altBase} product photo`, 125);

  const pack = {
    productName: product.name,
    focusKeyword: keyword,
    seoTitle,
    seoMeta,
    slug,
    category: category || "not listed",
    tags,
    shortDescription,
    longDescription,
    howToUse,
    faq,
    altText,
    missingFacts,
    needsConfirmation: missingFacts.length
      ? `Confirm before publishing: ${missingFacts.join(", ")}. These were not in the store data and were not guessed.`
      : null,
  };
  pack.qualityIssues = validatePackAgainstFacts(pack, product, settings);
  return pack;
}

// Pack must pass the same checks the audit flags on live products.
export function validatePack(pack) {
  const issues = [];
  if (!pack.seoTitle || pack.seoTitle.length > 60) issues.push("seo_title_over_60");
  if (!pack.seoMeta || pack.seoMeta.length > 160) issues.push("meta_over_160");
  if (!pack.slug || pack.slug.length > 60 || /-$/.test(pack.slug)) issues.push("slug_not_clean");
  if (!pack.faq?.length) issues.push("faq_missing");
  if (!pack.altText) issues.push("alt_text_missing");
  if (!pack.tags || pack.tags.length < 5 || pack.tags.length > 7) issues.push("tags_not_5_to_7");
  const firstLine = String(pack.longDescription || "").split("\n")[0].toLowerCase();
  if (!firstLine.includes(String(pack.focusKeyword || "").toLowerCase())) issues.push("keyword_not_in_first_line");
  if (!String(pack.longDescription || "").includes(`Benefits of ${pack.focusKeyword}`)) issues.push("keyword_not_in_benefits_heading");
  return issues;
}


// Round 3 store-first matching: exact/high-confidence only, same
// discipline as Meta price grounding. Ambiguous variants (rival scores
// as well, different price/size) must be asked about, never guessed.
function matchTokens(text) {
  return new Set(cleanWords(text).map((w) => w.toLowerCase().replace(/[^a-z0-9.]/g, "")).filter(Boolean));
}
export function matchStoreProduct(query, rawProducts) {
  const products = (rawProducts || []).map(normalizeProduct).filter((p) => p.name);
  if (!products.length) return { status: "no_match", product: null, candidates: [] };
  const q = String(query || "").trim().toLowerCase();
  const qTokens = matchTokens(query);
  const scored = products.map((product) => {
    const name = product.name.toLowerCase();
    const tokens = matchTokens(product.name);
    const hits = [...qTokens].filter((t) => tokens.has(t)).length;
    let score = qTokens.size ? hits / qTokens.size : 0;
    if (name === q) score = 2;
    else if (name.replace(/\s*\d+(?:\.\d+)?\s?(ml|g|kg|l|oz)\b/i, "").trim() === q) score = 1.9;
    else if (name.includes(q) || q.includes(name)) score = Math.max(score, 1.5);
    return { product, score };
  }).sort((a, b) => b.score - a.score);
  const [top, rival] = scored;
  if (!top || top.score < 0.75) return { status: "no_match", product: null, candidates: scored.slice(0, 3).map((x) => x.product) };
  const rivalClose = rival && rival.score >= top.score - 0.05 &&
    (rival.product.price !== top.product.price || rival.product.size !== top.product.size || rival.product.name !== top.product.name);
  if (rivalClose && top.score < 1.9) {
    return { status: "ambiguous", product: null, candidates: scored.filter((x) => x.score >= top.score - 0.05).map((x) => x.product) };
  }
  return { status: "matched", product: top.product, candidates: [top.product] };
}

const PLACEHOLDER_RE = /(not listed yet|only benefits stated|confirm each benefit|copy the exact directions|shop cleanser|product details are not listed)/i;
// Every price/size number in the pack must match store facts; no
// placeholder/filler when store material exists; keyword country intent.
export function validatePackAgainstFacts(pack, product, settings = {}) {
  const issues = validatePack(pack);
  const text = [pack.seoTitle, pack.seoMeta, pack.shortDescription, pack.longDescription,
    ...(pack.faq || []).flatMap((f) => [f.q, f.a]), pack.altText].join("\n");
  const priceAmounts = [...text.matchAll(/(?:PKR|Rs\.?|USD|\$)\s?([\d,]+(?:\.\d+)?)/gi)]
    .map((m) => Number(m[1].replace(/,/g, "")));
  for (const amount of priceAmounts) {
    if (!product.price || amount !== Number(product.price)) issues.push("price_not_in_store_facts");
  }
  const sizeTokens = [...text.matchAll(/\b(\d+(?:\.\d+)?)\s?(ml|g|kg|l|oz)\b/gi)]
    .map((m) => `${m[1]}${m[2].toLowerCase()}`);
  const realSize = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  for (const token of sizeTokens) if (token !== realSize) issues.push("size_not_in_store_facts");
  const hasMaterial = String(product.description || "").split(/\s+/).length >= 25;
  if (hasMaterial && PLACEHOLDER_RE.test(pack.longDescription)) issues.push("placeholder_benefits_or_usage");
  if (hasMaterial && PLACEHOLDER_RE.test(pack.seoMeta)) issues.push("filler_meta");
  if (settings.country && !pack.focusKeyword.toLowerCase().includes(String(settings.country).toLowerCase()))
    issues.push("keyword_missing_country");
  if ((pack.faq || []).some((f) => /not listed/i.test(f.a)) && product.price && product.size)
    issues.push("faq_ignores_known_facts");
  return [...new Set(issues)];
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
    `Category: ${pack.category || "not listed"}`,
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
