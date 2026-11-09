/**
 * Admin cancellation of an event from the dashboard (POST /api/events/:id/cancel and /reinstate).
 *
 * Cancelling sets status='cancelled' plus cancelled_by/cancelled_at (migration 0007), stores the
 * optional reason in change_note, then reuses the calendar cancellation path: the Slack post turns
 * into a red CANCELLED panel with the buttons removed and everyone attending gets a DM. Once
 * cancelled, responses, check-ins and slip prompts/reminders are refused, and the event drops out of
 * hours, check-in counts and attendance rate (rows are kept so reinstating restores them).
 * Calendar sync leaves these events alone (src/jobs/sync.ts), so only an admin can reinstate them.
 * With `calendar_edits` on, the Google Calendar event is renamed "❌ CANCELLED: …" (and back on
 * reinstate); see src/google/calendarEdit.ts. A failed calendar edit never blocks the cancel.
 */
import type { Env } from "../env";
import type { EventRow } from "../db/types";
import type { CalendarEditOutcome } from "../api/types";
import { getConfig } from "../config/load";
import { getEvent } from "../db/rsvp";
import { notifyEventCancelled } from "../apps/index";
import { calendarEditsOn, markCalendarCancelled, unmarkCalendarCancelled } from "../google/calendarEdit";
import { announceCancellation, refreshEventMessage } from "./publish";

export const CANCEL_REASON_MAX = 200;

export interface CancelResult {
  /** DMs sent to people who said they'd attend. */
  dmed: number;
  /** People who said they'd attend (dmed < attending means some DMs failed). */
  attending: number;
  /** Set when the Slack post couldn't be updated. */
  slackError: string | null;
  /** Google Calendar edit: "off" when calendar_edits is switched off. */
  calendar: CalendarEditOutcome;
}

async function calendarEdit(env: Env, fn: (cfg: Awaited<ReturnType<typeof getConfig>>) => Promise<void>): Promise<CalendarEditOutcome> {
  const cfg = await getConfig(env);
  if (!calendarEditsOn(cfg)) return { state: "off" };
  try {
    await fn(cfg);
    return { state: "updated" };
  } catch (e) {
    console.error("Google Calendar edit failed", e);
    return { state: "failed", error: (e as Error).message };
  }
}

/**
 * Cancel an event. DMs attendees only if notify is true (callers skip it for events that already
 * ended). Throws only if the event doesn't exist or is already cancelled.
 */
export async function cancelEvent(
  env: Env,
  ev: EventRow,
  opts: { by: string; reason?: string | null; notify: boolean; now?: number },
): Promise<CancelResult> {
  const now = opts.now ?? Date.now();
  const reason = opts.reason?.trim().slice(0, CANCEL_REASON_MAX) || null;
  const r = await env.DB.prepare(
    `UPDATE events SET status = 'cancelled', cancelled_by = ?2, cancelled_at = ?3, change_note = ?4, updated_at = ?3
     WHERE id = ?1 AND status != 'cancelled'`,
  )
    .bind(ev.id, opts.by, now, reason)
    .run();
  if (!r.meta.changes) throw new Error("already_cancelled");

  let result: CancelResult = { dmed: 0, attending: 0, slackError: null, calendar: { state: "off" } };
  try {
    const a = await announceCancellation(env, ev.id, { notify: opts.notify });
    result = { ...result, dmed: a.dmed, attending: a.attending, slackError: a.postError };
  } catch (e) {
    result.slackError = (e as Error).message;
  }
  result.calendar = await calendarEdit(env, (cfg) => markCalendarCancelled(env, cfg, ev, reason));
  await notifyEventCancelled(env, await getConfig(env), ev.id);
  return result;
}

/**
 * Undo a dashboard cancel: status back to 'scheduled', change note "Event reinstated", post
 * refreshed (buttons back). Nobody is DMed. Calendar-driven cancellations can't be reinstated here.
 */
export async function reinstateEvent(env: Env, eventId: string, now = Date.now()): Promise<{ slackError: string | null; calendar: CalendarEditOutcome }> {
  const before = await getEvent(env, eventId);
  if (!before || before.status !== "cancelled" || !before.cancelled_by) throw new Error("not_reinstatable");
  // Calendar first, while sync still skips the row: if it fails, sync strips the prefix anyway.
  const calendar = await calendarEdit(env, (cfg) => unmarkCalendarCancelled(env, cfg, before));
  const r = await env.DB.prepare(
    `UPDATE events SET status = 'scheduled', cancelled_by = NULL, cancelled_at = NULL, change_note = 'Event reinstated', updated_at = ?2
     WHERE id = ?1 AND status = 'cancelled' AND cancelled_by IS NOT NULL`,
  )
    .bind(eventId, now)
    .run();
  if (!r.meta.changes) throw new Error("not_reinstatable");
  // Let the scheduler re-render the post again when the lock passes.
  await env.DB.prepare("DELETE FROM job_runs WHERE job = 'lock' AND run_key = ?1").bind(eventId).run();
  let slackError: string | null = null;
  const ev = await getEvent(env, eventId);
  if (ev?.message_ts) {
    try {
      await refreshEventMessage(env, eventId);
    } catch (e) {
      slackError = (e as Error).message;
    }
  }
  return { slackError, calendar };
}
