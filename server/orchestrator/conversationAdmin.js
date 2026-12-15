// Rename / delete for chat-history conversations (sidebar redesign,
// step 1). Ownership is enforced in every query — another user's
// conversation id resolves as "not found", matching the rest of the
// chat routes, so existence is never confirmed across accounts.

export const MAX_CONVERSATION_TITLE = 120;

export function renameConversation(db, userId, conversationId, rawTitle) {
  const title = String(rawTitle || "").replace(/\s+/g, " ").trim();
  if (!title) return { error: "Title cannot be empty.", status: 400 };
  if (title.length > MAX_CONVERSATION_TITLE) {
    return { error: `Title must be ${MAX_CONVERSATION_TITLE} characters or fewer.`, status: 400 };
  }
  const result = db
    .prepare("UPDATE conversations SET title = ? WHERE id = ? AND userId = ?")
    .run(title, conversationId, userId);
  if (result.changes === 0) return { error: "Conversation not found", status: 404 };
  return { ok: true, id: conversationId, title };
}

export function deleteConversation(db, userId, conversationId) {
  const conversation = db
    .prepare("SELECT id, title FROM conversations WHERE id = ? AND userId = ?")
    .get(conversationId, userId);
  if (!conversation) return { error: "Conversation not found", status: 404 };

  // WhatsApp threads share this table: whatsapp_conversations.conversationId
  // points here with ON DELETE CASCADE, so deleting a linked conversation
  // would silently sever the customer's WhatsApp history. Refuse instead —
  // the sidebar only manages web chats.
  const whatsappLink = db
    .prepare("SELECT id FROM whatsapp_conversations WHERE conversationId = ?")
    .get(conversationId);
  if (whatsappLink) {
    return {
      error: "This conversation is linked to WhatsApp and can't be deleted from chat history.",
      status: 409,
    };
  }

  // messages.conversationId is ON DELETE CASCADE (foreign_keys = ON in
  // db.js), so the thread's messages go with the conversation row.
  db.prepare("DELETE FROM conversations WHERE id = ? AND userId = ?").run(conversationId, userId);
  return { ok: true, id: conversationId, title: conversation.title };
}
