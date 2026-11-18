/**
 * Core RSVP data operations shared by Slack interactions, reminders and the dashboard.
 */
import type { Env } from "../env";
import type { EventRow, ResponseRow, ResponseSource, RsvpStatus } from "./types";
import type { AppConfig } from "../config/schema";
import { eventTypeById, parseDuration } from "../config/schema";

export async function getEvent(env: Env, eventId: string): Promise<EventRow | null> {
  return env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(eventId).first<EventRow>();
}

export async function listResponses(env: Env, eventId: string): Promise<ResponseRow[]> {
  const r = await env.DB.prepare("SELECT * FROM responses WHERE event_id = ?1 ORDER BY first_responded_at").bind(eventId).all<ResponseRow>();
  return r.results;
}

type LockFields = Pick<EventRow, "type_id" | "start_at" | "end_at"> & Partial<Pick<EventRow, "responses_override" | "responses_override_at">>;

/** When responses close per the event type's schedule, or null if the type has no lock. Ignores admin overrides. */
export function lockTime(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">): number | null {
  const t = eventTypeById(cfg, ev.type_id);
  if (!t?.response_lock) return null;
  const { before_start, after_start } = t.response_lock;
  return ev.start_at - parseDuration(before_start ?? "0m") + parseDuration(after_start ?? "0m");
}

/**
 * When a reopen ends: reopened before the event starts -> at the start; reopened after it
 * started (e.g. a meeting that locks at its start) -> when the event ends.
 */
export function reopenedUntil(ev: Pick<EventRow, "start_at" | "end_at"> & Pick<EventRow, "responses_override_at">): number {
  return (ev.responses_override_at ?? 0) < ev.start_at ? ev.start_at : ev.end_at;
}

/**
 * When responses actually close, including an admin override:
 * reopened ('open') -> see reopenedUntil; closed early ('closed') -> when it was closed.
 */
export function effectiveLockTime(cfg: AppConfig, ev: LockFields): number | null {
  if (ev.responses_override === "open") return reopenedUntil(ev);
  if (ev.responses_override === "closed") return ev.responses_override_at ?? 0;
  return lockTime(cfg, ev);
}

export function isLocked(cfg: AppConfig, ev: LockFields, now = Date.now()): boolean {
  const lt = effectiveLockTime(cfg, ev);
  return lt !== null && now >= lt;
}

/** True when an admin reopened responses after the scheduled lock passed. */
export function isReopened(cfg: AppConfig, ev: LockFields, now = Date.now()): boolean {
  if (ev.responses_override !== "open" || now >= reopenedUntil(ev)) return false;
  const lt = lockTime(cfg, ev);
  return lt !== null && now >= lt;
}

export type RecordResult =
  | { kind: "recorded"; previous: RsvpStatus | null; changed: boolean }
  | { kind: "locked" }
  | { kind: "cancelled" }
  | { kind: "not_found" };

/**
 * Record an RSVP click. Always writes a response_log row (rejected=1 when locked),
 * so the Activity tab shows late attempts too.
 * `ignoreLock` is for answers the system records from facts (a check-in proves attendance):
 * they're accepted after the lock and logged as late.
 */
export async function recordRsvp(
  env: Env,
  cfg: AppConfig,
  eventId: string,
  userId: string,
  status: RsvpStatus,
  source: ResponseSource,
  now = Date.now(),
  opts: { ignoreLock?: boolean } = {},
): Promise<RecordResult> {
  const ev = await getEvent(env, eventId);
  if (!ev) return { kind: "not_found" };
  if (ev.status === "cancelled") return { kind: "cancelled" };

  const prev = await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2")
    .bind(eventId, userId)
    .first<{ status: RsvpStatus }>();
  const previous = prev?.status ?? null;

  const locked = isLocked(cfg, ev, now);
  if (locked && !opts.ignoreLock) {
    await env.DB.prepare(
      "INSERT INTO response_log (event_id, user_id, action, previous, at, source, late, rejected) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 1)",
    )
      .bind(eventId, userId, status, previous, now, source)
      .run();
    return { kind: "locked" };
  }

  if (previous === status) {
    // Same answer clicked again: no state change, nothing to log.
    return { kind: "recorded", previous, changed: false };
  }

  // Accepted after the scheduled deadline because an admin reopened responses: flag as late.
  const late = locked || isReopened(cfg, ev, now) ? 1 : 0;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = ?3, responded_at = ?4`,
    ).bind(eventId, userId, status, now),
    env.DB.prepare(
      "INSERT INTO response_log (event_id, user_id, action, previous, at, source, late, rejected) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
    ).bind(eventId, userId, status, previous, now, source, late),
  ]);
  return { kind: "recorded", previous, changed: true };
}
