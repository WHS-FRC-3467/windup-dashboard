/**
 * Hub-wide API that both mentors and students use. Mounted at /api before the mentor-only
 * router (src/api/routes.ts), so these paths don't require the Google allowlist.
 *   GET /api/me   who is signed in: staff (Google, on the access list) or student (Slack)
 */
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { getConfig } from "../config/load";
import { canManageTransport, type AppConfig } from "../config/schema";
import { resolveRole } from "../auth/roles";
import { getSession } from "../auth/session";
import { staffSlackFor } from "../auth/staffSlack";
import { APPS, enabledApps } from "../apps/index";
import type { MeResponse } from "./types";

export const hubRoutes = new Hono<AppEnv>();
hubRoutes.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

function common(cfg: AppConfig) {
  return {
    timezone: cfg.timezone,
    types: cfg.event_types.map((t) => ({ id: t.id, name: t.name ?? t.id })),
    apps: enabledApps(cfg, APPS).map((a) => a.id),
  };
}

hubRoutes.get("/me", async (c) => {
  const cfg = await getConfig(c.env);
  const google = await getSession(c, "google");
  const role = google ? await resolveRole(c.env, cfg, google.subject) : null;
  if (google && role) {
    const slack = await staffSlackFor(c.env, google.subject);
    const body: MeResponse = {
      kind: "staff",
      email: google.subject,
      name: google.name,
      role,
      slackUserId: slack?.userId ?? null,
      slack,
      transportManager: canManageTransport(cfg, google.subject, role),
      ...common(cfg),
    };
    return c.json(body);
  }
  const slack = await getSession(c, "slack");
  if (slack) {
    const body: MeResponse = {
      kind: "student",
      email: null,
      name: slack.name,
      role: "student",
      slackUserId: slack.subject,
      slack: null,
      transportManager: false,
      ...common(cfg),
    };
    return c.json(body);
  }
  if (google) return c.json({ error: "forbidden", message: "Your account is not on the dashboard allowlist." }, 403);
  return c.json({ error: "unauthenticated" }, 401);
});
