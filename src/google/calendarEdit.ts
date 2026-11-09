/**
 * Google Calendar edits for dashboard cancels (config `calendar_edits`, see src/slack/cancel.ts).
 *
 * Cancelling renames the calendar event to "❌ CANCELLED: <title>" and puts a note (with the reason)
 * at the top of its description; reinstating removes both. The event stays on the calendar so people
 * can see it was called off. Only that one occurrence of a recurring event is changed, and guests get
 * no email (sendUpdates=none).
 *
 * The service account acts as `calendar_edits.act_as` through domain-wide delegation of the
 * calendar.events scope (Admin console → Security → API controls → Domain-wide delegation).
 */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import type { EventRow } from "../db/types";
import { googleFetch, SCOPES } from "./auth";

export const CANCELLED_PREFIX = "❌ CANCELLED: ";
const NOTE = "❌ Cancelled in Windup Dashboard";
const HTML_NOTE_RE = new RegExp(`^${NOTE}[^\\n<]*<br\\s*/?>(?:<br\\s*/?>)?`);
const PLAIN_NOTE_RE = new RegExp(`^${NOTE}[^\\n]*(?:\\n\\n?|$)`);

/** Calendar edits are switched on and have an account to act as. */
export function calendarEditsOn(cfg: AppConfig): boolean {
  return cfg.calendar_edits.enabled && !!cfg.calendar_edits.act_as;
}

export function stripCancelledPrefix(title: string): string {
  return title.startsWith(CANCELLED_PREFIX) ? title.slice(CANCELLED_PREFIX.length) : title;
}

export function cancelledTitle(title: string): string {
  return CANCELLED_PREFIX + stripCancelledPrefix(title);
}

const looksHtml = (s: string) => /<[a-z][^>]*>/i.test(s);
const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Remove our note from the top of a description (no-op if it isn't there). */
export function restoredDescription(desc: string | null | undefined): string {
  const d = desc ?? "";
  if (!d.startsWith(NOTE)) return d;
  const html = d.replace(HTML_NOTE_RE, "");
  return html !== d ? html : d.replace(PLAIN_NOTE_RE, "");
}

/** Put our note (with the reason) at the top of a description, replacing an older one. */
export function cancelledDescription(desc: string | null | undefined, reason: string | null): string {
  const rest = restoredDescription(desc);
  const html = looksHtml(rest);
  const note = `${NOTE}${reason ? `: ${html ? escHtml(reason) : reason.replace(/\n/g, " ")}` : ""}`;
  if (!rest) return note;
  return html ? `${note}<br><br>${rest}` : `${note}\n\n${rest}`;
}

type CalRef = Pick<EventRow, "calendar_id" | "gcal_event_id">;

async function editEvent(env: Env, cfg: AppConfig, ev: CalRef, edit: (cur: { summary: string; description: string }) => { summary: string; description: string }) {
  const subject = cfg.calendar_edits.act_as;
  if (!subject) throw new Error("calendar_edits.act_as is not set");
  const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(ev.calendar_id)}/events/${encodeURIComponent(ev.gcal_event_id)}`;
  const got = await googleFetch(env, [SCOPES.calendarEvents], url, {}, { subject });
  if (!got.ok) throw new Error(`Google Calendar events.get failed ${got.status}: ${await got.text()}`);
  const cur = (await got.json()) as { summary?: string; description?: string };
  const before = { summary: cur.summary ?? "", description: cur.description ?? "" };
  const after = edit(before);
  if (after.summary === before.summary && after.description === before.description) return;
  const res = await googleFetch(
    env,
    [SCOPES.calendarEvents],
    `${url}?sendUpdates=none`,
    { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(after) },
    { subject },
  );
  if (!res.ok) throw new Error(`Google Calendar events.patch failed ${res.status}: ${await res.text()}`);
}

/** Mark the calendar event cancelled. Throws on Google errors. */
export async function markCalendarCancelled(env: Env, cfg: AppConfig, ev: CalRef, reason: string | null): Promise<void> {
  await editEvent(env, cfg, ev, (c) => ({ summary: cancelledTitle(c.summary), description: cancelledDescription(c.description, reason) }));
}

/** Undo markCalendarCancelled. Throws on Google errors. */
export async function unmarkCalendarCancelled(env: Env, cfg: AppConfig, ev: CalRef): Promise<void> {
  await editEvent(env, cfg, ev, (c) => ({ summary: stripCancelledPrefix(c.summary), description: restoredDescription(c.description) }));
}
