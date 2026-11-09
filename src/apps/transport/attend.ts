/**
 * "A ride implies attending": when a student picks a ride (seat, waiting list, shuttle or their own
 * car) for a transport event linked to a Windup Attendance event, and they haven't answered that
 * event yet, record "attending". Never overrides "not attending"; if responses are locked, nothing
 * is recorded and the ride stays.
 *
 * Does nothing while transport.send_messages is off: recording the RSVP would update the event's
 * Slack post and may DM a slip prompt, and Transport must stay silent while it's being tested.
 * Only applies to Attendance events already posted to Slack (same rule as the student RSVP buttons).
 *
 * The Attendance side effects (Slack post refresh, slip prompt, hub hooks) run in afterRsvpChange.
 * Our own hub hook (onRsvpChange in ./jobs.ts) sees the ride already exists and sends no prompt,
 * and it never records RSVPs, so there is no loop.
 */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import type { ResponseSource } from "../../db/types";
import { getEvent, recordRsvp } from "../../db/rsvp";
import { afterRsvpChange } from "../../slack/rsvpClick";
import type { TEventRow } from "./db";

/**
 * Record "attending" if the student hasn't answered. Returns the follow-up work (Slack refresh etc.)
 * for the caller to run after responding, or null when nothing was recorded.
 */
export async function ensureAttending(
  env: Env,
  cfg: AppConfig,
  ev: Pick<TEventRow, "event_id">,
  userId: string,
  source: ResponseSource,
  now = Date.now(),
): Promise<(() => Promise<void>) | null> {
  if (!ev.event_id || !cfg.transport.send_messages) return null;
  const answered = await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2").bind(ev.event_id, userId).first<{ status: string }>();
  if (answered) return null;
  const posted = await getEvent(env, ev.event_id);
  if (!posted || posted.published_at === null) return null;
  const r = await recordRsvp(env, cfg, ev.event_id, userId, "attending", source, now);
  if (r.kind !== "recorded" || !r.changed) return null;
  const linked = await getEvent(env, ev.event_id);
  if (!linked) return null;
  return () => afterRsvpChange(env, cfg, linked, userId, "attending", r.previous);
}
