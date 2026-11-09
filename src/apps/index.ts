/**
 * Registry of Windup Dashboard apps. Add a new app by creating src/apps/<id>/index.ts
 * (exporting a HubApp, see ./types.ts) and listing it here.
 */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { appEnabled } from "../config/schema";
import type { HubApp, RsvpChange, SlackActionHandler, SlackViewHandler } from "./types";
import { attendanceApp } from "./attendance/index";
import { transportApp } from "./transport/index";

export const APPS: readonly HubApp[] = [attendanceApp, transportApp];

/** Step names used by the shared cron steps in src/jobs/index.ts; apps can't reuse them. */
export const CORE_JOB_NAMES = ["config", "sync", "roster-bootstrap", "roster", "purge-sessions", "unexpected"] as const;

/** Throws if two apps claim the same id, Slack action_id, modal callback_id or job name. */
export function checkRegistry(apps: readonly HubApp[]): void {
  const seen = (what: string) => {
    const s = new Set<string>();
    return (key: string, app: string) => {
      if (s.has(key)) throw new Error(`Duplicate ${what} "${key}" (app ${app})`);
      s.add(key);
    };
  };
  const ids = seen("app id");
  const actions = seen("Slack action_id");
  const views = seen("Slack callback_id");
  const jobs = seen("job name");
  for (const name of CORE_JOB_NAMES) jobs(name, "core");
  for (const app of apps) {
    ids(app.id, app.id);
    for (const k of Object.keys(app.slack?.actions ?? {})) actions(k, app.id);
    for (const k of Object.keys(app.slack?.views ?? {})) views(k, app.id);
    for (const j of app.jobs ?? []) jobs(j.name, app.id);
  }
}

checkRegistry(APPS);

const actionIndex = new Map<string, { app: HubApp; handler: SlackActionHandler }>(
  APPS.flatMap((app) => Object.entries(app.slack?.actions ?? {}).map(([k, handler]) => [k, { app, handler }] as const)),
);
const viewIndex = new Map<string, { app: HubApp; handler: SlackViewHandler }>(
  APPS.flatMap((app) => Object.entries(app.slack?.views ?? {}).map(([k, handler]) => [k, { app, handler }] as const)),
);

/** Handler for a Slack action_id, or undefined. Pass cfg to ignore apps that are switched off. */
export function slackActionHandler(actionId: string, cfg?: AppConfig): SlackActionHandler | undefined {
  const hit = actionIndex.get(actionId);
  return hit && (!cfg || appEnabled(cfg, hit.app.id)) ? hit.handler : undefined;
}

/** Handler for a modal callback_id, or undefined. Pass cfg to ignore apps that are switched off. */
export function slackViewHandler(callbackId: string, cfg?: AppConfig): SlackViewHandler | undefined {
  const hit = viewIndex.get(callbackId);
  return hit && (!cfg || appEnabled(cfg, hit.app.id)) ? hit.handler : undefined;
}

/** Apps switched on in this config. */
export function enabledApps(cfg: AppConfig, apps: readonly HubApp[] = APPS): HubApp[] {
  return apps.filter((a) => appEnabled(cfg, a.id));
}

/** Tell every enabled app about an RSVP change. Never throws. */
export async function notifyRsvpChange(env: Env, cfg: AppConfig, change: RsvpChange): Promise<void> {
  for (const app of enabledApps(cfg)) {
    if (!app.onRsvpChange) continue;
    try {
      await app.onRsvpChange(env, change);
    } catch (e) {
      console.error(`${app.id}.onRsvpChange failed`, e);
    }
  }
}

/** Tell every enabled app that an admin cancelled an attendance event. Never throws. */
export async function notifyEventCancelled(env: Env, cfg: AppConfig, eventId: string): Promise<void> {
  for (const app of enabledApps(cfg)) {
    if (!app.onEventCancelled) continue;
    try {
      await app.onEventCancelled(env, cfg, eventId);
    } catch (e) {
      console.error(`${app.id}.onEventCancelled failed`, e);
    }
  }
}
