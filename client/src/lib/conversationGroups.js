// Pure helpers for the chat-history sidebar: date grouping, title cleanup
// and search filtering. Kept dependency-free so they can be unit-tested
// with plain Node (server/test/chatHistoryRegression.js imports this file).
//
// Grouping uses Asia/Karachi calendar days — the owner's timezone — so a
// chat from 1am Karachi time is "Today" for him even though it is still
// yesterday in UTC.

const DAY_MS = 24 * 60 * 60 * 1000;

const karachiParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Karachi",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Whole days since the epoch for the Karachi calendar date of `date`.
// Comparing these integers gives exact calendar-day differences with no
// DST or offset arithmetic.
export function karachiDayNumber(date) {
  const parts = {};
  for (const p of karachiParts.formatToParts(date)) parts[p.type] = p.value;
  return Math.round(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / DAY_MS);
}

export const HISTORY_SECTIONS = ["Today", "Yesterday", "Last 7 days", "Older"];

export function sectionForDate(value, now = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "Older";
  const diff = karachiDayNumber(now) - karachiDayNumber(date);
  if (diff <= 0) return "Today";
  if (diff === 1) return "Yesterday";
  if (diff <= 7) return "Last 7 days";
  return "Older";
}

// Titles are stored as the first 48 characters of the first message, so
// they arrive with raw newlines, markdown markers and mid-word cuts.
// Clean them for display only — stored data is never rewritten here.
export function cleanTitle(title) {
  const cleaned = String(title || "")
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .trim();
  return cleaned || "New conversation";
}

// Groups conversations (already sorted newest-first by the API) into the
// four sidebar sections, preserving order inside each section. Empty
// sections are omitted.
export function groupConversations(conversations, now = new Date()) {
  const buckets = new Map(HISTORY_SECTIONS.map((name) => [name, []]));
  for (const conversation of conversations || []) {
    const stamp = conversation.updatedAt || conversation.createdAt;
    buckets.get(sectionForDate(stamp, now)).push(conversation);
  }
  return HISTORY_SECTIONS
    .map((name) => ({ name, items: buckets.get(name) }))
    .filter((section) => section.items.length > 0);
}

export function filterConversations(conversations, query, agentNameFor) {
  const needle = String(query || "").trim().toLowerCase();
  if (!needle) return conversations || [];
  return (conversations || []).filter((conversation) => {
    const title = cleanTitle(conversation.title).toLowerCase();
    const agent = (agentNameFor?.(conversation) || "").toLowerCase();
    return title.includes(needle) || agent.includes(needle);
  });
}
