// SEO Specialist routing regression — live bug 28 Dec 2026: user got the
// old "SEO Audit"/SEO Expert agent (research+wordpress+seo skills), which
// asked for a URL and web-searched for Rank Math packs instead of calling
// seo_specialist.audit_store. Run: DB_PATH=/tmp/x.sqlite node test/seoRoutingRegression.js
import assert from "node:assert/strict";
import db from "../db.js";
import { AGENT_TEMPLATES, listTemplates, installTemplate, runTemplateSyncSweep } from "../orchestrator/agentLibrary.js";
import "../tools/index.js";
import { listToolsForSkills } from "../tools/registry.js";
import { auditLinks } from "../tools/seo/htmlAudit.js";
const { checkSeoPackVerbatimGate } = await import("../orchestrator/index.js");

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`); };

check("library shows one SEO Specialist, legacy seo-expert hidden", () => {
  const listed = listTemplates("u-seo");
  const seo = listed.filter((t) => /seo/i.test(t.name));
  assert.equal(seo.length, 1);
  assert.equal(seo[0].id, "seo-specialist");
  assert.equal(seo[0].name, "SEO Specialist");
});

check("specialist tool surface: product audit visible, web_search/wordpress writes not", () => {
  const tpl = AGENT_TEMPLATES.find((t) => t.id === "seo-specialist");
  const names = listToolsForSkills(tpl.skillIds).map((t) => t.name);
  for (const n of ["seo_specialist.audit_store", "seo_specialist.audit_product", "audit_page_seo"])
    assert.ok(names.includes(n), `expected ${n} in ${names}`);
  for (const n of ["web_search", "wordpress.create_post", "woocommerce.update_product"])
    assert.ok(!names.includes(n), `${n} must not be visible`);
});

check("instructions route product audit to audit_store, never URL/web-search for packs", () => {
  const tpl = AGENT_TEMPLATES.find((t) => t.id === "seo-specialist");
  assert.match(tpl.instructions, /seo_specialist\.audit_store FIRST/);
  assert.match(tpl.instructions, /do not ask for a website URL/);
  assert.match(tpl.instructions, /connect it in Integrations/);
  assert.match(tpl.instructions, /Never web-search for packs/);
});

check("link classification deterministic across www/bare host", () => {
  const html = `<a href="https://beautybees.pk/shop">a</a><a href="https://www.beautybees.pk/cart">b</a>` +
    `<a href="/about">c</a><a href="https://facebook.com/beautybeespk">d</a><a href="//beautybees.pk/x">e</a>`;
  const bare = auditLinks(html, "https://beautybees.pk/");
  const www = auditLinks(html, "https://www.beautybees.pk/");
  assert.deepEqual(bare, { internal: 4, external: 1, total: 5 });
  assert.deepEqual(www, bare);
});

// Installed legacy agent upgrades in place: instructions, skills replaced
// (old research/wordpress gone), renamed, history row preserved.
db.exec("DELETE FROM agent_template_sync_log; DELETE FROM notifications; DELETE FROM agent_skills; DELETE FROM agent_versions; DELETE FROM agents; DELETE FROM users;");
db.prepare("INSERT INTO users (id,name,email,password,createdAt) VALUES ('u-seo','U','seo@t.test','x',?)").run(new Date().toISOString());
const legacy = installTemplate("u-seo", "seo-expert");
db.prepare("UPDATE agents SET name='SEO Audit', instructions='OLD SEO EXPERT TEXT', templateSyncedInstructions='OLD SEO EXPERT TEXT', templateVersion='oldver' WHERE id=?").run(legacy.id);
db.exec(`DELETE FROM agent_skills WHERE agentId='${legacy.id}'`);
for (const s of ["research", "content-creation", "wordpress", "seo"])
  db.prepare("INSERT INTO agent_skills (agentId, skillId) VALUES (?, ?)").run(legacy.id, s);

check("legacy installed agent auto-updates: renamed, skills replaced, no duplicate on install", () => {
  const r = runTemplateSyncSweep({ userId: "u-seo", notify: () => {} });
  assert.ok(r.autoUpdated.includes(legacy.id));
  const row = db.prepare("SELECT name, instructions FROM agents WHERE id=?").get(legacy.id);
  assert.equal(row.name, "SEO Specialist");
  assert.match(row.instructions, /seo_specialist\.audit_store FIRST/);
  const skills = db.prepare("SELECT skillId FROM agent_skills WHERE agentId=?").all(legacy.id).map((x) => x.skillId).sort();
  assert.deepEqual(skills, ["seo", "seo_specialist"]);
  const again = installTemplate("u-seo", "seo-specialist");
  assert.equal(again.id, legacy.id);
  assert.equal(again.alreadyInstalled, true);
});

check("pack verbatim gate blocks model-rewritten pack fields", () => {
  const packText = "Focus keyword: cetaphil acne cleanser 124ml pakistan\nSEO title: Cetaphil Acne Cleanser 124ml";
  const args = { userMessage: "give me the full Rank Math pack for Cetaphil", latestSeoPackText: packText };
  assert.equal(checkSeoPackVerbatimGate({ decision: { type: "final", message: packText }, ...args }), null);
  assert.ok(checkSeoPackVerbatimGate({ decision: { type: "final", message: "SEO title: " + "Very Long ".repeat(15) }, ...args }));
  assert.equal(checkSeoPackVerbatimGate({ decision: { type: "final", message: "summary" }, userMessage: "audit my store", latestSeoPackText: packText }), null);
  assert.match(tplInstructions(), /search the connected store FIRST/);
});
function tplInstructions() { return AGENT_TEMPLATES.find((t) => t.id === "seo-specialist").instructions; }


check("Round 3 quality gate: invented price in model pack blocked, verbatim passes", () => {
  const packText = "Focus keyword: cetaphil cleanser 124ml pakistan\nSEO title: Cetaphil Cleanser 124ml\nMeta description: Buy cetaphil cleanser 124ml pakistan. PKR 2200.\nSlug: cetaphil-cleanser-124ml\nCategory: Cleanser\nTags: a, b, c, d, e\nLong description:\ncetaphil cleanser 124ml pakistan — real.\nBenefits of cetaphil cleanser 124ml pakistan\n- Helps clear breakouts.\nFAQ:\nQ: Size?\nA: 124ml, PKR 2200.\nImage alt text: Cetaphil 124ml product photo";
  const facts = { price: "2200", size: "124ml", country: "Pakistan", hasDescription: true };
  const args = { userMessage: "give me the full Rank Math pack for Cetaphil", latestSeoPackText: packText, latestSeoPackFacts: facts };
  assert.equal(checkSeoPackVerbatimGate({ decision: { type: "final", message: packText }, ...args }), null);
  const invented = packText.replaceAll("2200", "999");
  assert.match(checkSeoPackVerbatimGate({ decision: { type: "final", message: invented }, ...args }), /price does not match/);
});


check("Round 4 instructions ask country once, no internal label wording", () => {
  assert.match(tplInstructions(), /countryNote/);
  assert.match(tplInstructions(), /ask that once/);
});

console.log(`\nseoRoutingRegression: ${passed}/${passed} passed`);
