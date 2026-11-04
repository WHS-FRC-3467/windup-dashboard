// OWNER: Google/scheduler module.
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { listCalendarEvents, type CalendarEvent } from "../google/calendar";
import { matchEventType } from "../google/matching";
import { effectivePublishAt } from "./plan";
import { blackoutFor, computeBlackouts, isBlackoutEntry } from "./blackout";

export interface PreviewItem {
  calendarId: string;
  gcalEventId: string;
  title: string;
  start: number; // ms
  end: number;
  typeId: string | null; // matched event type, or null if no match
  plannedPublishAt: number | null; // ms, when the scheduler would post it
  alreadyPublished: boolean;
  /** e.g. "Blackout: NO 3467 Meeting (Elections)" or "Skipped — blackout (Elections)". */
  note?: string;
}

/**
 * Read the next `days` of calendar events and show which type each matches under `cfg` (used by Settings preview).
 * plannedPublishAt: published_at if already posted; otherwise effectivePublishAt() (the same rules the
 * publish step uses; "now" if it would go out on the next tick; null if it would never be posted).
 * Cancelled events are omitted. Blackout entries are listed with typeId null and a note; events
 * cancelled by a blackout get plannedPublishAt null (unless already published) and a note.
 * Throws if a calendar can't be read (the API reports the error).
 */
export async function previewMatches(env: Env, cfg: AppConfig, days = 60, nowMs = Date.now()): Promise<PreviewItem[]> {
  const timeMax = nowMs + days * 86_400_000;
  const events: CalendarEvent[] = [];
  for (const cal of cfg.calendars) events.push(...(await listCalendarEvents(env, cal, nowMs, timeMax, cfg.timezone)));

  const published = new Map<string, number>();
  const rows = (
    await env.DB.prepare("SELECT calendar_id, gcal_event_id, published_at FROM events WHERE published_at IS NOT NULL AND end_at > ?1")
      .bind(nowMs)
      .all<{ calendar_id: string; gcal_event_id: string; published_at: number }>()
  ).results;
  for (const r of rows) published.set(`${r.calendar_id}\n${r.gcal_event_id}`, r.published_at);

  const blackouts = computeBlackouts(cfg, events);
  return events
    .filter((ev) => ev.status !== "cancelled")
    .sort((a, b) => a.start - b.start)
    .map((ev): PreviewItem => {
      const pubAt = published.get(`${ev.calendarId}\n${ev.id}`);
      const base = {
        calendarId: ev.calendarId,
        gcalEventId: ev.id,
        title: ev.title,
        start: ev.start,
        end: ev.end,
        alreadyPublished: pubAt !== undefined,
      };
      if (isBlackoutEntry(cfg, ev)) {
        return { ...base, typeId: null, plannedPublishAt: null, note: `Blackout: ${ev.title}` };
      }
      const type = matchEventType(cfg, ev);
      if (!type) return { ...base, typeId: null, plannedPublishAt: pubAt ?? null };
      const bo = blackoutFor(blackouts, type.id, ev.start, cfg.timezone);
      if (bo) return { ...base, typeId: type.id, plannedPublishAt: pubAt ?? null, note: `Skipped — blackout (${bo.reason})` };
      return { ...base, typeId: type.id, plannedPublishAt: pubAt ?? effectivePublishAt(type, ev.start, cfg.timezone, nowMs) };
    });
}
