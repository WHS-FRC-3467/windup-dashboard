/**
 * Pure publish-time planning. All wall-clock rules are evaluated in the config timezone
 * with luxon; day/week durations use calendar arithmetic so they are DST-safe
 * (e.g. a 7d horizon from Sunday 18:00 always ends the next Sunday 18:00 local).
 */
import { DateTime } from "luxon";
import { durationRe, parseDuration, type EventType, type Weekday } from "../config/schema";

const WEEKDAY_NUM: Record<Weekday, number> = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };

type WeeklyRule = { day: Weekday; at: string; horizon: string };

function hm(at: string): { hour: number; minute: number } {
  const [h, m] = at.split(":").map(Number);
  return { hour: h, minute: m };
}

function atTime(dt: DateTime, at: string): DateTime {
  return dt.set({ ...hm(at), second: 0, millisecond: 0 });
}

/** Add a config duration; d/w are calendar days in the zone (DST-safe), m/h are exact. */
export function addDuration(ms: number, dur: string, tz: string, sign: 1 | -1 = 1): number {
  const m = durationRe.exec(dur);
  if (!m) throw new Error(`Invalid duration: ${dur}`);
  const n = Number(m[1]) * sign;
  if (m[2] === "d" || m[2] === "w") {
    return DateTime.fromMillis(ms, { zone: tz }).plus(m[2] === "d" ? { days: n } : { weeks: n }).toMillis();
  }
  return ms + sign * parseDuration(dur);
}

/** Most recent weekly run time (day at `at`, local) that is <= now. */
export function latestWeeklyRun(now: number, rule: Pick<WeeklyRule, "day" | "at">, tz: string): number {
  const dt = DateTime.fromMillis(now, { zone: tz });
  const diff = (dt.weekday - WEEKDAY_NUM[rule.day] + 7) % 7;
  let c = atTime(dt.startOf("day").minus({ days: diff }), rule.at);
  if (c.toMillis() > now) c = atTime(c.minus({ weeks: 1 }), rule.at);
  return c.toMillis();
}

/** First weekly run time strictly after t. */
export function nextWeeklyRunAfter(t: number, rule: Pick<WeeklyRule, "day" | "at">, tz: string): number {
  const dt = DateTime.fromMillis(t, { zone: tz });
  const diff = (WEEKDAY_NUM[rule.day] - dt.weekday + 7) % 7;
  let c = atTime(dt.startOf("day").plus({ days: diff }), rule.at);
  if (c.toMillis() <= t) c = atTime(c.plus({ weeks: 1 }), rule.at);
  return c.toMillis();
}

/** End of the window covered by a weekly run at runTime: [runTime, runTime + horizon). */
export function weeklyHorizonEnd(runTime: number, rule: Pick<WeeklyRule, "horizon">, tz: string): number {
  return addDuration(runTime, rule.horizon, tz);
}

/** ISO date (in tz) of a run — the job_runs run_key for weekly runs. */
export function weeklyRunKey(runTime: number, tz: string): string {
  return DateTime.fromMillis(runTime, { zone: tz }).toISODate()!;
}

/** Inverse of weeklyRunKey: run key + at -> run time ms. */
export function weeklyRunTimeFromKey(key: string, at: string, tz: string): number {
  return atTime(DateTime.fromISO(key, { zone: tz }), at).toMillis();
}

/** lead_time: local date of (start - lead), at `at`. */
export function leadTimePublishAt(startMs: number, rule: { lead: string; at: string }, tz: string): number {
  const d = DateTime.fromMillis(addDuration(startMs, rule.lead, tz, -1), { zone: tz }).startOf("day");
  return atTime(d, rule.at).toMillis();
}

/**
 * The time the publish rule schedules an event starting at `startMs` (independent of now).
 *   lead_time: (start - lead) local date at `at`.
 *   weekly: the earliest weekly run R with R <= start < R + horizon; null if no run covers it
 *           (horizon shorter than the gap between the run and the event).
 */
export function plannedPublishAt(type: EventType, startMs: number, tz: string): number | null {
  const p = type.publish;
  if (p.mode === "lead_time") return leadTimePublishAt(startMs, p, tz);
  // Earliest R with R > start - horizon (calendar arithmetic) and R <= start.
  const r = nextWeeklyRunAfter(addDuration(startMs, p.horizon, tz, -1), p, tz);
  return r <= startMs ? r : null;
}

/**
 * When the scheduler would actually post an unpublished event, seen at `now`:
 * null if it has already started (never posted) or the rule will never post it.
 * Overdue lead_time events and weekly late additions go out on the next tick (= now).
 */
export function effectivePublishAt(type: EventType, startMs: number, tz: string, now: number): number | null {
  if (startMs <= now) return null;
  const planned = plannedPublishAt(type, startMs, tz);
  if (planned === null) return null;
  if (planned >= now) return planned;
  const p = type.publish;
  if (p.mode === "lead_time") return now;
  if (p.publish_late_additions) return now;
  // Weekly without late additions: only the current week's run (if not yet done) would pick it up.
  return planned === latestWeeklyRun(now, p, tz) ? now : null;
}
