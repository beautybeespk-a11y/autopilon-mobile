// Meta Ads Expert V2 — price grounding (completion 2, Dec 23 2026).
//
// Live failure: asked to list Instagram posts usable as ad creative, the
// agent listed 5 real posts and stated "Price: PKR 2500" for every one.
// No such price existed in the snapshot for those posts — the model
// filled the blank with a plausible uniform number. A price is a fact
// with exactly three legitimate sources in this system:
//
//   1. website/catalogue product data (WooCommerce/Shopify sampleProducts,
//      or a post's linkedProduct matched from that same data) — current,
//      authoritative, labelled "website price";
//   2. the post's own caption text — real, but possibly stale, so it is
//      labelled "caption price — may be outdated, confirm before use";
//   3. the user's own words this turn.
//
// Anything else is not a price, it is an invention. When none of the
// three exists the only honest display is "price not listed" plus a
// question to the user. There is NO default/placeholder price anywhere
// in this module, by construction: every function returns either a
// sourced amount or an explicit not_listed state.
//
// This module is pure (no I/O) so snapshot shaping, candidate listing,
// strategy policy, and the orchestrator's final-reply gate all share ONE
// definition of "sourced price" instead of drifting copies.

import { distinctiveTokens } from "./productMatching.js";

const CURRENCY_PRICE_RE = /(?:(?:Rs\.?|PKR|₨)\s*([\d,]+(?:\.\d{1,2})?)|([\d,]+(?:\.\d{1,2})?)\s*(?:Rs\.?|PKR|₨))/gi;
const DISCOUNT_RE = /\b(\d{1,3}(?:\.\d+)?)\s*%\s*(?:off|discount)\b/gi;

export function parsePriceAmount(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && !raw.trim()) return null;
  const n = Number(String(raw).replace(/,/g, "").trim());
  // 0 / negative / NaN is "no price set" in WooCommerce (empty string)
  // and Shopify alike — never a real selling price to quote.
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function formatAmount(amount) {
  return Number.isInteger(amount)
    ? amount.toLocaleString("en-US")
    : amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const SOURCE_LABELS = {
  website: "website price",
  catalogue: "catalogue price",
  caption: "caption price — may be outdated, confirm before use",
  user: "price you stated",
};

// sourcedPriceInfo(amount, source) -> the canonical priceInfo shape used
// everywhere a price can reach the user:
//   { status:"sourced", amount, source, display:"PKR 1,299 (website price)" }
//   { status:"not_listed", amount:null, source:null, display:"price not listed" }
export function sourcedPriceInfo(rawAmount, source) {
  const amount = parsePriceAmount(rawAmount);
  if (amount === null || !SOURCE_LABELS[source]) return notListedPriceInfo();
  return {
    status: "sourced",
    amount,
    source,
    display: `PKR ${formatAmount(amount)} (${SOURCE_LABELS[source]})`,
  };
}

export function notListedPriceInfo() {
  return { status: "not_listed", amount: null, source: null, display: "price not listed" };
}

// Extract a price the caption itself states. Conservative on purpose:
// only currency-marked amounts count ("Rs 1,299", "Price: 1299 PKR");
// a bare number in a caption is a size/count/date far more often than a
// price. Discount/threshold/budget phrasings ("Rs 500 off", "free
// shipping over Rs 7,500", "was Rs 1,700") are NOT the current price and
// are skipped. Two DIFFERENT surviving amounts = ambiguous (old vs new
// price in one caption) — return null rather than pick one and risk
// quoting the stale half.
export function captionPriceInfo(caption) {
  if (typeof caption !== "string" || !caption.trim()) return notListedPriceInfo();
  const amounts = new Set();
  // "Price 1250 Each" (a real caption shape) carries no currency marker
  // but an explicit Price label — that label is the source signal.
  for (const match of caption.matchAll(/\bprice\s*[:\-]?\s*(?:Rs\.?|PKR|₨)?\s*([\d,]+(?:\.\d{1,2})?)/gi)) {
    const amount = parsePriceAmount(match[1]);
    if (amount !== null) amounts.add(amount);
  }
  for (const match of caption.matchAll(CURRENCY_PRICE_RE)) {
    const numericText = match[1] ?? match[2];
    const amount = parsePriceAmount(numericText);
    if (amount === null) continue;
    const after = caption.slice(match.index + match[0].length, match.index + match[0].length + 12);
    if (/^\s*(off\b|\/(day|month|week)|per\s+(day|month|week)\b)/i.test(after)) continue;
    const before = caption.slice(Math.max(0, match.index - 25), match.index);
    if (/\b(was|save|saved|saving|discount|over|above|under|below|budget)\b/i.test(before)) continue;
    amounts.add(amount);
  }
  if (amounts.size !== 1) return notListedPriceInfo();
  return sourcedPriceInfo([...amounts][0], "caption");
}

// The priceInfo for one post/Reel: the linked website product's current
// price wins over the caption's possibly-stale one; caption second;
// otherwise explicitly not listed. Never a guess, never a default.
export function contentPriceInfo({ caption, linkedProduct } = {}) {
  const website = sourcedPriceInfo(linkedProduct?.price, "website");
  if (website.status === "sourced") return website;
  return captionPriceInfo(caption);
}

export function productPriceInfo(product) {
  if (product?.priceInfo?.status === "sourced") return product.priceInfo;
  return sourcedPriceInfo(product?.price, "website");
}

// Every price amount the snapshot actually sources, from any legitimate
// place: sample products, posts' linked products, posts' captions.
// The final-reply gate and strategy policy verify stated prices against
// this set (plus user-stated amounts and the strategy's own budget).
export function snapshotSourcedPriceAmounts(snapshot) {
  const amounts = new Set();
  const add = (raw) => {
    const amount = parsePriceAmount(raw);
    if (amount !== null) amounts.add(amount);
  };
  for (const p of snapshot?.business?.sampleProducts || []) {
    add(p?.priceInfo?.amount ?? p?.price);
  }
  const items = [
    ...(snapshot?.recentContent?.facebookPosts?.items || []),
    ...(snapshot?.recentContent?.instagramPosts?.items || []),
  ];
  for (const item of items) {
    add(item?.priceInfo?.amount);
    add(item?.linkedProduct?.priceInfo?.amount ?? item?.linkedProduct?.price);
    const caption = captionPriceInfo(item?.caption || item?.captionExcerpt);
    if (caption.status === "sourced") add(caption.amount);
  }
  return amounts;
}

// Discount percentages the snapshot actually sources (caption text).
export function snapshotSourcedDiscountPercents(snapshot) {
  const percents = new Set();
  const items = [
    ...(snapshot?.recentContent?.facebookPosts?.items || []),
    ...(snapshot?.recentContent?.instagramPosts?.items || []),
  ];
  for (const item of items) {
    for (const match of String(item?.caption || "").matchAll(DISCOUNT_RE)) {
      percents.add(Number(match[1]));
    }
  }
  for (const p of snapshot?.business?.sampleProducts || []) {
    for (const match of String(p?.shortDescription || "").matchAll(DISCOUNT_RE)) {
      percents.add(Number(match[1]));
    }
  }
  return percents;
}

// Currency amounts the USER stated in their own message — quoting those
// back is sourced, never invention.
export function userStatedPriceAmounts(userMessage) {
  const amounts = new Set();
  if (typeof userMessage !== "string") return amounts;
  for (const match of userMessage.matchAll(CURRENCY_PRICE_RE)) {
    const amount = parsePriceAmount(match[1] ?? match[2]);
    if (amount !== null) amounts.add(amount);
  }
  return amounts;
}

// Scan free text for price/discount CLAIMS that no allowed source backs.
// Deliberately narrow — this verifies claims, it does not police every
// number: budgets ("PKR 550/day", "budget of PKR 550"), spend/CPA/revenue
// figures, thresholds, and struck-through old prices are performance or
// planning numbers, not product-price claims, and are skipped. What IS
// flagged: a currency amount presented as a price (explicit "Price:"
// label, or any currency amount with no planning/performance context)
// whose amount is in no allowed set, and a "% off" claim whose percent
// is in no allowed set. Returns [{kind:"price"|"discount", amount,
// statedText, index}] so callers can nudge or rewrite deterministically.
const NON_PRICE_CONTEXT_BEFORE = /\b(budget|spend|spent|spending|cpa|cost per (order|purchase|click)|revenue|sales of|target|threshold|over|above|under|below|was|save|saved|saving|discount of|shipping|delivery charge|balance|profit)\b[^.]{0,30}$/i;

export function findUnsourcedPriceClaims(text, { allowedAmounts = new Set(), allowedDiscountPercents = new Set() } = {}) {
  if (typeof text !== "string" || !text) return [];
  const claims = [];
  for (const match of text.matchAll(CURRENCY_PRICE_RE)) {
    const amount = parsePriceAmount(match[1] ?? match[2]);
    if (amount === null || allowedAmounts.has(amount)) continue;
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 16);
    if (/^\s*(off\b|\/(day|month|week)|per\s+(day|month|week|order)\b|a\s+(day|month|week)\b)/i.test(after)) continue;
    const before = text.slice(Math.max(0, match.index - 60), match.index);
    const explicitPriceLabel = /\bprice\s*[:\-]?\s*$/i.test(before);
    if (!explicitPriceLabel && NON_PRICE_CONTEXT_BEFORE.test(before)) continue;
    claims.push({ kind: "price", amount, statedText: match[0], index: match.index });
  }
  for (const match of text.matchAll(DISCOUNT_RE)) {
    const percent = Number(match[1]);
    if (allowedDiscountPercents.has(percent)) continue;
    claims.push({ kind: "discount", amount: percent, statedText: match[0], index: match.index });
  }
  return claims.sort((a, b) => a.index - b.index);
}

// --- Round 2 (Dec 23 2026 live retest): per-item listing enforcement ---
// PR #28 verified a stated price against the GLOBAL set of sourced
// amounts. That fails open in a real store: 999/2,000/2,400/2,500 all
// exist somewhere in a 50-product sample, so wrong prices attached to
// the wrong posts passed, and the model stripped the source labels the
// display strings carried. A price in a LISTING must now be right for
// THAT item and carry its source label in the same block, or it is
// rewritten to "price not listed". The deterministic fallback listing
// below is server-templated so prices/labels/links cannot be altered.

const SOURCE_LABEL_RE = /\((?:website price|catalogue price|caption price[^)]*|price you stated)\)/i;

// Raw markdown image syntax for a social permalink renders as literal
// text in chat ("![Image](https://instagram.com/p/...)"). A post link
// is a link, never an image embed.
export function fixSocialMarkdownImageLinks(text) {
  if (typeof text !== "string") return text;
  return text.replace(/!\[([^\]]*)\]\((https?:\/\/(?:www\.)?(?:instagram\.com|facebook\.com)\/[^)\s]+)\)/gi,
    (_m, _alt, url) => `[View post](${url})`);
}
export function hasSocialMarkdownImageLink(text) {
  return typeof text === "string" && fixSocialMarkdownImageLinks(text) !== text;
}

function snapshotListingItems(snapshot) {
  const items = [];
  for (const [platform, list] of [["instagram", snapshot?.recentContent?.instagramPosts?.items], ["facebook", snapshot?.recentContent?.facebookPosts?.items]]) {
    for (const item of list || []) {
      items.push({
        kind: "post", platform, id: item?.id ?? null, permalink: item?.permalink || null,
        title: item?.linkedProduct?.name || null,
        identityText: [item?.linkedProduct?.name, item?.caption, item?.captionExcerpt].filter(Boolean).join(" "),
        captionExcerpt: item?.captionExcerpt || (item?.caption ? String(item.caption).slice(0, 140) : null),
        priceInfo: item?.priceInfo?.status ? item.priceInfo : contentPriceInfo({ caption: item?.caption, linkedProduct: null }),
      });
    }
  }
  for (const p of snapshot?.business?.sampleProducts || []) {
    items.push({
      kind: "product", platform: null, id: p?.id ?? null, permalink: p?.permalink || null,
      title: p?.name || null, identityText: p?.name || "", captionExcerpt: null,
      priceInfo: productPriceInfo(p),
    });
  }
  return items;
}

// Which snapshot item does a listing block describe? Permalink in the
// block is exact. Otherwise token overlap against identity text, with
// a clear winner required — an ambiguous block matches nothing and its
// price is therefore unverifiable (= violation, never a guess).
function matchBlockToItem(blockText, items) {
  const byLink = items.find((i) => i.permalink && blockText.includes(i.permalink));
  if (byLink) return byLink;
  const blockTokens = new Set(distinctiveTokens(blockText));
  const scored = items.map((item) => {
    const wanted = distinctiveTokens(item.identityText);
    const matched = wanted.filter((t) => blockTokens.has(t)).length;
    return { item, matched, wanted: wanted.length };
  }).filter((s) => s.matched >= 2).sort((a, b) => b.matched - a.matched);
  if (!scored.length) return null;
  if (scored[1] && scored[1].matched >= scored[0].matched) return null; // ambiguous
  return scored[0].item;
}

// Every explicit price claim in a listing context that is wrong for its
// item or missing its source label. Listing context = 2+ explicit
// "Price:" claims, or 2+ numbered blocks containing prices. Returns
// [{amount, statedText, index, reason, itemTitle}] for nudge/rewrite.
export function findListingPriceViolations(message, snapshot) {
  if (typeof message !== "string" || !message) return [];
  const items = snapshotListingItems(snapshot);
  if (!items.length) return [];
  // Segment into numbered blocks when present; else whole message is
  // split at each explicit Price: claim (block = text since last claim).
  const blockStarts = [...message.matchAll(/^\s*\d+[.)]\s/gm)].map((m) => m.index);
  const priceClaims = [...message.matchAll(CURRENCY_PRICE_RE)]
    .map((m) => ({ amount: parsePriceAmount(m[1] ?? m[2]), statedText: m[0], index: m.index }))
    .filter((c) => c.amount !== null)
    .filter((c) => {
      const after = message.slice(c.index + c.statedText.length, c.index + c.statedText.length + 16);
      if (/^\s*(off\b|\/(day|month|week)|per\s+(day|month|week|order)\b)/i.test(after)) return false;
      const before = message.slice(Math.max(0, c.index - 60), c.index);
      return /\bprice\s*[:\-]?\s*(\*\*)?\s*$/i.test(before) || blockStarts.length >= 2;
    });
  const isListing = priceClaims.length >= 2 || (blockStarts.length >= 2 && priceClaims.length >= 1);
  if (!isListing) return [];
  const violations = [];
  for (const claim of priceClaims) {
    let blockStart = 0;
    for (const start of blockStarts) if (start <= claim.index) blockStart = start;
    if (blockStarts.length < 2) {
      const prev = priceClaims.filter((c) => c.index < claim.index).pop();
      blockStart = prev ? prev.index + prev.statedText.length : 0;
    }
    const nextStart = blockStarts.find((s) => s > claim.index);
    const blockEnd = nextStart ?? message.length;
    const block = message.slice(blockStart, blockEnd);
    const item = matchBlockToItem(block, items);
    const labelled = SOURCE_LABEL_RE.test(block.slice(Math.max(0, claim.index - blockStart - 10), claim.index - blockStart + claim.statedText.length + 80));
    if (!item) {
      violations.push({ ...claim, reason: "unmatched_item", itemTitle: null });
    } else if (item.priceInfo.status !== "sourced" || item.priceInfo.amount !== claim.amount) {
      violations.push({ ...claim, reason: "wrong_for_item", itemTitle: item.title, expectedDisplay: item.priceInfo.display });
    } else if (!labelled) {
      violations.push({ ...claim, reason: "label_missing", itemTitle: item.title, expectedDisplay: item.priceInfo.display });
    }
  }
  return violations;
}

// Server-templated post listing: title, caption excerpt, sourced price
// display verbatim, plain View-post link. The model cannot alter
// prices, labels, or link format because it does not write this text.
export function formatSourcedPostListing(snapshot, { limit = 5 } = {}) {
  const posts = snapshotListingItems(snapshot).filter((i) => i.kind === "post").slice(0, limit);
  if (!posts.length) return null;
  const lines = ["Here are your recent posts that can be used as ad creative:"];
  posts.forEach((post, idx) => {
    lines.push("");
    lines.push(`${idx + 1}. **${post.title || post.captionExcerpt || "Post"}**`);
    if (post.title && post.captionExcerpt) lines.push(`   ${post.captionExcerpt}`);
    lines.push(`   Price: ${post.priceInfo.display}`);
    if (post.permalink) lines.push(`   [View post](${post.permalink})`);
  });
  lines.push("");
  lines.push("Tell me which post you'd like to use, and the daily budget — I'll confirm the exact creative before creating anything, paused for your approval.");
  return lines.join("\n");
}
