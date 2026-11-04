/** Recording check-ins (QR scans and dashboard manual check-ins). */
import type { Env } from "../env";
import type { CheckinRow, EventRow } from "../db/types";
import { getConfig } from "../config/load";
import { eventTypeById, parseDuration, type AppConfig, type EventType } from "../config/schema";
import { SlackClient } from "../slack/api";

export type CheckinResult =
  | { kind: "recorded"; at: number; late: boolean }
  | { kind: "already"; at: number; late: boolean; method: CheckinRow["method"] }
  | { kind: "not_found" };

export type CheckinSettings = EventType["checkin"];

/** Check-in settings for an event's type (schema defaults if the type is gone from config). */
export function checkinSettings(cfg: AppConfig, typeId: string): CheckinSettings {
  return eventTypeById(cfg, typeId)?.checkin ?? { enabled: true, opens_before: "30m", late_after: "10m" };
}

/**
 * Check-in window: opens `opens_before` before start, closes at the scheduled end.
 * All-day events (e.g. competitions) start at midnight, so "late" has no meaning:
 * lateAfter = closesAt, i.e. nobody inside the window is marked late.
 */
export function checkinWindow(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at" | "end_at"> & { all_day?: number | boolean }) {
  const s = checkinSettings(cfg, ev.type_id);
  return {
    opensAt: ev.start_at - parseDuration(s.opens_before),
    closesAt: ev.end_at,
    lateAfter: ev.all_day ? ev.end_at : ev.start_at + parseDuration(s.late_after),
  };
}

/**
 * Record a check-in. Idempotent: an existing check-in is kept and returned as "already".
 * `late` = at > start + late_after (from the event type's config).
 */
export async function recordCheckin(
  env: Env,
  eventId: string,
  userId: string,
  at: number,
  method: "qr" | "manual",
  byEmail?: string | null,
): Promise<CheckinResult> {
  const ev = await env.DB.prepare("SELECT id, type_id, start_at, end_at, all_day FROM events WHERE id = ?1")
    .bind(eventId)
    .first<Pick<EventRow, "id" | "type_id" | "start_at" | "end_at" | "all_day">>();
  if (!ev) return { kind: "not_found" };
  const cfg = await getConfig(env);
  const late = at > checkinWindow(cfg, ev).lateAfter;
  const r = await env.DB.prepare(
    `INSERT INTO checkins (event_id, user_id, checked_in_at, method, late, by_email) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(event_id, user_id) DO NOTHING`,
  )
    .bind(eventId, userId, at, method, late ? 1 : 0, byEmail ?? null)
    .run();
  if (r.meta.changes > 0) return { kind: "recorded", at, late };
  const existing = await env.DB.prepare("SELECT checked_in_at, late, method FROM checkins WHERE event_id = ?1 AND user_id = ?2")
    .bind(eventId, userId)
    .first<Pick<CheckinRow, "checked_in_at" | "late" | "method">>();
  return { kind: "already", at: existing!.checked_in_at, late: !!existing!.late, method: existing!.method };
}

/** Make sure a slack_users row exists so names show on the dashboard. Best effort; never throws. */
export async function ensureSlackUser(env: Env, userId: string, fallbackName: string | null): Promise<void> {
  try {
    const have = await env.DB.prepare("SELECT 1 AS x FROM slack_users WHERE user_id = ?1").bind(userId).first();
    if (have) return;
    let row = {
      name: fallbackName,
      real_name: fallbackName,
      display_name: null as string | null,
      email: null as string | null,
      avatar: null as string | null,
      bot: 0,
      deleted: 0,
    };
    try {
      const { user: u } = await SlackClient.fromEnv(env).usersInfo(userId);
      row = {
        name: u.name ?? fallbackName,
        real_name: u.profile?.real_name || u.real_name || fallbackName,
        display_name: u.profile?.display_name || null,
        email: u.profile?.email ?? null,
        avatar: u.profile?.image_72 ?? null,
        bot: u.is_bot ? 1 : 0,
        deleted: u.deleted ? 1 : 0,
      };
    } catch (e) {
      console.error("users.info failed for check-in user", userId, e);
    }
    await env.DB.prepare(
      `INSERT INTO slack_users (user_id, name, real_name, display_name, email, avatar_url, is_bot, deleted, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT(user_id) DO NOTHING`,
    )
      .bind(userId, row.name, row.real_name, row.display_name, row.email, row.avatar, row.bot, row.deleted, Date.now())
      .run();
  } catch (e) {
    console.error("ensureSlackUser failed", userId, e);
  }
}
