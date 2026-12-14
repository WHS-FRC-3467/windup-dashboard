/**
 * Calendar -> events table sync (window polling; see src/google/calendar.ts).
 *
 * Decisions:
 *  - Unpublished rows whose calendar event is cancelled, disappears from the polled window,
 *    or no longer matches any event type are DELETED (nothing was posted, nobody responded
 *    through Slack, so there is nothing to keep; if the event comes back it is re-inserted).
 *  - Published rows are never deleted. Cancelled / disappeared -> status='cancelled' and
 *    announceCancellation() once (on the transition). If a cancelled published event later
 *    reappears as confirmed it is reinstated (status='scheduled', change note, message refreshed).
 *  - Published rows keep their type_id even if matching changes; unpublished rows are re-typed.
 *  - Detail changes on a published row get a human change_note and refreshEventMessage(),
 *    only when the details differ from both the current row and the posted fingerprint
 *    (so a refresh that doesn't update the fingerprint can't cause a refresh loop).
 *  - If listing ANY calendar fails, the whole sync is skipped this tick (no disappearance or
 *    blackout decisions on partial data — a missing blackout entry would wrongly reinstate).
 *  - Blackout entries (see ./blackout.ts) are never events: an existing row for one is treated
 *    like a cancelled event.
 *    Events of a type starting on a blacked-out local date: unpublished ->
 *    not inserted / row deleted; published -> status='cancelled', change_note=<reason>,
 *    announceCancellation once. Removing the blackout reinstates the published event.
 *  - Events that have already started are never cancelled or deleted from here: their check-ins
 *    and hours are history, whatever happens to the calendar entry afterwards.
 *  - At most MAX_CANCEL_PER_TICK published events are cancelled per run (the rest on the next
 *    ticks), and a cancellation whose announcement throws goes back to scheduled to be retried.
 *  - Events an admin cancelled on the dashboard (cancelled_by set, src/slack/cancel.ts) are
 *    skipped entirely: the calendar never reinstates or edits them until an admin reinstates.
 */
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import type { EventRow } from "../db/types";
import { listCalendarEvents, syncWindow, type CalendarEvent } from "../google/calendar";
import { matchEventType } from "../google/matching";
import { eventFingerprint } from "../lib/fingerprint";
import { formatWhen } from "../lib/time";
import { refreshEventMessage, announceCancellation } from "../slack/publish";
import { stripCancelledPrefix } from "../google/calendarEdit";
import { blackoutFor, computeBlackouts, isBlackoutEntry, type BlackoutMap } from "./blackout";

export interface SyncSummary {
  calendars: number;
  calendarErrors: number;
  seen: number;
  inserted: number;
  updated: number;
  changed: number; // published events whose post was refreshed with a change note
  cancelled: number; // published events marked cancelled
  deleted: number; // unpublished rows removed
  reinstated: number;
  blackedOut: number; // events skipped/cancelled by a blackout entry
}

export function emptySyncSummary(): SyncSummary {
  return { calendars: 0, calendarErrors: 0, seen: 0, inserted: 0, updated: 0, changed: 0, cancelled: 0, deleted: 0, reinstated: 0, blackedOut: 0 };
}

type Details = Pick<EventRow, "title" | "start_at" | "end_at" | "location" | "description" | "all_day">;

function detailsOf(ev: CalendarEvent): Details {
  return {
    // A leftover "❌ CANCELLED: " from a dashboard cancel (e.g. the calendar edit on reinstate failed).
    title: stripCancelledPrefix(ev.title),
    start_at: ev.start,
    end_at: ev.end,
    location: ev.location,
    description: ev.description,
    all_day: ev.allDay ? 1 : 0,
  };
}

/** Details as last posted, recovered from the fingerprint (JSON array), else the row. */
function postedDetails(row: EventRow): Details {
  if (row.fingerprint) {
    try {
      const a = JSON.parse(row.fingerprint);
      if (Array.isArray(a) && a.length >= 6) {
        return { title: a[0], start_at: a[1], end_at: a[2], location: a[3] || null, description: a[4] || null, all_day: a[5] };
      }
    } catch {
      /* fall through */
    }
  }
  return row;
}

/** Human description of what changed between the posted details and the new ones. */
export function buildChangeNote(tz: string, old: Details, now: Details): string | null {
  const parts: string[] = [];
  if (old.start_at !== now.start_at || old.end_at !== now.end_at || old.all_day !== now.all_day) {
    parts.push(`Time changed (was ${formatWhen(tz, old.start_at, old.end_at, !!old.all_day)})`);
  }
  if ((old.location ?? "") !== (now.location ?? "")) {
    parts.push(old.location ? `Location changed (was ${old.location})` : "Location changed");
  }
  if (old.title !== now.title || (old.description ?? "").slice(0, 500) !== (now.description ?? "").slice(0, 500)) {
    parts.push("Details updated");
  }
  return parts.length ? parts.join(" · ") : null;
}

function sameDetails(a: Details, b: Details): boolean {
  return eventFingerprint(a) === eventFingerprint(b);
}

async function deleteRow(env: Env, id: string): Promise<void> {
  await env.DB.prepare("DELETE FROM events WHERE id = ?1").bind(id).run();
}

/**
 * Cancelling a published event costs about eight subrequests (the post update, the responses,
 * the queued DMs) and a run may make 50 in all on the free plan. The rest stay scheduled and are
 * cancelled on the next ticks, so a blackout over many events can't cut the run off part-way.
 */
export const MAX_CANCEL_PER_TICK = 3;

/** True if this row was left for the next tick (it stays scheduled). */
function cancelDeferred(s: SyncSummary): boolean {
  return s.cancelled >= MAX_CANCEL_PER_TICK;
}

async function cancelPublished(env: Env, row: EventRow, now: number, s: SyncSummary, reason?: string): Promise<void> {
  if (cancelDeferred(s)) return;
  if (reason !== undefined) {
    await env.DB.prepare("UPDATE events SET status = 'cancelled', change_note = ?3, updated_at = ?2 WHERE id = ?1").bind(row.id, now, reason).run();
  } else {
    await env.DB.prepare("UPDATE events SET status = 'cancelled', updated_at = ?2 WHERE id = ?1").bind(row.id, now).run();
  }
  s.cancelled++;
  try {
    await announceCancellation(env, row.id);
  } catch (e) {
    // announceCancellation only throws before any DM is queued, so the cancellation can be
    // tried again in full: put the row back to scheduled and let the next tick cancel it.
    // (Left cancelled, the post would keep its buttons and nobody would ever be told.)
    console.error(`announceCancellation failed for ${row.id}; will retry next tick`, e);
    try {
      await env.DB.prepare("UPDATE events SET status = 'scheduled', updated_at = ?2 WHERE id = ?1 AND status = 'cancelled' AND cancelled_by IS NULL").bind(row.id, now).run();
      s.cancelled--;
    } catch (e2) {
      console.error(`could not put ${row.id} back to scheduled`, e2);
    }
  }
}

async function syncOne(
  env: Env,
  cfg: AppConfig,
  ev: CalendarEvent,
  row: EventRow | undefined,
  now: number,
  s: SyncSummary,
  blackouts: BlackoutMap,
): Promise<void> {
  // Cancelled by an admin on the dashboard: the calendar can't reinstate or change it
  // (an admin reinstates it from the dashboard; the next sync then catches up on details).
  if (row?.cancelled_by) return;

  const published = !!row?.published_at;
  // An event that has started is history: people checked in and earned hours. Deleting it from
  // the calendar afterwards, or adding a blackout over it, must not cancel it (which drops the
  // hours and DMs everyone "cancelled") or delete it (which deletes the check-ins).
  const started = !!row && row.start_at <= now;

  // Blackout entries are never events themselves; treat an existing row for one as cancelled.
  if (ev.status === "cancelled" || isBlackoutEntry(cfg, ev)) {
    if (!row || row.status === "cancelled" || started) return;
    if (published) await cancelPublished(env, row, now, s);
    else {
      await deleteRow(env, row.id);
      s.deleted++;
    }
    return;
  }

  const type = matchEventType(cfg, ev);
  const d = detailsOf(ev);

  // Blackouts apply to the row's type if published (type is kept), else the matched type.
  const effTypeId = published ? row!.type_id : type?.id;
  const bo = effTypeId ? blackoutFor(blackouts, effTypeId, ev.start, cfg.timezone) : null;
  if (bo) {
    s.blackedOut++;
    if (!row || started) return;
    if (!published) {
      await deleteRow(env, row.id);
      s.deleted++;
      return;
    }
    if (row.status === "cancelled" || cancelDeferred(s)) return;
    await env.DB.prepare(
      `UPDATE events SET title = ?2, description = ?3, location = ?4, start_at = ?5, end_at = ?6, all_day = ?7, html_link = ?8, updated_at = ?9 WHERE id = ?1`,
    )
      .bind(row.id, d.title, d.description, d.location, d.start_at, d.end_at, d.all_day, ev.htmlLink, now)
      .run();
    await cancelPublished(env, row, now, s, bo.reason);
    return;
  }

  if (!row) {
    if (!type) return;
    await env.DB.prepare(
      `INSERT INTO events (id, calendar_id, gcal_event_id, type_id, title, description, location, start_at, end_at, all_day, html_link, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'scheduled', ?12, ?12)
       ON CONFLICT (calendar_id, gcal_event_id) DO NOTHING`,
    )
      .bind(crypto.randomUUID(), ev.calendarId, ev.id, type.id, d.title, d.description, d.location, d.start_at, d.end_at, d.all_day, ev.htmlLink, now)
      .run();
    s.inserted++;
    return;
  }

  if (!published) {
    if (!type) {
      if (started) return;
      await deleteRow(env, row.id);
      s.deleted++;
      return;
    }
    const changed = !sameDetails(row, d) || row.type_id !== type.id || row.html_link !== ev.htmlLink || row.status !== "scheduled";
    if (changed) {
      await env.DB.prepare(
        `UPDATE events SET type_id = ?2, title = ?3, description = ?4, location = ?5, start_at = ?6, end_at = ?7, all_day = ?8, html_link = ?9,
           status = 'scheduled', updated_at = ?10 WHERE id = ?1`,
      )
        .bind(row.id, type.id, d.title, d.description, d.location, d.start_at, d.end_at, d.all_day, ev.htmlLink, now)
        .run();
      s.updated++;
    }
    return;
  }

  // Published: keep type_id.
  const reinstate = row.status === "cancelled";
  const detailsChanged = !sameDetails(row, d);
  const newFp = eventFingerprint(d);
  const postNeedsUpdate = reinstate || (detailsChanged && newFp !== row.fingerprint);
  if (!detailsChanged && !reinstate && row.html_link === ev.htmlLink) return;

  let note = row.change_note;
  if (postNeedsUpdate) {
    const what = buildChangeNote(cfg.timezone, postedDetails(row), d);
    note = reinstate ? (what ? `Event reinstated · ${what}` : "Event reinstated") : (what ?? "Details updated");
  }
  const update = env.DB.prepare(
    `UPDATE events SET title = ?2, description = ?3, location = ?4, start_at = ?5, end_at = ?6, all_day = ?7, html_link = ?8,
       status = 'scheduled', change_note = ?9, updated_at = ?10 WHERE id = ?1`,
  ).bind(row.id, d.title, d.description, d.location, d.start_at, d.end_at, d.all_day, ev.htmlLink, note, now);
  // A moved or reinstated event locks at a new time: forget that its lock was already shown, or
  // the post would keep its buttons after the new lock passes (as the dashboard's edits do).
  const relock = reinstate || row.start_at !== d.start_at || row.end_at !== d.end_at;
  if (relock) await env.DB.batch([update, env.DB.prepare("DELETE FROM job_runs WHERE job = 'lock' AND run_key = ?1").bind(row.id)]);
  else await update.run();
  s.updated++;
  if (postNeedsUpdate) {
    if (reinstate) s.reinstated++;
    else s.changed++;
    try {
      await refreshEventMessage(env, row.id);
    } catch (e) {
      console.error(`refreshEventMessage failed for ${row.id}`, e);
    }
  }
}

/** Sync all configured calendars into the events table. Never throws for per-event errors. */
export async function syncCalendars(env: Env, cfg: AppConfig, nowDate: Date): Promise<SyncSummary> {
  const now = nowDate.getTime();
  const s = emptySyncSummary();
  const { timeMin, timeMax } = syncWindow(cfg, now);

  // List every calendar first: blackouts may live on a different calendar than the events.
  const listed: { calendarId: string; events: CalendarEvent[] }[] = [];
  for (const calendarId of cfg.calendars) {
    s.calendars++;
    try {
      listed.push({ calendarId, events: await listCalendarEvents(env, calendarId, timeMin, timeMax, cfg.timezone) });
    } catch (e) {
      s.calendarErrors++;
      console.error(`Calendar sync: listing ${calendarId} failed`, e);
    }
  }
  if (s.calendarErrors > 0) {
    console.error("Calendar sync skipped this tick because a calendar could not be read.");
    return s;
  }
  const blackouts = computeBlackouts(cfg, listed.flatMap((l) => l.events));

  for (const { calendarId, events } of listed) {
    s.seen += events.length;

    const rows = (await env.DB.prepare("SELECT * FROM events WHERE calendar_id = ?1").bind(calendarId).all<EventRow>()).results;
    const byGcal = new Map(rows.map((r) => [r.gcal_event_id, r]));
    const seen = new Set<string>();

    for (const ev of events) {
      seen.add(ev.id);
      try {
        await syncOne(env, cfg, ev, byGcal.get(ev.id), now, s, blackouts);
      } catch (e) {
        console.error(`Calendar sync: event ${calendarId}/${ev.id} failed`, e);
      }
    }

    // Previously-synced future events inside the window that Google no longer returns.
    for (const row of rows) {
      if (seen.has(row.gcal_event_id) || row.status !== "scheduled") continue;
      if (row.start_at <= now || row.start_at >= timeMax) continue;
      try {
        if (row.published_at) await cancelPublished(env, row, now, s);
        else {
          await deleteRow(env, row.id);
          s.deleted++;
        }
      } catch (e) {
        console.error(`Calendar sync: handling vanished event ${row.id} failed`, e);
      }
    }

    await env.DB.prepare(
      "INSERT INTO calendar_sync (calendar_id, last_synced_at) VALUES (?1, ?2) ON CONFLICT(calendar_id) DO UPDATE SET last_synced_at = ?2",
    )
      .bind(calendarId, now)
      .run();
  }
  return s;
}
