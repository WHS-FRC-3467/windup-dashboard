/**
 * Blackout entries: calendar events like "NO 3467 Meeting (Elections)" whose title matches
 * any type's `blackout.title_contains`. They are never events themselves; instead they cancel
 * that type's events starting on the same local date(s) (cfg.timezone).
 * All-day entries cover every date from start through end (exclusive); timed entries cover
 * the start's date.
 */
import { DateTime } from "luxon";
import type { AppConfig, EventType } from "../config/schema";
import type { CalendarEvent } from "../google/calendar";

export interface Blackout {
  title: string;
  reason: string;
}
/** typeId -> ISO local date -> blackout */
export type BlackoutMap = Map<string, Map<string, Blackout>>;

function titleHits(list: string[], title: string): boolean {
  const t = title.toLowerCase();
  return list.some((x) => t.includes(x.toLowerCase()));
}

/** Types whose blackout rule matches this title. */
export function blackoutTypesFor(cfg: AppConfig, title: string): EventType[] {
  return cfg.event_types.filter((t) => t.blackout && titleHits(t.blackout.title_contains, title));
}

export function isBlackoutEntry(cfg: AppConfig, ev: Pick<CalendarEvent, "title">): boolean {
  return blackoutTypesFor(cfg, ev.title).length > 0;
}

/** Text inside the (last) parentheses of the title, else the whole title. */
export function blackoutReason(title: string): string {
  const m = /\(([^()]+)\)[^()]*$/.exec(title);
  return (m?.[1] ?? title).trim() || title;
}

/** Local ISO dates covered by a blackout entry. */
export function coveredDates(ev: Pick<CalendarEvent, "start" | "end" | "allDay">, tz: string): string[] {
  const s = DateTime.fromMillis(ev.start, { zone: tz }).startOf("day");
  if (!ev.allDay) return [s.toISODate()!];
  const out: string[] = [];
  let d = s;
  for (let i = 0; i < 366 && (i === 0 || d.toMillis() < ev.end); i++) {
    out.push(d.toISODate()!);
    d = d.plus({ days: 1 });
  }
  return out;
}

export function computeBlackouts(cfg: AppConfig, events: CalendarEvent[]): BlackoutMap {
  const map: BlackoutMap = new Map();
  for (const ev of events) {
    if (ev.status === "cancelled") continue;
    const types = blackoutTypesFor(cfg, ev.title);
    if (!types.length) continue;
    const b: Blackout = { title: ev.title, reason: blackoutReason(ev.title) };
    for (const date of coveredDates(ev, cfg.timezone)) {
      for (const t of types) {
        if (!map.has(t.id)) map.set(t.id, new Map());
        if (!map.get(t.id)!.has(date)) map.get(t.id)!.set(date, b);
      }
    }
  }
  return map;
}

/** The blackout (if any) cancelling an event of `typeId` starting at startMs. */
export function blackoutFor(map: BlackoutMap, typeId: string, startMs: number, tz: string): Blackout | null {
  return map.get(typeId)?.get(DateTime.fromMillis(startMs, { zone: tz }).toISODate()!) ?? null;
}
