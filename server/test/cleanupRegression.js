// Cleanup area — agent archive/restore + duplicate install guard,
// stale approval notifications, paused-leftover identification.
// Run: DB_PATH=/tmp/x.sqlite node test/cleanupRegression.js
import assert from "node:assert";
import db from "../db.js";
import {
  createAgent, archiveAgent, unarchiveAgent, listAccessibleAgents,
  annotateDuplicateGroupSizes,
} from "../orchestrator/agentManager.js";
import { installTemplate, runTemplateSyncSweep } from "../orchestrator/agentLibrary.js";
import {
  createNotification, listNotifications, unreadCount,
  resolveApprovalNotifications, sweepStaleApprovalNotifications,
} from "../orchestrator/notifications.js";
import { createConfirmationRequest, resumeAfterConfirmation } from "../orchestrator/executor.js";
import { sweepExpiredConfirmations } from "../routes/confirmations.js";
import { runCheckinPushTick } from "../orchestrator/checkinPush.js";
import {
  identifyPausedLeftovers, renderDailyCheckinReport, PAUSED_LEFTOVER_CAMPAIGN_NAME,
} from "../agents/metaExpertV2/dailyCheckin.js";
import { listExecutedCampaignIds } from "../agents/metaExpertV2/strategyStore.js";
import { listCampaigns } from "../integrations/meta/api.js";

let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; };
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

db.exec(`
  DELETE FROM notifications; DELETE FROM confirmation_requests;
  DELETE FROM tool_executions; DELETE FROM checkin_push_log;
  DELETE FROM device_tokens; DELETE FROM integrations;
  DELETE FROM meta_v2_strategies; DELETE FROM agent_template_sync_log;
  DELETE FROM agent_skills; DELETE FROM agent_versions;
  DELETE FROM conversations; DELETE FROM agents; DELETE FROM users;
`);
const mkUser = (id) => db.prepare(
  "INSERT INTO users (id,name,email,password,createdAt) VALUES (?,?,?,?,?)"
).run(id, id, `${id}@t.test`, "x", iso());
mkUser("u1"); mkUser("u2"); mkUser("u8"); mkUser("u9");

// ---------- (A) archive / duplicate install ----------

// Installing the same template twice returns the existing agent.
const a1 = installTemplate("u1", "seo-expert");
const again = installTemplate("u1", "seo-expert");
ok(again.id === a1.id && again.alreadyInstalled === true, "duplicate install returns existing agent");
ok(db.prepare("SELECT COUNT(*) c FROM agents WHERE userId='u1' AND templateId='seo-expert'").get().c === 1,
  "duplicate install created no second agent");

// A legacy duplicate (created before the guard) is annotated as a group.
const aDup = createAgent("u1", { name: "SEO Expert copy", templateId: "seo-expert" });
let listed = annotateDuplicateGroupSizes(listAccessibleAgents("u1"));
ok(listed.find((a) => a.id === a1.id).duplicateGroupSize === 2, "duplicateGroupSize counts template duplicates");
ok(listed.find((a) => a.id === aDup.id).duplicateGroupSize === 2, "duplicateGroupSize on both copies");

// Owner-only: another user can neither archive nor restore.
assert.throws(() => archiveAgent("u2", a1.id), /Agent not found/); checks++;
assert.throws(() => unarchiveAgent("u2", a1.id), /Agent not found/); checks++;

// Archive hides from the default list, ?archived view includes it.
archiveAgent("u1", aDup.id);
ok(!listAccessibleAgents("u1").some((a) => a.id === aDup.id), "archived agent excluded from default list");
ok(listAccessibleAgents("u1", { includeArchived: true }).some((a) => a.id === aDup.id && a.archivedAt),
  "archived agent included with includeArchived");
listed = annotateDuplicateGroupSizes(listAccessibleAgents("u1"));
ok(listed.find((a) => a.id === a1.id).duplicateGroupSize === 1,
  "duplicateGroupSize counts only visible copies by default");

// Archiving the installed copy unblocks a fresh install; restoring works.
archiveAgent("u1", a1.id);
const a2 = installTemplate("u1", "seo-expert");
ok(a2.id !== a1.id && !a2.alreadyInstalled, "install after archiving creates a fresh agent");
ok(installTemplate("u1", "seo-expert").id === a2.id, "fresh install then dedupes again");
const restored = unarchiveAgent("u1", a1.id);
ok(!restored.archivedAt && listAccessibleAgents("u1").some((a) => a.id === a1.id), "restore returns agent to list");
// Idempotent archive keeps the original timestamp.
const firstArchive = archiveAgent("u1", a2.id).archivedAt;
ok(archiveAgent("u1", a2.id).archivedAt === firstArchive, "re-archive is idempotent");
unarchiveAgent("u1", a2.id);

// Template-sync sweep never touches archived agents.
const aArchivedCustom = createAgent("u8", {
  name: "Old SEO", templateId: "seo-expert", instructions: "MY CUSTOM RULES",
  templateSyncedInstructions: "OLD TEMPLATE TEXT",
});
archiveAgent("u8", aArchivedCustom.id);
const sweepNotes = [];
const sweepResult = runTemplateSyncSweep({ userId: "u8", notify: (u, p) => sweepNotes.push(p) });
ok(!sweepResult.notices.includes(aArchivedCustom.id) && !sweepResult.autoUpdated.includes(aArchivedCustom.id),
  "template sweep skips archived agents");
ok(db.prepare("SELECT instructions FROM agents WHERE id=?").get(aArchivedCustom.id).instructions === "MY CUSTOM RULES",
  "archived agent instructions untouched by sweep");

// Check-in push pick skips archived Meta agents (real template id).
db.prepare("INSERT INTO integrations (id,userId,provider,status,accessToken,meta,createdAt) VALUES ('int-u9','u9','meta_ads','connected','tok','{}',?)").run(iso());
db.prepare("INSERT INTO device_tokens (id,userId,token,platform,createdAt) VALUES ('dev-u9','u9','token-u9','android',?)").run(iso());
const archivedMeta = createAgent("u9", { name: "Meta Ads Manager V2", templateId: "meta-ads-manager-v2" });
archiveAgent("u9", archivedMeta.id);
const activeMeta = createAgent("u9", { name: "Meta Ads Manager V2", templateId: "meta-ads-manager-v2" });
const pushes = [];
runCheckinPushTick(new Date("2026-12-24T04:00:00Z"), (u, p) => pushes.push({ u, p })); // 09:00 PKT
ok(pushes.length === 1 && pushes[0].p.link.includes(`agentId=${activeMeta.id}`),
  "check-in push deep-links the non-archived Meta agent");

// ---------- (B) stale approval notifications ----------

// Approval notification carries confirmation + expiry; resolve retires it.
const n1 = createNotification("u1", {
  type: "approval", title: "Action needs your approval", confirmationId: "conf-x",
  expiresAt: iso(-15 * 60_000),
});
let row = db.prepare("SELECT * FROM notifications WHERE id=?").get(n1);
ok(row.confirmationId === "conf-x" && row.expiresAt, "approval notification stores confirmationId + expiresAt");
ok(listNotifications("u1").some((n) => n.id === n1), "live approval notification listed");
ok(resolveApprovalNotifications("conf-x") === 1, "resolve marks approval notification read");
ok(db.prepare("SELECT read FROM notifications WHERE id=?").get(n1).read === 1, "resolved notification is read");
ok(resolveApprovalNotifications("conf-x") === 0, "resolve is idempotent");

// Expired approval notifications vanish from list + unread count.
const unreadBefore = unreadCount("u1");
const nExpired = createNotification("u1", {
  type: "approval", title: "Action needs your approval", confirmationId: "conf-old",
  expiresAt: iso(60_000),
});
ok(!listNotifications("u1").some((n) => n.id === nExpired), "expired approval excluded from list");
ok(unreadCount("u1") === unreadBefore, "expired approval excluded from unread count");

// Executor funnel: create -> supersede retires the old card's
// notification; resume (reject and approve) retires its own.
const mkExecution = (id) => db.prepare(
  `INSERT INTO tool_executions (id,userId,conversationId,toolName,parameters,status,createdAt)
   VALUES (?,'u1','conv-cleanup','fake_tool','{}','awaiting_confirmation',?)`
).run(id, iso());
mkExecution("exec-1"); mkExecution("exec-2"); mkExecution("exec-3");
const conf1 = createConfirmationRequest({ executionId: "exec-1", userId: "u1", toolName: "fake_tool", reason: "first" });
const notifFor = (confId) => db.prepare(
  "SELECT * FROM notifications WHERE type='approval' AND confirmationId=?"
).get(confId);
ok(notifFor(conf1) && notifFor(conf1).expiresAt && notifFor(conf1).read === 0,
  "executor approval notification linked + unread");
const conf2 = createConfirmationRequest({ executionId: "exec-2", userId: "u1", toolName: "fake_tool", reason: "second" });
ok(db.prepare("SELECT status FROM confirmation_requests WHERE id=?").get(conf1).status === "expired",
  "superseded confirmation expired");
ok(notifFor(conf1).read === 1, "superseded card's notification retired");
ok(notifFor(conf2).read === 0, "new card's notification still unread");
await resumeAfterConfirmation({ executionId: "exec-2", approved: false });
ok(notifFor(conf2).read === 1, "reject via resume retires notification");
const conf3 = createConfirmationRequest({ executionId: "exec-3", userId: "u1", toolName: "fake_tool", reason: "third" });
await resumeAfterConfirmation({ executionId: "exec-3", approved: true });
ok(notifFor(conf3).read === 1, "approve via resume retires notification");

// Expiry sweep retires the notification with the confirmation.
mkExecution("exec-4");
db.prepare(
  `INSERT INTO confirmation_requests (id,executionId,userId,toolName,reason,status,createdAt,expiresAt)
   VALUES ('conf-sweep','exec-4','u1','fake_tool','x','pending',?,?)`
).run(iso(3600_000), iso(60_000));
createNotification("u1", {
  type: "approval", title: "Action needs your approval",
  confirmationId: "conf-sweep", expiresAt: iso(60_000),
});
sweepExpiredConfirmations();
ok(db.prepare("SELECT status FROM confirmation_requests WHERE id='conf-sweep'").get().status === "expired",
  "sweep expires pending confirmation past its window");
ok(notifFor("conf-sweep").read === 1, "sweep retires expired confirmation's notification");

// Legacy backfill + 30-day delete in the sweep.
const insertNotif = (id, type, read, createdMsAgo, confirmationId = null, expiresAt = null) => db.prepare(
  `INSERT INTO notifications (id,userId,type,title,read,confirmationId,expiresAt,createdAt)
   VALUES (?,'u1',?,'t',?,?,?,?)`
).run(id, type, read, confirmationId, expiresAt, iso(createdMsAgo));
insertNotif("legacy-old", "approval", 0, 2 * 3600_000);            // no confirmationId, >1h
insertNotif("legacy-recent", "approval", 0, 10 * 60_000);          // no confirmationId, <1h
insertNotif("read-old-approval", "approval", 1, 31 * 86400_000);   // delete
insertNotif("read-old-mention", "mention", 1, 31 * 86400_000);     // keep (not approval)
insertNotif("unread-old-approval", "approval", 0, 31 * 86400_000, "conf-live", iso(-3600_000)); // keep
const cleanup = sweepStaleApprovalNotifications();
ok(db.prepare("SELECT read FROM notifications WHERE id='legacy-old'").get().read === 1,
  "legacy approval older than 1h marked read");
ok(db.prepare("SELECT read FROM notifications WHERE id='legacy-recent'").get().read === 0,
  "recent legacy approval left alone");
ok(!db.prepare("SELECT 1 FROM notifications WHERE id='read-old-approval'").get(),
  "read approval older than 30d deleted");
ok(db.prepare("SELECT 1 FROM notifications WHERE id='read-old-mention'").get(),
  "old read non-approval kept");
ok(db.prepare("SELECT 1 FROM notifications WHERE id='unread-old-approval'").get(),
  "old unread approval not deleted");
ok(cleanup.deleted >= 1 && cleanup.legacyMarked >= 1, "sweep reports its counts");

// ---------- (C) paused leftovers ----------

const leftover = (id, extra = {}) => ({
  id, name: PAUSED_LEFTOVER_CAMPAIGN_NAME, status: "PAUSED",
  objective: "OUTCOME_SALES", created_time: "2026-11-01T10:00:00+0000", ...extra,
});
const found = identifyPausedLeftovers(
  [
    leftover("101"),
    leftover("102", { status: "ACTIVE" }),                       // not paused
    leftover("103", { name: "My Own Campaign" }),                // owner-named
    leftover("104", { name: `${PAUSED_LEFTOVER_CAMPAIGN_NAME} (copy)` }), // not exact
    leftover("105"),                                             // has activity
    leftover("106"),                                             // executed strategy's campaign
    leftover("107", { created_time: "2026-10-01T10:00:00+0000" }),
  ],
  { activityCampaignIds: ["105"], executedCampaignIds: new Set(["106"]) }
);
ok(JSON.stringify(found.map((c) => c.id)) === '["107","101"]',
  "only exact-name paused, no-activity, non-executed campaigns flagged (oldest first)");
ok(found[0].createdTime.startsWith("2026-10-01"), "created_time carried through");
ok(identifyPausedLeftovers(null).length === 0, "null campaign list is safe");
ok(identifyPausedLeftovers([leftover("101")], { activityCampaignIds: [101] }).length === 0,
  "numeric activity ids match string campaign ids");

// Executed-strategy campaign ids come from execution results.
db.prepare(
  `INSERT INTO meta_v2_strategies (id,userId,status,mode,strategyJson,resolvedAssetsJson,executionResultJson,createdAt,updatedAt)
   VALUES ('strat-1','u1','executed','campaign','{}','{}',?,?,?)`
).run(JSON.stringify({ campaignId: "106" }), iso(), iso());
db.prepare(
  `INSERT INTO meta_v2_strategies (id,userId,status,mode,strategyJson,resolvedAssetsJson,executionResultJson,createdAt,updatedAt)
   VALUES ('strat-2','u1','proposed','campaign','{}','{}',?,?,?)`
).run(JSON.stringify({ campaignId: "999" }), iso(), iso());
ok(JSON.stringify(listExecutedCampaignIds("u1")) === '["106"]',
  "only executed strategies contribute campaign ids");

// listCampaigns asks Meta for created_time.
let capturedUrl = "";
const realFetch = global.fetch;
global.fetch = async (url) => {
  capturedUrl = String(url);
  return { ok: true, json: async () => ({ data: [{ id: "101", created_time: "2026-11-01T10:00:00+0000" }] }) };
};
try {
  const campaigns = await listCampaigns("tok", "123");
  ok(capturedUrl.includes("created_time"), "listCampaigns requests created_time");
  ok(campaigns[0].created_time.startsWith("2026-11-01"), "created_time returned");
} finally {
  global.fetch = realFetch;
}

// Render: account-wide only, capped at 5, honest not-deleted wording.
const emptyPeriod = (label) => ({
  label, hasActivity: false, totals: null, rates: null, adSets: [],
  bestAdSetByCpa: null, worstAdSetByCpa: null,
});
const baseCheckin = {
  currency: "PKR", health: null, generatedOn: "2026-12-23",
  scopeLabel: "your whole ad account",
  yesterday: emptyPeriod("22 Dec 2026"), today: emptyPeriod("23 Dec 2026"),
  main: emptyPeriod("16 to 22 Dec 2026"), mainTitle: "Last 7 days",
  prior: emptyPeriod("9 to 15 Dec 2026"), recentActivity: null,
  recommendation: "no change.",
  pausedLeftovers: Array.from({ length: 7 }, (_, i) => ({
    id: String(200 + i), name: PAUSED_LEFTOVER_CAMPAIGN_NAME, status: "PAUSED",
    createdTime: "2026-11-01T10:00:00+0000",
  })),
};
const report = renderDailyCheckinReport({ ...baseCheckin, scope: { type: "account_wide" } });
ok(report.includes("Paused leftovers to review (not deleted)"), "leftover section rendered account-wide");
ok(report.includes("I have not deleted or changed anything"), "honest not-deleted wording");
ok((report.match(/- Campaign ID /g) || []).length === 5, "leftover list capped at 5");
ok(report.includes("And 2 more with the same name."), "overflow counted honestly");
ok(report.includes("created 1 Nov 2026"), "created date shown");
const scoped = renderDailyCheckinReport({ ...baseCheckin, scope: { type: "campaign", id: "1", name: "X" } });
ok(!scoped.includes("Paused leftovers"), "leftover section omitted for campaign-scoped report");
const none = renderDailyCheckinReport({ ...baseCheckin, scope: { type: "account_wide" }, pausedLeftovers: [] });
ok(!none.includes("Paused leftovers"), "no leftovers, no section");

console.log(`cleanupRegression: ${checks} checks passed`);
