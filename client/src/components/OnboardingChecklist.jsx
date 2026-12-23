import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, X, ArrowRight, PartyPopper, Loader2 } from "lucide-react";
import { Card, Button } from "./ui/index.jsx";
import { api } from "../lib/api.js";
import {
  MetaAdAccountSelector, MetaPageSelector, MetaTargetCostPerOrder,
} from "../pages/Integrations.jsx";

// First-10-minutes setup checklist. State comes from the server, derived
// from real data (installed agent, Meta connection, saved defaults, chat
// history), so it resumes exactly where the user left off and completing
// a step anywhere in the product ticks it here. Shown only until
// finished or dismissed — existing users never see it again.
export default function OnboardingChecklist() {
  const navigate = useNavigate();
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    api.get("/onboarding/status").then(setState).catch(() => {});
  }, []);
  useEffect(load, [load]);

  if (!state?.show) return null;

  const dismiss = async () => {
    setBusy(true);
    try { setState(await api.post("/onboarding/dismiss", {})); }
    catch { setState({ ...state, show: false }); }
    finally { setBusy(false); }
  };

  const finish = async () => {
    setBusy(true);
    try { setState(await api.post("/onboarding/complete", {})); }
    catch { setState({ ...state, show: false }); }
    finally { setBusy(false); }
  };

  const installAgent = async () => {
    setBusy(true); setError("");
    try {
      const templates = await api.get("/agent-library");
      // Prefer the rebuilt V2 agent when it is available to this user;
      // fall back to the standard Meta Ads Manager template.
      const template = templates.find((t) => t.id === "meta-ads-manager-v2")
        || templates.find((t) => t.id === "meta-ads-manager");
      if (!template) throw new Error("Meta Ads agent is not available yet. Please try again shortly.");
      await api.post(`/agent-library/${template.id}/install`, {});
      load();
    } catch (err) {
      setError(err.message || "Could not install the agent. Please try again.");
    } finally { setBusy(false); }
  };

  const actionFor = (step) => {
    switch (step.id) {
      case "install_agent":
        return <Button onClick={installAgent} disabled={busy} className="px-4 py-2 text-sm">
          {busy ? <Loader2 size={15} className="animate-spin" /> : null} Install agent
        </Button>;
      case "connect_meta":
        return <Button className="px-4 py-2 text-sm"
          onClick={() => { window.location.href = "/api/integrations/meta/connect"; }}>
          Connect Meta <ArrowRight size={15} />
        </Button>;
      case "choose_assets":
        return (
          <div className="w-full max-w-md">
            <MetaAdAccountSelector onSaved={load} />
            <MetaPageSelector onSaved={load} />
            <p className="mt-2 text-xs text-muted">
              Only one ad account or Page? Pick it above so the agent uses it every time.
              Instagram linked to your Page is picked up automatically.
            </p>
          </div>
        );
      case "set_target":
        return (
          <div className="w-full max-w-md">
            <MetaTargetCostPerOrder onSaved={load} />
          </div>
        );
      case "first_checkin":
        return <Button className="px-4 py-2 text-sm" disabled={!state.agentId}
          onClick={() => navigate(`/app/chat?agentId=${encodeURIComponent(state.agentId)}&prompt=${encodeURIComponent("daily check-in")}`)}>
          Run daily check-in <ArrowRight size={15} />
        </Button>;
      default:
        return null;
    }
  };

  if (state.allDone) {
    return (
      <Card className="aurora relative overflow-hidden p-6">
        <div className="flex items-start gap-4">
          <div className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-accent2/15 text-accent2">
            <PartyPopper size={24} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-lg font-semibold">You are all set up</h2>
            <p className="mt-1 text-sm text-muted">
              {state.agentName || "Your Meta Ads agent"} is installed, Meta is connected, and your
              first check-in is done. Every morning at 9am your check-in will be ready — install
              the mobile app to get it as a push notification. Nothing ever spends without your approval.
            </p>
            <div className="mt-4 flex flex-wrap gap-2.5">
              <Button onClick={async () => {
                await finish();
                if (state.agentId) navigate(`/app/chat?agentId=${encodeURIComponent(state.agentId)}&prompt=${encodeURIComponent("daily check-in")}`);
              }} disabled={busy}>
                Open daily check-in <ArrowRight size={15} />
              </Button>
              <Button variant="outline" onClick={finish} disabled={busy}>Done</Button>
            </div>
          </div>
        </div>
      </Card>
    );
  }

  const pct = Math.round((state.doneCount / state.totalSteps) * 100);

  return (
    <Card className="aurora relative overflow-hidden p-6">
      <button onClick={dismiss} disabled={busy}
        className="absolute right-4 top-4 text-muted hover:text-ink"
        aria-label="Dismiss setup checklist" title="Dismiss — you can finish setup anytime from Integrations">
        <X size={18} />
      </button>
      <h2 className="font-display text-lg font-semibold">Set up your Meta Ads agent</h2>
      <p className="mt-1 text-sm text-muted">
        Five steps, about ten minutes. You can leave and come back — this picks up where you left off.
      </p>
      <div className="mt-4 flex items-center gap-3">
        <div className="h-2 flex-1 overflow-hidden rounded-full bg-elevated">
          <div className="h-full rounded-full bg-accent transition-all" style={{ width: `${pct}%` }} />
        </div>
        <span className="text-xs font-medium text-muted">{state.doneCount} of {state.totalSteps} done</span>
      </div>
      {error && <p className="mt-3 text-sm text-red-500">{error}</p>}
      <ol className="mt-5 space-y-4">
        {state.steps.map((step, i) => {
          const isNext = step.id === state.nextStepId;
          return (
            <li key={step.id} className={`flex gap-3.5 ${step.done ? "opacity-70" : ""}`}>
              <div className={`grid h-7 w-7 shrink-0 place-items-center rounded-full text-xs font-semibold ${
                step.done ? "bg-accent2/15 text-accent2" : isNext ? "bg-accent text-white" : "bg-elevated text-muted"
              }`}>
                {step.done ? <Check size={15} /> : i + 1}
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">
                  {step.title}
                  {step.done && step.detail && <span className="ml-2 text-xs font-normal text-accent2">{step.detail}</span>}
                </div>
                {!step.done && <p className="mt-0.5 text-sm text-muted">{step.description}</p>}
                {!step.done && step.detail && <p className="mt-0.5 text-xs text-muted">{step.detail}</p>}
                {isNext && <div className="mt-3">{actionFor(step)}</div>}
              </div>
            </li>
          );
        })}
      </ol>
      <button onClick={dismiss} disabled={busy} className="mt-5 text-xs text-muted hover:text-ink">
        Skip setup for now
      </button>
    </Card>
  );
}
