// Chat-history sidebar regression checks (redesign step 1): date grouping
// in Asia/Karachi, title cleanup, search filtering, and the rename/delete
// conversation admin functions against a throwaway database.
// Run: node test/chatHistoryRegression.js
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), "autopilon-chat-history-")), "test.sqlite");

const { cleanTitle, filterConversations, groupConversations, sectionForDate } =
  await import("../../client/src/lib/conversationGroups.js");
const db = (await import("../db.js")).default;
const { renameConversation, deleteConversation } = await import("../orchestrator/conversationAdmin.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

// 15 Dec 2026, 4:00pm Karachi = 11:00 UTC.
const NOW = new Date("2026-12-15T11:00:00Z");

check("today/yesterday/last-7/older grouping", () => {
  assert.equal(sectionForDate("2026-12-15T10:00:00Z", NOW), "Today");
  assert.equal(sectionForDate("2026-12-14T10:00:00Z", NOW), "Yesterday");
  assert.equal(sectionForDate("2026-12-10T10:00:00Z", NOW), "Last 7 days");
  assert.equal(sectionForDate("2026-12-08T10:00:00Z", NOW), "Last 7 days");
  assert.equal(sectionForDate("2026-12-07T10:00:00Z", NOW), "Older");
  assert.equal(sectionForDate("not-a-date", NOW), "Older");
});

check("grouping follows Karachi calendar days, not UTC", () => {
  // 14 Dec 20:30 UTC is already 15 Dec 01:30 in Karachi -> Today.
  assert.equal(sectionForDate("2026-12-14T20:30:00Z", NOW), "Today");
  // 13 Dec 20:30 UTC is 14 Dec 01:30 Karachi -> Yesterday.
  assert.equal(sectionForDate("2026-12-13T20:30:00Z", NOW), "Yesterday");
});

check("groupConversations preserves order and omits empty sections", () => {
  const sections = groupConversations([
    { id: "a", updatedAt: "2026-12-15T09:00:00Z" },
    { id: "b", updatedAt: "2026-12-15T08:00:00Z" },
    { id: "c", createdAt: "2026-11-01T08:00:00Z" },
  ], NOW);
  assert.deepEqual(sections.map((s) => s.name), ["Today", "Older"]);
  assert.deepEqual(sections[0].items.map((c) => c.id), ["a", "b"]);
});

check("cleanTitle tidies raw first-message titles for display", () => {
  assert.equal(cleanTitle("create a Website\nPurchases campaign"), "create a Website Purchases campaign");
  assert.equal(cleanTitle("## daily check-in"), "daily check-in");
  assert.equal(cleanTitle("   "), "New conversation");
  assert.equal(cleanTitle(null), "New conversation");
});

check("search filters by title and agent name, case-insensitive", () => {
  const list = [
    { id: "1", title: "daily check-in", agentId: "v2" },
    { id: "2", title: "create a Website Purchases campaign", agentId: null },
  ];
  const agentNameFor = (c) => (c.agentId === "v2" ? "Meta Ads Manager V2" : null);
  assert.deepEqual(filterConversations(list, "CHECK", agentNameFor).map((c) => c.id), ["1"]);
  assert.deepEqual(filterConversations(list, "meta ads", agentNameFor).map((c) => c.id), ["1"]);
  assert.deepEqual(filterConversations(list, "", agentNameFor).map((c) => c.id), ["1", "2"]);
  assert.deepEqual(filterConversations(list, "zzz", agentNameFor), []);
});

// --- rename / delete against a real (throwaway) database -------------------
const now = new Date().toISOString();
db.prepare("INSERT INTO users (id, name, email, password, createdAt) VALUES (?, ?, ?, ?, ?)")
  .run("user-a", "A", "a@example.com", "x", now);
db.prepare("INSERT INTO users (id, name, email, password, createdAt) VALUES (?, ?, ?, ?, ?)")
  .run("user-b", "B", "b@example.com", "x", now);
db.prepare("INSERT INTO conversations (id, userId, agentId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
  .run("conv-1", "user-a", null, "daily check-in", now, now);
db.prepare("INSERT INTO messages (id, conversationId, role, content, createdAt) VALUES (?, ?, ?, ?, ?)")
  .run("msg-1", "conv-1", "user", "daily check-in", now);

check("rename updates own conversation and trims whitespace", () => {
  const result = renameConversation(db, "user-a", "conv-1", "  December   check-ins  ");
  assert.equal(result.ok, true);
  assert.equal(result.title, "December check-ins");
  assert.equal(db.prepare("SELECT title FROM conversations WHERE id = ?").get("conv-1").title, "December check-ins");
});

check("rename rejects empty and over-long titles", () => {
  assert.equal(renameConversation(db, "user-a", "conv-1", "   ").status, 400);
  assert.equal(renameConversation(db, "user-a", "conv-1", "x".repeat(121)).status, 400);
});

check("rename of another user's conversation is a 404 and changes nothing", () => {
  assert.equal(renameConversation(db, "user-b", "conv-1", "hijacked").status, 404);
  assert.equal(db.prepare("SELECT title FROM conversations WHERE id = ?").get("conv-1").title, "December check-ins");
});

check("delete of another user's conversation is a 404 and changes nothing", () => {
  assert.equal(deleteConversation(db, "user-b", "conv-1").status, 404);
  assert.ok(db.prepare("SELECT id FROM conversations WHERE id = ?").get("conv-1"));
});

check("WhatsApp-linked conversations cannot be deleted from history", () => {
  db.prepare("INSERT INTO whatsapp_conversations (id, userId, contactPhone, conversationId, createdAt, lastMessageAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run("wa-1", "user-a", "+923001234567", "conv-1", now, now);
  const result = deleteConversation(db, "user-a", "conv-1");
  assert.equal(result.status, 409);
  assert.ok(db.prepare("SELECT id FROM conversations WHERE id = ?").get("conv-1"));
  db.prepare("DELETE FROM whatsapp_conversations WHERE id = ?").run("wa-1");
});

check("delete removes own conversation and cascades its messages", () => {
  const result = deleteConversation(db, "user-a", "conv-1");
  assert.equal(result.ok, true);
  assert.equal(db.prepare("SELECT id FROM conversations WHERE id = ?").get("conv-1"), undefined);
  assert.equal(db.prepare("SELECT id FROM messages WHERE conversationId = ?").get("conv-1"), undefined);
});

console.log(`\n${passed} checks passed.`);
