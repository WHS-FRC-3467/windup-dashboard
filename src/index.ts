/**
 * Windup Dashboard (Windham Watcher Worker) — Cloudflare Worker entry point.
 * Apps (Windup Attendance, ...) are registered in src/apps/index.ts.
 *
 * Routes:
 *   /slack/*      Slack interactivity (buttons, modals)          -> src/slack/routes.ts
 *   /auth/*       Google sign-in for the dashboard                -> src/api/auth.ts
 *   /api/qr/*     Admin QR display tokens                         -> src/checkin/routes.ts
 *   /api/*        Dashboard JSON API                              -> src/api/routes.ts
 *   /checkin/*    Student QR check-in (+ Sign in with Slack)      -> src/checkin/routes.ts
 *   everything else: dashboard SPA (static assets)
 * Cron (every 5 min): src/jobs/index.ts
 */
import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { slackRoutes } from "./slack/routes";
import { authRoutes } from "./api/auth";
import { apiRoutes } from "./api/routes";
import { checkinRoutes, qrApiRoutes } from "./checkin/routes";
import { runScheduledJobs } from "./jobs/index";
import { APPS } from "./apps/index";

const app = new Hono<AppEnv>();

app.get("/healthz", (c) => c.json({ ok: true }));
app.route("/slack", slackRoutes);
app.route("/auth", authRoutes);
app.route("/api/qr", qrApiRoutes);
// Each hub app's own API (src/apps/<id>), before the shared /api router.
for (const a of APPS) if (a.api) app.route(`/api/${a.id}`, a.api);
app.route("/api", apiRoutes);
app.route("/checkin", checkinRoutes);

app.onError((err, c) => {
  console.error("Unhandled error", err);
  return c.json({ error: "internal_error" }, 500);
});

// Anything else falls through to the dashboard SPA.
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledJobs(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;

export { app };
