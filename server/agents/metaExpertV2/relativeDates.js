// Meta Ads Expert V2 — Phase 2 (daily check-in): relative dates, resolved
// server-side, never guessed by the model.
//
// The live Test 2 failure (Nov 21 2026): the user said "Oct 3 to Oct 9"
// with no year, the model guessed a year, and Meta rejected the call with
// (#3018) "the start date of the time range cannot be beyond 37 months" —
// Oct 3 2023 is ~37 months before Nov 2026, so a guessed 2023 year lands
// exactly on Meta's limit. Nothing in this module ever guesses a year:
// every phrase is anchored to the real current date, in the user's own
// timezone (Asia/Karachi), and the year always comes from that date.
//
// Pure functions only — no Meta calls, no DB, no model input beyond the
// phrase itself — so they are trivially unit-testable and can never send
// a wrong date to Meta: the check-in tool has no date parameters at all,
// it calls these with `new Date()` itself.

export const CHECKIN_TIMEZONE = "Asia/Karachi";

// Calendar date (year/month/day) of an instant, in the given timezone.
// Intl with timeZone is the only timezone math here — no date library in
// this codebase, and hand-rolled UTC-offset arithmetic would be wrong
// twice a year if Pakistan ever reintroduced DST (it has before).
export function partsInTimezone(date, timeZone = CHECKIN_TIMEZONE) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

export function ymdFromParts({ year, month, day }) {
  const p = (n) => String(n).padStart(2, "0");
  return `${year}-${p(month)}-${p(day)}`;
}

// "Today" as a YYYY-MM-DD calendar date in the user's timezone.
export function todayYmd(now = new Date(), timeZone = CHECKIN_TIMEZONE) {
  return ymdFromParts(partsInTimezone(now, timeZone));
}

// Date arithmetic on plain YYYY-MM-DD calendar dates (UTC midnight, so
// no timezone or DST edge can shift the result by a day).
export function addDaysYmd(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function spanDays(since, until) {
  return Math.round((new Date(`${until}T00:00:00Z`) - new Date(`${since}T00:00:00Z`)) / 86400000) + 1;
}

// The check-in's own windows, always computed from the real current date:
// yesterday is a single day; the main window is the 7 days ending
// yesterday (Meta's "last 7 days" never includes the partial today); the
// prior window is the 7 days before that, for the comparison. Today is
// its own window too — round 68: the check-in must fetch TODAY's rows,
// not only up to yesterday. A campaign that started yesterday and is
// spending today is invisible to every window above, and live, Nov 21
// 2026, that is exactly what happened (PKR 623 spent Nov 21, the
// check-in said "no activity in the last 7 days").
export function resolveCheckinWindows(now = new Date(), timeZone = CHECKIN_TIMEZONE) {
  const today = todayYmd(now, timeZone);
  const yesterday = addDaysYmd(today, -1);
  return {
    today,
    todayWindow: { since: today, until: today },
    yesterday: { since: yesterday, until: yesterday },
    last7Days: { since: addDaysYmd(today, -7), until: yesterday },
    prior7Days: { since: addDaysYmd(today, -14), until: addDaysYmd(today, -8) },
  };
}

// The 7-day slices going back from a given day, for the recent-activity
// scan: slice 0 is the 7 days ending yesterday, slice 1 the 7 days
// before that, and so on. Each slice is exactly 7 calendar days, so a
// slice's totals are real totals for those exact dates — never a window
// guessed from a probe's date bounds.
export function weeklySlicesBackFrom(today, maxSlices = 13) {
  const slices = [];
  for (let k = 0; k < maxSlices; k += 1) {
    slices.push({ since: addDaysYmd(today, -7 * (k + 1)), until: addDaysYmd(today, -7 * k - 1) });
  }
  return slices;
}

// Human dates for the report, with the year always shown — "14 Nov to
// 20 Nov 2026", or "20 Nov 2026" for a single day. A date without a year
// is exactly how the live #3018 failure started.
export function formatYmdHuman(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  const month = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${d.getUTCDate()} ${month} ${d.getUTCFullYear()}`;
}

export function formatRangeHuman(since, until) {
  if (!since || !until) return null;
  if (since === until) return formatYmdHuman(since);
  return `${formatYmdHuman(since).replace(/ \d{4}$/, "")} to ${formatYmdHuman(until)}`;
}


// Round 70 — vague dates beyond the fixed phrases above. A user who says
// "5 December" or "Oct 3 to Oct 9" names a real day but no year; before
// this, the performance tool made the MODEL convert that to YYYY-MM-DD
// itself, the model guessed a year, and Meta rejected the call (#3018,
// start date beyond 37 months) or silently returned the wrong year. The
// rule here is the same as everywhere in this module: the year comes
// from the real current date, never from a guess. A year-less date means
// its most recent occurrence — "5 December" asked on 15 Dec 2026 is
// 5 Dec 2026; "20 December" asked the same day is 20 Dec 2025, because
// this year's has not happened yet and a performance question is always
// about the past.
const MONTH_NAMES = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

function monthFromName(name) {
  if (!name || name.length < 3) return null;
  const hits = Object.keys(MONTH_NAMES).filter((m) => m.startsWith(name));
  return hits.length === 1 ? MONTH_NAMES[hits[0]] : null;
}

function daysInMonthOf(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function validYmd(y, m, d) {
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonthOf(y, m)
    ? ymdFromParts({ year: y, month: m, day: d })
    : null;
}

// Parses one date as a user writes it: "5 december", "december 5th",
// "5 dec 2026", "2026-12-05". Returns { day, month, year|null } or null.
function parseNamedDate(text) {
  const t = text.trim().replace(/,/g, "");
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  m = t.match(/^(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?$/);
  if (m) {
    const month = monthFromName(m[2]);
    return month ? { day: Number(m[1]), month, year: m[3] ? Number(m[3]) : null } : null;
  }
  m = t.match(/^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/);
  if (m) {
    const month = monthFromName(m[1]);
    return month ? { day: Number(m[2]), month, year: m[3] ? Number(m[3]) : null } : null;
  }
  return null;
}

// The most recent occurrence of a year-less day/month, on or before
// today. Searches back a few years so "29 february" still resolves in a
// non-leap year (to the last real 29 Feb) instead of failing.
function mostRecentOccurrence({ day, month }, today, currentYear) {
  for (let y = currentYear; y >= currentYear - 4; y -= 1) {
    const ymd = validYmd(y, month, day);
    if (ymd && ymd <= today) return ymd;
  }
  return null;
}

function resolveNamedDate(parsed, today, currentYear) {
  if (!parsed) return null;
  if (parsed.year) return validYmd(parsed.year, parsed.month, parsed.day);
  return mostRecentOccurrence(parsed, today, currentYear);
}

// A range as a user writes it: "oct 3 to oct 9", "3 october - 9 october",
// "oct 3-9", "3-9 october", "between 5 december and 10 december",
// "28 december to 3 january" (crosses the year). A year on neither end
// anchors the END to its most recent occurrence and puts the start in
// that same year, stepping back a year when the start would otherwise
// fall after the end (the December-to-January case).
function resolveNamedRange(p, today, currentYear) {
  let start = null;
  let end = null;
  let m = p.match(/^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?\s*-\s*(\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/);
  if (m && monthFromName(m[1])) {
    const month = monthFromName(m[1]);
    start = { day: Number(m[2]), month, year: m[4] ? Number(m[4]) : null };
    end = { day: Number(m[3]), month, year: m[4] ? Number(m[4]) : null };
  }
  if (!start) {
    m = p.match(/^(\d{1,2})(?:st|nd|rd|th)?\s*-\s*(\d{1,2})(?:st|nd|rd|th)? ([a-z]+)(?: (\d{4}))?$/);
    if (m && monthFromName(m[3])) {
      const month = monthFromName(m[3]);
      start = { day: Number(m[1]), month, year: m[4] ? Number(m[4]) : null };
      end = { day: Number(m[2]), month, year: m[4] ? Number(m[4]) : null };
    }
  }
  if (!start) {
    m = p.match(/^(?:between )?(.+?) (?:to|through|until|and|-) (.+)$/);
    if (m) {
      start = parseNamedDate(m[1]);
      end = parseNamedDate(m[2]);
      // "oct 3 to 9" — a bare end day inherits the start's month/year.
      if (start && !end && /^\d{1,2}(?:st|nd|rd|th)?$/.test(m[2].trim())) {
        end = { day: Number(m[2].replace(/\D/g, "")), month: start.month, year: start.year };
      }
    }
  }
  if (!start || !end) return null;

  let since;
  let until;
  if (start.year && end.year) {
    since = validYmd(start.year, start.month, start.day);
    until = validYmd(end.year, end.month, end.day);
  } else if (end.year) {
    until = validYmd(end.year, end.month, end.day);
    since = until && (validYmd(end.year, start.month, start.day) <= until
      ? validYmd(end.year, start.month, start.day)
      : validYmd(end.year - 1, start.month, start.day));
  } else if (start.year) {
    since = validYmd(start.year, start.month, start.day);
    until = since && (validYmd(start.year, end.month, end.day) >= since
      ? validYmd(start.year, end.month, end.day)
      : validYmd(start.year + 1, end.month, end.day));
  } else {
    until = mostRecentOccurrence(end, today, currentYear);
    if (!until) return null;
    const endYear = Number(until.slice(0, 4));
    const sameYear = validYmd(endYear, start.month, start.day);
    since = sameYear && sameYear <= until ? sameYear : validYmd(endYear - 1, start.month, start.day);
  }
  if (!since || !until || since > until) return null;
  return { since, until };
}

// Resolves a vague period phrase to explicit dates, anchored to the real
// current date — the year always comes from `now`, never from the phrase.
// Returns { since, until, label, recognized }. An unrecognized phrase is
// NOT an error: it falls back to the last 7 days and says so, so a typo
// can never break the whole check-in (the fallback is reported in the
// result, never silent).
export function resolveRelativeDatePhrase(phrase, now = new Date(), timeZone = CHECKIN_TIMEZONE) {
  const today = todayYmd(now, timeZone);
  const yesterday = addDaysYmd(today, -1);
  const p = String(phrase || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").replace(/^(?:for|on) /, "");
  const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const { year, month } = partsInTimezone(now, timeZone);

  switch (p) {
    case "today":
      return { since: today, until: today, label: `today (${formatYmdHuman(today)})`, recognized: true };
    case "yesterday":
      return { since: yesterday, until: yesterday, label: `yesterday (${formatYmdHuman(yesterday)})`, recognized: true };
    case "last 7 days":
    case "last week":
    case "past week":
    case "past 7 days":
      return { since: addDaysYmd(today, -7), until: yesterday, label: `the last 7 days (${formatRangeHuman(addDaysYmd(today, -7), yesterday)})`, recognized: true };
    case "last 30 days":
    case "past 30 days":
    case "last month (30 days)":
      return { since: addDaysYmd(today, -30), until: yesterday, label: `the last 30 days (${formatRangeHuman(addDaysYmd(today, -30), yesterday)})`, recognized: true };
    case "this week": {
      // Monday of the current week through yesterday (ISO weeks start Monday).
      const dow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 = Sunday
      const daysSinceMonday = (dow + 6) % 7;
      const monday = addDaysYmd(today, -daysSinceMonday);
      return { since: monday, until: yesterday, label: `this week (${formatRangeHuman(monday, yesterday)})`, recognized: true };
    }
    case "this month": {
      const first = ymdFromParts({ year, month, day: 1 });
      return { since: first, until: yesterday, label: `this month (${formatRangeHuman(first, yesterday)})`, recognized: true };
    }
    case "last month": {
      const prevMonth = month === 1 ? 12 : month - 1;
      const prevYear = month === 1 ? year - 1 : year;
      const first = ymdFromParts({ year: prevYear, month: prevMonth, day: 1 });
      const last = ymdFromParts({ year: prevYear, month: prevMonth, day: daysInMonth(prevYear, prevMonth) });
      return { since: first, until: last, label: `last month (${formatRangeHuman(first, last)})`, recognized: true };
    }
    case "previous week":
    case "week before":
    case "the week before":
      return { since: addDaysYmd(today, -14), until: addDaysYmd(today, -8), label: `the week before (${formatRangeHuman(addDaysYmd(today, -14), addDaysYmd(today, -8))})`, recognized: true };
    case "previous month":
      return resolveRelativeDatePhrase("last month", now, timeZone);
    default:
      break;
  }

  // "last 14 days", "past 3 weeks" — any count, same convention as
  // "last 7 days": the N days ending yesterday, never the partial today.
  const counted = p.match(/^(?:last|past) (\d{1,3}) (day|days|week|weeks)$/);
  if (counted) {
    const n = Number(counted[1]) * (counted[2].startsWith("week") ? 7 : 1);
    if (n >= 1 && n <= 366) {
      const since = addDaysYmd(today, -n);
      return { since, until: yesterday, label: `the last ${n} days (${formatRangeHuman(since, yesterday)})`, recognized: true };
    }
  }

  // A named range ("oct 3 to oct 9"), then a single named date
  // ("5 december") — year-less forms resolve to their most recent
  // occurrence, explicit years are honoured exactly as written.
  const range = resolveNamedRange(p, today, year);
  if (range) {
    return { ...range, label: formatRangeHuman(range.since, range.until), recognized: true };
  }
  const single = resolveNamedDate(parseNamedDate(p), today, year);
  if (single) {
    return { since: single, until: single, label: formatYmdHuman(single), recognized: true };
  }

  // A bare month ("december", "in october"): the most recent such month,
  // capped at yesterday when it is the current month.
  const bareMonth = p.match(/^(?:in )?([a-z]+)(?: (\d{4}))?$/);
  if (bareMonth && monthFromName(bareMonth[1])) {
    const m = monthFromName(bareMonth[1]);
    let y = bareMonth[2] ? Number(bareMonth[2]) : year;
    if (!bareMonth[2] && m > month) y -= 1;
    const first = ymdFromParts({ year: y, month: m, day: 1 });
    const last = ymdFromParts({ year: y, month: m, day: daysInMonth(y, m) });
    const until = last > yesterday ? yesterday : last;
    if (first <= until) {
      return { since: first, until, label: formatRangeHuman(first, until), recognized: true };
    }
  }

  return {
    since: addDaysYmd(today, -7),
    until: yesterday,
    label: `the last 7 days (${formatRangeHuman(addDaysYmd(today, -7), yesterday)})`,
    recognized: false,
    fallbackNote: `I did not recognise "${phrase}" as a period, so I used the last 7 days.`,
  };
}

// Plain percent change between two real totals — null on a zero base
// (never Infinity: "up from 0 orders" has no honest percentage), null
// when either side is missing. Same rule as performanceBreakdown.js's
// percentChange, kept local here so this module stays dependency-free.
export function pctChange(current, prior) {
  if (current == null || prior == null) return null;
  if (prior === 0) return current === 0 ? 0 : null;
  return ((current - prior) / prior) * 100;
}

export function spanDaysBetween(since, until) {
  return spanDays(since, until);
}
