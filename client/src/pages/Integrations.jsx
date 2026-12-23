import { useEffect, useState } from "react";
import * as Icons from "lucide-react";
import { AlertTriangle, CheckCircle2, Unplug, X } from "lucide-react";
import { Card, Badge, Button, Input, EmptyState } from "../components/ui/index.jsx";
import { api } from "../lib/api.js";

const ICON = {
  meta_ads: "Megaphone", whatsapp: "MessageCircle", gmail: "Mail", google_calendar: "Calendar", google_drive: "HardDrive",
  google_docs: "FileText", google_sheets: "Table", wordpress: "Globe", woocommerce: "ShoppingCart",
  shopify: "ShoppingBag", slack: "MessageSquare", telegram: "Send",
};

// Field definitions for each manual-connect (non-OAuth) integration. Adding
// a new manual-auth integration later means adding one entry here — the
// form itself is generic.
const MANUAL_FIELDS = {
  whatsapp: [
    { key: "accessToken", label: "Access token", type: "password", placeholder: "System User token", required: true },
    { key: "phoneNumberId", label: "Phone number ID", placeholder: "From Meta dashboard", required: true },
    { key: "wabaId", label: "WhatsApp Business Account ID", placeholder: "Optional" },
    { key: "businessName", label: "Business name", placeholder: "Optional" },
  ],
  wordpress: [
    { key: "siteUrl", label: "Site URL", placeholder: "https://yourstore.com", required: true },
    { key: "username", label: "Username", required: true },
    { key: "appPassword", label: "Application password", type: "password", placeholder: "WP Admin → Users → Application Passwords", required: true },
  ],
  woocommerce: [
    { key: "siteUrl", label: "Site URL", placeholder: "https://yourstore.com", required: true },
    { key: "consumerKey", label: "Consumer key", placeholder: "WooCommerce → Settings → Advanced → REST API", required: true },
    { key: "consumerSecret", label: "Consumer secret", type: "password", required: true },
  ],
  shopify: [
    { key: "shopDomain", label: "Shop domain", placeholder: "yourstore.myshopify.com", required: true },
    { key: "accessToken", label: "Admin API access token", type: "password", placeholder: "Shopify Admin → Settings → Apps and sales channels → Develop apps", required: true },
  ],
};

function readUrlNotice() {
  const params = new URLSearchParams(window.location.search);
  const metaConnected = params.get("meta_connected");
  const metaWarning = params.get("meta_warning");
  const metaError = params.get("meta_error");
  const gmailConnected = params.get("gmail_connected");
  const gmailError = params.get("gmail_error");
  if (metaConnected || metaWarning || metaError || gmailConnected || gmailError) {
    window.history.replaceState({}, "", window.location.pathname);
  }
  if (metaWarning) return { type: "error", message: metaWarning };
  if (metaConnected) return { type: "success", message: "Meta Ads connected." };
  if (metaError) return { type: "error", message: metaError };
  if (gmailConnected) return { type: "success", message: "Gmail connected." };
  if (gmailError) return { type: "error", message: gmailError };
  return null;
}

// Generic manual-connect form — driven by MANUAL_FIELDS, so WhatsApp,
// WordPress, and WooCommerce all share one implementation instead of a
// separate hardcoded form per integration.
function ManualConnectForm({ provider, onConnected, onCancel }) {
  const fields = MANUAL_FIELDS[provider] || [];
  const [form, setForm] = useState(Object.fromEntries(fields.map((f) => [f.key, ""])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const missingRequired = fields.some((f) => f.required && !form[f.key]);

  const submit = async () => {
    setBusy(true); setError("");
    try {
      await api.post(`/integrations/${provider}/connect`, form);
      onConnected();
    } catch (err) {
      setError(err.data?.detail || err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 space-y-2.5 rounded-xl border border-line bg-elevated p-3">
      {fields.map((f) => (
        <Input key={f.key} label={f.label} type={f.type || "text"} value={form[f.key]} onChange={set(f.key)} placeholder={f.placeholder} />
      ))}
      {error && <p className="rounded-lg bg-red-500/10 px-2.5 py-2 text-xs text-red-500">{error}</p>}
      <div className="flex gap-2 pt-1">
        <Button className="flex-1" onClick={submit} disabled={busy || missingRequired}>
          {busy ? "Verifying…" : "Connect"}
        </Button>
        <Button variant="outline" onClick={onCancel}><X size={16} /></Button>
      </div>
    </div>
  );
}

// Requirement 1/2/8: shows every ad account Meta actually returns (name +
// id), lets the user pick one as the Default Ad Account so
// resolveAdAccountId() (server/tools/shared/metaAdAccountId.js) can stop
// asking each time when more than one is connected. Only rendered once
// Meta Ads is connected — nothing here duplicates or touches the
// connect/disconnect OAuth flow above it.
export function MetaAdAccountSelector({ onSaved } = {}) {
  const [accounts, setAccounts] = useState([]);
  const [defaultId, setDefaultId] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = () => {
    api.get("/integrations/meta/ad-accounts")
      .then((data) => {
        setAccounts(data.accounts || []);
        setDefaultId(data.defaultAdAccountId || "");
        setLoaded(true);
      })
      .catch((err) => { setError(err.message); setLoaded(true); });
  };

  useEffect(load, []);

  const setDefault = async (id) => {
    setSaving(true); setError("");
    const previous = defaultId;
    setDefaultId(id); // optimistic — reverted below on failure
    try {
      await api.post("/integrations/meta/default-ad-account", { adAccountId: id || null });
      onSaved?.();
    } catch (err) {
      setDefaultId(previous);
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!loaded || accounts.length === 0) return null;

  return (
    <div className="mt-3 rounded-xl border border-line bg-elevated p-3">
      <span className="mb-1.5 block text-xs font-medium text-muted">Default Ad Account</span>
      <select
        value={defaultId}
        onChange={(e) => setDefault(e.target.value)}
        disabled={saving}
        className="w-full rounded-lg border border-line bg-surface px-2.5 py-2 text-sm"
      >
        <option value="">{accounts.length === 1 ? "Auto (only one connected)" : "None — ask which one each time"}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>{a.name} ({a.id})</option>
        ))}
      </select>
      {error && <p className="mt-1.5 text-xs text-red-500">{error}</p>}
    </div>
  );
}

// Same pattern as MetaAdAccountSelector, for Facebook Pages — confirmed
// live (round 5): with no way to set a default Page, the Meta Ads Expert
// planner re-guessed among multiple real Pages on every fresh conversation
// and guessed wrong at least once.
export function MetaPageSelector({ onSaved } = {}) {
  const [pages, setPages] = useState([]);
  const [defaultId, setDefaultId] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = () => {
    api.get("/integrations/meta/pages")
      .then((data) => {
        setPages(data.pages || []);
        setDefaultId(data.defaultPageId || "");
        setLoaded(true);
      })
      .catch((err) => { setError(err.message); setLoaded(true); });
  };

  useEffect(load, []);

  const setDefault = async (id) => {
    setSaving(true); setError("");
    const previous = defaultId;
    setDefaultId(id); // optimistic — reverted below on failure
    try {
      await api.post("/integrations/meta/default-page", { pageId: id || null });
      onSaved?.();
    } catch (err) {
      setDefaultId(previous);
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!loaded || pages.length === 0) return null;

  return (
    <div className="mt-3 rounded-xl border border-line bg-elevated p-3">
      <span className="mb-1.5 block text-xs font-medium text-muted">Default Facebook Page</span>
      <select
        value={defaultId}
        onChange={(e) => setDefault(e.target.value)}
        disabled={saving}
        className="w-full rounded-lg border border-line bg-surface px-2.5 py-2 text-sm"
      >
        <option value="">{pages.length === 1 ? "Auto (only one connected)" : "None — ask which one each time"}</option>
        {pages.map((p) => (
          <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
        ))}
      </select>
      {error && <p className="mt-1.5 text-xs text-red-500">{error}</p>}
    </div>
  );
}

// Phase 3 (scale/pause rules) — the user's own target cost per order.
// Every business has its own number; the agent judges winners/losers
// against this, asks once in chat if it is empty, and never assumes one.
export function MetaTargetCostPerOrder({ onSaved } = {}) {
  const [value, setValue] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.get("/integrations/meta/target-cost-per-order")
      .then((data) => { setValue(data.targetCostPerOrder ?? ""); setLoaded(true); })
      .catch((err) => { setError(err.message); setLoaded(true); });
  }, []);

  const save = async () => {
    setSaving(true); setError(""); setSaved(false);
    try {
      const data = await api.post("/integrations/meta/target-cost-per-order", { targetCostPerOrder: value === "" ? null : Number(value) });
      setValue(data.targetCostPerOrder ?? "");
      setSaved(true);
      onSaved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  if (!loaded) return null;

  return (
    <div className="mt-3 rounded-xl border border-line bg-elevated p-3">
      <span className="mb-1.5 block text-xs font-medium text-muted">Target cost per order (scale/pause rules)</span>
      <div className="flex gap-2">
        <input
          type="number" min="0" step="any" value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="e.g. 300"
          className="w-full rounded-lg border border-line bg-surface px-2.5 py-2 text-sm"
        />
        <button onClick={save} disabled={saving} className="rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium">
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
      <p className="mt-1.5 text-xs text-muted">Your own number, in your ad account currency. Winners at/below 80% of it get a +20% budget proposal; losers above 150% get a pause proposal. Nothing applies without your approval.</p>
      {saved && <p className="mt-1.5 text-xs text-green-600">Saved.</p>}
      {error && <p className="mt-1.5 text-xs text-red-500">{error}</p>}
    </div>
  );
}

export default function Integrations() {
  const [items, setItems] = useState([]);
  const [notice, setNotice] = useState(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [connectingProvider, setConnectingProvider] = useState(null);

  const load = () => api.get("/integrations").then(setItems).catch(() => {});

  useEffect(() => {
    setNotice(readUrlNotice());
    load();
  }, []);

  const connect = (it) => {
    if (it.setupRequired) return;
    if (it.connectType === "manual") { setConnectingProvider(it.provider); return; }
    window.location.href = it.connectPath; // full navigation — required for the OAuth redirect dance
  };

  const disconnect = async (provider) => {
    setDisconnecting(true);
    try {
      await api.post(`/integrations/${provider === "meta_ads" ? "meta" : provider}/disconnect`, {});
      load();
    } finally {
      setDisconnecting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-semibold">Integrations</h1>
        <p className="mt-1 text-muted">Connect the tools your agents work with. Nothing is connected until a real connection is made.</p>
      </div>

      {notice && (
        <div className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-sm ${notice.type === "success" ? "border-accent2/30 bg-accent2/10 text-accent2" : "border-red-500/30 bg-red-500/10 text-red-500"}`}>
          {notice.type === "success" ? <CheckCircle2 size={16} /> : <AlertTriangle size={16} />} {notice.message}
        </div>
      )}

      {items.length === 0 ? (
        <EmptyState
          icon={Icons.Puzzle}
          title="No integrations available"
          description="Integrations couldn't be loaded — try refreshing the page. If this keeps happening, let us know via Give Feedback."
        />
      ) : (
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((it) => {
          const Icon = Icons[ICON[it.provider]] || Icons.Puzzle;
          const connected = it.status === "connected";
          return (
            <Card key={it.provider} className="p-5">
              <div className="mb-3 flex items-center justify-between">
                <div className="grid h-10 w-10 place-items-center rounded-xl bg-elevated text-ink"><Icon size={20} /></div>
                {it.note && <Badge tone="accent">{it.note}</Badge>}
              </div>
              <h3 className="font-display font-semibold">{it.name}</h3>
              <div className="mt-1">
                {it.sharedFromOrg ? <Badge tone="accent">Shared from your organization</Badge> : connected ? <Badge tone="success">Connected</Badge> : <Badge>Not connected</Badge>}
              </div>
              {connected && it.phoneNumber && <p className="mt-1 text-xs text-muted">{it.phoneNumber}</p>}

              {it.setupRequired && (
                <p className="mt-2 text-xs text-muted">Needs setup by the app owner: {it.setupRequired}</p>
              )}

              <div className="mt-4">
                {!it.available ? (
                  <Button variant="subtle" className="w-full" disabled>Coming soon</Button>
                ) : it.sharedFromOrg ? (
                  <Button variant="subtle" className="w-full" disabled>Managed by your organization</Button>
                ) : connected ? (
                  <Button variant="outline" className="w-full" onClick={() => disconnect(it.provider)} disabled={disconnecting}>
                    <Unplug size={16} /> Disconnect
                  </Button>
                ) : (
                  <Button variant="outline" className="w-full" onClick={() => connect(it)} disabled={Boolean(it.setupRequired)}>
                    Connect
                  </Button>
                )}
              </div>

              {connectingProvider === it.provider && (
                <ManualConnectForm
                  provider={it.provider}
                  onConnected={() => { setConnectingProvider(null); load(); }}
                  onCancel={() => setConnectingProvider(null)}
                />
              )}

              {connected && it.provider === "meta_ads" && <MetaAdAccountSelector />}
              {connected && it.provider === "meta_ads" && <MetaPageSelector />}
              {connected && it.provider === "meta_ads" && <MetaTargetCostPerOrder />}
            </Card>
          );
        })}
      </div>
      )}
    </div>
  );
}
