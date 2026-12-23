import db from "../db.js";
import { cryptoRandom } from "../middleware.js";
import { sendPushToUser } from "./pushNotifications.js";

const now = () => new Date().toISOString();

// Approval notifications are only meaningful while their confirmation is
// still actionable. They carry confirmationId + expiresAt (the
// confirmation's own expiry) so that approving/rejecting/expiring the
// confirmation retires the notification with it, and so an expired one
// can be filtered out even if nobody ever resolved it. Before this, an
// ignored approval left an unread "Action needs your approval" in the
// list forever, long after the 15-minute window closed.
export function createNotification(userId, { type, title, body, link, confirmationId, expiresAt }) {
  const id = cryptoRandom();
  db.prepare("INSERT INTO notifications (id, userId, type, title, body, link, confirmationId, expiresAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, userId, type, title, body || null, link || null, confirmationId || null, expiresAt || null, now());
  // Fire-and-forget — a push failure (or Firebase simply not being
  // configured yet) must never affect the in-app notification this is
  // tied to, which is already persisted above regardless.
  sendPushToUser(userId, { title, body, link }).catch(() => {});
  return id;
}

// An approval notification whose window has closed is stale whether or
// not it was ever marked read — exclude it from list and unread count.
// Non-approval notifications and approvals with no expiry (legacy rows,
// handled by the sweep below) are unaffected.
const NOT_EXPIRED_APPROVAL = "NOT (type = 'approval' AND expiresAt IS NOT NULL AND expiresAt <= ?)";

export function listNotifications(userId, { unreadOnly = false, limit = 30 } = {}) {
  const clause = unreadOnly ? "AND read = 0" : "";
  return db.prepare(
    `SELECT * FROM notifications WHERE userId = ? ${clause} AND ${NOT_EXPIRED_APPROVAL} ORDER BY createdAt DESC LIMIT ?`
  ).all(userId, now(), limit);
}

export function unreadCount(userId) {
  return db.prepare(
    `SELECT COUNT(*) c FROM notifications WHERE userId = ? AND read = 0 AND ${NOT_EXPIRED_APPROVAL}`
  ).get(userId, now()).c;
}

export function markRead(userId, id) {
  db.prepare("UPDATE notifications SET read = 1 WHERE id = ? AND userId = ?").run(id, userId);
  return { read: true };
}

export function markAllRead(userId) {
  db.prepare("UPDATE notifications SET read = 1 WHERE userId = ? AND read = 0").run(userId);
  return { read: true };
}

// Retire the approval notification(s) for confirmation(s) that are no
// longer actionable — approved, rejected, expired, or superseded by a
// newer card. Every path that resolves a confirmation funnels through
// here (executor resume/supersede, the confirmations route, the expiry
// sweep, the stale-card expiry in chat). Idempotent; returns how many
// notifications were marked read.
export function resolveApprovalNotifications(confirmationIds) {
  const ids = (Array.isArray(confirmationIds) ? confirmationIds : [confirmationIds]).filter(Boolean);
  if (!ids.length) return 0;
  const placeholders = ids.map(() => "?").join(",");
  return db.prepare(
    `UPDATE notifications SET read = 1 WHERE type = 'approval' AND read = 0 AND confirmationId IN (${placeholders})`
  ).run(...ids).changes;
}

// Same, addressed by tool execution — resumeAfterConfirmation knows the
// executionId, and the route may already have flipped the confirmation
// row to approved/rejected before calling it, so this deliberately does
// not filter on the confirmation's status.
export function resolveApprovalNotificationsForExecutions(executionIds) {
  const ids = (Array.isArray(executionIds) ? executionIds : [executionIds]).filter(Boolean);
  if (!ids.length) return 0;
  const placeholders = ids.map(() => "?").join(",");
  return db.prepare(
    `UPDATE notifications SET read = 1
     WHERE type = 'approval' AND read = 0
       AND confirmationId IN (SELECT id FROM confirmation_requests WHERE executionId IN (${placeholders}))`
  ).run(...ids).changes;
}

// Periodic cleanup, called from the confirmation expiry sweep
// (routes/confirmations.js, once a minute):
//  - read approval notifications older than 30 days are deleted (they
//    are pure noise by then; unread and non-approval rows are kept);
//  - approval notifications past their expiresAt are marked read even
//    if some resolution path was missed;
//  - legacy approval notifications with no confirmationId (created
//    before that column existed) older than 1 hour are marked read —
//    their 15-minute window closed long ago, there is nothing left to
//    approve. Recent legacy rows (< 1h) are left alone in case a
//    confirmation created just before deploy is still live.
// Delete runs first so a row only marked read by this sweep is not
// deleted in the same pass.
export function sweepStaleApprovalNotifications(at = new Date()) {
  const atIso = at.toISOString();
  const deleted = db.prepare(
    "DELETE FROM notifications WHERE type = 'approval' AND read = 1 AND createdAt < ?"
  ).run(new Date(at.getTime() - 30 * 86400_000).toISOString()).changes;
  const expiredMarked = db.prepare(
    "UPDATE notifications SET read = 1 WHERE type = 'approval' AND read = 0 AND expiresAt IS NOT NULL AND expiresAt <= ?"
  ).run(atIso).changes;
  const legacyMarked = db.prepare(
    "UPDATE notifications SET read = 1 WHERE type = 'approval' AND read = 0 AND confirmationId IS NULL AND createdAt < ?"
  ).run(new Date(at.getTime() - 3600_000).toISOString()).changes;
  return { deleted, expiredMarked, legacyMarked };
}
