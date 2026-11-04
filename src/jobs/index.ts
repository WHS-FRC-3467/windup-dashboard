// OWNER: Google/scheduler module.
/**
 * 5-minute cron entry point:
 *   getConfig -> calendar sync -> (roster bootstrap if usergroup_members is empty) -> publish
 *   -> response-lock re-render -> RSVP reminders -> slip reminders -> roster refresh (hourly) -> purge sessions (daily).
 * Each step is isolated in try/catch; this function never throws.
 */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { getConfig } from "../config/load";
import { runRsvpReminders, refreshRoster } from "../slack/jobs";
import { runSlipReminders } from "../slips/index";
import { purgeExpiredSessions } from "../auth/session";
import { refreshEventMessage } from "../slack/publish";
import { effectiveLockTime } from "../db/rsvp";
import type { EventRow } from "../db/types";
import { syncCalendars, type SyncSummary } from "./sync";
import { publishDueEvents, type PublishSummary } from "./publish";

export interface JobSummary {
  sync: SyncSummary | null;
  publish: PublishSummary | null;
  /** Posts re-rendered because their response lock passed. */
  locksRefreshed: number;
  rosterRefreshed: boolean;
  sessionsPurged: boolean;
  /** Names of steps that threw. */
  errors: string[];
}

async function step<T>(name: string, summary: JobSummary, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    summary.errors.push(name);
    console.error(`Scheduled job step "${name}" failed`, e);
    return undefined;
  }
}

async function jobRan(env: Env, job: string, key: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job = ?1 AND run_key = ?2").bind(job, key).first());
}

async function recordJob(env: Env, job: string, key: string, at: number): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO job_runs (job, run_key, ran_at) VALUES (?1, ?2, ?3)").bind(job, key, at).run();
}

/**
 * Re-render each published, scheduled event once when its response lock time passes
 * (buttons -> "Responses are closed"). Deduped via job_runs (job='lock', run_key=event id);
 * the row is written only after a successful refresh, so failures retry next tick.
 */
export async function refreshLockedPosts(env: Env, cfg: AppConfig, nowMs: number): Promise<number> {
  // Types with a scheduled lock, plus any event an admin reopened (it locks again at its start, or
  // at its end when reopened after it started).
  const typeIds = cfg.event_types.filter((t) => t.response_lock).map((t) => t.id);
  const typeFilter = typeIds.length ? `e.type_id IN (${typeIds.map((_, i) => `?${i + 2}`).join(",")}) OR ` : "";
  const rows = (
    await env.DB.prepare(
      `SELECT e.id, e.type_id, e.start_at, e.end_at, e.responses_override, e.responses_override_at FROM events e
        WHERE e.published_at IS NOT NULL AND e.status = 'scheduled' AND e.end_at > ?1
          AND (${typeFilter}e.responses_override = 'open')
          AND NOT EXISTS (SELECT 1 FROM job_runs j WHERE j.job = 'lock' AND j.run_key = e.id)`,
    )
      .bind(nowMs - 86_400_000, ...typeIds)
      .all<Pick<EventRow, "id" | "type_id" | "start_at" | "end_at" | "responses_override" | "responses_override_at">>()
  ).results;
  let n = 0;
  for (const ev of rows) {
    const lt = effectiveLockTime(cfg, ev);
    if (lt === null || lt > nowMs) continue;
    try {
      await refreshEventMessage(env, ev.id);
      await recordJob(env, "lock", ev.id, nowMs);
      n++;
    } catch (e) {
      console.error(`Lock refresh failed for ${ev.id}`, e);
    }
  }
  return n;
}

/** Entry point for the 5-minute cron. Must never throw (log and continue per job). */
export async function runScheduledJobs(env: Env, now: Date): Promise<JobSummary> {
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

      summary.publish = (await step("publish", summary, () => publishDueEvents(env, cfg, now))) ?? null;

      summary.locksRefreshed = (await step("response-locks", summary, () => refreshLockedPosts(env, cfg, nowMs))) ?? 0;
    }

    await step("rsvp-reminders", summary, () => runRsvpReminders(env, now));
    await step("slip-reminders", summary, () => runSlipReminders(env, now));

    await step("roster", summary, async () => {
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
  } catch (e) {
    summary.errors.push("unexpected");
    console.error("runScheduledJobs: unexpected error", e);
  }
  return summary;
}
