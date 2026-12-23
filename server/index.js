import "dotenv/config";
import { validateEnv } from "./config/env.js";
validateEnv(); // exits the process in production if a critical secret is missing/insecure — must run before anything else touches process.env
import express from "express";
import session from "express-session";
import cors from "cors";
import { securityHeaders, permissionsPolicy, corsOptions } from "./config/security.js";
import { sessionStore } from "./config/sessionStore.js";
import { requestId, requestLogger } from "./config/requestLogging.js";
import { logger } from "./config/logger.js";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import fs from "fs";

import db from "./db.js";
import "./tools/index.js"; // side-effect: registers all tools with the Tool Registry
import authRoutes from "./routes/auth.js";
import chatRoutes from "./routes/chat.js";
import agentRoutes from "./routes/agents.js";
import agentLibraryRoutes from "./routes/agentLibrary.js";
import onboardingRoutes from "./routes/onboarding.js";
import feedbackRoutes from "./routes/feedback.js";
import organizationRoutes from "./routes/organizations.js";
import orgIntegrationRoutes from "./routes/orgIntegrations.js";
import auditLogRoutes from "./routes/auditLogs.js";
import commentRoutes from "./routes/comments.js";
import notificationRoutes from "./routes/notifications.js";
import orgAnalyticsRoutes from "./routes/orgAnalytics.js";
import developerConsoleRoutes from "./routes/developerConsole.js";
import billingRoutes from "./routes/billing.js";
import couponRoutes from "./routes/coupons.js";
import platformAdminRoutes from "./routes/platformAdmin.js";
import stripeWebhookRoutes from "./routes/stripeWebhook.js";
import marketplaceRoutes from "./routes/marketplace.js";
import marketplaceInstallRoutes from "./routes/marketplaceInstalls.js";
import marketplaceReviewRoutes from "./routes/marketplaceReviews.js";
import marketplacePaymentRoutes from "./routes/marketplacePayments.js";
import customToolRoutes from "./routes/customTools.js";
import { sweepExpiredTrials } from "./orchestrator/coupons.js";
import workspaceRoutes from "./routes/workspaces.js";
import projectRoutes from "./routes/projects.js";
import skillRoutes from "./routes/skills.js";
import integrationRoutes from "./routes/integrations.js";
import taskRoutes from "./routes/tasks.js";
import activityRoutes from "./routes/activity.js";
import dashboardRoutes from "./routes/dashboard.js";
import "./integrations/meta/index.js"; // side-effect: registers the Meta integration definition
import "./integrations/whatsapp/index.js"; // side-effect: registers the WhatsApp integration definition
import "./integrations/wordpress/index.js";
import "./integrations/woocommerce/index.js";
import "./integrations/gmail/index.js";
import "./integrations/google/calendar/index.js";
import "./integrations/google/drive/index.js";
import "./integrations/google/docs/index.js";
import "./integrations/google/sheets/index.js";
import "./integrations/shopify/index.js";
import { createGoogleServiceRouter } from "./routes/googleServiceAuth.js";
import shopifyAuthRoutes from "./routes/shopifyAuth.js";
import shopifyWebhookRoutes from "./routes/shopifyWebhook.js";
import confirmationRoutes, { sweepExpiredConfirmations } from "./routes/confirmations.js";
import researchRoutes from "./routes/research.js";
import voiceRoutes from "./routes/voice.js";
import filesRoutes from "./routes/files.js";
import contentRoutes from "./routes/content.js";
import fileSharesRoutes from "./routes/fileShares.js";
import metaAuthRoutes from "./routes/metaAuth.js";
import whatsappAuthRoutes from "./routes/whatsappAuth.js";
import whatsappWebhookRoutes from "./routes/whatsappWebhook.js";
import wordpressAuthRoutes from "./routes/wordpressAuth.js";
import woocommerceAuthRoutes from "./routes/woocommerceAuth.js";
import gmailAuthRoutes from "./routes/gmailAuth.js";
import automationRoutes from "./routes/automations.js";
import eventWebhookRoutes from "./routes/eventWebhooks.js";
import healthRoutes, { liveReadyRoutes } from "./routes/health.js";
import publicApiV1 from "./publicApi/router.js";
import { ensurePublicApiFlags } from "./publicApi/featureGate.js";
import { sweepExpiredIdempotencyKeys } from "./publicApi/idempotency.js";
import { initializeSchedulesOnBoot } from "./automation/scheduler.js";
import { initializeCheckinPushScheduler } from "./orchestrator/checkinPush.js";
import { runTemplateSyncSweep } from "./orchestrator/agentLibrary.js";
import { runScheduledAutomation } from "./automation/runner.js";
import { initializeQueueProcessor } from "./automation/eventQueue.js";
import "./jobs/handlers.js"; // side-effect: registers built-in job handlers
import { initializeJobProcessor } from "./jobs/jobManager.js";
import { rateLimit } from "./orchestrator/rateLimiter.js";
import { maintenanceStatus } from "./orchestrator/maintenanceMode.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 4000;

// Phase 18 §14/§18 (found during final regression testing): without this,
// the production session cookie (cookie.secure: true, set below) NEVER
// gets sent — express-session checks req.secure before setting a Secure
// cookie, and req.secure is only ever true for a request Express itself
// terminated TLS on. Every realistic production deployment sits behind a
// TLS-terminating reverse proxy/load balancer (nginx, a platform's own
// LB, Cloudflare, etc.) — the connection this process actually sees is
// plain HTTP, with the proxy reporting the original scheme via
// X-Forwarded-Proto. Without `trust proxy`, Express ignores that header,
// req.secure is always false in production, and login/signup silently
// never sets a session cookie — confirmed by reproducing it directly
// against a live server with NODE_ENV=production and no reverse proxy
// spoofing protection this doesn't need in dev (`1` trusts exactly one
// hop — the single load balancer/proxy in a normal single-tier setup, not
// arbitrary client-supplied headers with no proxy in front at all).
if (process.env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

// The `verify` callback stashes the raw bytes before JSON parsing — needed
// to verify Meta's webhook HMAC signature, which is computed over the exact
// raw body, not a re-serialized version of the parsed object.
app.use(express.json({ limit: "2mb", verify: (req, res, buf) => { req.rawBody = buf; } }));

// Security headers (Phase 18 §16): CSP/HSTS/frame protection/etc, tuned in
// config/security.js to the client's actual asset origins rather than
// helmet's generic defaults, plus a Permissions-Policy helmet doesn't set
// on its own. Applied before anything else so every response gets these
// headers, including error responses.
app.use(securityHeaders());
app.use(permissionsPolicy());

// In dev the client runs on :5173 and proxies /api, so CORS with credentials
// is only needed if you point the client at the server cross-origin. In
// production this is an explicit allowlist (CLIENT_ORIGIN) that fails
// closed if unset — see config/security.js's corsOptions().
app.use(cors(corsOptions()));

// Just /live and /ready, mounted here — before session/rate-limit
// middleware, not just before requireAuth-gated routers — so liveness/
// readiness genuinely reflect "is this Node process able to handle a
// request," independent of Redis. Found via Phase 19's required
// Redis-outage failure testing: with SESSION_STORE=redis and
// RATE_LIMIT_PROVIDER=redis, a real Redis outage made /api/health/live
// hang for the full length of ioredis's retry exhaustion (session
// middleware trying to read/write the store) instead of responding
// instantly — exactly backwards for a liveness probe, whose entire
// purpose is telling an orchestrator "the process itself is fine" even
// when a downstream dependency isn't. The rest of health.js's diagnostic
// surface (/database, /queue, /storage, /ai, /integrations, /redis, and
// the "/" rollup) needs req.session for its own requireAuth +
// requirePlatformAdmin gate, so THAT stays mounted below, after session —
// see the full healthRoutes mount further down for why (mounting the
// whole router this early broke its own auth check the first time this
// was tried, since req.session doesn't exist yet at this point).
app.use("/api/health", liveReadyRoutes);

app.use(
  session({
    name: "autopilon.sid", // not the default "connect.sid" — avoids trivially fingerprinting the framework from the cookie name alone
    store: sessionStore(), // undefined -> express-session's own MemoryStore (dev default); SESSION_STORE=redis for a real, restart-durable, multi-process-safe store
    secret: process.env.SESSION_SECRET || "dev-insecure-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
  })
);

// Request ID + structured access log (Phase 18 §24) — after session so a
// logged-in request's userId is available; before every route so every
// request gets an id, including ones that 404 or error.
app.use(requestId());
app.use(requestLogger());

// Maintenance mode gate (Phase 16 §35) — checked on every request before
// any feature router runs. Health checks, auth, and every genuinely-public
// webhook stay reachable regardless (an external service retrying a
// webhook, or an admin trying to log in to turn maintenance mode back off,
// must never be the thing maintenance mode itself blocks). Platform admins
// bypass entirely so they can keep verifying the app during a maintenance
// window. Never touches the job/queue processors — an in-flight background
// job keeps running; this only gates NEW incoming HTTP requests.
const MAINTENANCE_EXEMPT_PREFIXES = ["/api/health", "/api/auth", "/api/stripe", "/api/integrations/whatsapp", "/api/integrations/shopify", "/api/share"];
app.use((req, res, next) => {
  if (MAINTENANCE_EXEMPT_PREFIXES.some((p) => req.path.startsWith(p))) return next();
  const status = maintenanceStatus();
  if (!status.enabled) return next();
  const userId = req.session?.userId;
  if (userId && db.prepare("SELECT isPlatformAdmin FROM users WHERE id = ?").get(userId)?.isPlatformAdmin) return next();
  if (status.readOnly && req.method === "GET") return next();
  res.status(503).json({ error: status.message || "The platform is temporarily down for maintenance. Please try again shortly.", maintenance: true });
});

// A generous, IP-keyed ceiling across ALL /api traffic — basic abuse/DoS
// protection, not meant to be felt by any legitimate usage pattern
// (including webhook bursts from Stripe/Meta/Shopify, which run nowhere
// near this volume). Endpoint-specific limits (auth, AI generation) are
// tighter and layered on top of this one, not instead of it.
app.use("/api", rateLimit({ windowMs: 60_000, max: 300, keyFn: (req) => req.ip, label: "global" }));

// Every genuinely-public route (no session cookie involved at all — an
// external service or an anonymous share-link visitor) is mounted here,
// FIRST, before any router that applies a blanket requireAuth. This
// matters because billingRoutes/couponRoutes/workspaceRoutes/projectRoutes
// below are all mounted at the bare "/api" prefix with an unconditional
// `router.use(requireAuth)` inside them — Express walks middleware in
// registration order, so a request to (for example) /api/stripe/webhook
// would otherwise reach that requireAuth check FIRST and get a 401 before
// ever reaching stripeWebhookRoutes' own, deliberately public, handler.
// (Discovered while adding /api/share for Phase 14 — the same misordering
// was already silently blocking the Stripe/WhatsApp/Shopify webhooks below,
// which are each explicitly commented "NOT behind requireAuth" in their own
// files; fixed here rather than worked around, since real inbound webhooks
// depend on it.)
app.use("/api/stripe", stripeWebhookRoutes);
app.use("/api/integrations/whatsapp", whatsappWebhookRoutes);
app.use("/api/integrations/shopify", shopifyWebhookRoutes);
app.use("/api/share", fileSharesRoutes);
// The full health router (adds /database, /queue, /storage, /ai,
// /integrations, /redis, and "/" on top of the /live + /ready already
// mounted above) — needs to be here, after session, so its own
// requireAuth + requirePlatformAdmin gate has req.session to check. /live
// and /ready are already answered by the early liveReadyRoutes mount
// above by the time a request would reach this instance's copies of them.
app.use("/api/health", healthRoutes);

// Public API v1 (Phase 17) — mounted here, before any bare-"/api"-mounted
// internal router (billingRoutes etc. below), for the exact same reason
// health.js is: those routers' blanket `router.use(requireAuth)` runs
// unconditionally for ANY request delegated to them, even one none of
// their own routes match, and would otherwise 401 every /api/v1/* request
// with a SESSION check before it ever reached this API-key-authenticated
// router. This bug class has bitten health.js's /live and /ready twice
// already this project — mounting early is the fix, not a workaround.
// Idempotent — creates the Phase 17 §53 Public API feature-flag rows the
// first time the server ever boots against this database, all defaulted
// enabled=true (matching today's always-on behavior). Runs synchronously,
// before the router below can serve a single request.
ensurePublicApiFlags();
app.use("/api/v1", publicApiV1);

app.use("/api/auth", authRoutes);
app.use("/api/chat", chatRoutes);
app.use("/api/agents", agentRoutes);
app.use("/api/agent-library", agentLibraryRoutes);
app.use("/api/onboarding", onboardingRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api/organizations", organizationRoutes);
app.use("/api/organizations", orgIntegrationRoutes);
app.use("/api/organizations", auditLogRoutes);
app.use("/api/entities", commentRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/organizations", orgAnalyticsRoutes);
app.use("/api/organizations", developerConsoleRoutes);
app.use("/api", billingRoutes);
app.use("/api", couponRoutes);
app.use("/api/admin", platformAdminRoutes);
app.use("/api/marketplace", marketplaceRoutes);
app.use("/api/marketplace", marketplaceInstallRoutes);
app.use("/api/marketplace", marketplaceReviewRoutes);
app.use("/api/marketplace", marketplacePaymentRoutes);
app.use("/api/developer", customToolRoutes);
app.use("/api", workspaceRoutes);
app.use("/api", projectRoutes);
app.use("/api/skills", skillRoutes);
app.use("/api/tasks", taskRoutes);
app.use("/api/activity", activityRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/confirmations", confirmationRoutes);
app.use("/api/research", researchRoutes);
app.use("/api/voice", voiceRoutes);
app.use("/api/files", filesRoutes);
app.use("/api/content", contentRoutes);
// These must be mounted BEFORE the general "/api/integrations" catalog route
// below — Express matches by path PREFIX, so that catalog router (which
// requires login for every request reaching it) would otherwise intercept
// anything starting with "/api/integrations", including the public webhook,
// before this more specific router ever got a chance to run.
app.use("/api/integrations/meta", metaAuthRoutes);
app.use("/api/integrations/whatsapp", whatsappAuthRoutes);
app.use("/api/integrations/wordpress", wordpressAuthRoutes);
app.use("/api/integrations/woocommerce", woocommerceAuthRoutes);
app.use("/api/integrations/gmail", gmailAuthRoutes);
app.use("/api/integrations/google_calendar", createGoogleServiceRouter("google_calendar", "Google Calendar"));
app.use("/api/integrations/google_drive", createGoogleServiceRouter("google_drive", "Google Drive"));
app.use("/api/integrations/google_docs", createGoogleServiceRouter("google_docs", "Google Docs"));
app.use("/api/integrations/google_sheets", createGoogleServiceRouter("google_sheets", "Google Sheets"));
app.use("/api/integrations/shopify", shopifyAuthRoutes);
app.use("/api/integrations", integrationRoutes);
app.use("/api/automations", automationRoutes);
app.use("/api/triggers", eventWebhookRoutes);

// Serve the built client in production (single-service deploy).
const clientDist = join(__dirname, "..", "client", "dist");
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get("*", (req, res) => {
    if (req.path.startsWith("/api")) return res.status(404).json({ error: "Not found" });
    res.sendFile(join(clientDist, "index.html"));
  });
}

// Global JSON error handler (Phase 19 §16/§34/§36) — must be registered
// last, after every route/static handler, and must take all 4 arguments
// for Express to recognize it as an error handler rather than ordinary
// middleware. Found via Phase 19's required Redis-outage failure testing:
// with no handler here, an unhandled rejection from a Redis-backed
// middleware (rate limiter, session store) fell through to Express's own
// default error page — an HTML stack trace, including this server's real
// filesystem paths, returned with every other route's JSON-only
// contract broken. Logged server-side with the real error (never sent to
// the client); the client only ever sees a generic message plus the
// request id already stamped by requestId() above, so a report from a
// user can still be correlated to the real error in structured logs
// without exposing anything about the server's internals.
app.use((err, req, res, next) => {
  logger.error("Unhandled request error", {
    requestId: req.requestId,
    endpoint: `${req.method} ${req.path}`,
    error: err.message,
  });
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error.", requestId: req.requestId || null });
});

app.listen(PORT, () => {
  console.log(`AI Agent Platform API running on http://localhost:${PORT}`);
  initializeSchedulesOnBoot(runScheduledAutomation);
  initializeCheckinPushScheduler(); // daily Meta Ads check-in push, 9am user timezone
  // Safe template sync on boot: unmodified installed agents auto-update to
  // the latest template instructions; customized agents are never
  // overwritten, only notified once per template version. Idempotent.
  setImmediate(() => { try { const r = runTemplateSyncSweep(); if (r.autoUpdated.length || r.notices.length) console.log(`Template sync: ${r.autoUpdated.length} auto-updated, ${r.notices.length} notices`); } catch (e) { console.error("Template sync sweep failed:", e.message); } });
  initializeQueueProcessor();
  // [OPTIONAL, default true] Set RUN_INLINE_JOB_PROCESSOR=false once one or
  // more standalone `node worker.js` processes are handling jobs (Phase 18
  // §8/§9) — otherwise both this inline processor and the external
  // worker(s) claim from the same queue at once, which is safe (SQLite's
  // atomic claim prevents double-processing) but wastes a poll cycle here
  // for no benefit once dedicated workers exist.
  if (process.env.RUN_INLINE_JOB_PROCESSOR !== "false") initializeJobProcessor();
  setInterval(sweepExpiredConfirmations, 60_000); // catch ignored confirmations once a minute
  setInterval(sweepExpiredTrials, 60_000 * 60); // check for ended trials once an hour
  setInterval(sweepExpiredIdempotencyKeys, 60_000 * 15); // clear expired Idempotency-Key reservations every 15 minutes
});
