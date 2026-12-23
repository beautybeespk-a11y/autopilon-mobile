import { Router } from "express";
import { requireAuth } from "../middleware.js";
import {
  getOnboardingChecklist, dismissOnboarding, completeOnboarding,
} from "../orchestrator/onboardingChecklist.js";

const router = Router();
router.use(requireAuth);

// First-10-minutes checklist, derived from real state (installed agent,
// Meta connection, saved defaults, chat history) — see
// orchestrator/onboardingChecklist.js. `completed` kept for older
// clients that only read that field.
router.get("/status", (req, res) => {
  const checklist = getOnboardingChecklist(req.session.userId);
  if (!checklist) return res.status(404).json({ error: "User not found" });
  res.json(checklist);
});

router.post("/dismiss", (req, res) => {
  dismissOnboarding(req.session.userId);
  res.json({ ok: true, ...getOnboardingChecklist(req.session.userId) });
});

router.post("/complete", (req, res) => {
  completeOnboarding(req.session.userId);
  res.json({ ok: true, ...getOnboardingChecklist(req.session.userId) });
});

export default router;
