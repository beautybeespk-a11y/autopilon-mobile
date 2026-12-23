// Onboarding checklist — first-10-minutes setup, derived from REAL state.
//
// Every step is computed from data that already exists (installed agent,
// Meta connection, saved defaults, chat history), never from a separate
// progress table the client ticks. That gives resume-where-you-left-off
// for free: close the tab mid-setup, come back tomorrow, the checklist
// shows exactly what is actually done — on web or mobile, since both
// read the same endpoint. Nothing here can claim a step is done when it
// is not, and completing a step anywhere in the product (Integrations
// page, chat) completes it here too.
//
// Visibility: shown until the user finishes all steps and confirms, or
// dismisses it. Existing users who already completed/skipped the old
// welcome flow (onboardingCompletedAt set) never see it again.
import db from "../db.js";
import { getConnection, connectionHealth } from "../integrations/manager.js";

export const META_AGENT_TEMPLATE_IDS = ["meta-ads-manager-v2", "meta-ads-manager"];

function metaDefaults(userId) {
  try {
    return JSON.parse(getConnection(userId, "meta_ads")?.meta || "{}").defaults || {};
  } catch {
    return {};
  }
}

export function getOnboardingChecklist(userId) {
  const user = db.prepare(
    "SELECT onboardingCompletedAt, onboardingDismissedAt FROM users WHERE id = ?"
  ).get(userId);
  if (!user) return null;

  const agent = db.prepare(
    `SELECT id, name, templateId FROM agents
     WHERE userId = ? AND archivedAt IS NULL AND templateId IN (?, ?)
     ORDER BY CASE templateId WHEN 'meta-ads-manager-v2' THEN 0 ELSE 1 END, createdAt ASC
     LIMIT 1`
  ).get(userId, ...META_AGENT_TEMPLATE_IDS);

  const health = connectionHealth(userId, "meta_ads");
  const defaults = metaDefaults(userId);
  const target = Number(defaults.targetCostPerOrder);
  const hasTarget = Number.isFinite(target) && target > 0;

  // First check-in: a real daily check-in in this user's chat history
  // with their Meta Ads agent — either they asked for it or the agent
  // delivered one (the deterministic report starts "Daily check-in —").
  const checkin = agent ? db.prepare(
    `SELECT m.id FROM messages m
     JOIN conversations c ON c.id = m.conversationId
     WHERE c.userId = ? AND c.agentId = ?
       AND ((m.role = 'user' AND lower(trim(m.content)) IN ('daily check-in', 'daily checkin'))
         OR (m.role = 'assistant' AND m.content LIKE 'Daily check-in%'))
     LIMIT 1`
  ).get(userId, agent.id) : null;

  const steps = [
    {
      id: "install_agent",
      title: "Install your Meta Ads agent",
      description: "Your AI media buyer. It reads your real ad account and never spends without your approval.",
      done: Boolean(agent),
      detail: agent ? agent.name : null,
    },
    {
      id: "connect_meta",
      title: "Connect Meta",
      description: "Link your Facebook ad account and Page so the agent can see your real campaigns. Approve all permissions, including Instagram.",
      done: health.connected,
      detail: health.connected ? "Connected" : (health.expired ? "Connection expired — reconnect" : null),
    },
    {
      id: "choose_assets",
      title: "Choose your ad account and Page",
      description: "Pick which ad account and Facebook Page the agent should use by default, so it never has to guess.",
      done: Boolean(defaults.adAccountId && defaults.pageId),
      detail: defaults.adAccountId && defaults.pageId
        ? "Ad account and Page chosen"
        : defaults.adAccountId ? "Ad account chosen — Page still needed"
        : defaults.pageId ? "Page chosen — ad account still needed" : null,
    },
    {
      id: "set_target",
      title: "Set your target cost per order",
      description: "Your own number, in your currency. It is a ceiling: the agent aims lower, proposes scaling winners and pausing losers against it — always with your approval.",
      done: hasTarget,
      detail: hasTarget ? `Target: ${target} per order` : null,
    },
    {
      id: "first_checkin",
      title: "Run your first daily check-in",
      description: "See yesterday's spend, orders and cost per order, plus what the agent recommends today. Report only — nothing changes.",
      done: Boolean(checkin),
      detail: checkin ? "First check-in done" : null,
    },
  ];

  const doneCount = steps.filter((s) => s.done).length;
  const allDone = doneCount === steps.length;
  const completed = Boolean(user.onboardingCompletedAt);
  const dismissed = Boolean(user.onboardingDismissedAt);

  return {
    steps,
    doneCount,
    totalSteps: steps.length,
    allDone,
    completed,
    dismissed,
    // The checklist card renders only while there is something to do
    // (or a success to confirm). Dismiss/complete are respected forever.
    show: !completed && !dismissed,
    agentId: agent?.id || null,
    agentName: agent?.name || null,
    nextStepId: steps.find((s) => !s.done)?.id || null,
  };
}

export function dismissOnboarding(userId) {
  db.prepare("UPDATE users SET onboardingDismissedAt = ? WHERE id = ?")
    .run(new Date().toISOString(), userId);
}

export function completeOnboarding(userId) {
  db.prepare("UPDATE users SET onboardingCompletedAt = ? WHERE id = ?")
    .run(new Date().toISOString(), userId);
}
