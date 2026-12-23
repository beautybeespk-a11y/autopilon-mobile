import { Router } from "express";
import db from "../db.js";
import { requireAuth, cryptoRandom, logActivity } from "../middleware.js";
import { providerStatus, listProviderOptions } from "../ai/provider.js";
import { handleIncomingMessage } from "../orchestrator/conversationService.js";
import { aiRateLimit, aiConcurrencyLimit } from "../orchestrator/rateLimiter.js";
import { resolveMessageAgentId, isAgentAvailable } from "../orchestrator/chatAgentResolution.js";
import { renameConversation, deleteConversation } from "../orchestrator/conversationAdmin.js";

const router = Router();
router.use(requireAuth);
const aiLimiter = aiRateLimit();
const aiConcurrency = aiConcurrencyLimit();

router.get("/provider-status", (req, res) => res.json(providerStatus()));
router.get("/provider-options", (req, res) => res.json(listProviderOptions()));

// List conversations for the signed-in user. Each row carries
// agentAvailable (boolean only — never the agent's name) so clients can
// tell an old chat whose agent was deleted / is no longer accessible
// apart from a plain chat, without learning anything about that agent.
router.get("/conversations", (req, res) => {
  const rows = db.prepare(
    "SELECT id, title, agentId, createdAt, updatedAt FROM conversations WHERE userId = ? ORDER BY updatedAt DESC"
  ).all(req.session.userId);
  res.json(rows.map((row) => ({ ...row, agentAvailable: isAgentAvailable(req.session.userId, row.agentId) })));
});

// Rename a conversation from the chat-history sidebar.
router.patch("/conversations/:id", (req, res) => {
  const result = renameConversation(db, req.session.userId, req.params.id, req.body?.title);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ ok: true, id: result.id, title: result.title });
});

// Delete a conversation (and, via ON DELETE CASCADE, its messages) from
// the chat-history sidebar. WhatsApp-linked conversations are refused —
// see conversationAdmin.js.
router.delete("/conversations/:id", (req, res) => {
  const result = deleteConversation(db, req.session.userId, req.params.id);
  if (result.error) return res.status(result.status).json({ error: result.error });
  logActivity(db, req.session.userId, "conversation_deleted", `Deleted "${result.title}"`);
  res.json({ ok: true, id: result.id });
});

router.get("/conversations/:id/messages", (req, res) => {
  const conv = db.prepare("SELECT * FROM conversations WHERE id = ? AND userId = ?").get(req.params.id, req.session.userId);
  if (!conv) return res.status(404).json({ error: "Conversation not found" });
  const msgs = db.prepare("SELECT id, role, content, createdAt, meta FROM messages WHERE conversationId = ? ORDER BY createdAt ASC").all(conv.id);
  const parsed = msgs.map((m) => ({ ...m, meta: m.meta ? JSON.parse(m.meta) : null }));
  // agentAvailable lets the client adopt the conversation's agent only
  // when it is still usable, and drop to plain chat + a notice for an old
  // chat whose agent is gone — boolean only, no agent name is exposed.
  res.json({
    conversation: { ...conv, agentAvailable: isAgentAvailable(req.session.userId, conv.agentId) },
    messages: parsed,
  });
});

// Send a message. Creates a conversation if none supplied.
router.post("/message", aiLimiter, aiConcurrency, async (req, res) => {
  const { conversationId, content, agentId, attachmentTitle, attachmentText, attachmentImageId, attachmentFileId } = req.body || {};
  const hasAttachment = Boolean(attachmentTitle && (attachmentText || attachmentImageId || attachmentFileId));
  // Temporary diagnostic — remove once image attachments are confirmed
  // working end-to-end. Shows exactly what the client sent for this field,
  // without dumping the (large) attachmentText/body itself.
  console.log("[chat/message] attachment fields:", {
    attachmentTitle: attachmentTitle || null,
    hasAttachmentText: Boolean(attachmentText),
    attachmentImageId: attachmentImageId || null,
    hasAttachment,
  });
  if (!content?.trim() && !hasAttachment) return res.status(400).json({ error: "Message content is required." });
  const now = new Date().toISOString();
  const userId = req.session.userId;

  // A real, previously-exploitable cross-tenant gap: this route accepted
  // any agentId with no ownership/org-membership check at all, so any
  // authenticated user could chat "as" another org's agent — and since
  // orchestrate() enforces that agent's own org's quota/spend limit, the
  // caller was effectively spending/consuming a stranger's org's AI budget.
  // Confirmed exploitable (a non-member blocked by another org's spend
  // limit) before this check existed. 404, not 403, to match every other
  // agent-access check in the app — never confirm an unauthorized agentId
  // actually exists.
  // Round 58: resolveMessageAgentId keeps that same 404 for a genuine
  // authorization refusal, but when the posted id doesn't exist in the DB
  // at all (a stale client-side selection — the dropdown never re-syncs to
  // the open conversation) AND the message continues an existing
  // conversation the user owns, it falls back to that conversation's own
  // stored agentId instead of failing the whole turn with "Agent not
  // found". The fallback is logged so a stale selection is still visible.
  //
  // Old chats: resolve whenever a conversationId is present, even with no
  // posted agentId — an old chat whose stored agent was deleted or became
  // inaccessible resolves to plain chat with a notice (instead of 404ing
  // forever), a valid posted agent that differs rebinds the conversation,
  // and the dead binding is cleared (persisted null) so the next open is
  // clean. The response always carries the effective agentId +
  // agentNotice so clients adopt exactly what the server used.
  let effectiveAgentId = agentId || null;
  let agentNotice = null;
  let rebindConversation = false;
  if (agentId || conversationId) {
    const resolved = resolveMessageAgentId({ userId, agentId, conversationId });
    if (resolved.error) return res.status(404).json({ error: resolved.error });
    effectiveAgentId = resolved.agentId;
    agentNotice = resolved.notice || null;
    // Persist a rebind to a newly picked valid agent, or a null clearing
    // a dead/inaccessible stored agent. A plain message in a healthy
    // agent chat (no flags) leaves the stored binding untouched.
    rebindConversation = Boolean(resolved.rebind || resolved.agentUnavailable);
    if (resolved.fellBack) console.warn("[chat/message] posted agentId stale/unavailable — fell back", { userId, postedAgentId: agentId || null, conversationId, agentId: effectiveAgentId, agentUnavailable: Boolean(resolved.agentUnavailable) });
  }

  let convId = conversationId;
  if (!convId) {
    convId = cryptoRandom();
    const title = (content?.trim() || attachmentTitle || "New conversation").slice(0, 48);
    db.prepare("INSERT INTO conversations (id, userId, agentId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .run(convId, userId, effectiveAgentId, title, now, now);
    logActivity(db, userId, "conversation_started", `Started "${title}"`);
  } else {
    const owns = db.prepare("SELECT id FROM conversations WHERE id = ? AND userId = ?").get(convId, userId);
    if (!owns) return res.status(404).json({ error: "Conversation not found" });
    // Only after ownership is proven: persist the rebind / cleared null.
    // A foreign conversation never gets its binding touched (it 404s
    // above, and the resolver never falls back for one either).
    if (rebindConversation) {
      db.prepare("UPDATE conversations SET agentId = ? WHERE id = ? AND userId = ?")
        .run(effectiveAgentId, convId, userId);
    }
  }

  try {
    const { reply, trace, toolResults, confirmation, assistantMessageId } = await handleIncomingMessage({
      userId, agentId: effectiveAgentId, conversationId: convId, content: content || "",
      attachmentTitle: hasAttachment ? attachmentTitle : null,
      attachmentText: hasAttachment ? attachmentText : null,
      attachmentImageId: hasAttachment ? attachmentImageId : null,
      attachmentFileId: hasAttachment ? attachmentFileId : null,
    });
    res.json({ conversationId: convId, reply, trace, toolResults, confirmation, assistantMessageId, agentId: effectiveAgentId, agentNotice });
  } catch (err) {
    // Logged so the real cause is visible in the server terminal — the
    // client only ever sees a generic "AI provider returned an error."
    // agentId/agentNotice ride along on errors too: a rebind/clear was
    // already persisted above, so the client should adopt it even when
    // the provider then fails the turn.
    console.error("[chat/message] error:", err);
    if (err.code === "PROVIDER_NOT_CONFIGURED") {
      return res.status(503).json({ error: "AI provider not configured", detail: err.detail, conversationId: convId, agentId: effectiveAgentId, agentNotice });
    }
    res.status(502).json({ error: "The AI provider returned an error.", detail: err.message, conversationId: convId, agentId: effectiveAgentId, agentNotice });
  }
});

// Called by the chat UI right after a confirmation card is resolved
// (approved/rejected) — without this, the message's stored meta.confirmation
// stays frozen at "pending" forever, so a page refresh keeps showing the
// same card even though the underlying action already ran.
router.patch("/messages/:id/confirmation", (req, res) => {
  const { resolution } = req.body || {}; // "approved" | "rejected" | "error"
  const message = db.prepare(
    `SELECT m.* FROM messages m JOIN conversations c ON c.id = m.conversationId
     WHERE m.id = ? AND c.userId = ?`
  ).get(req.params.id, req.session.userId);
  if (!message) return res.status(404).json({ error: "Message not found" });

  const meta = JSON.parse(message.meta || "{}");
  meta.confirmation = meta.confirmation ? { ...meta.confirmation, resolution } : null;
  db.prepare("UPDATE messages SET meta = ? WHERE id = ?").run(JSON.stringify(meta), message.id);
  res.json({ ok: true });
});

export default router;
