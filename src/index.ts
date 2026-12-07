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
import { runScheduledJobs } from "./jobs/index";
import { drainDmOutbox } from "./slack/outbox";
import { APPS } from "./apps/index";
import { getConfig } from "./config/load";
import { appEnabled } from "./config/schema";

const app = new Hono<AppEnv>();

/** Paths the Claude connector answers (also in wrangler.toml run_worker_first). */
const MCP_PATHS = ["/mcp", "/mcp/*", "/authorize", "/oauth/*", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/*", "/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/*"];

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

app.onError((err, c) => {
  console.error("Unhandled error", err);
  return c.json({ error: "internal_error" }, 500);
});

// Anything else falls through to the dashboard SPA.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

/**
 * The cron trigger that only sends queued DMs (wrangler.toml [triggers]). It is a trigger of its
 * own so the sends get a whole invocation's subrequests, apart from the 5-minute jobs.
 */
export const DM_OUTBOX_CRON = "* * * * *";

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === DM_OUTBOX_CRON) ctx.waitUntil(drainDmOutbox(env, controller.scheduledTime));
    else ctx.waitUntil(runScheduledJobs(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;

export { app };
