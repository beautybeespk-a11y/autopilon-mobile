import { Router } from "express";
import db from "../db.js";
import { requireAuth, logActivity } from "../middleware.js";
import { listTemplates, installTemplate, getTemplateSyncStatus, updateAgentFromTemplate, keepTemplateUpdate, runTemplateSyncSweep, maybeSweepForUser } from "../orchestrator/agentLibrary.js";

const router = Router();
router.use(requireAuth);

router.get("/", (req, res) => {
  // Automatic safe-sync check on app load (throttled hourly per user):
  // unmodified agents auto-update, customized ones only get a notice.
  maybeSweepForUser(req.session.userId);
  res.json(listTemplates(req.session.userId, req.session.currentOrgId));
});

// Owner/trigger: sweep own agents; platform admin may sweep everyone.
router.post("/template-sync/sweep", (req, res) => {
  try {
    const me = db.prepare("SELECT isPlatformAdmin FROM users WHERE id = ?").get(req.session.userId);
    const all = Boolean(req.body?.all && me?.isPlatformAdmin);
    const result = runTemplateSyncSweep(all ? {} : { userId: req.session.userId });
    logActivity(db, req.session.userId, "agent_updated", `Template sync sweep: ${result.autoUpdated.length} auto-updated, ${result.notices.length} update notices`);
    res.json(result);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// Explicit keep-mine choice for a customized agent.
router.post("/agents/:agentId/template-sync/keep", (req, res) => {
  try {
    const status = keepTemplateUpdate(req.session.userId, req.params.agentId);
    logActivity(db, req.session.userId, "agent_updated", "Kept customized agent instructions over a template update");
    res.json(status);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.post("/:templateId/install", (req, res) => {
  try {
    const agent = installTemplate(req.session.userId, req.params.templateId, req.body?.name, req.session.currentOrgId);
    // alreadyInstalled = the user already had this template; the existing
    // agent is returned instead of a duplicate being created.
    if (!agent.alreadyInstalled) {
      logActivity(db, req.session.userId, "agent_created", `Installed "${agent.name}" from the Agent Library`);
    }
    res.json(agent);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get("/agents/:agentId/template-sync", (req, res) => {
  try {
    res.json(getTemplateSyncStatus(req.session.userId, req.params.agentId));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.post("/agents/:agentId/template-sync", (req, res) => {
  try {
    const agent = updateAgentFromTemplate(req.session.userId, req.params.agentId, Boolean(req.body?.force));
    logActivity(db, req.session.userId, "agent_updated", `Updated "${agent.name}" to the latest template instructions`);
    res.json(agent);
  } catch (err) {
    // CUSTOMIZED isn't a client error in the normal sense — it's a real
    // "confirm this overwrite" signal the UI should show as a warning
    // dialog with a force-retry option, not a generic failure toast.
    res.status(err.code === "CUSTOMIZED" ? 409 : 400).json({ error: err.message, code: err.code || null });
  }
});

export default router;
