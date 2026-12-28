// SEO Specialist Round 1 regression — audit-only, never invents facts.
import assert from "node:assert/strict";
import {
  normalizeProduct, auditProduct, buildPack, auditProducts, auditCategory, slugify,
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

console.log(`\nseoSpecialistRegression: ${passed}/${passed} passed`);
