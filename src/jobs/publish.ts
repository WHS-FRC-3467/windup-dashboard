/**
 * Publish step: decides which unpublished, scheduled events are due and calls publishEvent.
 *
 * weekly: R = latestWeeklyRun(now). If job_runs has no (weekly:<type>, <ISO date of R>):
 *   - normal (now < R + 1 day): publish unpublished events with start in [R, R + horizon)
 *     and start > now. The job_runs row is written only if every publish succeeded, so
 *     failures retry on the next tick (until R + 1 day).
 *   - late (now >= R + 1 day; Worker was down or just deployed): catch-up run that still
 *     publishes the events in that window that haven't started yet, and is recorded
 *     regardless of failures (a warning is logged).
 *   publish_late_additions: every tick, also publish unpublished events with
 *   start in (now, lastRecordedRun + horizon).
 * lead_time: publish when now >= leadTimePublishAt(start) and start > now.
 * Events that already started are never published.
 * At most MAX_PUBLISH_PER_TICK events are posted per run; the rest wait for the next tick
 * (5 minutes), and a weekly run is only recorded once nothing is left waiting.
 */
import type { Env } from "../env";
import { parseDuration, type AppConfig, type EventType } from "../config/schema";
import { SlackApiError } from "../slack/api";
import { publishEvent } from "../slack/publish";
import { latestWeeklyRun, plannedPublishAt, weeklyHorizonEnd, weeklyRunKey, weeklyRunTimeFromKey } from "./plan";

const DAY = 86_400_000;
/**
 * Posting one event costs about seven subrequests (one Slack call, six D1 queries) and a run may
 * make 50 in all on Cloudflare's free plan. Running out between the Slack post and the D1 update
 * that records it would post the event again next tick, so stop well short of the limit.
 */
export const MAX_PUBLISH_PER_TICK = 4;
/**
 * Slack errors that mean the whole channel is unusable, so every other event of the type would
 * fail the same way. After one of these the rest of the type waits for the next tick without
 * using up the tick's turns: a type whose channel was archived can't hold back the types after it.
 */
const CHANNEL_ERRORS = new Set(["channel_not_found", "is_archived", "not_in_channel", "restricted_action", "access_denied"]);
const channelError = (e: unknown): boolean => e instanceof SlackApiError && CHANNEL_ERRORS.has(e.code);

export interface PublishSummary {
  published: number;
  failed: number;
  weeklyRuns: number;
  /** Due events left for the next tick because this one reached MAX_PUBLISH_PER_TICK. */
  deferred: number;
  /** Failed posts that count toward MAX_PUBLISH_PER_TICK (all but channel-level failures). */
  attempts: number;
}

interface Candidate {
  id: string;
  start_at: number;
}

async function unpublished(env: Env, typeId: string, fromExclusive: number, toExclusive: number): Promise<Candidate[]> {
  return (
    await env.DB.prepare(
      `SELECT id, start_at FROM events WHERE type_id = ?1 AND status = 'scheduled' AND published_at IS NULL
         AND start_at > ?2 AND start_at < ?3 ORDER BY start_at`,
    )
      .bind(typeId, fromExclusive, toExclusive)
      .all<Candidate>()
  ).results;
}

/**
 * Publish `ids` (all of one event type) in order. Returns how many failed or were left for the
 * next tick. `failed` holds the ids that failed this tick, which are not tried twice. After a
 * channel-level failure the rest of the ids are skipped (see CHANNEL_ERRORS).
 */
async function tryPublish(env: Env, ids: string[], s: PublishSummary, done: Set<string>, failed: Set<string>): Promise<number> {
  let failures = 0;
  let stop = false;
  for (const id of ids) {
    if (done.has(id)) continue;
    if (stop || failed.has(id)) {
      stop = true;
      failures++;
      continue;
    }
    if (s.published + s.attempts >= MAX_PUBLISH_PER_TICK) {
      s.deferred++;
      failures++;
      continue;
    }
    try {
      await publishEvent(env, id);
      done.add(id);
      s.published++;
    } catch (e) {
      failures++;
      s.failed++;
      failed.add(id);
      // A failure that is not the channel's fault uses up one of the tick's turns, as before.
      if (channelError(e)) stop = true;
      else s.attempts++;
      console.error(`publishEvent failed for ${id}`, e);
    }
  }
  return failures;
}

async function publishWeekly(env: Env, cfg: AppConfig, type: EventType, now: number, s: PublishSummary, done: Set<string>, failed: Set<string>): Promise<void> {
  const p = type.publish;
  if (p.mode !== "weekly") return;
  const tz = cfg.timezone;
  const job = `weekly:${type.id}`;
  const runTime = latestWeeklyRun(now, p, tz);
  const runKey = weeklyRunKey(runTime, tz);

  const exists = await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job = ?1 AND run_key = ?2").bind(job, runKey).first();
  if (!exists) {
    const late = now >= runTime + DAY;
    if (late) console.warn(`Weekly run ${job} ${runKey} is more than a day late; publishing only events that haven't started.`);
    // start in [runTime, end) and > now; runTime <= now so "> now" covers the lower bound.
    const end = weeklyHorizonEnd(runTime, p, tz);
    const due = await unpublished(env, type.id, now, end);
    const deferredBefore = s.deferred;
    const failures = await tryPublish(env, due.map((r) => r.id), s, done, failed);
    // A late catch-up run is recorded despite failures, but not while events are still waiting
    // their turn: the next tick picks those up.
    if (failures === 0 || (late && s.deferred === deferredBefore)) {
      await env.DB.prepare("INSERT OR IGNORE INTO job_runs (job, run_key, ran_at) VALUES (?1, ?2, ?3)").bind(job, runKey, now).run();
      s.weeklyRuns++;
    }
  }

  if (p.publish_late_additions) {
    const last = await env.DB.prepare("SELECT run_key FROM job_runs WHERE job = ?1 ORDER BY run_key DESC LIMIT 1").bind(job).first<{ run_key: string }>();
    if (last) {
      const lastRun = weeklyRunTimeFromKey(last.run_key, p.at, tz);
      const end = weeklyHorizonEnd(lastRun, p, tz);
      const due = await unpublished(env, type.id, now, end);
      await tryPublish(env, due.map((r) => r.id), s, done, failed);
    }
  }
}

async function publishLeadTime(env: Env, cfg: AppConfig, type: EventType, now: number, s: PublishSummary, done: Set<string>, failed: Set<string>): Promise<void> {
  const p = type.publish;
  if (p.mode !== "lead_time") return;
  // Anything due now starts within lead (+2 days slack for DST and the local-date/`at` rounding).
  const maxStart = now + parseDuration(p.lead) + 2 * DAY;
  const rows = await unpublished(env, type.id, now, maxStart);
  const due = rows
    .filter((r) => {
      const at = plannedPublishAt(type, r.start_at, cfg.timezone);
      return at !== null && now >= at;
    })
    .map((r) => r.id);
  await tryPublish(env, due, s, done, failed);
}

/** Publish everything that is due at `now`. Each publishEvent failure is logged and isolated. */
export async function publishDueEvents(env: Env, cfg: AppConfig, nowDate: Date): Promise<PublishSummary> {
  const now = nowDate.getTime();
  const s: PublishSummary = { published: 0, failed: 0, weeklyRuns: 0, deferred: 0, attempts: 0 };
  const done = new Set<string>();
  const failed = new Set<string>();
  for (const type of cfg.event_types) {
    try {
      if (type.publish.mode === "weekly") await publishWeekly(env, cfg, type, now, s, done, failed);
      else await publishLeadTime(env, cfg, type, now, s, done, failed);
    } catch (e) {
      console.error(`Publish step for type ${type.id} failed`, e);
    }
  }
  return s;
}
