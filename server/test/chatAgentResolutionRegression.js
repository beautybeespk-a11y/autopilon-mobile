// Old-chats regression: a conversation whose agent was deleted or became
// inaccessible must continue as plain chat (with a notice, binding
// cleared) instead of 404ing "Agent not found" forever — while genuine
// authorization refusals, dead ids on new conversations, and foreign
// conversations keep their 404s. Covers the resolver, deleteAgent's
// binding cleanup, and the chat routes (list/messages enrichment,
// rebind/null persistence, agentId/agentNotice in the response).
// Run: node test/chatAgentResolutionRegression.js
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), "autopilon-chat-agent-")), "test.sqlite");
process.env.BYOK_ENCRYPTION_KEY = process.env.BYOK_ENCRYPTION_KEY || "test-byok-encryption-key-for-chat-agent-test";
// No provider key: POST /message reaches the provider and 503s AFTER
// resolution/persistence, which is exactly what the route checks assert.
process.env.AI_PROVIDER = "anthropic";
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;

const db = (await import("../db.js")).default;
const { resolveMessageAgentId, isAgentAvailable, AGENT_UNAVAILABLE_NOTICE } =
  await import("../orchestrator/chatAgentResolution.js");
const { deleteAgent } = await import("../orchestrator/agentManager.js");

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS  ${name}`);
}

const now = new Date().toISOString();
const user = (id) =>
  db.prepare("INSERT INTO users (id, name, email, password, createdAt) VALUES (?, ?, ?, ?, ?)")
    .run(id, id, `${id}@example.com`, "x", now);
const agent = (id, userId, name = id) =>
  db.prepare("INSERT INTO agents (id, userId, name, status, createdAt, updatedAt) VALUES (?, ?, ?, 'active', ?, ?)")
    .run(id, userId, name, now, now);
const conv = (id, userId, agentId) =>
  db.prepare("INSERT INTO conversations (id, userId, agentId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, userId, agentId, id, now, now);

user("user-a");
user("user-b");
agent("agent-a1", "user-a", "A One");
agent("agent-a2", "user-a", "A Two");
agent("agent-b1", "user-b", "B Secret Agent");
conv("conv-a1", "user-a", "agent-a1");
conv("conv-dead", "user-a", "agent-deleted-long-ago");
conv("conv-inaccessible", "user-a", "agent-b1"); // own chat, agent no longer accessible
conv("conv-plain", "user-a", null);
conv("conv-foreign", "user-b", "agent-b1");

const plain = { agentId: null, fellBack: true, agentUnavailable: true, notice: AGENT_UNAVAILABLE_NOTICE };

check("valid posted agent, same as conversation: used as-is (V2 shape)", () => {
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: "agent-a1", conversationId: "conv-a1" }), { agentId: "agent-a1" });
});

check("valid posted agent differing from conversation: used + rebind flag", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-a2", conversationId: "conv-a1" }),
    { agentId: "agent-a2", rebind: true },
  );
  // Also when the stored binding is dead or absent.
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-a1", conversationId: "conv-dead" }),
    { agentId: "agent-a1", rebind: true },
  );
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-a1", conversationId: "conv-plain" }),
    { agentId: "agent-a1", rebind: true },
  );
});

check("posted exists but inaccessible and NOT the conversation's agent: 404, no fallback", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-b1", conversationId: "conv-a1" }),
    { error: "Agent not found" },
  );
});

check("posted == conversation agent, now inaccessible: plain fallback + notice, no name leaked", () => {
  const result = resolveMessageAgentId({ userId: "user-a", agentId: "agent-b1", conversationId: "conv-inaccessible" });
  assert.deepEqual(result, plain);
  assert.ok(!JSON.stringify(result).includes("B Secret Agent"), "notice must not name the inaccessible agent");
});

check("posted missing, conversation agent valid: falls back to it (round-58 shape)", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "stale-id", conversationId: "conv-a1" }),
    { agentId: "agent-a1", fellBack: true },
  );
});

check("posted missing/dead == conversation agent missing: plain fallback", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-deleted-long-ago", conversationId: "conv-dead" }),
    plain,
  );
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "some-other-stale-id", conversationId: "conv-dead" }),
    plain,
  );
});

check("posted missing, conversation agent inaccessible or absent: plain fallback", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "stale-id", conversationId: "conv-inaccessible" }),
    plain,
  );
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "stale-id", conversationId: "conv-plain" }),
    plain,
  );
});

check("no posted agent: dead/inaccessible stored agent -> plain + notice; healthy/plain -> plain silently", () => {
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: null, conversationId: "conv-dead" }), plain);
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: "", conversationId: "conv-inaccessible" }), plain);
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: null, conversationId: "conv-a1" }), { agentId: null });
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: null, conversationId: "conv-plain" }), { agentId: null });
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: null, conversationId: null }), { agentId: null });
});

check("new conversation: dead or inaccessible id keeps 404; valid/plain resolve", () => {
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: "agent-deleted-long-ago", conversationId: null }), { error: "Agent not found" });
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: "agent-b1", conversationId: null }), { error: "Agent not found" });
  assert.deepEqual(resolveMessageAgentId({ userId: "user-a", agentId: "agent-a1", conversationId: null }), { agentId: "agent-a1" });
});

check("foreign conversation: no fallback, no rebind, dead/inaccessible ids 404", () => {
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "stale-id", conversationId: "conv-foreign" }),
    { error: "Agent not found" },
  );
  // Even posting the foreign conversation's own agent must not fall back.
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-b1", conversationId: "conv-foreign" }),
    { error: "Agent not found" },
  );
  // A valid own agent gets no rebind flag for someone else's conversation
  // (the route then 404s the conversation itself).
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "agent-a1", conversationId: "conv-foreign" }),
    { agentId: "agent-a1" },
  );
  assert.deepEqual(
    resolveMessageAgentId({ userId: "user-a", agentId: "stale-id", conversationId: "conv-does-not-exist" }),
    { error: "Agent not found" },
  );
});

check("isAgentAvailable: boolean only, false for null/missing/inaccessible", () => {
  assert.equal(isAgentAvailable("user-a", "agent-a1"), true);
  assert.equal(isAgentAvailable("user-a", "agent-b1"), false);
  assert.equal(isAgentAvailable("user-a", "agent-deleted-long-ago"), false);
  assert.equal(isAgentAvailable("user-a", null), false);
});

check("deleteAgent nulls conversation bindings (all owners) in the same operation", () => {
  agent("agent-doomed", "user-a");
  conv("conv-doomed-a", "user-a", "agent-doomed");
  conv("conv-doomed-b", "user-b", "agent-doomed"); // shared-agent chat of another user
  assert.throws(() => deleteAgent("user-b", "agent-doomed"), /Agent not found/);
  assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-doomed-a'").get().agentId, "agent-doomed");
  assert.deepEqual(deleteAgent("user-a", "agent-doomed"), { deleted: true });
  assert.equal(db.prepare("SELECT id FROM agents WHERE id = 'agent-doomed'").get(), undefined);
  assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-doomed-a'").get().agentId, null);
  assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-doomed-b'").get().agentId, null);
  // History survives.
  assert.ok(db.prepare("SELECT id FROM conversations WHERE id = 'conv-doomed-a'").get());
});

// --- routes ---------------------------------------------------------------
const express = (await import("express")).default;
const chatRouter = (await import("../routes/chat.js")).default;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.session = { userId: req.headers["x-test-user"] }; next(); });
app.use("/api/chat", chatRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api/chat`;
const call = async (method, path, body, userId = "user-a") => {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", "x-test-user": userId },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
};

try {
  await checkAsync("GET /conversations enriches agentAvailable without leaking agent names", async () => {
    const { status, data } = await call("GET", "/conversations");
    assert.equal(status, 200);
    const byId = Object.fromEntries(data.map((c) => [c.id, c]));
    assert.equal(byId["conv-a1"].agentAvailable, true);
    assert.equal(byId["conv-dead"].agentAvailable, false);
    assert.equal(byId["conv-inaccessible"].agentAvailable, false);
    assert.equal(byId["conv-plain"].agentAvailable, false);
    assert.ok(!JSON.stringify(data).includes("B Secret Agent"));
    assert.ok(!JSON.stringify(data).includes("A One"), "list rows carry no agent name at all");
  });

  await checkAsync("GET messages enriches conversation.agentAvailable without leaking the name", async () => {
    const dead = await call("GET", "/conversations/conv-inaccessible/messages");
    assert.equal(dead.status, 200);
    assert.equal(dead.data.conversation.agentAvailable, false);
    assert.ok(!JSON.stringify(dead.data).includes("B Secret Agent"));
    const healthy = await call("GET", "/conversations/conv-a1/messages");
    assert.equal(healthy.data.conversation.agentAvailable, true);
  });

  await checkAsync("POST old chat with dead agent: plain fallback, notice returned, binding cleared", async () => {
    const { status, data } = await call("POST", "/message", {
      conversationId: "conv-dead", agentId: "agent-deleted-long-ago", content: "hello again",
    });
    // 503 = reached the (unconfigured) provider as plain chat, not a 404.
    assert.equal(status, 503);
    assert.equal(data.agentId, null);
    assert.equal(data.agentNotice, AGENT_UNAVAILABLE_NOTICE);
    assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-dead'").get().agentId, null);
  });

  await checkAsync("POST old chat with no posted agent: stored inaccessible agent cleared + notice", async () => {
    const { status, data } = await call("POST", "/message", {
      conversationId: "conv-inaccessible", content: "hello again",
    });
    assert.equal(status, 503);
    assert.equal(data.agentId, null);
    assert.equal(data.agentNotice, AGENT_UNAVAILABLE_NOTICE);
    assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-inaccessible'").get().agentId, null);
  });

  await checkAsync("POST valid different agent: rebind persisted, agentId returned, no notice", async () => {
    const { status, data } = await call("POST", "/message", {
      conversationId: "conv-a1", agentId: "agent-a2", content: "switch agent",
    });
    assert.equal(status, 503);
    assert.equal(data.agentId, "agent-a2");
    assert.equal(data.agentNotice, null);
    assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-a1'").get().agentId, "agent-a2");
  });

  await checkAsync("POST stale id in healthy chat: falls back to conversation agent, binding untouched", async () => {
    const { status, data } = await call("POST", "/message", {
      conversationId: "conv-a1", agentId: "stale-id", content: "hi",
    });
    assert.equal(status, 503);
    assert.equal(data.agentId, "agent-a2");
    assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-a1'").get().agentId, "agent-a2");
  });

  await checkAsync("POST inaccessible non-conversation agent: still 404; new dead id: still 404", async () => {
    const foreign = await call("POST", "/message", {
      conversationId: "conv-a1", agentId: "agent-b1", content: "hi",
    });
    assert.equal(foreign.status, 404);
    const fresh = await call("POST", "/message", { agentId: "agent-deleted-long-ago", content: "hi" });
    assert.equal(fresh.status, 404);
  });

  await checkAsync("POST foreign conversation: 404 and its binding is untouched", async () => {
    const { status } = await call("POST", "/message", {
      conversationId: "conv-foreign", agentId: "agent-a1", content: "hi",
    });
    assert.equal(status, 404);
    assert.equal(db.prepare("SELECT agentId FROM conversations WHERE id = 'conv-foreign'").get().agentId, "agent-b1");
  });
} finally {
  server.close();
}

console.log(`\n${passed} checks passed.`);
