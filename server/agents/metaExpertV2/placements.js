// Meta Ads Expert V2 — typed manual placements.
//
// A strategy's manual_placements used to be free-text strings that were
// shown to the user in the recommendation ("Placements: Instagram Reels")
// but NEVER sent to Meta — buildV2Targeting ignored them, so every ad set
// silently ran Advantage+ (automatic) placements regardless of what was
// approved. This module is the single typed contract that fixes that:
// every manual placement is one of MANUAL_PLACEMENT_VALUES, and
// buildPlacementTargeting() maps them onto Meta's real targeting fields
// (publisher_platforms + facebook_positions / instagram_positions).
// Unknown values and MANUAL-without-placements are rejected honestly
// (typed META_V2_* errors) instead of silently falling back to
// Advantage+ — what the user approved is what Meta gets, or execution
// refuses before any Meta call.
//
// Position values are Meta Marketing API targeting-spec values:
//   facebook_positions: feed, story, facebook_reels, marketplace, search,
//     video_feeds, instream_video, right_hand_column, profile_feed
//   instagram_positions: stream (the IG feed), story, reels, explore,
//     explore_home, profile_feed, ig_search, profile_reels
// FACEBOOK / INSTAGRAM alone mean "that whole platform, all positions"
// (publisher_platforms only, no position list for that platform).

export const MANUAL_PLACEMENT_VALUES = [
  "FACEBOOK",
  "FACEBOOK_FEED",
  "FACEBOOK_STORY",
  "FACEBOOK_REELS",
  "FACEBOOK_MARKETPLACE",
  "FACEBOOK_SEARCH",
  "FACEBOOK_VIDEO_FEEDS",
  "FACEBOOK_INSTREAM_VIDEO",
  "FACEBOOK_RIGHT_HAND_COLUMN",
  "FACEBOOK_PROFILE_FEED",
  "INSTAGRAM",
  "INSTAGRAM_STREAM",
  "INSTAGRAM_STORY",
  "INSTAGRAM_REELS",
  "INSTAGRAM_EXPLORE",
  "INSTAGRAM_EXPLORE_HOME",
  "INSTAGRAM_PROFILE_FEED",
  "INSTAGRAM_PROFILE_REELS",
  "INSTAGRAM_SEARCH",
];

const PLACEMENT_MAP = {
  FACEBOOK: { platform: "facebook", position: null },
  FACEBOOK_FEED: { platform: "facebook", position: "feed" },
  FACEBOOK_STORY: { platform: "facebook", position: "story" },
  FACEBOOK_REELS: { platform: "facebook", position: "facebook_reels" },
  FACEBOOK_MARKETPLACE: { platform: "facebook", position: "marketplace" },
  FACEBOOK_SEARCH: { platform: "facebook", position: "search" },
  FACEBOOK_VIDEO_FEEDS: { platform: "facebook", position: "video_feeds" },
  FACEBOOK_INSTREAM_VIDEO: { platform: "facebook", position: "instream_video" },
  FACEBOOK_RIGHT_HAND_COLUMN: { platform: "facebook", position: "right_hand_column" },
  FACEBOOK_PROFILE_FEED: { platform: "facebook", position: "profile_feed" },
  INSTAGRAM: { platform: "instagram", position: null },
  INSTAGRAM_STREAM: { platform: "instagram", position: "stream" },
  INSTAGRAM_STORY: { platform: "instagram", position: "story" },
  INSTAGRAM_REELS: { platform: "instagram", position: "reels" },
  INSTAGRAM_EXPLORE: { platform: "instagram", position: "explore" },
  INSTAGRAM_EXPLORE_HOME: { platform: "instagram", position: "explore_home" },
  INSTAGRAM_PROFILE_FEED: { platform: "instagram", position: "profile_feed" },
  INSTAGRAM_PROFILE_REELS: { platform: "instagram", position: "profile_reels" },
  INSTAGRAM_SEARCH: { platform: "instagram", position: "ig_search" },
};

// Harmless naming drift a model (or an older stored strategy) may carry —
// normalized deterministically to the canonical typed value. Anything not
// canonical and not listed here is UNKNOWN and rejected, never guessed.
const PLACEMENT_ALIASES = {
  INSTAGRAM_FEED: "INSTAGRAM_STREAM",
  IG_FEED: "INSTAGRAM_STREAM",
  IG_STREAM: "INSTAGRAM_STREAM",
  IG_STORY: "INSTAGRAM_STORY",
  IG_STORIES: "INSTAGRAM_STORY",
  INSTAGRAM_STORIES: "INSTAGRAM_STORY",
  IG_REELS: "INSTAGRAM_REELS",
  IG_EXPLORE: "INSTAGRAM_EXPLORE",
  FB_FEED: "FACEBOOK_FEED",
  FB_STORY: "FACEBOOK_STORY",
  FACEBOOK_STORIES: "FACEBOOK_STORY",
  FB_REELS: "FACEBOOK_REELS",
  FB_MARKETPLACE: "FACEBOOK_MARKETPLACE",
};

export function normalizeManualPlacement(value) {
  if (typeof value !== "string") return null;
  const key = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (Object.prototype.hasOwnProperty.call(PLACEMENT_MAP, key)) return key;
  return PLACEMENT_ALIASES[key] || null;
}

// Returns { values: [canonical, deduped], unknown: [raw values] }.
export function normalizeManualPlacements(list) {
  const values = [];
  const unknown = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const canonical = normalizeManualPlacement(raw);
    if (!canonical) unknown.push(raw);
    else if (!values.includes(canonical)) values.push(canonical);
  }
  return { values, unknown };
}

export function isInstagramOnlyPlacements(strategy) {
  if (strategy?.placements !== "MANUAL") return false;
  const { values, unknown } = normalizeManualPlacements(strategy.manual_placements);
  return unknown.length === 0 && values.length > 0
    && values.every((v) => PLACEMENT_MAP[v].platform === "instagram");
}

function placementError(message, code = "META_V2_INVALID_PLACEMENTS") {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Maps a strategy's placements onto Meta targeting fields. Returns {}
// for Advantage+ (Meta's automatic placements — the fields are simply
// omitted, exactly as before). Throws a typed error for MANUAL without
// placements, unknown placement values, an unknown placements mode, and
// Instagram-only placements with no resolved Instagram identity (Meta
// needs instagram_user_id on the creative to run IG-only; sending the
// targeting without it would either fail cryptically at Meta or fall
// back to a Page identity the user never approved).
export function buildPlacementTargeting(strategy, { instagramId = null } = {}) {
  const mode = strategy?.placements;
  if (mode === undefined || mode === null || mode === "ADVANTAGE_PLUS") return {};
  if (mode !== "MANUAL") {
    throw placementError(`Unknown placements mode "${mode}" — must be ADVANTAGE_PLUS or MANUAL. Revise the strategy with a valid placements value; nothing was sent to Meta.`);
  }
  const raw = strategy.manual_placements;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw placementError("placements is MANUAL but manual_placements is empty — name at least one placement (e.g. INSTAGRAM_REELS, FACEBOOK_FEED), or switch placements to ADVANTAGE_PLUS. Refusing to silently run Advantage+ placements instead of what was approved.");
  }
  const { values, unknown } = normalizeManualPlacements(raw);
  if (unknown.length) {
    throw placementError(`Unknown manual placement(s): ${unknown.map((u) => JSON.stringify(u)).join(", ")}. Valid placements are: ${MANUAL_PLACEMENT_VALUES.join(", ")}. Revise the strategy with valid placements; nothing was sent to Meta.`);
  }

  const platforms = [];
  const facebookPositions = [];
  const instagramPositions = [];
  let facebookAll = false;
  let instagramAll = false;
  for (const value of values) {
    const { platform, position } = PLACEMENT_MAP[value];
    if (!platforms.includes(platform)) platforms.push(platform);
    if (platform === "facebook") {
      if (position === null) facebookAll = true;
      else if (!facebookPositions.includes(position)) facebookPositions.push(position);
    } else {
      if (position === null) instagramAll = true;
      else if (!instagramPositions.includes(position)) instagramPositions.push(position);
    }
  }

  const instagramOnly = platforms.length === 1 && platforms[0] === "instagram";
  if (instagramOnly && !instagramId) {
    throw placementError(
      "These placements are Instagram-only, but no Instagram Business Account identity could be resolved for the connected Facebook Page — Meta needs that identity (instagram_user_id) to run Instagram-only ads. Link the Instagram account to the Page (or reconnect Meta and approve the Instagram permission), or revise the placements to include Facebook. Nothing was sent to Meta.",
      "META_V2_INSTAGRAM_IDENTITY_REQUIRED"
    );
  }

  const targeting = { publisher_platforms: platforms };
  // A platform-wide entry (FACEBOOK / INSTAGRAM) means all positions on
  // that platform — Meta expresses that by omitting the position list,
  // so specific positions for the same platform are subsumed, not sent.
  if (!facebookAll && facebookPositions.length) targeting.facebook_positions = facebookPositions;
  if (!instagramAll && instagramPositions.length) targeting.instagram_positions = instagramPositions;
  return targeting;
}
