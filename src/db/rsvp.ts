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

type LockFields = Pick<EventRow, "type_id" | "start_at"> & Partial<Pick<EventRow, "responses_override" | "responses_override_at">>;

/** When responses close per the event type's schedule, or null if the type has no lock. Ignores admin overrides. */
export function lockTime(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">): number | null {
  const t = eventTypeById(cfg, ev.type_id);
  if (!t?.response_lock) return null;
  return ev.start_at - parseDuration(t.response_lock.before_start);
}

/**
 * When responses actually close, including an admin override:
 * reopened ('open') -> at the event start; closed early ('closed') -> when it was closed.
 */
export function effectiveLockTime(cfg: AppConfig, ev: LockFields): number | null {
  if (ev.responses_override === "open") return ev.start_at;
  if (ev.responses_override === "closed") return ev.responses_override_at ?? 0;
  return lockTime(cfg, ev);
}

export function isLocked(cfg: AppConfig, ev: LockFields, now = Date.now()): boolean {
  const lt = effectiveLockTime(cfg, ev);
  return lt !== null && now >= lt;
}

/** True when an admin reopened responses after the scheduled lock passed. */
export function isReopened(cfg: AppConfig, ev: LockFields, now = Date.now()): boolean {
  if (ev.responses_override !== "open" || now >= ev.start_at) return false;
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
 */
export async function recordRsvp(
  env: Env,
  cfg: AppConfig,
  eventId: string,
  userId: string,
  status: RsvpStatus,
  source: ResponseSource,
  now = Date.now(),
): Promise<RecordResult> {
  const ev = await getEvent(env, eventId);
  if (!ev) return { kind: "not_found" };
  if (ev.status === "cancelled") return { kind: "cancelled" };

  const prev = await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2")
    .bind(eventId, userId)
    .first<{ status: RsvpStatus }>();
  const previous = prev?.status ?? null;

  if (isLocked(cfg, ev, now)) {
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
  const late = isReopened(cfg, ev, now) ? 1 : 0;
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
