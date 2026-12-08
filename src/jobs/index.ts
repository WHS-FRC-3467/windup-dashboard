/**
 * 5-minute cron entry point:
 *   getConfig -> calendar sync -> (roster bootstrap if usergroup_members is empty)
 *   -> each app's jobs in registry order (src/apps/index.ts; for Windup Attendance: publish,
 *      response-lock re-render, RSVP reminders, slip reminders)
 *   -> roster refresh (hourly) -> purge sessions (daily) -> send stuck DMs (normally none).
 * One run may make only 50 subrequests on Cloudflare's free plan (Slack, Google and D1 calls all
 * count), so steps that can fan out are capped or handed to the DM outbox, and the hourly roster
 * refresh waits a tick when this one published posts.
 * Each step is isolated in try/catch; this function never throws.
 */
import type { Env } from "../env";
import { APPS_OFF_BY_DEFAULT, appEnabled, type AppConfig } from "../config/schema";
import { getConfig } from "../config/load";
import { refreshRoster } from "../slack/jobs";
import { drainIfStuck } from "../slack/outbox";
import { purgeExpiredSessions } from "../auth/session";
import type { HubApp, JobSummary } from "../apps/types";
import { APPS } from "../apps/index";
import { syncCalendars } from "./sync";
import { jobRan, recordJob } from "./jobRuns";

export type { JobSummary } from "../apps/types";
export { refreshLockedPosts } from "./locks";

async function step<T>(name: string, summary: JobSummary, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    summary.errors.push(name);
    console.error(`Scheduled job step "${name}" failed`, e);
    return undefined;
  }
}

/** Entry point for the 5-minute cron. Must never throw (log and continue per job). */
export async function runScheduledJobs(env: Env, now: Date, apps: readonly HubApp[] = APPS): Promise<JobSummary> {
  const summary: JobSummary = { sync: null, publish: null, locksRefreshed: 0, rosterRefreshed: false, sessionsPurged: false, errors: [] };
  try {
    const nowMs = now.getTime();
    const hourKey = now.toISOString().slice(0, 13); // "2026-11-04T18" (UTC)
    const dayKey = now.toISOString().slice(0, 10);

    const cfg: AppConfig | undefined = await step("config", summary, () => getConfig(env));

    if (cfg) {
      summary.sync = (await step("sync", summary, () => syncCalendars(env, cfg, now))) ?? null;

      // Publishing needs a roster for the "No response" count; bootstrap it if empty.
      await step("roster-bootstrap", summary, async () => {
        const any = await env.DB.prepare("SELECT 1 AS x FROM usergroup_members LIMIT 1").first();
        if (!any && !(await jobRan(env, "roster", hourKey))) {
          await refreshRoster(env, now);
          await recordJob(env, "roster", hourKey, nowMs);
          summary.rosterRefreshed = true;
        }
      });
    }

    for (const app of apps) {
      // Without a config we can't tell which apps are switched off; only the always-on attendance app runs.
      if (cfg ? !appEnabled(cfg, app.id) : APPS_OFF_BY_DEFAULT.has(app.id)) continue;
      for (const job of app.jobs ?? []) {
        if (job.needsConfig && !cfg) continue;
        await step(job.name, summary, () => job.run({ env, cfg, now, summary }));
      }
    }

    await step("roster", summary, async () => {
      // Publishing is the expensive part of a tick and usually falls on the hour, like this
      // refresh. Leave the refresh for the next tick so the two don't share one subrequest budget.
      if ((summary.publish?.published ?? 0) > 0) return;
      if (await jobRan(env, "roster", hourKey)) return;
      await refreshRoster(env, now);
      await recordJob(env, "roster", hourKey, nowMs);
      summary.rosterRefreshed = true;
    });

    await step("purge-sessions", summary, async () => {
      if (await jobRan(env, "purge_sessions", dayKey)) return;
      await purgeExpiredSessions(env);
      await recordJob(env, "purge_sessions", dayKey, nowMs);
      summary.sessionsPurged = true;
    });

    await step("dm-outbox", summary, async () => void (await drainIfStuck(env, nowMs)));
  } catch (e) {
    summary.errors.push("unexpected");
    console.error("runScheduledJobs: unexpected error", e);
  }
  return summary;
}
