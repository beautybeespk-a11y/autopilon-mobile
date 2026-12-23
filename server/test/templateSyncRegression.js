// Safe template sync — unmodified auto-update, customized preserved,
// keep/apply flows, idempotence. Run: DB_PATH=/tmp/x.sqlite node test/templateSyncRegression.js
import assert from "node:assert";
import db from "../db.js";
import { AGENT_TEMPLATES, installTemplate, getTemplateSyncStatus, updateAgentFromTemplate, keepTemplateUpdate, runTemplateSyncSweep, templateVersionOf, diffSummary } from "../orchestrator/agentLibrary.js";
import { archiveAgent } from "../orchestrator/agentManager.js";

let checks = 0;
const ok = (c, m) => { assert(c, m); checks++; };
db.exec("DELETE FROM agent_template_sync_log; DELETE FROM notifications; DELETE FROM agent_skills; DELETE FROM agent_versions; DELETE FROM agents; DELETE FROM users;");
db.prepare("INSERT INTO users (id,name,email,password,createdAt) VALUES ('u1','U','u1@t.test','x',?)").run(new Date().toISOString());
const tpl = AGENT_TEMPLATES.find((t) => t.id === "seo-expert");
const notes = [];
const notify = (userId, payload) => notes.push({ userId, payload });

// Install -> version recorded, no update pending.
const a1 = installTemplate("u1", "seo-expert");
ok(a1.templateVersion === templateVersionOf(tpl), "install records template version");
let st = getTemplateSyncStatus("u1", a1.id);
ok(st.fromTemplate && !st.updateAvailable && !st.customized, "fresh install up to date");

// Simulate older template: unmodified agent on old snapshot auto-updates.
db.prepare("UPDATE agents SET instructions='OLD TEMPLATE TEXT', templateSyncedInstructions='OLD TEMPLATE TEXT', templateVersion='oldver' WHERE id=?").run(a1.id);
st = getTemplateSyncStatus("u1", a1.id);
ok(st.updateAvailable && !st.customized && st.diffSummary.addedLines > 0, "old unmodified: update available with diff");
let r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.autoUpdated.includes(a1.id), "unmodified auto-updated");
ok(db.prepare("SELECT instructions FROM agents WHERE id=?").get(a1.id).instructions === tpl.instructions, "instructions now latest template (incl. current points)");
ok(notes.some((n) => n.payload.type === "agent_template_updated"), "owner notified of auto-update");
ok(db.prepare("SELECT COUNT(*) c FROM agent_template_sync_log WHERE agentId=? AND action='auto_updated'").get(a1.id).c === 1, "auto-update audited");
// Idempotent: second sweep does nothing.
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.autoUpdated.length === 0 && r.notices.length === 0, "second sweep idempotent");

// Customized agent: never overwritten, notice once.
archiveAgent("u1", a1.id);
const a2 = installTemplate("u1", "seo-expert", "My SEO");
ok(a2.id !== a1.id, "install after archiving creates a fresh agent");
db.prepare("UPDATE agents SET instructions='MY CUSTOM RULES', templateSyncedInstructions='OLD TEMPLATE TEXT', templateVersion='oldver' WHERE id=?").run(a2.id);
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.notices.includes(a2.id) && !r.autoUpdated.includes(a2.id), "customized gets notice, not overwrite");
ok(db.prepare("SELECT instructions FROM agents WHERE id=?").get(a2.id).instructions === "MY CUSTOM RULES", "customized instructions preserved");
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.notices.length === 0, "notice only once per version");
// Apply without force refused; keep flow dismisses; apply with force works.
assert.throws(() => updateAgentFromTemplate("u1", a2.id, false), /edited/); checks++;
st = keepTemplateUpdate("u1", a2.id);
ok(st.updateDismissed === true, "keep-mine recorded");
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.notices.length === 0, "kept version does not re-notify");
updateAgentFromTemplate("u1", a2.id, true);
ok(db.prepare("SELECT instructions FROM agents WHERE id=?").get(a2.id).instructions === tpl.instructions, "explicit apply replaces customized");
ok(db.prepare("SELECT COUNT(*) c FROM agent_template_sync_log WHERE agentId=? AND action='applied_over_customized'").get(a2.id).c === 1, "apply-over-customized audited");

// Legacy agent: templateId but no snapshot -> treated customized, notice only.
archiveAgent("u1", a2.id);
const a3 = installTemplate("u1", "seo-expert", "Legacy");
db.prepare("UPDATE agents SET instructions='LEGACY TEXT', templateSyncedInstructions=NULL, templateVersion=NULL WHERE id=?").run(a3.id);
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.notices.includes(a3.id) && db.prepare("SELECT instructions FROM agents WHERE id=?").get(a3.id).instructions === "LEGACY TEXT", "legacy unprovable agent preserved + notice");

// Already-latest legacy: snapshot adopted silently, no notice.
archiveAgent("u1", a3.id);
const a4 = installTemplate("u1", "seo-expert", "Current");
db.prepare("UPDATE agents SET templateSyncedInstructions=NULL, templateVersion=NULL WHERE id=?").run(a4.id);
r = runTemplateSyncSweep({ userId: "u1", notify });
ok(r.adopted.includes(a4.id) && !r.notices.includes(a4.id), "already-current adopted without notice");
ok(getTemplateSyncStatus("u1", a4.id).updateAvailable === false, "adopted agent up to date");

// Diff summary sanity.
const d = diffSummary("a\nb", "a\nc\nd");
ok(d.addedLines === 2 && d.removedLines === 1 && d.preview[0] === "c", "diff summary counts + preview");

console.log(`templateSyncRegression: ${checks} checks passed`);
