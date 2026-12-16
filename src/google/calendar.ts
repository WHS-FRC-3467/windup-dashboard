/**
 * Google Calendar v3 reads (service account, read-only scope).
 *
 * We use simple window polling rather than sync tokens: every cron tick lists
 * [now - 1 day, now + lookahead] with singleEvents=true (recurring events expanded
 * into instances) and showDeleted=true (so cancellations are visible).
 */
import { DateTime } from "luxon";
import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { parseDuration } from "../config/schema";
import { googleFetch, SCOPES } from "./auth";

export type CalendarEventStatus = "confirmed" | "tentative" | "cancelled";

export interface CalendarEvent {
  calendarId: string;
  /** Instance id (unique per occurrence with singleEvents=true). */
  id: string;
  status: CalendarEventStatus;
  title: string;
  description: string | null;
  location: string | null;
  /** ms since epoch. All-day events start at local midnight (config timezone). */
  start: number;
  /** ms since epoch. All-day end is exclusive (local midnight of the day after). */
  end: number;
  allDay: boolean;
  htmlLink: string | null;
}

/** Raw shape of the bits of a Google event resource we use. */
export interface GoogleEventTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}
export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  start?: GoogleEventTime;
  end?: GoogleEventTime;
  originalStartTime?: GoogleEventTime;
}

const DAY = 86_400_000;
/** Far enough to see a season's competitions months ahead. Listing an event never posts it: publishing
 * follows each type's lead time or weekly horizon (src/jobs/publish.ts). */
const MIN_LOOKAHEAD = 90 * DAY;

function toMs(t: GoogleEventTime | undefined, tz: string): { ms: number; allDay: boolean } | null {
  if (!t) return null;
  if (t.dateTime) {
    const ms = Date.parse(t.dateTime);
    return Number.isFinite(ms) ? { ms, allDay: false } : null;
  }
  if (t.date) {
    const dt = DateTime.fromISO(t.date, { zone: tz });
    return dt.isValid ? { ms: dt.toMillis(), allDay: true } : null;
  }
  return null;
}

/** Convert a Google event resource to our CalendarEvent. All-day dates are read in `tz`. */
export function normalizeEvent(raw: GoogleEvent, calendarId: string, tz: string): CalendarEvent {
  const status: CalendarEventStatus = raw.status === "cancelled" ? "cancelled" : raw.status === "tentative" ? "tentative" : "confirmed";
  // Cancelled instances of recurring events may carry only originalStartTime.
  const s = toMs(raw.start, tz) ?? toMs(raw.originalStartTime, tz);
  const e = toMs(raw.end, tz);
  const start = s?.ms ?? 0;
  const allDay = s?.allDay ?? false;
  const end = e?.ms ?? (allDay ? DateTime.fromMillis(start, { zone: tz }).plus({ days: 1 }).toMillis() : start);
  return {
    calendarId,
    id: raw.id,
    status,
    title: raw.summary ?? "(untitled)",
    description: raw.description ?? null,
    location: raw.location ?? null,
    start,
    end,
    allDay,
    htmlLink: raw.htmlLink ?? null,
  };
}

/**
 * How far ahead to poll: the max over event types of the lead time (lead_time mode) or
 * horizon + 7 days (weekly mode), and at least 90 days.
 */
export function lookaheadMs(cfg: AppConfig): number {
  let max = MIN_LOOKAHEAD;
  for (const t of cfg.event_types) {
    const p = t.publish;
    const v = p.mode === "lead_time" ? parseDuration(p.lead) : parseDuration(p.horizon) + 7 * DAY;
    if (v > max) max = v;
  }
  return max;
}

/** The polling window for a tick at `now`. */
export function syncWindow(cfg: AppConfig, now: number): { timeMin: number; timeMax: number } {
  return { timeMin: now - DAY, timeMax: now + lookaheadMs(cfg) };
}

/**
 * List events (all pages) overlapping [timeMin, timeMax). Throws on HTTP errors.
 * `timezone` is used to interpret all-day dates (pass cfg.timezone).
 */
export async function listCalendarEvents(
  env: Env,
  calendarId: string,
  timeMin: number | Date,
  timeMax: number | Date,
  timezone = "America/New_York",
): Promise<CalendarEvent[]> {
  const min = new Date(timeMin).toISOString();
  const max = new Date(timeMax).toISOString();
  const out: CalendarEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({
      singleEvents: "true",
      showDeleted: "true",
      maxResults: "250",
      timeMin: min,
      timeMax: max,
    });
    if (pageToken) params.set("pageToken", pageToken);
    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${params}`;
    const res = await googleFetch(env, [SCOPES.calendarRead], url);
    if (!res.ok) throw new Error(`Google Calendar events.list ${calendarId} failed ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { items?: GoogleEvent[]; nextPageToken?: string };
    for (const item of body.items ?? []) if (item?.id) out.push(normalizeEvent(item, calendarId, timezone));
    pageToken = body.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}
