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
    .replace(/<\/li>|<br\s*\/?>/gi, " • ")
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


const COLLECTION_CATEGORIES = /^(new arrivals?|featured|sale|clearance|uncategorized|shop all|best ?sellers?|trending)$/i;
export function orderCategories(categories) {
  return [...categories].sort((a, b) =>
    Number(COLLECTION_CATEGORIES.test(String(a).trim())) - Number(COLLECTION_CATEGORIES.test(String(b).trim())));
}
const GENERIC_FIRST_WORDS = new Set(["the","new","best","premium","professional","gentle","hydrating","anti","face","skin","hair","body","lip","eye","serum","cream","cleanser","natural","organic","pure","daily","advanced","ultra","super"]);
// Brand: explicit attribute first, then a tag naming it, then the first
// name token when it looks like a brand (Cetaphil in the live pack was
// flagged "not listed" although it is the first word and in the tags).
export function deriveBrand(raw, name, tags) {
  if (raw.brand) return String(raw.brand).trim();
  const words = cleanWords(name);
  if (!words.length) return null;
  const first = words[0].replace(/[^A-Za-z0-9&.'-]/g, "");
  const firstTwo = words.slice(0, 2).join(" ");
  const tagHit = (tags || []).find((t) => {
    const v = String(t).trim().toLowerCase();
    return v === first.toLowerCase() || v === firstTwo.toLowerCase() || v.startsWith(first.toLowerCase() + " ");
  });
  if (tagHit && !GENERIC_FIRST_WORDS.has(first.toLowerCase())) {
    return String(tagHit).trim().toLowerCase() === firstTwo.toLowerCase() ? firstTwo : first;
  }
  if (words.length >= 3 && /^[A-Z]/.test(first) && !GENERIC_FIRST_WORDS.has(first.toLowerCase())) return first;
  return null;
}
// Country derivation from the store itself (never hardcoded): explicit
// setting > store domain ccTLD > unique currency. Moazzam's country was
// missing live because seo settings were never saved and nothing derived
// it from beautybees.pk / PKR.
const CCTLD_COUNTRY = { pk: "Pakistan", in: "India", ae: "United Arab Emirates", sa: "Saudi Arabia", gb: "United Kingdom", uk: "United Kingdom", us: "United States", au: "Australia", ca: "Canada", bd: "Bangladesh", lk: "Sri Lanka", np: "Nepal" };
const CURRENCY_COUNTRY = { PKR: "Pakistan", INR: "India", AED: "United Arab Emirates", SAR: "Saudi Arabia", GBP: "United Kingdom", AUD: "Australia", CAD: "Canada", BDT: "Bangladesh", LKR: "Sri Lanka", NPR: "Nepal" };
export function deriveCountryFromStore({ country, siteUrl, currency } = {}) {
  if (country) return country;
  try {
    const host = new URL(siteUrl).hostname.toLowerCase();
    const tld = host.split(".").pop();
    if (CCTLD_COUNTRY[tld]) return CCTLD_COUNTRY[tld];
  } catch { /* no usable store URL */ }
  return CURRENCY_COUNTRY[String(currency || "").toUpperCase()] || null;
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
  const categories = orderCategories((raw.categories || []).map((c) => (typeof c === "string" ? c : c?.name)).filter(Boolean));
  const tags = (raw.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean);
  const brand = attrValue(["brand"]) || deriveBrand(raw, name, tags);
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
const TYPE_NOUNS = new Set(["cleanser","cream","serum","lipstick","balm","mascara","shampoo","conditioner","toner","moisturizer","moisturiser","sunscreen","mask","oil","lotion","soap","foundation","blush","palette","spray","gel","foam","scrub","essence","ampoule","treatment","primer","concealer","powder","perfume","deodorant","toothpaste","mouthwash","supplement","vitamins","patch","patches"]);
// Product-type noun from the MAIN name (before any "– subtitle"): the
// live keyword took the last word of the full SEO-title name and became
// "cetaphil clear acne skin" instead of "...acne cleanser".
export function productTypeFor(product) {
  for (const c of product.categories || []) {
    const singular = String(c).trim().toLowerCase().replace(/s$/, "");
    if (TYPE_NOUNS.has(singular)) return singular;
  }
  const main = String(product.name || "").split(/[\u2013\u2014|]/)[0];
  const tokens = cleanWords(main).map((w) => w.toLowerCase().replace(/[^a-z0-9.]/g, ""));
  const hits = tokens.filter((t) => TYPE_NOUNS.has(t));
  return hits.length ? hits[hits.length - 1] : null;
}
export function focusKeywordFor(product, settings = {}) {
  const country = settings.country ? String(settings.country).trim().toLowerCase() : null;
  const type = productTypeFor(product);
  const stored = product.focusKeyword ? String(product.focusKeyword).trim().toLowerCase() : null;
  if (stored && stored.length <= 45 && stored.split(/\s+/).length <= 6 && (!type || stored.includes(type))) {
    return country && !stored.includes(country) ? fitWords(`${stored} ${country}`, 60) : stored;
  }
  const main = String(product.name || "").split(/[\u2013\u2014|]/)[0];
  const size = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  const tokens = cleanWords(main)
    .map((w) => w.toLowerCase().replace(/[^a-z0-9.]/g, ""))
    .filter((w) => w && w !== size && !SIZE_RE.test(w) && !FILLER_WORDS.has(w));
  const brandTokens = product.brand ? cleanWords(product.brand).map((w) => w.toLowerCase()) : tokens.slice(0, 1);
  let core;
  if (type && tokens.includes(type)) {
    const before = tokens.slice(0, tokens.lastIndexOf(type)).filter((t) => !brandTokens.includes(t));
    // Brand + the distinctive words closest to the type noun + type:
    // "cetaphil clear acne cleanser", "maybelline serum lipstick".
    const room = Math.max(0, 4 - brandTokens.length);
    core = [...brandTokens, ...before.slice(-room), type];
  } else {
    core = [...brandTokens];
    for (const t of tokens.filter((t) => !brandTokens.includes(t)).slice(0, 3))
      if (!core.includes(t)) core.push(t);
  }
  return fitWords([...new Set(core), size, country].filter(Boolean).join(" "), 60);
}

function coreProductName(product) {
  const size = product.size ? String(product.size).toLowerCase().replace(/\s+/g, "") : null;
  const words = cleanWords(String(product.name || "").split(/[\u2013\u2014|]/)[0]).filter(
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
  const parts = String(text || "").split("•").flatMap((chunk) =>
    chunk.match(/[^.!?]+[.!?]+/g)?.map((x) => x.trim()) || (chunk.trim() ? [chunk.trim()] : []));
  return parts.filter(Boolean);
}
const FLUFF_RE = /(made exactly for you|struggling with|looking for|perfect for you|you will love|game.?changer|must.?have)/i;
function cleanBenefit(text) {
  let t = String(text || "").replace(/^key benefits:?/i, "").replace(/^[\s\-•*]+/, "").trim();
  t = t.replace(/[,;:]$/, "").trim();
  if (!t || FLUFF_RE.test(t) || /\?$/.test(t) || /^unlike\b/i.test(t)) return null;
  if (/^(apply|rinse|massage|wet|use once|use twice|follow with)\b/i.test(t)) return null;
  if (!/\b(helps?|clears?|removes?|targets?|reduces?|hydrates?|brightens?|soothes?|protects?|prevents?|unclogs?|gentle|non-stripping|formulated with|contains?)\b/i.test(t)) return null;
  t = fitWords(t.replace(/\.$/, ""), 140).replace(/[,;:]$/, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
}
export function extractBenefits(description) {
  const text = String(description || "");
  const out = []; const seen = new Set();
  const push = (raw) => {
    const b = cleanBenefit(raw);
    if (!b) return;
    const key = b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key) || out.length >= 5) return;
    if (out.some((b) => { const k = b.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); return k.includes(key) || key.includes(k); })) return;
    seen.add(key); out.push(b);
  };
  // Explicit "Key Benefits: • a • b • c" list first — split the nested
  // list instead of emitting it as one messy bullet (live Round 3).
  const kb = text.match(/key benefits:?([\s\S]*?)(how to use|directions|$)/i);
  if (kb) for (const item of kb[1].split("•")) for (const part of sentences(item)) push(part);
  for (const sentence of sentences(text)) {
    if (/key benefits/i.test(sentence)) continue;
    push(sentence);
  }
  return out;
}
export function shortProductName(product) {
  const type = productTypeFor(product);
  const parts = [product.brand, type, product.size].filter(Boolean);
  if (parts.length >= 2) return parts.join(" ");
  return fitWords(coreProductName(product), 45);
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
  const descSentencesEarly = sentences(product.description).filter((x) => x.length >= 25 && !FLUFF_RE.test(x) && !/\?$/.test(x));
  const benefitSentence = extractBenefits(product.description)[0]
    ? extractBenefits(product.description)[0] + "."
    : descSentencesEarly.find((x) => /\b(helps?|clears?|removes?)\b/i.test(x));
  // Complete grammatical sentences only: a benefit sentence is included
  // whole or not at all — never word-fitted into "...Cleanser is."
  const metaParts = [
    `Buy ${keyword} online${country && !keyword.toLowerCase().includes(String(country).toLowerCase()) ? ` in ${country}` : ""}.`,
    benefitSentence && benefitSentence.length <= 80 ? benefitSentence : null,
    priceLabel ? `Listed price: ${priceLabel}.` : "Price not listed — confirm before ordering.",
    product.size ? `Size: ${product.size}.` : null,
    storeName ? `Order from ${storeName}.` : null,
  ].filter(Boolean);
  let seoMeta = "";
  for (const part of metaParts) {
    const next = seoMeta ? `${seoMeta} ${part}` : part;
    if (next.length <= 160) seoMeta = next;
  }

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
  for (const t of product.tags) if (!COLLECTION_CATEGORIES.test(String(t).trim())) addTag(t);
  for (const c of product.categories) if (!COLLECTION_CATEGORIES.test(String(c).trim())) addTag(c);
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
  const existingSentences = sentences(product.description).filter((x) => x.length >= 25 && !FLUFF_RE.test(x) && !/\?$/.test(x) && !/key benefits/i.test(x));
  const benefitKeys = new Set(extractBenefits(product.description).map((b) => b.toLowerCase()));
  const detailSentences = existingSentences.filter((x) => !benefitKeys.has(x.replace(/\.$/, "").toLowerCase()));
  const detailText = detailSentences.length
    ? fitWords(detailSentences.slice(0, 2).join(" "), 420)
    : "Product details are not listed yet. Add only benefits, ingredients and claims stated by the brand or on the pack — do not publish invented details.";
  const howSentences = existingSentences.filter((x) =>
    /\b(use|apply|massage|rinse|spray|take|wear|wet|follow with)\b/i.test(x) && x.length <= 260).slice(0, 3);
  const howToUse = howSentences.length ? howSentences.join(" ") :
    "How to use is not listed yet — copy the exact directions from the product packaging before publishing.";
  // Clean benefit bullets (Round 4): explicit Key Benefits list split,
  // fluff dropped, deduplicated, max 5.
  const benefitList = extractBenefits(product.description);
  const benefitsText = benefitList.length
    ? benefitList.map((x) => `- ${x}`).join("\n")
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
      q: `What size is ${shortProductName(product)}?`,
      a: product.size ? `The listed size is ${product.size}.` : "Size is not listed yet — please confirm from the pack before ordering.",
    },
    {
      q: `What is the price of ${keyword}?`,
      a: priceLabel ? `The listed store price is ${priceLabel}.` : "Price is not listed yet — please ask the store to confirm.",
    },
    ...(benefitList.length ? [{
      q: `What does ${keyword} help with?`,
      a: benefitList[0],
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

  const altText = fitWords(`${shortProductName(product)} product photo`, 125);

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
  if (/\b(is|are|was|were|the|a|an|for|with|to|of|and|or)\.$/i.test(String(pack.seoMeta || "").trim())) issues.push("meta_dangling_sentence");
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
  const priceAmounts = [...text.matchAll(/\b(?:PKR|Rs\.?|USD|\$)\s?(\d[\d,]*(?:\.\d+)?)/gi)]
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
