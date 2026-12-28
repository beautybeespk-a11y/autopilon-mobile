// SEO Specialist Round 1 regression — audit-only, never invents facts.
import assert from "node:assert/strict";
import {
  normalizeProduct, auditProduct, buildPack, auditProducts, auditCategory, slugify, validatePack, formatPack,
} from "../agents/seoSpecialist/audit.js";

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

const wooProduct = {
  id: 6015,
  name: "Maybelline Serum Lipstick",
  slug: "maybelline-serum-lipstick",
  price: "799",
  status: "publish",
  description: "<p>A serum lipstick.</p>",
  short_description: "",
  categories: [{ name: "Makeup" }],
  tags: [],
  images: [{ src: "https://example.com/a.jpg", alt: "" }],
  attributes: [{ name: "Brand", options: ["Maybelline"] }],
  meta_data: [],
};

check("normalize keeps real price/brand, size stays null when absent", () => {
  const p = normalizeProduct(wooProduct);
  assert.equal(p.price, "799");
  assert.equal(p.brand, "Maybelline");
  assert.equal(p.size, null);
});

check("audit flags missing seo title/meta/alt/thin copy", () => {
  const codes = auditProduct(normalizeProduct(wooProduct)).map((i) => i.code);
  for (const c of ["missing_seo_title", "missing_meta", "missing_alt_text", "thin_description", "missing_size"])
    assert.ok(codes.includes(c), `expected ${c} in ${codes}`);
});

check("pack never invents size; flags it for confirmation", () => {
  const pack = buildPack(normalizeProduct(wooProduct), { storeName: "BeautyBees", country: "Pakistan", currency: "PKR" });
  assert.ok(pack.missingFacts.includes("size"));
  assert.match(pack.longDescription, /Size: not listed/);
  assert.match(pack.needsConfirmation, /size/);
  assert.ok(!/\b\d+\s?ml\b/i.test(pack.longDescription), "no invented ml size");
});

check("pack uses real price and keyword in first line + benefits heading", () => {
  const pack = buildPack(normalizeProduct(wooProduct), { storeName: "BeautyBees", currency: "PKR" });
  assert.match(pack.longDescription.split("\n")[0], /maybelline serum lipstick/);
  assert.match(pack.longDescription, /Benefits of maybelline serum lipstick/);
  assert.match(pack.faq[1].a, /PKR 799/);
  assert.ok(pack.seoTitle.length <= 60);
  assert.ok(pack.seoMeta.length <= 160);
  assert.equal(pack.slug, "maybelline-serum-lipstick");
});

check("missing price is flagged, never guessed", () => {
  const p = normalizeProduct({ name: "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml" });
  assert.equal(p.price, null);
  assert.equal(p.size, "124ml"); // size stated in the name itself is a real fact
  const pack = buildPack(p, {});
  assert.ok(pack.missingFacts.includes("price"));
  assert.match(pack.faq[1].a, /not listed/);
  assert.ok(!/PKR|Rs\.?\s?\d/.test(pack.seoMeta), "no invented price in meta");
});

check("zero/empty store price counts as not listed", () => {
  assert.equal(normalizeProduct({ name: "X", price: "0" }).price, null);
  assert.equal(normalizeProduct({ name: "X", price: "" }).price, null);
});

check("rank math meta fields are read when present", () => {
  const p = normalizeProduct({
    ...wooProduct,
    meta_data: [
      { key: "rank_math_title", value: "Maybelline Serum Lipstick | BeautyBees" },
      { key: "rank_math_focus_keyword", value: "maybelline serum lipstick" },
    ],
  });
  assert.equal(p.seoTitle, "Maybelline Serum Lipstick | BeautyBees");
  assert.ok(!auditProduct(p).some((i) => i.code === "missing_seo_title"));
});

check("batch audit totals + category audit", () => {
  const audit = auditProducts([wooProduct, { name: "Vaseline Lip Therapy Original 10g", price: "699" }], {});
  assert.equal(audit.audited, 2);
  assert.ok(audit.issueTotals.high >= 2);
  const cat = auditCategory({ name: "Skincare", slug: "skincare", count: 0, description: "" });
  assert.equal(cat.issues.length, 2);
});

check("slugify cleans names", () => {
  assert.equal(slugify("Haruharu Wonder Black Rice 10 Hyaluronic Cream!"), "haruharu-wonder-black-rice-10-hyaluronic-cream");
});

check("Round 2 Cetaphil long fixture: pack passes own audit limits", () => {
  const longDesc = "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml is a dermatologist-developed benzoyl peroxide face wash made for acne-prone sensitive skin. It helps clear existing breakouts, remove excess oil and impurities, and prevent new blemishes without being harsh. " + "Extra marketing copy that must not be copied wholesale into the pack. ".repeat(12);
  const p = normalizeProduct({
    name: "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml",
    price: "2200", slug: "cetaphil-gentle-clear-complexion-clearing-acne-cleanser-124ml-benzoyl-peroxide-f",
    description: longDesc, short_description: longDesc,
    categories: [{ name: "Skincare" }], tags: [{ name: "new arrivals" }],
    images: [{ src: "https://example.com/c.jpg", alt: "" }],
    attributes: [{ name: "Brand", options: ["Cetaphil"] }],
    meta_data: [
      { key: "rank_math_title", value: "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml – Benzoyl Peroxide Face Wash for Acne-Prone Sensitive Skin" },
      { key: "rank_math_description", value: longDesc },
      { key: "rank_math_focus_keyword", value: "cetaphil gentle clear complexion clearing acne cleanser" },
    ],
  });
  const pack = buildPack(p, { storeName: "BeautyBees", country: "Pakistan", currency: "PKR" });
  assert.ok(pack.seoTitle.length <= 60, pack.seoTitle);
  assert.ok(pack.seoMeta.length <= 160, pack.seoMeta);
  assert.ok(!pack.seoTitle.includes("…") && !pack.seoMeta.includes("…"));
  assert.match(pack.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(pack.slug.length <= 60 && pack.slug.endsWith("124ml"), pack.slug);
  assert.ok(pack.focusKeyword.length <= 60 && pack.focusKeyword.split(" ").length <= 7, pack.focusKeyword);
  assert.match(pack.focusKeyword, /pakistan/);
  assert.ok(pack.faq.length >= 3);
  assert.ok(pack.altText.length > 0);
  assert.equal(pack.category, "Skincare");
  assert.ok(pack.tags.length >= 5 && pack.tags.length <= 7);
  assert.ok(pack.longDescription.split("\n")[0].toLowerCase().includes(pack.focusKeyword));
  assert.ok(pack.longDescription.includes(`Benefits of ${pack.focusKeyword}`));
  assert.ok(!pack.longDescription.includes("Extra marketing copy that must not be copied wholesale into the pack. Extra marketing copy"));
  assert.deepEqual(validatePack(pack), []);
  const text = formatPack(pack);
  for (const label of ["Focus keyword:", "SEO title:", "Meta description:", "Slug:", "Category:", "Tags:", "Short description:", "Long description:", "FAQ:", "Image alt text:"])
    assert.ok(text.includes(label), label);
});

check("slugify never leaves a partial token", () => {
  const slug = slugify("cetaphil gentle clear complexion clearing acne cleanser benzoyl peroxide face wash");
  assert.ok(slug.length <= 60);
  assert.ok(!slug.endsWith("-f") && !slug.endsWith("-"));
});


// --- Round 3 ---
import { matchStoreProduct, validatePackAgainstFacts } from "../agents/seoSpecialist/audit.js";
const cetaphilStore = {
  id: 7001, name: "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml", price: "2200",
  slug: "cetaphil-gentle-clear", status: "publish",
  description: "<p>Formulated with micronized benzoyl peroxide, this gentle cream-to-lather cleanser helps clear existing breakouts and unclog pores. It removes excess oil and impurities while keeping sensitive skin calm. Wet face with lukewarm water, massage gently and rinse thoroughly. Use once daily at first, then increase if skin tolerates well.</p>",
  short_description: "", categories: [{ name: "Cleanser" }], tags: [{ name: "acne" }],
  images: [{ src: "https://example.com/c.jpg", alt: "" }],
  attributes: [{ name: "Brand", options: ["Cetaphil"] }], meta_data: [],
};
check("Round 3 store-first match uses real 124ml + Rs 2200, real benefits/FAQ", () => {
  const m = matchStoreProduct("Cetaphil Gentle Clear Complexion Clearing Acne Cleanser", [cetaphilStore]);
  assert.equal(m.status, "matched");
  const pack = buildPack(m.product, { storeName: "BeautyBees", country: "Pakistan", currency: "PKR" });
  assert.match(pack.focusKeyword, /124ml pakistan/);
  assert.match(pack.longDescription, /Size: 124ml/);
  assert.match(pack.longDescription, /PKR 2200/);
  assert.match(pack.longDescription, /- .*helps clear/i);
  assert.ok(!/Only benefits stated/.test(pack.longDescription));
  assert.match(pack.howToUse, /Wet face/);
  assert.ok(pack.faq.some((f) => /124ml/.test(f.a)));
  assert.ok(pack.faq.some((f) => /2200/.test(f.a)));
  assert.deepEqual(validatePackAgainstFacts(pack, m.product, { country: "Pakistan" }), []);
});
check("Round 3 ambiguous variants ask, no-match honest", () => {
  const amb = matchStoreProduct("Vaseline Lip Therapy", [
    { name: "Vaseline Lip Therapy Original 10g", price: "699" },
    { name: "Vaseline Lip Therapy Rosy 10g", price: "749" },
  ]);
  assert.equal(amb.status, "ambiguous");
  assert.equal(matchStoreProduct("Nonexistent Widget Pro", [cetaphilStore]).status, "no_match");
});
check("Round 3 invented price/size caught by fact validation", () => {
  const p = normalizeProduct(cetaphilStore);
  const pack = buildPack(p, { country: "Pakistan", currency: "PKR" });
  const bad = { ...pack, seoMeta: "Buy now only PKR 999 for 200ml.", longDescription: pack.longDescription + "\nOnly PKR 999, 200ml." };
  const issues = validatePackAgainstFacts(bad, p, { country: "Pakistan" });
  assert.ok(issues.includes("price_not_in_store_facts"));
  assert.ok(issues.includes("size_not_in_store_facts"));
});


check("Round 4 live Cetaphil: keyword/brand/category/meta/benefits/FAQ polish", () => {
  const live = normalizeProduct({
    name: "Cetaphil Gentle Clear Complexion Clearing Acne Cleanser 124ml – Benzoyl Peroxide Face Wash for Acne-Prone Sensitive Skin",
    price: "2200", categories: [{ name: "New Arrivals" }, { name: "Cleansers" }],
    tags: [{ name: "acne face wash pakistan" }, { name: "cetaphil acne cleanser" }],
    description: "Struggling with breakouts but your skin is too sensitive for strong acne products? Cetaphil Gentle Clear Complexion Clearing Acne Cleanser is made exactly for you. Formulated with micronized benzoyl peroxide, this gentle cream-to-lather cleanser starts working immediately to clear acne, unclog pores and reduce excess oil. Unlike harsh acne washes that leave skin dry, Gentle Clear cleans deeply yet respects your skin barrier. Key Benefits: • Helps clear existing acne breakouts and blemishes • Benzoyl peroxide targets acne-causing bacteria • Removes excess oil, dirt and impurities. Apply a small amount and massage gently in circular motions, avoiding eye area. Rinse thoroughly and pat dry. Use once daily at first, then increase to twice daily if skin tolerates well.",
    images: [{ src: "https://example.com/c.jpg", alt: "" }], attributes: [], meta_data: [],
  });
  assert.equal(live.brand, "Cetaphil");
  assert.equal(live.categories[0], "Cleansers");
  const pack = buildPack(live, { storeName: "BeautyBees", country: "Pakistan", currency: "PKR" });
  assert.equal(pack.focusKeyword, "cetaphil clear acne cleanser 124ml pakistan");
  assert.equal(pack.category, "Cleansers");
  assert.ok(!pack.missingFacts.includes("brand"));
  assert.match(pack.longDescription, /Brand: Cetaphil/);
  assert.ok(pack.seoMeta.length <= 160 && !/\b(is|are|the|for|with)\.$/i.test(pack.seoMeta), pack.seoMeta);
  assert.ok(!/made exactly for you/i.test(pack.longDescription));
  assert.ok(!/^- Key Benefits:/m.test(pack.longDescription));
  assert.match(pack.longDescription, /- Helps clear existing acne/);
  assert.match(pack.longDescription, /- Benzoyl peroxide targets/);
  assert.ok((pack.longDescription.match(/^- /gm) || []).length <= 5);
  assert.match(pack.faq[0].q, /Cetaphil cleanser 124ml/);
  assert.ok(pack.faq[0].q.length < 60);
  assert.ok(!/safe fallback|failed validation/i.test(formatPack(pack)));
  assert.deepEqual(validatePackAgainstFacts(pack, live, { country: "Pakistan" }), []);
});
import { deriveCountryFromStore } from "../agents/seoSpecialist/audit.js";
check("Round 4 deriveCountryFromStore", () => {
  assert.equal(deriveCountryFromStore({ siteUrl: "https://beautybees.pk" }), "Pakistan");
  assert.equal(deriveCountryFromStore({ currency: "PKR" }), "Pakistan");
  assert.equal(deriveCountryFromStore({ siteUrl: "https://example.com", currency: "USD" }), null);
  assert.equal(deriveCountryFromStore({ country: "UAE", siteUrl: "https://beautybees.pk" }), "UAE");
});

console.log(`\nseoSpecialistRegression: ${passed}/${passed} passed`);
