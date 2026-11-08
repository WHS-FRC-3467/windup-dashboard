/** Windup Attendance: re-render Slack posts once their response lock passes. */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { refreshEventMessage } from "../slack/publish";
import { effectiveLockTime } from "../db/rsvp";
import type { EventRow } from "../db/types";
import { recordJob } from "./jobRuns";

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
