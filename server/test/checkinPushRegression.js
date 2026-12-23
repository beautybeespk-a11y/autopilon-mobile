// Daily check-in push scheduler — eligibility, timing, once-per-day,
// opt-out. Run: node test/checkinPushRegression.js (DB_PATH to a temp file)
import assert from "node:assert";
import db from "../db.js";
import { runCheckinPushTick, normalizeCheckinPushSettings, localParts } from "../orchestrator/checkinPush.js";

let checks = 0;
const ok = (cond, msg) => { assert(cond, msg); checks++; };

db.exec("DELETE FROM checkin_push_log; DELETE FROM device_tokens; DELETE FROM integrations; DELETE FROM agents; DELETE FROM users;");
const mkUser = (id) => db.prepare("INSERT INTO users (id,name,email,password,createdAt) VALUES (?,?,?,?,?)").run(id, id, `${id}@t.test`, "x", new Date().toISOString());
const connect = (id, defaults) => db.prepare(
  "INSERT INTO integrations (id,userId,provider,status,accessToken,meta,createdAt) VALUES (?,?, 'meta_ads','connected','tok',?,?)"
).run(`int-${id}`, id, JSON.stringify({ defaults: defaults || {} }), new Date().toISOString());
const device = (id) => db.prepare("INSERT INTO device_tokens (id,userId,token,platform,createdAt) VALUES (?,?,?,?,?)")
  .run(`dev-${id}`, id, `token-${id}`, "android", new Date().toISOString());

mkUser("u1"); connect("u1"); device("u1");
db.prepare("INSERT INTO agents (id,userId,name,templateId,createdAt,updatedAt) VALUES ('agent1','u1','Meta Ads Expert','meta_expert_v2',?,?)")
  .run(new Date().toISOString(), new Date().toISOString());
mkUser("u2"); connect("u2"); // no device -> skip
mkUser("u3"); connect("u3", { checkinPush: { enabled: false } }); device("u3"); // opted out
mkUser("u4"); device("u4"); // Meta not connected -> skip

// 09:00 Asia/Karachi = 04:00 UTC
const nineAmPkt = new Date("2026-12-24T04:00:00Z");
ok(localParts(nineAmPkt, "Asia/Karachi").hour === 9, "9am PKT conversion");
const sent = [];
const notify = (userId, payload) => sent.push({ userId, payload });
ok(JSON.stringify(runCheckinPushTick(nineAmPkt, notify)) === '["u1"]', "only eligible user notified at 9am");
ok(sent[0].payload.type === "daily_checkin", "notification type");
ok(sent[0].payload.link.includes("agentId=agent1") && sent[0].payload.link.includes("daily%20check-in"), "deep link to agent check-in");
ok(runCheckinPushTick(nineAmPkt, notify).length === 0, "once per day — second tick same day sends nothing");
ok(runCheckinPushTick(new Date("2026-12-24T05:00:00Z"), notify).length === 0, "wrong hour sends nothing");
ok(runCheckinPushTick(new Date("2026-12-25T04:00:00Z"), notify).length === 1, "next day sends again");

const s = normalizeCheckinPushSettings({ hour: 99, timezone: "Not/AZone" });
ok(s.hour === 9 && s.timezone === "Asia/Karachi" && s.enabled === true, "invalid settings fall back to defaults");
ok(normalizeCheckinPushSettings({ enabled: false }).enabled === false, "opt-out respected in normalization");

console.log(`checkinPushRegression: ${checks} checks passed`);
