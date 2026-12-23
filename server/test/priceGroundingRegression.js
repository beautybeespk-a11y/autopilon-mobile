// Price grounding — regression checks (completion 2, Dec 23 2026).
//
// Live bug: agent listed 5 real Instagram posts, every price invented
// "PKR 2500". Covers: sourced priceInfo (website > caption > not
// listed), caption parsing conservatism, unsourced claim detection,
// strategy policy, orchestrator final-reply gate + deterministic
// rewrite, and creative listing/confirmation/carousel price display.
//
//   node test/priceGroundingRegression.js
import assert from "node:assert/strict";

process.env.DB_PATH = process.env.DB_PATH || "/tmp/price-grounding-regression.sqlite";
process.env.BYOK_ENCRYPTION_KEY = process.env.BYOK_ENCRYPTION_KEY || "test-byok-encryption-key-for-price-test";

const {
  sourcedPriceInfo, notListedPriceInfo, captionPriceInfo, contentPriceInfo,
  productPriceInfo, findUnsourcedPriceClaims, snapshotSourcedPriceAmounts,
  findListingPriceViolations, formatSourcedPostListing,
  fixSocialMarkdownImageLinks, hasSocialMarkdownImageLink,
} = await import("../agents/metaExpertV2/priceGrounding.js");
const { findHighConfidencePriceMatch } = await import("../agents/metaExpertV2/productMatching.js");
const { matchLinkedProduct } = await import("../agents/metaExpertV2/businessSnapshot.js");
const { checkUnverifiedPriceClaimPolicy } = await import("../agents/metaExpertV2/policy.js");
const { formatCreativeCandidatesQuestion, formatCreativeConfirmationQuestion, formatCarouselCreativeLines } =
  await import("../agents/metaExpertV2/creativeResolution.js");
const { checkRecommendationPriceMismatchGate } = await import("../orchestrator/index.js");

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.stack || err.message });
    console.log(`FAIL  ${name} — ${err.message}`);
  }
}

await check("[priceInfo] website price labelled; empty/zero/null is not listed, never a default", () => {
  assert.equal(sourcedPriceInfo("1299.00", "website").display, "PKR 1,299 (website price)");
  for (const raw of ["", "0", 0, null, undefined, "abc"]) {
    assert.equal(sourcedPriceInfo(raw, "website").status, "not_listed", String(raw));
    assert.equal(sourcedPriceInfo(raw, "website").display, "price not listed");
  }
});

await check("[caption] currency-marked price extracted + labelled possibly outdated", () => {
  const info = captionPriceInfo("Plump, Dewy Skin 💦 Price: Rs 2,499 only!");
  assert.equal(info.amount, 2499);
  assert.match(info.display, /caption price — may be outdated/);
  assert.equal(captionPriceInfo("1299 PKR each").amount, 1299);
});

await check("[caption] discounts/thresholds/old prices/bare numbers are not the price", () => {
  assert.equal(captionPriceInfo("70% off everything!").status, "not_listed");
  assert.equal(captionPriceInfo("Save Rs 500 today").status, "not_listed");
  assert.equal(captionPriceInfo("Free shipping over Rs 7,500").status, "not_listed");
  assert.equal(captionPriceInfo("was Rs 1,700").status, "not_listed");
  assert.equal(captionPriceInfo("50ml tube, 2 shades").status, "not_listed");
});

await check("[caption] two different amounts = ambiguous, never pick the stale half", () => {
  assert.equal(captionPriceInfo("Rs 1,700 reduced to Rs 1,299").status, "not_listed");
  assert.equal(captionPriceInfo("Rs 1,299 — yes, Rs 1,299").amount, 1299);
});

await check("[content] website linked price wins over caption; neither = price not listed", () => {
  assert.equal(contentPriceInfo({ caption: "Price 1250 each", linkedProduct: { price: "1299" } }).display,
    "PKR 1,299 (website price)");
  assert.equal(contentPriceInfo({ caption: "Price 1250 each", linkedProduct: null }).source, "caption");
  assert.equal(contentPriceInfo({ caption: "Dewy skin in one step", linkedProduct: null }).display, "price not listed");
  assert.equal(contentPriceInfo({ caption: null, linkedProduct: { price: "" } }).display, "price not listed");
});

await check("[claims] invented uniform PKR 2500 flagged; sourced/budget/CPA not flagged", () => {
  const listing = "1. Anua Cream\n- Price: PKR 2500\n2. Celimax Cream\n- Price: PKR 2500";
  const claims = findUnsourcedPriceClaims(listing, { allowedAmounts: new Set([2499]) });
  assert.equal(claims.length, 2);
  assert.equal(findUnsourcedPriceClaims("Price: PKR 2,499 (website price)", { allowedAmounts: new Set([2499]) }).length, 0);
  assert.equal(findUnsourcedPriceClaims("Budget PKR 550/day, cost per order PKR 147, spend PKR 3,573", { allowedAmounts: new Set() }).length, 0);
});

await check("[claims] stale 70% off flagged unless snapshot sources it", () => {
  assert.equal(findUnsourcedPriceClaims("Now 70% off!", {}).length, 1);
  assert.equal(findUnsourcedPriceClaims("Now 70% off!", { allowedDiscountPercents: new Set([70]) }).length, 0);
});

const igSnapshot = {
  business: { sampleProducts: [{ id: "1", name: "Anua PDRN Cream", price: 2499, priceInfo: sourcedPriceInfo(2499, "website") }] },
  recentContent: {
    facebookPosts: { items: [] },
    instagramPosts: { items: [
      { id: "ig1", caption: "Plump, Dewy, Hydrated Skin", captionExcerpt: "Plump, Dewy", permalink: "https://instagram.com/p/a/", priceInfo: notListedPriceInfo(), linkedProduct: null },
      { id: "ig2", caption: "Firm and Calm. Price Rs 1,850", captionExcerpt: "Firm and Calm", permalink: "https://instagram.com/p/b/", priceInfo: captionPriceInfo("Price Rs 1,850"), linkedProduct: null },
    ] },
  },
};

await check("[snapshot] sourced amounts = website + caption only", () => {
  assert.deepEqual([...snapshotSourcedPriceAmounts(igSnapshot)].sort((a, b) => a - b), [1850, 2499]);
});

await check("[policy] strategy prose with invented price/discount rejected; sourced passes", () => {
  const bad = { reasoning_summary: "Great value at PKR 2500, now 70% off.", creative_strategy: { description: "x" }, budget_daily: 550 };
  assert.equal(checkUnverifiedPriceClaimPolicy(bad, igSnapshot, "create a campaign").length, 1);
  const good = { reasoning_summary: "Anua at PKR 2,499 (website price); budget PKR 550/day.", creative_strategy: { description: "x" }, budget_daily: 550 };
  assert.equal(checkUnverifiedPriceClaimPolicy(good, igSnapshot, "create a campaign").length, 0);
  const userStated = { reasoning_summary: "Priced at PKR 3,000 as you said.", creative_strategy: { description: "x" } };
  assert.equal(checkUnverifiedPriceClaimPolicy(userStated, igSnapshot, "price is PKR 3000").length, 0);
});

await check("[gate] live bug shape: uniform invented prices on IG listing flagged", () => {
  const message = "1. **Anua PDRN Cream**\n- **Price:** PKR 2500\n2. **Celimax Cream**\n- **Price:** PKR 2500";
  const gate = checkRecommendationPriceMismatchGate({
    decision: { type: "final", message }, hasV2Tools: true, latestSnapshotResult: igSnapshot,
  });
  assert.ok(gate && /(Never invent|does NOT match)/.test(gate), gate || "gate did not fire");
});

await check("[gate] sourced listing with price-not-listed passes; empty snapshot fails open", () => {
  const message = "1. Anua — price not listed\n2. Celimax — PKR 1,850 (caption price — may be outdated, confirm before use)";
  assert.equal(checkRecommendationPriceMismatchGate({
    decision: { type: "final", message }, hasV2Tools: true, latestSnapshotResult: igSnapshot,
  }), null);
  assert.equal(checkRecommendationPriceMismatchGate({
    decision: { type: "final", message: "Price: PKR 2500" }, hasV2Tools: true, latestSnapshotResult: {},
  }), null);
});

await check("[listing] candidate question shows sourced display or price not listed + permalink", () => {
  const q = formatCreativeCandidatesQuestion("EXISTING_INSTAGRAM_POST", igSnapshot.recentContent.instagramPosts.items.map((i) => ({
    ...i, publishedDate: "2026-12-20", engagement: { status: "unavailable" },
  })));
  assert.match(q, /price not listed/);
  assert.match(q, /PKR 1,850 \(caption price/);
  assert.match(q, /instagram\.com\/p\/a\//);
  assert.doesNotMatch(q, /2500/);
});

await check("[listing] product candidates + confirmation carry price state", () => {
  const q = formatCreativeCandidatesQuestion("PRODUCT_IMAGE", [
    { id: "1", name: "Anua PDRN Cream", price: 2499, priceInfo: sourcedPriceInfo(2499, "website") },
    { id: "2", name: "Mystery Balm", price: null },
  ]);
  assert.match(q, /PKR 2,499 \(website price\)/);
  assert.match(q, /Mystery Balm" \(id 2, price not listed\)/);
  const confirm = formatCreativeConfirmationQuestion("EXISTING_INSTAGRAM_POST",
    { ...igSnapshot.recentContent.instagramPosts.items[0], publishedDate: "2026-12-20" }, 2);
  assert.match(confirm, /price not listed/);
  assert.match(confirm, /instagram\.com\/p\/a\//);
});

await check("[carousel] card lines show sourced display / price not listed, never bare invented", () => {
  const lines = formatCarouselCreativeLines({ layout: "CAROUSEL", defaultProposed: false, cards: [
    { productName: "Anua", price: 2499, priceInfo: sourcedPriceInfo(2499, "website") },
    { productName: "Mystery", price: null, priceInfo: notListedPriceInfo() },
  ] });
  assert.match(lines[1], /PKR 2,499 \(website price\)/);
  assert.match(lines[2], /price not listed/);
});

await check("[product] productPriceInfo re-derives honestly for legacy candidates", () => {
  assert.equal(productPriceInfo({ price: "899" }).display, "PKR 899 (website price)");
  assert.equal(productPriceInfo({ price: "" }).display, "price not listed");
  assert.equal(productPriceInfo(null).display, "price not listed");
});


// --- Round 2 (Dec 23 2026 live retest): wrong prices, no labels ---
const liveSnapshot = {
  business: { sampleProducts: [
    { id: "a", name: "Patrick Ta Mini Blush Duo", price: 2500 },
    { id: "b", name: "Huda Beauty Liquid Matte Mousse", price: 999 },
    { id: "c", name: "Some Serum", price: 2000 },
    { id: "d", name: "Some Cream", price: 2400 },
  ] },
  recentContent: { facebookPosts: { items: [] }, instagramPosts: { items: [
    { id: "1", caption: "Anua PDRN Hyaluronic Acid 100 Cream lightweight non-greasy", captionExcerpt: "Anua PDRN Cream", permalink: "https://www.instagram.com/p/Dg0ej9DkcNA/", priceInfo: notListedPriceInfo(), linkedProduct: null },
    { id: "2", caption: "Celimax Vita-A Retinal Dual Cream firming", captionExcerpt: "Celimax Retinal Dual Cream", permalink: "https://www.instagram.com/p/Dg0eLSAkZA-/", priceInfo: notListedPriceInfo(), linkedProduct: null },
    { id: "4", caption: "Rhode Glazing Milk lightweight layer soft glowy finish", captionExcerpt: "Rhode Glazing Milk", permalink: "https://www.instagram.com/p/Dg0dc_xkZda/", priceInfo: notListedPriceInfo(), linkedProduct: null },
    { id: "5", caption: "Huda Beauty Blush Filter Palette soft blendable color", captionExcerpt: "Huda Beauty Blush Filter Palette", permalink: "https://www.instagram.com/reel/Dg0dGE2RDer/", priceInfo: notListedPriceInfo(), linkedProduct: null },
  ] } },
};
const liveListing = [
  "1. **Anua PDRN Hyaluronic Acid 100 Cream**",
  "![Image](https://www.instagram.com/p/Dg0ej9DkcNA/)",
  "*Price:* PKR 2,500",
  "2. **Celimax Retinal Dual Cream**",
  "![Image](https://www.instagram.com/p/Dg0eLSAkZA-/)",
  "*Price:* PKR 2,400",
  "4. **Rhode Glazing Milk**",
  "![Image](https://www.instagram.com/p/Dg0dc_xkZda/)",
  "*Price:* PKR 999",
  "5. **Huda Beauty Blush Filter Palette**",
  "![Image](https://www.instagram.com/reel/Dg0dGE2RDer/)",
  "*Price:* PKR 999",
].join("\n");

await check("[round2] live retest: prices existing elsewhere in catalogue are still wrong per-item", () => {
  const v = findListingPriceViolations(liveListing, liveSnapshot);
  assert.equal(v.length, 4, JSON.stringify(v));
  assert.ok(v.every((x) => x.reason === "wrong_for_item"));
  const gate = checkRecommendationPriceMismatchGate({ decision: { type: "final", message: liveListing }, hasV2Tools: true, latestSnapshotResult: liveSnapshot });
  assert.ok(gate && /not verified for the specific/.test(gate), gate || "gate did not fire");
});

await check("[round2] label-stripping flagged even when amount is right for the item", () => {
  const snap = { business: { sampleProducts: [] }, recentContent: { facebookPosts: { items: [] }, instagramPosts: { items: [
    { id: "1", caption: "Anua PDRN Cream", captionExcerpt: "Anua PDRN Cream", permalink: "https://www.instagram.com/p/x/", priceInfo: sourcedPriceInfo(2499, "website"), linkedProduct: { name: "Anua PDRN Cream" } },
    { id: "2", caption: "Celimax Cream", captionExcerpt: "Celimax Cream", permalink: "https://www.instagram.com/p/y/", priceInfo: sourcedPriceInfo(1850, "caption"), linkedProduct: null },
  ] } } };
  const stripped = "1. **Anua PDRN Cream**\n*Price:* PKR 2,499\n2. **Celimax Cream**\n*Price:* PKR 1,850";
  const v = findListingPriceViolations(stripped, snap);
  assert.equal(v.length, 2); assert.ok(v.every((x) => x.reason === "label_missing"));
  const labelled = "1. **Anua PDRN Cream**\n*Price:* PKR 2,499 (website price)\n2. **Celimax Cream**\n*Price:* PKR 1,850 (caption price — may be outdated, confirm before use)";
  assert.equal(findListingPriceViolations(labelled, snap).length, 0);
  assert.equal(checkRecommendationPriceMismatchGate({ decision: { type: "final", message: labelled }, hasV2Tools: true, latestSnapshotResult: snap }), null);
});

await check("[round2] exact/high-confidence price match only; loose or ambiguous = no price", () => {
  const catalogue = [
    { name: "Rhode Glazing Milk Essence", price: 4500 },
    { name: "Rhode Lip Treatment", price: 999 },
    { name: "Huda Beauty Blush Filter Palette", price: 5200 },
    { name: "Huda Beauty Blush Filter Liquid", price: 999 },
  ];
  assert.equal(findHighConfidencePriceMatch("Rhode Glazing Milk Essence is here", catalogue)?.price, 4500);
  assert.equal(findHighConfidencePriceMatch("Rhode glazing glow", catalogue), null);
  assert.equal(matchLinkedProduct("Rhode glazing glow soft finish", catalogue)?.price ?? null, null);
  const ambiguous = [
    { name: "Huda Beauty Blush Filter Palette Pink", price: 5200 },
    { name: "Huda Beauty Blush Filter Palette Peach", price: 999 },
  ];
  assert.equal(findHighConfidencePriceMatch("Huda Beauty Blush Filter Palette", ambiguous), null);
});

await check("[round2] server-templated listing: sourced display verbatim, View post links, no image markdown", () => {
  const listing = formatSourcedPostListing(liveSnapshot);
  assert.match(listing, /Price: price not listed/);
  assert.match(listing, /\[View post\]\(https:\/\/www\.instagram\.com\/p\/Dg0ej9DkcNA\/\)/);
  assert.doesNotMatch(listing, /!\[Image\]/);
  assert.doesNotMatch(listing, /PKR 999|PKR 2,500/);
  assert.equal(fixSocialMarkdownImageLinks("![Image](https://www.instagram.com/p/x/)"), "[View post](https://www.instagram.com/p/x/)");
  assert.ok(hasSocialMarkdownImageLink(liveListing));
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} price grounding checks passed`);
if (failed.length) process.exit(1);
