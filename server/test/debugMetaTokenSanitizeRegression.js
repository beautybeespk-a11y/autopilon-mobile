// Regression: debugMetaToken.js must never print the access token or
// app secret. On Dec 28, 2026 the campaigns lookup printed raw JSON
// whose paging.next URL contained access_token=..., leaking a live
// token into a screenshot. These checks prove paging/cursors are
// stripped and credential-shaped values are redacted everywhere.
import assert from "node:assert/strict";
import {
  redactSecrets,
  sanitizeForPrint,
  safeAccountSummary,
  safeCampaignSummary,
  safeErrorSummary,
} from "../scripts/debugMetaTokenSanitize.js";

const FAKE_TOKEN = "EAAfakefakefakefakefakefakefakefake1234567890";
const FAKE_SECRET = "fake-app-secret-value";
const SECRETS = [FAKE_TOKEN, FAKE_SECRET, `1062243356310359|${FAKE_SECRET}`];

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

check("campaign summary strips paging.next with access_token and cursors", () => {
  const summary = safeCampaignSummary(
    {
      data: [{ id: "120253000000000000", name: "New Sales Campaign", status: "PAUSED", access_token: FAKE_TOKEN }],
      paging: {
        cursors: { before: "QVFIbeforeCursorValue", after: "QVFIafterCursorValue" },
        next: `https://graph.facebook.com/v25.0/act_123/campaigns?fields=id,name,status&limit=5&access_token=${FAKE_TOKEN}&after=QVFIafterCursorValue`,
      },
    },
    SECRETS
  );
  const printed = JSON.stringify(summary);
  assert.deepEqual(summary, [{ id: "120253000000000000", name: "New Sales Campaign", status: "PAUSED" }]);
  assert.ok(!printed.includes(FAKE_TOKEN), "token must not print");
  assert.ok(!printed.includes("access_token"), "access_token param must not print");
  assert.ok(!printed.includes("QVFI"), "paging cursors must not print");
  assert.ok(!printed.includes("paging"), "paging must not print");
});

check("account summary keeps only safe fields", () => {
  const summary = safeAccountSummary(
    { id: "act_123", name: "123", account_status: 3, access_token: FAKE_TOKEN, paging: { next: "https://x/?access_token=fake-secret" } },
    SECRETS
  );
  assert.deepEqual(summary, { id: "act_123", name: "123", account_status: 3 });
  assert.ok(!JSON.stringify(summary).includes("fake-secret"));
});

check("sanitizeForPrint drops sensitive keys recursively", () => {
  const cleaned = sanitizeForPrint(
    { a: { paging: { next: "https://x/?access_token=fake-secret" }, keep: "yes" }, token: FAKE_TOKEN },
    SECRETS
  );
  assert.deepEqual(cleaned, { a: { keep: "yes" } });
});

check("redactSecrets scrubs exact secrets, query params, app tokens, bearer and EAA tokens", () => {
  const dirty = [
    `exact ${FAKE_SECRET}`,
    `url https://graph.facebook.com/v25.0/me?access_token=fake-secret&fields=id`,
    `app 1062243356310359|${FAKE_SECRET}`,
    `Authorization: Bearer ${FAKE_TOKEN}`,
    `bare ${FAKE_TOKEN}`,
  ].join("\n");
  const cleaned = redactSecrets(dirty, SECRETS);
  assert.ok(!cleaned.includes(FAKE_TOKEN));
  assert.ok(!cleaned.includes(FAKE_SECRET));
  assert.ok(!cleaned.includes("fake-secret"));
  assert.ok(cleaned.includes("[redacted]"));
});

check("error summary redacts secrets inside Meta error messages", () => {
  const summary = safeErrorSummary(
    {
      message: `Invalid OAuth access token ${FAKE_TOKEN} https://x/?access_token=fake-secret`,
      type: "OAuthException",
      code: 190,
      error_subcode: 463,
      fbtrace_id: "trace123",
      access_token: FAKE_TOKEN,
    },
    SECRETS
  );
  const printed = JSON.stringify(summary);
  assert.ok(!printed.includes(FAKE_TOKEN));
  assert.ok(!printed.includes("fake-secret"));
  assert.equal(summary.code, 190);
  assert.equal(summary.fbtrace_id, "trace123");
});

console.log(`\ndebugMetaTokenSanitizeRegression: ${passed}/${passed} checks passed`);
