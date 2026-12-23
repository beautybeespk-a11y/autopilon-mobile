import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Send, Paperclip, Mic, Square, Sparkles, AlertTriangle, X, FileText, Volume2, Loader2, History, ChevronRight } from "lucide-react";
import { api } from "../lib/api.js";
import ToolActivity from "../components/ToolActivity.jsx";
import ChatHistorySidebar from "../components/ChatHistorySidebar.jsx";

const MAX_SPEAKABLE_CHARS = 4000; // mirrors server/routes/voice.js's /speak cap

const SUGGESTED = ["Draft a launch plan for a new product", "Summarize the key risks in a project", "Brainstorm names for an AI agent"];

// Collapsed by default to one quiet line; expanding shows the full trace
// exactly as before. Auto-opens only when a step failed or is still active,
// so problems are never hidden behind the fold.
function TraceRail({ trace }) {
  const needsAttention = trace?.some((s) => s.type === "error" || s.state === "active");
  const [open, setOpen] = useState(Boolean(needsAttention));
  if (!trace?.length) return null;
  const toolCount = trace.filter((s) => s.type === "tool").length;
  const label = toolCount > 0 ? `Used ${toolCount} tool${toolCount === 1 ? "" : "s"}` : "Agent trace";
  return (
    <div className="mt-2">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex items-center gap-1 rounded-md px-1 py-0.5 text-xs text-muted hover:text-ink"
      >
        <ChevronRight size={13} className={`transition-transform ${open ? "rotate-90" : ""}`} />
        {label}
      </button>
      {open && (
        <div className="mt-1.5">
          <ToolActivity steps={trace} />
        </div>
      )}
    </div>
  );
}

function isDeleteAction(toolName) {
  return toolName === "delete_memory" || toolName === "delete_saved_research" || toolName === "delete_file";
}

const META_ACTION_TOOLS = new Set(["create_campaign", "update_campaign", "pause_campaign", "resume_campaign"]);

function ConfirmationCard({ confirmation, onResolve }) {
  const [busy, setBusy] = useState(false);
  if (!confirmation) return null;

  // Already resolved (either in this session or from a previous page load,
  // persisted server-side) — show what happened instead of stale buttons.
  if (confirmation.resolution) {
    const label =
      confirmation.resolution === "approved" ? "Approved" :
      confirmation.resolution === "rejected" ? "Rejected" : "Could not be resolved";
    return (
      <div className="mt-2 rounded-xl border border-line bg-elevated px-3 py-2 text-xs text-muted">{label}.</div>
    );
  }

  const resolve = async (approved) => {
    setBusy(true);
    try {
      const path = `/confirmations/${confirmation.confirmationId}/${approved ? "approve" : "reject"}`;
      const outcome = await api.post(path, {});
      onResolve(outcome, approved);
    } catch (err) {
      // A 409/410 here means someone (possibly this same user, on an earlier
      // load) already resolved it — treat that as resolved, not as a fresh error.
      const alreadyHandled = err.status === 409 || err.status === 410;
      onResolve(alreadyHandled ? { status: "completed", alreadyHandled: true } : { error: err.message }, approved);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-2 rounded-xl border border-amber-400/30 bg-amber-400/10 p-3">
      <p className="text-sm text-amber-600 dark:text-amber-400">Waiting for your approval to continue.</p>
      <div className="mt-2 flex gap-2">
        <button
          disabled={busy}
          onClick={() => resolve(true)}
          className="rounded-lg accent-gradient px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
        >
          {isDeleteAction(confirmation.toolName) ? "Delete" : "Approve"}
        </button>
        <button
          disabled={busy}
          onClick={() => resolve(false)}
          className="rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-muted hover:text-ink disabled:opacity-50"
        >
          {isDeleteAction(confirmation.toolName) ? "Cancel" : META_ACTION_TOOLS.has(confirmation.toolName) ? "Cancel" : "Reject"}
        </button>
      </div>
    </div>
  );
}

// Fetches TTS audio for one message's text on demand rather than eagerly
// for every message in the thread — playing is a deliberate user action
// (or, when autoPlay is on, limited to the single reply that just arrived),
// so there's no reason to burn API calls speaking messages nobody asked to
// hear.
function SpeakButton({ text, voiceSettings, autoPlay, onAutoPlayed }) {
  const [state, setState] = useState("idle"); // idle | loading | playing | error
  const audioRef = useRef(null);

  const stop = () => {
    audioRef.current?.pause();
    audioRef.current = null;
    setState("idle");
  };

  const play = async () => {
    if (state === "loading") return;
    if (state === "playing") return stop();
    setState("loading");
    try {
      const blob = await api.postBlob("/voice/speak", {
        text, voice: voiceSettings?.voice, speed: voiceSettings?.speed,
      });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.volume = voiceSettings?.volume ?? 1;
      audio.onended = () => { setState("idle"); URL.revokeObjectURL(url); };
      audioRef.current = audio;
      await audio.play();
      setState("playing");
    } catch {
      setState("error");
    }
  };

  useEffect(() => {
    if (autoPlay) { play(); onAutoPlayed?.(); }
    return () => audioRef.current?.pause();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPlay]);

  if (text.length > MAX_SPEAKABLE_CHARS) return null;
  return (
    <button
      onClick={play}
      title={state === "playing" ? "Stop" : "Play reply aloud"}
      className={`mt-1.5 flex items-center gap-1 rounded-lg px-1.5 py-1 text-xs ${state === "playing" ? "text-accent" : "text-muted hover:text-ink"}`}
    >
      {state === "loading" ? <Loader2 size={13} className="animate-spin" /> : <Volume2 size={13} />}
      {state === "error" ? "Couldn't play" : null}
    </button>
  );
}

export default function Chat() {
  const location = useLocation();
  const [conversations, setConversations] = useState([]);
  const [agents, setAgents] = useState([]);
  const [agentId, setAgentId] = useState("");
  const [activeId, setActiveId] = useState(null);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [providerErr, setProviderErr] = useState(null);
  // Round 58 — non-provider chat errors (e.g. "Agent not found") used to
  // be rendered under the provider banner above, which misled the owner
  // into thinking his AI key was missing when it was fine. Only a real
  // 503 (provider misconfigured) may use that banner; everything else
  // gets this neutral one.
  const [chatErr, setChatErr] = useState(null);
  // Old chats: the conversation's agent was deleted / is no longer
  // accessible, so the chat continues as plain chat. Shown as a neutral
  // notice (not an error) until the user picks another agent.
  const [agentNotice, setAgentNotice] = useState(null);
  const [attachment, setAttachment] = useState(null); // { title, extractedText, note } | { title, isImage, id, previewUrl }
  const [attachUploading, setAttachUploading] = useState(false);
  const [attachError, setAttachError] = useState(null);
  const [voiceSettings, setVoiceSettings] = useState(null);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceError, setVoiceError] = useState(null);
  const [justRepliedId, setJustRepliedId] = useState(null); // triggers exactly one autoplay, for the reply that just arrived
  const [showHistory, setShowHistory] = useState(false); // mobile drawer; sidebar is always visible on lg+
  const scrollRef = useRef(null);
  const activeIdRef = useRef(null); // mirror for the initial agents load below
  const fileInputRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recordingTimerRef = useRef(null);

  useEffect(() => {
    api.get("/voice/settings").then(setVoiceSettings).catch(() => {});
  }, []);

  const loadConversations = () => api.get("/chat/conversations").then(setConversations).catch(() => {});

  useEffect(() => {
    loadConversations();
    // Deep link (onboarding first check-in, 9am push): ?agentId=&prompt=
    // must open THAT agent and run the prompt with it — previously the
    // prompt was sent before agents loaded, as plain chat with no tools.
    const params = new URLSearchParams(location.search);
    const deepAgentId = params.get("agentId");
    const deepPrompt = params.get("prompt") || location.state?.prompt;
    api.get("/agents").then((list) => {
      setAgents(list);
      const chosen = deepAgentId && list.some((a) => a.id === deepAgentId) ? deepAgentId : null;
      if (chosen) setAgentId(chosen);
      // Default to the user's first agent (so tools are available out of the
      // box) rather than silently landing on the no-agent/no-tools option.
      // Not if a conversation was opened meanwhile: opening adopts its
      // agent (or plain for a dead/plain chat) and must not be overridden.
      else if (list.length && !agentId && !activeIdRef.current) setAgentId(list[0].id);
      if (deepPrompt) send(deepPrompt, chosen || undefined);
    }).catch(() => { if (deepPrompt) send(deepPrompt); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { scrollRef.current?.scrollTo(0, scrollRef.current.scrollHeight); }, [messages, sending]);

  useEffect(() => () => stopRecordingTimer(), []);

  const openConversation = async (id) => {
    activeIdRef.current = id;
    setActiveId(id);
    setShowHistory(false);
    setAgentNotice(null);
    const d = await api.get(`/chat/conversations/${id}/messages`);
    setMessages(d.messages.map((m) => ({ ...m, ...(m.meta || {}) })));
    // Round 58 — the dropdown never re-synced to the conversation actually
    // open: messages were posted with whatever agent the dropdown held,
    // which is how a stale selection 404'd a whole turn as "Agent not
    // found" (the server now falls back to the conversation's agent, but
    // the client should post the right id in the first place).
    //
    // Old chats: adopt the conversation's agentId ONLY if it is still in
    // the agents list (and the server says it is available). A dead id
    // adopted blindly is not even a dropdown option, and posting it used
    // to 404 every turn — drop to plain chat with a notice instead; the
    // server clears the dead binding on the next message. A plain chat
    // (no agentId) selects plain, so sending doesn't silently rebind it
    // to whatever the dropdown happened to hold.
    let list = agents;
    if (!list.length) {
      // Agents may not have loaded yet — fetch before judging the id, so
      // a healthy agent isn't mistaken for a dead one.
      try { list = await api.get("/agents"); setAgents(list); } catch { list = []; }
    }
    const convAgentId = d.conversation?.agentId;
    if (convAgentId && d.conversation.agentAvailable !== false && list.some((a) => a.id === convAgentId)) {
      setAgentId(convAgentId);
    } else if (convAgentId) {
      setAgentId("");
      setAgentNotice("That agent is no longer available, so you're continuing as plain chat without an agent. Pick another agent anytime to use its tools.");
    } else {
      setAgentId("");
    }
  };

  const clearAttachment = () => {
    setAttachment((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  };

  const newConversation = () => { activeIdRef.current = null; setActiveId(null); setMessages([]); setProviderErr(null); setChatErr(null); setAgentNotice(null); clearAttachment(); setShowHistory(false); };

  // Picking an agent (or plain) by hand settles the question the notice
  // was about — clear it.
  const onAgentChange = (id) => { setAgentId(id); setAgentNotice(null); };

  const renameConversation = async (id, title) => {
    const result = await api.patch(`/chat/conversations/${id}`, { title });
    setConversations((list) => list.map((c) => (c.id === id ? { ...c, title: result.title } : c)));
  };

  const deleteConversation = async (id) => {
    await api.del(`/chat/conversations/${id}`);
    setConversations((list) => list.filter((c) => c.id !== id));
    if (activeId === id) newConversation();
  };

  const onPickFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setAttachError(null);
    setAttachUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const result = await api.upload("/research/knowledge/upload", formData);
      const isImage = result.type === "image";
      // Local object URL for an instant thumbnail — no need to round-trip
      // the file back from the server just to preview what was just picked.
      setAttachment({
        title: result.title,
        isImage,
        id: result.id,
        previewUrl: isImage ? URL.createObjectURL(file) : null,
        extractedText: result.extractedText || "",
        note: result.note,
      });
    } catch (err) {
      setAttachError(err.message || "Upload failed.");
    } finally {
      setAttachUploading(false);
    }
  };

  const stopRecordingTimer = () => {
    clearInterval(recordingTimerRef.current);
    recordingTimerRef.current = null;
  };

  // discard=true is the Cancel path — stops the recorder and throws the
  // audio away instead of sending it for transcription.
  const stopRecording = (discard = false) => {
    const recorder = mediaRecorderRef.current;
    if (!recorder) return;
    if (discard) recorder.__discard = true;
    if (recorder.state !== "inactive") recorder.stop();
    recorder.stream.getTracks().forEach((t) => t.stop());
  };

  const startRecording = async () => {
    setVoiceError(null);
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setVoiceError("Microphone permission was denied. Allow microphone access in your browser to use voice input.");
      return;
    }
    const recorder = new MediaRecorder(stream);
    audioChunksRef.current = [];
    recorder.ondataavailable = (e) => { if (e.data.size > 0) audioChunksRef.current.push(e.data); };
    recorder.onstop = async () => {
      stopRecordingTimer();
      setRecording(false);
      setRecordingSeconds(0);
      if (recorder.__discard || !audioChunksRef.current.length) return;
      const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || "audio/webm" });
      setTranscribing(true);
      try {
        const formData = new FormData();
        formData.append("audio", blob, "voice-message.webm");
        if (agentId) formData.append("agentId", agentId);
        if (activeId) formData.append("conversationId", activeId);
        const result = await api.upload("/voice/transcribe", formData);
        // Transcript lands in the composer for review/edit, never auto-sent —
        // the user still has to hit Send, same as typed text.
        setInput((prev) => (prev ? `${prev} ${result.text}` : result.text));
      } catch (err) {
        setVoiceError(err.status === 503 ? (err.detail || "Voice input is not configured.") : (err.message || "Couldn't transcribe that recording."));
      } finally {
        setTranscribing(false);
      }
    };
    mediaRecorderRef.current = recorder;
    recorder.start();
    setRecording(true);
    setRecordingSeconds(0);
    recordingTimerRef.current = setInterval(() => setRecordingSeconds((s) => s + 1), 1000);
  };

  const send = async (text, overrideAgentId) => {
    const content = (text ?? input).trim();
    const hasAttachment = Boolean(attachment);
    if ((!content && !hasAttachment) || sending) return;
    setInput("");
    setProviderErr(null);
    setChatErr(null);
    const displayContent = hasAttachment ? `📎 ${attachment.title}${content ? `\n\n${content}` : ""}` : content;
    setMessages((m) => [...m, { id: "tmp-" + Date.now(), role: "user", content: displayContent }]);
    setSending(true);
    const attachmentPayload = hasAttachment
      ? attachment.isImage
        ? { attachmentTitle: attachment.title, attachmentImageId: attachment.id }
        : { attachmentTitle: attachment.title, attachmentText: attachment.extractedText }
      : {};
    clearAttachment();
    try {
      const d = await api.post("/chat/message", { conversationId: activeId, content, agentId: overrideAgentId || agentId || undefined, ...attachmentPayload });
      setActiveId(d.conversationId);
      // Adopt exactly what the server resolved: a fallback to the
      // conversation's agent, a rebind to a newly picked one, or plain
      // chat (agentId null) with a notice when the old agent is gone.
      if ("agentId" in d) setAgentId(d.agentId || "");
      setAgentNotice(d.agentNotice || null);
      const assistantId = d.assistantMessageId || ("a-" + Date.now());
      setMessages((m) => [
        ...m,
        { id: assistantId, role: "assistant", content: d.reply, trace: d.trace, toolResults: d.toolResults, confirmation: d.confirmation },
      ]);
      if (voiceSettings?.autoPlay) setJustRepliedId(assistantId);
      loadConversations();
    } catch (err) {
      // Round 58 — only a real 503 (provider misconfigured) may use the
      // provider banner; a 404 "Agent not found" (or any other error) is a
      // plain chat error, not a provider problem, and saying so cost the
      // owner days of chasing a key that was fine.
      if (err.status === 503) { setProviderErr(err.detail || "AI provider not configured"); setChatErr(null); }
      else { setProviderErr(null); setChatErr(err.message || "Something went wrong."); }
      if (err.data?.conversationId) setActiveId(err.data.conversationId);
      // A rebind/clear is persisted before the provider runs, so adopt
      // the returned agentId/notice even when the turn itself failed.
      if (err.data && "agentId" in err.data) setAgentId(err.data.agentId || "");
      if (err.data?.agentNotice) setAgentNotice(err.data.agentNotice);
    } finally {
      setSending(false);
    }
  };

  const resolveConfirmation = (messageId) => (outcome, approved) => {
    const resolution = outcome.error ? "error" : approved ? "approved" : "rejected";
    // Persist into the stored message — without this, reloading the page
    // re-reads the original "pending" snapshot and shows stale buttons again.
    api.patch(`/chat/messages/${messageId}/confirmation`, { resolution }).catch(() => {});

    setMessages((m) =>
      m.map((msg) =>
        msg.id === messageId
          ? {
              ...msg,
              confirmation: msg.confirmation ? { ...msg.confirmation, resolution } : null,
              content: outcome.alreadyHandled
                ? msg.content // already had its outcome appended on the original resolve — don't duplicate it
                : outcome.error
                ? `${msg.content}\n\n(Could not resolve: ${outcome.error})`
                : approved
                ? `${msg.content}\n\n${outcome.status === "completed" ? "Done — approved and completed." : `Not completed: ${outcome.error}`}`
                : `${msg.content}\n\nOkay, I won't do that.`,
            }
          : msg
      )
    );
  };

  return (
    <div className="flex h-full min-h-0">
      {/* History — always visible on lg+, slide-over drawer below that
          (previously unreachable on smaller screens). */}
      {showHistory && (
        <button
          aria-label="Close conversation history"
          onClick={() => setShowHistory(false)}
          className="fixed inset-0 z-40 bg-black/40 lg:hidden"
        />
      )}
      <div
        className={`fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] shrink-0 flex-col border-r border-line bg-surface p-3 shadow-soft transition-transform duration-200 lg:static lg:z-auto lg:translate-x-0 lg:shadow-none ${
          showHistory ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <ChatHistorySidebar
          conversations={conversations}
          agents={agents}
          agentId={agentId}
          onAgentChange={onAgentChange}
          activeId={activeId}
          onOpen={openConversation}
          onNew={newConversation}
          onRename={renameConversation}
          onDelete={deleteConversation}
        />
      </div>

      {/* Thread */}
      <div className="flex min-w-0 flex-1 flex-col bg-bg">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2 lg:hidden">
          <button
            onClick={() => setShowHistory(true)}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-muted hover:bg-elevated hover:text-ink"
          >
            <History size={16} /> History
          </button>
        </div>
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {messages.length === 0 && !sending ? (
            <div className="flex h-full flex-col items-center justify-center px-4 text-center">
              <div className="mb-4 grid h-14 w-14 place-items-center rounded-2xl accent-gradient text-white shadow-glow"><Sparkles size={26} /></div>
              <h2 className="font-display text-xl font-semibold">Your AI workspace starts here.</h2>
              <p className="mt-2 max-w-sm text-sm text-muted">Ask questions, create plans, analyze information, and get things done.</p>
              {agentId ? (
                <p className="mt-2 text-xs text-muted">Try: "Create a task called Launch skincare campaign" or "Remember that I sell skincare products."</p>
              ) : null}
              <div className="mt-6 flex flex-col gap-2">
                {SUGGESTED.map((s) => (
                  <button key={s} onClick={() => send(s)} className="rounded-xl border border-line px-4 py-2.5 text-sm text-muted hover:border-accent/40 hover:text-ink">{s}</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto w-full max-w-[800px] space-y-6 px-4 py-6 md:px-6">
              {messages.map((m) => (
                <div key={m.id} className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div className={m.role === "user" ? "max-w-[85%] sm:max-w-[75%]" : "w-full"}>
                    {m.role === "user" ? (
                      <div className="whitespace-pre-wrap break-words rounded-3xl accent-gradient px-4 py-2.5 text-[15px] leading-relaxed text-white">
                        {m.content}
                      </div>
                    ) : (
                      <div className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-ink">
                        {m.content}
                      </div>
                    )}
                    {m.role === "assistant" && <TraceRail trace={m.trace} />}
                    {m.role === "assistant" && m.content && (
                      <SpeakButton
                        text={m.content}
                        voiceSettings={voiceSettings}
                        autoPlay={justRepliedId === m.id}
                        onAutoPlayed={() => setJustRepliedId(null)}
                      />
                    )}
                    {m.role === "assistant" && m.confirmation && (
                      <ConfirmationCard confirmation={m.confirmation} onResolve={resolveConfirmation(m.id)} />
                    )}
                  </div>
                </div>
              ))}
              {sending && (
                <div className="flex justify-start">
                  <div className="px-1 py-2">
                    <span className="flex gap-1">
                      <span className="h-2 w-2 animate-bounce rounded-full bg-muted [animation-delay:-0.2s]" />
                      <span className="h-2 w-2 animate-bounce rounded-full bg-muted [animation-delay:-0.1s]" />
                      <span className="h-2 w-2 animate-bounce rounded-full bg-muted" />
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {providerErr && (
          <div className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-[800px] items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-sm text-amber-500">
            <AlertTriangle size={16} /> AI provider not configured — {providerErr}
          </div>
        )}
        {chatErr && (
          <div className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-[800px] items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-sm text-amber-500">
            <AlertTriangle size={16} /> Something went wrong — {chatErr}
          </div>
        )}
        {agentNotice && (
          <div className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-[800px] items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-muted">
            <AlertTriangle size={16} className="shrink-0" /> <span className="flex-1">{agentNotice}</span>
            <button onClick={() => setAgentNotice(null)} className="shrink-0 rounded p-0.5 text-muted hover:text-ink" aria-label="Dismiss"><X size={14} /></button>
          </div>
        )}
        {voiceError && (
          <div className="mx-auto mb-2 flex w-[calc(100%-2rem)] max-w-[800px] items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-sm text-amber-500">
            <AlertTriangle size={16} /> {voiceError}
            <button onClick={() => setVoiceError(null)} className="ml-auto shrink-0 rounded p-0.5 text-muted hover:text-ink"><X size={14} /></button>
          </div>
        )}

        {/* Composer — sticky at the bottom, same readable column as messages */}
        <div className="shrink-0 px-4 pb-4 pt-1 md:px-6">
         <div className="mx-auto w-full max-w-[800px]">
          {(attachment || attachUploading || attachError) && (
            <div className="mb-2 flex items-center gap-2 rounded-xl border border-line bg-bg px-3 py-2 text-sm">
              {attachment?.isImage && attachment.previewUrl ? (
                <img src={attachment.previewUrl} alt="" className="h-8 w-8 shrink-0 rounded-md object-cover" />
              ) : (
                <FileText size={14} className="shrink-0 text-accent" />
              )}
              {attachUploading ? (
                <span className="text-muted">Uploading…</span>
              ) : attachError ? (
                <>
                  <span className="flex-1 truncate text-red-500">{attachError}</span>
                  <button onClick={() => setAttachError(null)} className="shrink-0 rounded p-0.5 text-muted hover:text-ink"><X size={14} /></button>
                </>
              ) : (
                <>
                  <span className="flex-1 truncate">{attachment.title}</span>
                  {attachment.note && <span className="shrink-0 text-xs text-amber-500">not searchable</span>}
                  <button onClick={clearAttachment} className="shrink-0 rounded p-0.5 text-muted hover:text-ink"><X size={14} /></button>
                </>
              )}
            </div>
          )}
          <div className="flex items-end gap-2 rounded-3xl border border-line bg-surface px-3 py-2 shadow-soft">
            <input ref={fileInputRef} type="file" className="hidden" onChange={onPickFile} />
            <button
              onClick={() => fileInputRef.current?.click()}
              disabled={attachUploading}
              className="rounded-lg p-2 text-muted hover:bg-elevated disabled:opacity-40"
              title="Attach a file"
            >
              <Paperclip size={18} />
            </button>
            {recording ? (
              <div className="flex items-center gap-1">
                <span className="flex items-center gap-1.5 rounded-lg bg-red-500/10 px-2 py-1.5 text-xs font-medium text-red-500">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
                  {String(Math.floor(recordingSeconds / 60)).padStart(2, "0")}:{String(recordingSeconds % 60).padStart(2, "0")}
                </span>
                <button onClick={() => stopRecording(true)} className="rounded-lg p-2 text-muted hover:bg-elevated" title="Cancel recording"><X size={16} /></button>
                <button onClick={() => stopRecording(false)} className="rounded-lg bg-red-500 p-2 text-white" title="Stop and transcribe"><Square size={16} /></button>
              </div>
            ) : transcribing ? (
              <button disabled className="rounded-lg p-2 text-muted" title="Transcribing…"><Loader2 size={18} className="animate-spin" /></button>
            ) : (
              <button onClick={startRecording} disabled={sending} className="rounded-lg p-2 text-muted hover:bg-elevated disabled:opacity-40" title="Voice input"><Mic size={18} /></button>
            )}
            <textarea
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
              placeholder={attachment ? "Ask something about this file (optional)…" : "Message your assistant…"}
              className="max-h-32 flex-1 resize-none bg-transparent py-2 text-sm outline-none"
            />
            {sending ? (
              <button className="rounded-xl bg-elevated p-2.5 text-muted" title="Stop"><Square size={16} /></button>
            ) : (
              <button onClick={() => send()} disabled={!input.trim() && !attachment} className="rounded-xl accent-gradient p-2.5 text-white disabled:opacity-40"><Send size={16} /></button>
            )}
          </div>
         </div>
        </div>
      </div>
    </div>
  );
}
