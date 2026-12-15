import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Check, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { cleanTitle, filterConversations, groupConversations } from "../lib/conversationGroups.js";

// Chat-history sidebar (step 1 of the chat interface redesign).
// Quiet, muted, grouped by day — modelled on the Muse / ChatGPT sidebars.
// The chat thread itself is deliberately untouched; that is step 2.

function ConversationRow({ conversation, agentName, active, onOpen, onRename, onDelete }) {
  const [mode, setMode] = useState("idle"); // idle | renaming | confirming-delete
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const inputRef = useRef(null);
  const title = cleanTitle(conversation.title);

  useEffect(() => {
    if (mode === "renaming") {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [mode]);

  const startRename = () => {
    setDraft(title);
    setError(null);
    setMode("renaming");
  };

  const submitRename = async () => {
    const next = draft.trim();
    if (!next || next === title) return setMode("idle");
    setBusy(true);
    try {
      await onRename(conversation.id, next);
      setMode("idle");
    } catch (err) {
      setError(err.message || "Could not rename.");
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async () => {
    setBusy(true);
    try {
      await onDelete(conversation.id);
      // Row unmounts on success; no state reset needed.
    } catch (err) {
      setError(err.message || "Could not delete.");
      setMode("idle");
      setBusy(false);
    }
  };

  if (mode === "renaming") {
    return (
      <div className="rounded-lg bg-elevated px-2 py-1.5">
        <div className="flex items-center gap-1">
          <input
            ref={inputRef}
            value={draft}
            disabled={busy}
            maxLength={120}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitRename();
              if (e.key === "Escape") setMode("idle");
            }}
            className="min-w-0 flex-1 rounded-md border border-line bg-bg px-2 py-1 text-sm text-ink outline-none focus:border-accent"
            aria-label="Conversation title"
          />
          <button onClick={submitRename} disabled={busy} title="Save title" className="rounded-md p-1.5 text-muted hover:bg-surface hover:text-ink disabled:opacity-40">
            <Check size={14} />
          </button>
          <button onClick={() => setMode("idle")} disabled={busy} title="Cancel" className="rounded-md p-1.5 text-muted hover:bg-surface hover:text-ink disabled:opacity-40">
            <X size={14} />
          </button>
        </div>
        {error && <p className="px-1 pt-1 text-xs text-red-500">{error}</p>}
      </div>
    );
  }

  if (mode === "confirming-delete") {
    return (
      <div className="rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2">
        <p className="truncate text-sm text-ink">Delete “{title}”?</p>
        <p className="mt-0.5 text-xs text-muted">This removes the whole conversation.</p>
        <div className="mt-2 flex gap-2">
          <button onClick={submitDelete} disabled={busy} className="rounded-md bg-red-500 px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50">
            {busy ? "Deleting…" : "Delete"}
          </button>
          <button onClick={() => setMode("idle")} disabled={busy} className="rounded-md border border-line px-2.5 py-1 text-xs font-medium text-muted hover:text-ink disabled:opacity-50">
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="group relative">
      <button
        onClick={() => onOpen(conversation.id)}
        title={title}
        className={`w-full rounded-lg px-3 py-2 text-left transition-colors ${
          active ? "bg-accent/10" : "hover:bg-elevated"
        }`}
      >
        <span className={`block truncate pr-10 text-sm leading-snug ${active ? "font-medium text-ink" : "text-ink/80"}`}>
          {title}
        </span>
        {agentName && <span className="mt-0.5 block truncate text-xs text-muted">{agentName}</span>}
      </button>
      <div className="absolute right-1.5 top-1.5 flex gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <button
          onClick={startRename}
          title="Rename conversation"
          aria-label={`Rename ${title}`}
          className="rounded-md bg-surface/80 p-1.5 text-muted hover:text-ink"
        >
          <Pencil size={13} />
        </button>
        <button
          onClick={() => { setError(null); setMode("confirming-delete"); }}
          title="Delete conversation"
          aria-label={`Delete ${title}`}
          className="rounded-md bg-surface/80 p-1.5 text-muted hover:text-red-500"
        >
          <Trash2 size={13} />
        </button>
      </div>
      {error && <p className="px-3 pb-1 text-xs text-red-500">{error}</p>}
    </div>
  );
}

export default function ChatHistorySidebar({
  conversations,
  agents,
  agentId,
  onAgentChange,
  activeId,
  onOpen,
  onNew,
  onRename,
  onDelete,
}) {
  const [query, setQuery] = useState("");

  const agentNameFor = useMemo(() => {
    const byId = new Map((agents || []).map((a) => [a.id, a.name]));
    return (conversation) => (conversation.agentId ? byId.get(conversation.agentId) || null : null);
  }, [agents]);

  const sections = useMemo(
    () => groupConversations(filterConversations(conversations, query, agentNameFor)),
    [conversations, query, agentNameFor]
  );
  const searching = query.trim().length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <button
        onClick={onNew}
        className="mb-3 flex shrink-0 items-center gap-2 rounded-xl accent-gradient px-3 py-2.5 text-sm font-medium text-white"
      >
        <Plus size={16} /> New conversation
      </button>

      <label className="mb-3 block shrink-0">
        <span className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted"><Bot size={14} /> Agent</span>
        <select
          value={agentId}
          onChange={(e) => onAgentChange(e.target.value)}
          className="w-full rounded-lg border border-line bg-bg px-2.5 py-2 text-sm outline-none focus:border-accent"
        >
          <option value="">Plain chat (no agent, no tools)</option>
          {(agents || []).map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </select>
      </label>

      <div className="relative mb-2 shrink-0">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }}
          placeholder="Search conversations"
          aria-label="Search conversations"
          className="w-full rounded-lg border border-line bg-bg py-2 pl-8 pr-8 text-sm text-ink outline-none placeholder:text-muted focus:border-accent"
        />
        {searching && (
          <button
            onClick={() => setQuery("")}
            title="Clear search"
            aria-label="Clear search"
            className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:text-ink"
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div className="-mr-1 min-h-0 flex-1 overflow-y-auto pr-1">
        {sections.length === 0 && (
          <p className="px-2 py-3 text-xs leading-relaxed text-muted">
            {searching ? `No conversations match “${query.trim()}”.` : "No conversations yet. Start one above."}
          </p>
        )}
        {sections.map((section) => (
          <div key={section.name} className="mb-1">
            <h3 className="px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wider text-muted">
              {section.name}
            </h3>
            <div className="space-y-0.5">
              {section.items.map((conversation) => (
                <ConversationRow
                  key={conversation.id}
                  conversation={conversation}
                  agentName={agentNameFor(conversation)}
                  active={activeId === conversation.id}
                  onOpen={onOpen}
                  onRename={onRename}
                  onDelete={onDelete}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
