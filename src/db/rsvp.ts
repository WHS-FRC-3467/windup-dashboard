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

/** When responses close for an event, or null if the type has no lock. */
export function lockTime(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">): number | null {
  const t = eventTypeById(cfg, ev.type_id);
  if (!t?.response_lock) return null;
  return ev.start_at - parseDuration(t.response_lock.before_start);
}

export function isLocked(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">, now = Date.now()): boolean {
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

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = ?3, responded_at = ?4`,
    ).bind(eventId, userId, status, now),
    env.DB.prepare(
      "INSERT INTO response_log (event_id, user_id, action, previous, at, source, late, rejected) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0)",
    ).bind(eventId, userId, status, previous, now, source),
  ]);
  return { kind: "recorded", previous, changed: true };
}
