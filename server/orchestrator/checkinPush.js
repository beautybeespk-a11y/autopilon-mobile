import db from "../db.js";
import { createNotification } from "./notifications.js";

// Daily Meta Ads check-in push — the morning nudge that makes the
// Phase 2/3 check-in reach the user instead of waiting for them to open
// the app and ask. Reuses the existing notification pipeline
// (notifications.js -> pushNotifications.js / FCM): this module only
// decides WHO gets one and WHEN. If Firebase server credentials are not
// configured, the in-app notification still lands and push no-ops
// gracefully (pushNotifications.js already handles that).
//
// Rules, deliberately conservative (no push spam):
//   - Only users with Meta Ads connected (integrations.provider =
//     'meta_ads', status connected, token present) AND at least one
//     registered device token.
//   - Once per user per local day, enforced by the checkin_push_log
//     PRIMARY KEY — safe even if both the API server and a worker tick.
//   - Default 09:00 in the user's timezone (default Asia/Karachi);
//     per-user override + opt-out live in the Meta connection's
//     meta.defaults.checkinPush = { enabled, hour, timezone }, set via
//     GET/POST /integrations/meta/checkin-push (routes/metaAuth.js).

db.exec(`
CREATE TABLE IF NOT EXISTS checkin_push_log (
  userId    TEXT NOT NULL,
  localDate TEXT NOT NULL,
  sentAt    TEXT NOT NULL,
  PRIMARY KEY (userId, localDate)
);
`);

export const CHECKIN_PUSH_DEFAULTS = { enabled: true, hour: 9, timezone: "Asia/Karachi" };

export function normalizeCheckinPushSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  let timezone = typeof s.timezone === "string" && s.timezone ? s.timezone : CHECKIN_PUSH_DEFAULTS.timezone;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone });
  } catch {
    timezone = CHECKIN_PUSH_DEFAULTS.timezone;
  }
  const hour = Number.isInteger(s.hour) && s.hour >= 0 && s.hour <= 23 ? s.hour : CHECKIN_PUSH_DEFAULTS.hour;
  return { enabled: s.enabled !== false, hour, timezone };
}

// Local wall-clock parts for `date` in `timezone` — { date: 'YYYY-MM-DD', hour }
export function localParts(date, timezone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) % 24 };
}

function eligibleUsers() {
  return db.prepare(`
    SELECT i.userId AS userId, i.meta AS meta
    FROM integrations i
    WHERE i.provider = 'meta_ads'
      AND i.status = 'connected'
      AND i.accessToken IS NOT NULL AND i.accessToken != ''
      AND EXISTS (SELECT 1 FROM device_tokens d WHERE d.userId = i.userId)
  `).all();
}

function metaAgentIdFor(userId) {
  // Never deep-link the morning push into an archived agent. Real
  // template ids are 'meta-ads-manager-v2'/'meta-ads-manager'
  // (agentLibrary.js); the legacy skill-style ids stay listed so older
  // rows keep matching. V2 wins over V1, oldest copy first.
  const row = db.prepare(
    `SELECT id FROM agents
     WHERE userId = ? AND archivedAt IS NULL
       AND templateId IN ('meta-ads-manager-v2', 'meta_expert_v2', 'meta-ads-manager', 'meta_expert')
     ORDER BY CASE WHEN templateId IN ('meta-ads-manager-v2', 'meta_expert_v2') THEN 0 ELSE 1 END, createdAt ASC
     LIMIT 1`
  ).get(userId);
  return row?.id || null;
}

// One scheduler tick. `now` and `notify` are injectable for tests.
// Returns the userIds notified this tick.
export function runCheckinPushTick(now = new Date(), notify = createNotification) {
  const sent = [];
  for (const { userId, meta } of eligibleUsers()) {
    let defaults = {};
    try { defaults = JSON.parse(meta || "{}").defaults || {}; } catch { defaults = {}; }
    const settings = normalizeCheckinPushSettings(defaults.checkinPush);
    if (!settings.enabled) continue;
    const local = localParts(now, settings.timezone);
    if (local.hour !== settings.hour) continue;
    // Claim today's slot first — INSERT OR IGNORE + changes check makes
    // this once-per-day even across processes racing the same tick.
    const claim = db.prepare(
      "INSERT OR IGNORE INTO checkin_push_log (userId, localDate, sentAt) VALUES (?, ?, ?)"
    ).run(userId, local.date, now.toISOString());
    if (!claim.changes) continue;
    const agentId = metaAgentIdFor(userId);
    const link = agentId
      ? `/chat?agentId=${encodeURIComponent(agentId)}&prompt=${encodeURIComponent("daily check-in")}`
      : "/chat";
    notify(userId, {
      type: "daily_checkin",
      title: "Your Meta Ads check-in is ready",
      body: "Tap to see yesterday's spend, orders and cost per order — and what to do next.",
      link,
    });
    sent.push(userId);
  }
  return sent;
}

let timer = null;
export function initializeCheckinPushScheduler(intervalMs = 60_000) {
  if (timer) return timer;
  const tick = () => {
    try { runCheckinPushTick(); } catch (err) { console.error("[checkin-push] tick failed:", err.message); }
  };
  tick();
  timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}
