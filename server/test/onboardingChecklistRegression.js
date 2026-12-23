// Onboarding checklist — real-state derivation, resume, dismiss/complete.
// Run: DB_PATH=/tmp/x.sqlite node test/onboardingChecklistRegression.js
import assert from "node:assert";
process.env.BYOK_ENCRYPTION_KEY = process.env.BYOK_ENCRYPTION_KEY || "test-byok-encryption-key-for-onboarding-test";
const { default: db } = await import("../db.js");
const { saveConnection } = await import("../integrations/manager.js");
import {
  getOnboardingChecklist, dismissOnboarding, completeOnboarding,
} from "../orchestrator/onboardingChecklist.js";

let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };
const now = new Date().toISOString();

db.exec("DELETE FROM messages; DELETE FROM conversations; DELETE FROM integrations; DELETE FROM agents; DELETE FROM users;");
const mkUser = (id, extra = "") => db.prepare(
  `INSERT INTO users (id,name,email,password,createdAt ${extra ? "," + extra.split("=")[0] : ""})
   VALUES (?,?,?,?,? ${extra ? ",?" : ""})`
).run(id, id, `${id}@t.test`, "x", now, ...(extra ? [extra.split("=")[1]] : []));

// Brand-new user: nothing done, checklist shows, first step is install.
mkUser("new1");
let c = getOnboardingChecklist("new1");
ok(c.show && c.doneCount === 0 && c.nextStepId === "install_agent" && !c.allDone, "new user starts at install");

// Install agent only -> resume point moves to connect.
db.prepare("INSERT INTO agents (id,userId,name,templateId,createdAt,updatedAt) VALUES ('a1','new1','Meta Ads Manager V2','meta-ads-manager-v2',?,?)").run(now, now);
c = getOnboardingChecklist("new1");
ok(c.doneCount === 1 && c.nextStepId === "connect_meta" && c.agentId === "a1", "installed agent ticks step 1");

// Archived agent does not count.
mkUser("arch1");
db.prepare("INSERT INTO agents (id,userId,name,templateId,archivedAt,createdAt,updatedAt) VALUES ('a2','arch1','Meta Ads Manager V2','meta-ads-manager-v2',?,?,?)").run(now, now, now);
ok(getOnboardingChecklist("arch1").doneCount === 0, "archived agent not counted");

// Connected Meta with partial defaults: assets step not done, detail honest.
const connect = (id, defaults) => saveConnection(id, "meta_ads", {
  accessToken: "tok", scopes: [], meta: { defaults },
});
connect("new1", { adAccountId: "act_1" });
c = getOnboardingChecklist("new1");
ok(c.steps.find((s) => s.id === "connect_meta").done, "connected Meta ticks step 2");
ok(!c.steps.find((s) => s.id === "choose_assets").done
  && c.steps.find((s) => s.id === "choose_assets").detail.includes("Page still needed"),
  "partial assets honest, not done");

// Full defaults + target: 4/5, next is first check-in.
db.prepare("UPDATE integrations SET meta = ? WHERE userId = 'new1'")
  .run(JSON.stringify({ defaults: { adAccountId: "act_1", pageId: "p1", targetCostPerOrder: 300 } }));
c = getOnboardingChecklist("new1");
ok(c.doneCount === 4 && c.nextStepId === "first_checkin", "defaults+target tick steps 3-4");

// Zero/invalid target never counts.
mkUser("tgt1");
db.prepare("INSERT INTO agents (id,userId,name,templateId,createdAt,updatedAt) VALUES ('a3','tgt1','Meta Ads Manager','meta-ads-manager',?,?)").run(now, now);
connect("tgt1", { adAccountId: "act_1", pageId: "p1", targetCostPerOrder: 0 });
ok(!getOnboardingChecklist("tgt1").steps.find((s) => s.id === "set_target").done, "zero target not done");

// First check-in in chat history completes all steps; success shows until confirmed.
db.prepare("INSERT INTO conversations (id,userId,agentId,title,createdAt,updatedAt) VALUES ('c1','new1','a1','daily check-in',?,?)").run(now, now);
db.prepare("INSERT INTO messages (id,conversationId,role,content,createdAt) VALUES ('m1','c1','user','daily check-in',?)").run(now);
c = getOnboardingChecklist("new1");
ok(c.allDone && c.show && c.nextStepId === null, "all done, success confirmation pending");
completeOnboarding("new1");
ok(!getOnboardingChecklist("new1").show, "completed checklist hidden forever");

// Dismiss respected even with steps remaining.
dismissOnboarding("tgt1");
c = getOnboardingChecklist("tgt1");
ok(c.dismissed && !c.show, "dismissed checklist hidden");

// Existing user who finished the old welcome flow never sees it.
mkUser("old1", `onboardingCompletedAt=${now}`);
ok(!getOnboardingChecklist("old1").show, "existing completed user unaffected");

// Another user's check-in does not leak across accounts.
mkUser("other1");
db.prepare("INSERT INTO agents (id,userId,name,templateId,createdAt,updatedAt) VALUES ('a4','other1','Meta Ads Manager V2','meta-ads-manager-v2',?,?)").run(now, now);
ok(!getOnboardingChecklist("other1").steps.find((s) => s.id === "first_checkin").done,
  "check-in is per-user/per-agent");

console.log(`onboardingChecklistRegression: ${checks} checks passed`);
