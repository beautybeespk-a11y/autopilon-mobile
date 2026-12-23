// Resolving which agent a chat message is addressed to — and what to do
// when the id the client posted no longer resolves.
//
// Round 58 — the intermittent "AI provider not configured — Agent not
// found" the owner saw in the chat UI. That banner text is misleading twice
// over, and both halves have a fix (the client half is in Chat.jsx):
//
//  1. The provider was never the problem. The chat route answers any
//     failure of POST /api/chat/message with that banner — the API helper
//     turns the response's `error` field into err.message, and the client
//     renders it under "AI provider not configured — …" for EVERY status,
//     not just the 503 a genuinely unconfigured provider returns. A 404
//     { error: "Agent not found" } therefore shows up as "AI provider not
//     configured — Agent not found", and the owner reasonably concludes his
//     AI key is missing when it is fine.
//
//  2. The 404 itself fires when the posted agentId doesn't exist or the
//     user can't access it (routes/chat.js). Both chat clients post the
//     dropdown's currently-selected agent id — defaulting to the first
//     agent in the /agents list, and never re-synced to the conversation
//     actually open — so a stale selection (long-lived session, app
//     restart, an agent renamed/replaced since the list was loaded) 404s
//     the whole turn even though the conversation itself is fine and its
//     own agent was validated when the conversation was created.
//
// The fix here: when the posted id doesn't exist in the DB at all AND the
// message continues an existing conversation the user owns, fall back to
// that conversation's own stored agentId (still access-checked) instead of
// failing the turn. Deliberately NOT a fallback when the agent EXISTS but
// the user can't access it — that is a genuine authorization refusal and
// stays a 404, so this can never be used to reach another org's agent.
// New conversations have no conversation to fall back to and keep the 404.
//
// Old chats (the agent itself is gone): a very old conversation can point
// at an agent that was since deleted, or that the user can no longer
// access (e.g. removed from its org/workspace). Posting that same id —
// which is exactly what a client that adopted the conversation's agentId
// does — used to 404 every turn forever, making the chat unusable. Now,
// when the dead/inaccessible id IS the owned conversation's own agent (or
// the posted id is missing entirely and the conversation's agent is also
// gone/inaccessible/absent), the turn continues as plain chat
// ({ agentId: null, fellBack, agentUnavailable, notice }) and the route
// clears the dead binding, so the chat works and the user is told why.
// The authorization line is unchanged: an existing-but-inaccessible agent
// that is NOT the conversation's own agent still 404s, a dead id on a NEW
// conversation still 404s, and a conversation the user doesn't own never
// supplies a fallback of any kind. The notice deliberately names no agent
// — the agent may belong to an org the user left, and its name is not
// theirs to learn from this response.
import db from "../db.js";
import { canAccessAgent } from "./agentManager.js";

export const AGENT_UNAVAILABLE_NOTICE =
  "That agent is no longer available, so you're continuing as plain chat without an agent. Pick another agent anytime to use its tools.";

function plainFallback() {
  return {
    agentId: null,
    fellBack: true,
    agentUnavailable: true,
    notice: AGENT_UNAVAILABLE_NOTICE,
  };
}

// Whether this user could chat with that agent right now: it exists AND
// they can access it. Used to enrich conversation payloads with
// `agentAvailable` — a boolean only, never the agent's name, so a dead or
// foreign agent leaks nothing.
export function isAgentAvailable(userId, agentId) {
  if (!agentId) return false;
  const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
  return Boolean(agent && canAccessAgent(userId, agent));
}

export function resolveMessageAgentId({ userId, agentId, conversationId }) {
  // The conversation only counts if the posting user owns it — a foreign
  // or unknown conversation can never supply (or clear) a fallback.
  const conv = conversationId
    ? db
        .prepare("SELECT agentId FROM conversations WHERE id = ? AND userId = ?")
        .get(conversationId, userId)
    : null;
  const convAgentId = conv?.agentId || null;

  // No agent requested: plain chat, no tools. The one exception is an old
  // chat whose stored agent is dead/inaccessible — the client has already
  // dropped to plain, so say so and let the route clear the dead binding
  // instead of leaving it to trip the next open.
  if (!agentId) {
    if (conv && convAgentId && !isAgentAvailable(userId, convAgentId)) {
      return plainFallback();
    }
    return { agentId: null };
  }

  const agent = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
  if (agent && canAccessAgent(userId, agent)) {
    // A valid posted agent wins. If it differs from the conversation's
    // stored agent (the user picked a different one, or the stored one is
    // dead/absent), flag it so the route rebinds the conversation —
    // otherwise the next open would resurrect the old selection.
    if (conv && convAgentId !== agentId) return { agentId, rebind: true };
    return { agentId };
  }

  // The agent exists but this user can't use it. If it is the owned
  // conversation's own agent, access was lost after the chat was created:
  // continue plain rather than bricking the chat. Any other inaccessible
  // agent is a genuine authorization refusal and stays a 404.
  if (agent) {
    if (conv && convAgentId === agentId) return plainFallback();
    return { error: "Agent not found" };
  }

  // The posted id doesn't exist at all — most likely a stale client-side
  // selection, or the conversation's agent was deleted. A new (or foreign)
  // conversation has nothing to fall back to and keeps the 404.
  if (!conv) return { error: "Agent not found" };
  // The conversation itself already knows its agent; use it if it is
  // still usable (the round-58 stale-selection case).
  if (convAgentId && isAgentAvailable(userId, convAgentId)) {
    return { agentId: convAgentId, fellBack: true };
  }
  // The conversation's agent is missing/inaccessible too (or it never had
  // one): the chat itself is still the user's, so continue as plain chat.
  return plainFallback();
}
