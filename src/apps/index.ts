/**
 * Registry of Windup Dashboard apps. Add a new app by creating src/apps/<id>/index.ts
 * (exporting a HubApp, see ./types.ts) and listing it here.
 */
import type { HubApp, SlackActionHandler, SlackViewHandler } from "./types";
import { attendanceApp } from "./attendance/index";

export const APPS: readonly HubApp[] = [attendanceApp];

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

const actionIndex = new Map<string, SlackActionHandler>(APPS.flatMap((a) => Object.entries(a.slack?.actions ?? {})));
const viewIndex = new Map<string, SlackViewHandler>(APPS.flatMap((a) => Object.entries(a.slack?.views ?? {})));

export function slackActionHandler(actionId: string): SlackActionHandler | undefined {
  return actionIndex.get(actionId);
}

export function slackViewHandler(callbackId: string): SlackViewHandler | undefined {
  return viewIndex.get(callbackId);
}
