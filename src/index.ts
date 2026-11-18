/**
 * Windup Dashboard Worker (formerly Windham Watcher) — Cloudflare Worker entry point.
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
import { hubRoutes } from "./api/hub";
import { studentRoutes } from "./api/student";
import { checkinRoutes, qrApiRoutes } from "./checkin/routes";
import { runScheduledJobs } from "./jobs/index";
import { APPS } from "./apps/index";
import { getConfig } from "./config/load";
import { appEnabled } from "./config/schema";

const app = new Hono<AppEnv>();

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

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runScheduledJobs(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;

export { app };
