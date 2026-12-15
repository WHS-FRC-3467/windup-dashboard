/**
 * Windup Dashboard Worker — Cloudflare Worker entry point.
 * Apps (Windup Attendance, ...) are registered in src/apps/index.ts.
 *
 * Routes:
 *   /slack/*      Slack interactivity (buttons, modals)          -> src/slack/routes.ts
 *   /auth/*       Google sign-in for the dashboard                -> src/api/auth.ts
 *   /api/qr/*     Admin QR display tokens                         -> src/checkin/routes.ts
 *   /api/*        Dashboard JSON API                              -> src/api/routes.ts
 *   /checkin/*    Student QR check-in (+ Sign in with Slack)      -> src/checkin/routes.ts
 *   /slips/*      Pre-filled permission form (signed link)       -> src/slips/routes.ts
 *   /mcp, /authorize, /oauth/*, /.well-known/oauth-*  Claude connector (MCP + OAuth) -> src/mcp/
 *   /api/mcp/*    Claude connector connections (Settings)          -> src/mcp/api.ts
 *   everything else: dashboard SPA (static assets)
 * Cron (every 5 min): src/jobs/index.ts. Cron (every minute): send queued DMs, src/slack/outbox.ts
 */
import { Hono, type Context, type Next } from "hono";
import { mcpRoutes } from "./mcp/oauth";
import { mcpApi } from "./mcp/api";
import type { AppEnv, Env } from "./env";
import { slackRoutes } from "./slack/routes";
import { authRoutes } from "./api/auth";
import { apiRoutes } from "./api/routes";
import { hubRoutes } from "./api/hub";
import { studentRoutes } from "./api/student";
import { checkinRoutes, qrApiRoutes } from "./checkin/routes";
import { slipRoutes } from "./slips/routes";
import { runScheduledJobs } from "./jobs/index";
import { DM_OUTBOX_CRON, drainDmOutbox } from "./slack/outbox";
import { APPS } from "./apps/index";
import { getConfig } from "./config/load";
import { appEnabled } from "./config/schema";
import { sessionCookies } from "./auth/session";
import { DEFAULT_BODY_LIMIT, requestBodyLimit } from "./api/bodyLimit";

const app = new Hono<AppEnv>();

/**
 * Routes that may take more than the 1 MB default body (src/api/bodyLimit.ts): file uploads and
 * the Claude connector. Each limit leaves room above the largest file the route accepts.
 */
const MiB = 1024 * 1024;
const BODY_LIMITS: [RegExp, number][] = [
  // purchases_attach_invoice: base64 up to 14,500,000 characters (a 10 MB file);
  // cam_load_part_dxf: DXF text up to 8,000,000 characters, larger once escaped as JSON.
  [/^\/mcp$/, 20 * MiB],
  // Receipts and order files, multipart, at most 15 MB each (src/apps/purchases/files.ts).
  [/^\/api\/purchases\/(reimbursements\/[^/]+\/receipt|orders\/[^/]+\/files)$/, 16 * MiB],
  // DXF parts (8 MB each, src/apps/cam/ops.ts) as JSON or multipart, and jobs that carry them
  // with the programs a browser computed (2 MB each, src/apps/cam/browser.ts).
  [/^\/api\/cam\/(parts|parts\/outline|jobs|jobs\/prepare|jobs\/store)$/, 32 * MiB],
  [/^\/cam\/x\/(part-outline|process|process-job|prepare\/[^/]+|store-job)$/, 32 * MiB],
];

/** Paths the Claude connector answers (also in wrangler.toml run_worker_first). */
const MCP_PATHS = ["/mcp", "/mcp/*", "/authorize", "/oauth/*", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/*", "/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/*"];

// First, so it wraps every route: a renewed session cookie reaches the browser even when a route
// returns its own Response (CSV exports, /authorize, CAM downloads, ...).
app.use("*", sessionCookies);
app.use("*", requestBodyLimit((path) => BODY_LIMITS.find(([re]) => re.test(path))?.[1] ?? DEFAULT_BODY_LIMIT));
app.get("/healthz", (c) => c.json({ ok: true }));
app.route("/slack", slackRoutes);
app.route("/auth", authRoutes);
app.route("/api/qr", qrApiRoutes);
// Each hub app's own API (src/apps/<id>), before the shared /api router.
for (const a of APPS) {
  if (!a.api) continue;
  // A switched-off app's API answers 404, like an app that doesn't exist.
  app.use(`/api/${a.id}/*`, async (c, next) => (appEnabled(await getConfig(c.env), a.id) ? next() : c.json({ error: "not_found", message: "Not found" }, 404)));
  app.route(`/api/${a.id}`, a.api);
}
for (const a of APPS) {
  if (!a.pages) continue;
  app.use(`${a.pages.mount}/*`, async (c, next) => (appEnabled(await getConfig(c.env), a.id) ? next() : c.text("Not found", 404)));
  app.route(a.pages.mount, a.pages.routes);
}
// Claude connector (src/mcp/, docs/MCP_PLAN.md): 404 everywhere while mcp.enabled is off.
const mcpOn = async (c: Context<AppEnv>, next: Next) => ((await getConfig(c.env)).mcp.enabled ? next() : c.json({ error: "not_found", message: "Not found" }, 404));
for (const p of MCP_PATHS) app.use(p, mcpOn);
app.route("/", mcpRoutes);
app.route("/api/mcp", mcpApi);
app.route("/api", hubRoutes);
app.route("/api/student", studentRoutes);
app.route("/api", apiRoutes);
app.route("/checkin", checkinRoutes);
app.route("/slips", slipRoutes);

app.onError((err, c) => {
  console.error("Unhandled error", err);
  return c.json({ error: "internal_error" }, 500);
});

// Anything else falls through to the dashboard SPA.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === DM_OUTBOX_CRON) ctx.waitUntil(drainDmOutbox(env, controller.scheduledTime));
    else ctx.waitUntil(runScheduledJobs(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;

export { app };
