import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bot, Plus, Trash2, Copy, Power, PowerOff, LibraryBig, Store, Archive, RotateCcw } from "lucide-react";
import { Card, Button, Badge, EmptyState, Input } from "../components/ui/index.jsx";
import { api } from "../lib/api.js";

export default function Agents() {
  const [agents, setAgents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  // { type: "archive" | "delete", agent } — both destructive-looking
  // actions confirm first; archive is reversible, delete is not.
  const [confirming, setConfirming] = useState(null);
  const navigate = useNavigate();

  const load = (archived = showArchived) =>
    api.get(archived ? "/agents?archived=true" : "/agents").then(setAgents).catch(() => {}).finally(() => setLoading(false));
  useEffect(() => { load(showArchived); }, [showArchived]);

  const archive = async (id) => { setBusyId(id); try { await api.post(`/agents/${id}/archive`, {}); await load(); } finally { setBusyId(null); } };
  const restore = async (id) => { setBusyId(id); try { await api.post(`/agents/${id}/unarchive`, {}); await load(); } finally { setBusyId(null); } };
  const remove = async (id) => { await api.del(`/agents/${id}`); load(); };
  const runConfirmed = async () => {
    if (!confirming) return;
    const { type, agent } = confirming;
    setConfirming(null);
    if (type === "archive") await archive(agent.id);
    else await remove(agent.id);
  };
  const clone = async (id) => { setBusyId(id); try { await api.post(`/agents/${id}/clone`, {}); await load(); } finally { setBusyId(null); } };
  const toggleStatus = async (a) => {
    setBusyId(a.id);
    try { await api.post(`/agents/${a.id}/${a.status === "active" ? "deactivate" : "activate"}`, {}); await load(); }
    finally { setBusyId(null); }
  };

  const [publishingAgent, setPublishingAgent] = useState(null);
  const [publishForm, setPublishForm] = useState({ name: "", description: "" });
  const publish = async () => {
    if (!publishForm.name.trim()) return;
    const asset = await api.post(`/marketplace/assets/from-agent/${publishingAgent.id}`, publishForm);
    setPublishingAgent(null);
    setPublishForm({ name: "", description: "" });
    navigate(`/app/marketplace/${asset.id}`);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold">My Agents</h1>
          <p className="mt-1 text-muted">Agents you've built and their skills.</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => setShowArchived((v) => !v)}>
            <Archive size={16} /> {showArchived ? "Hide archived" : "Show archived"}
          </Button>
          <Button variant="outline" to="/app/agents/library"><LibraryBig size={16} /> Browse library</Button>
          <Button to="/app/agents/new"><Plus size={16} /> New agent</Button>
        </div>
      </div>

      {loading ? null : agents.length === 0 ? (
        <EmptyState icon={Bot} title="No agents yet" description="Create your first agent — give it a personality, instructions, and a few skills." action={<Button to="/app/agents/new"><Plus size={16} /> Create an agent</Button>} />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {agents.map((a) => (
            <Card key={a.id} className="p-5">
              <div className="flex items-start justify-between">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-accent/10 text-accent"><Bot size={20} /></div>
                <div className="flex gap-1">
                  <button onClick={() => navigate(`/app/agents/${a.id}/edit`)} className="rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-elevated hover:text-ink">Edit</button>
                  <button title="Clone" disabled={busyId === a.id} onClick={() => clone(a.id)} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink disabled:opacity-50"><Copy size={16} /></button>
                  {a.isOwner && (
                    <>
                      <button title="Publish to Marketplace" onClick={() => { setPublishingAgent(a); setPublishForm({ name: a.name, description: a.description || "" }); }} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink"><Store size={16} /></button>
                      <button title={a.status === "active" ? "Deactivate" : "Activate"} disabled={busyId === a.id} onClick={() => toggleStatus(a)} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink disabled:opacity-50">
                        {a.status === "active" ? <PowerOff size={16} /> : <Power size={16} />}
                      </button>
                      {a.archivedAt ? (
                        <button title="Restore from archive" disabled={busyId === a.id} onClick={() => restore(a.id)} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink disabled:opacity-50"><RotateCcw size={16} /></button>
                      ) : (
                        <button title="Archive" disabled={busyId === a.id} onClick={() => setConfirming({ type: "archive", agent: a })} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-ink disabled:opacity-50"><Archive size={16} /></button>
                      )}
                      <button title="Delete" onClick={() => setConfirming({ type: "delete", agent: a })} className="rounded-lg p-1.5 text-muted hover:bg-elevated hover:text-red-500"><Trash2 size={16} /></button>
                    </>
                  )}
                </div>
              </div>
              <h3 className="mt-3 font-display font-semibold">{a.name}</h3>
              <p className="mt-1 line-clamp-2 text-sm text-muted">{a.description || "No description."}</p>
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Badge tone="accent">{a.personality}</Badge>
                <Badge tone={a.status === "active" ? "success" : "muted"}>{a.status}</Badge>
                <Badge tone="muted">v{a.version || 1}</Badge>
                {a.scope !== "personal" && <Badge tone="accent">{a.scope === "organization" ? "Shared: org" : "Shared: workspace"}</Badge>}
                {a.archivedAt && <Badge tone="muted">Archived</Badge>}
                {a.duplicateGroupSize > 1 && (
                  <Badge tone="accent">
                    Duplicate group of {a.duplicateGroupSize}
                  </Badge>
                )}
              </div>
              {publishingAgent?.id === a.id && (
                <div className="mt-3 space-y-2 border-t border-line pt-3">
                  <Input label="Listing name" value={publishForm.name} onChange={(e) => setPublishForm({ ...publishForm, name: e.target.value })} />
                  <Input label="Description" value={publishForm.description} onChange={(e) => setPublishForm({ ...publishForm, description: e.target.value })} />
                  <div className="flex gap-2">
                    <Button className="flex-1" onClick={publish}>Create listing</Button>
                    <Button variant="outline" onClick={() => setPublishingAgent(null)}>Cancel</Button>
                  </div>
                </div>
              )}
            </Card>
          ))}
        </div>
      )}

      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true">
          <Card className="w-full max-w-md p-6">
            <h2 className="font-display text-lg font-semibold">
              {confirming.type === "archive" ? `Archive "${confirming.agent.name}"?` : `Delete "${confirming.agent.name}"?`}
            </h2>
            <p className="mt-2 text-sm text-muted">
              {confirming.type === "archive"
                ? "It will be hidden from your agent lists and pickers. Nothing is deleted — chats and settings stay, and you can restore it any time from “Show archived”."
                : "This permanently deletes the agent. Its chats stay, but they will no longer be attached to this agent. This cannot be undone — archive instead if you might want it back."}
            </p>
            <div className="mt-5 flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setConfirming(null)}>Cancel</Button>
              <Button className="flex-1" onClick={runConfirmed}>
                {confirming.type === "archive" ? "Archive" : "Delete permanently"}
              </Button>
            </div>
          </Card>
        </div>
      )}
    </div>
  );
}
