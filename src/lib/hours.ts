import { DateTime } from "luxon";
import type { AppConfig, EventType, HoursCategory } from "../config/schema";
import { eventTypeById } from "../config/schema";
import type { EventRow } from "../db/types";

/**
 * Hours credited to a student who checked in to this event.
 * Timed events: scheduled duration. All-day events: all_day_hours_per_day × number of days.
 * Types with counts_for_hours=false (or unknown types) credit 0.
 */
export function creditedHours(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at" | "end_at" | "all_day">): number {
  const t = eventTypeById(cfg, ev.type_id);
  if (!t || !t.counts_for_hours) return 0;
  if (ev.all_day) {
    const s = DateTime.fromMillis(ev.start_at, { zone: cfg.timezone }).startOf("day");
    const e = DateTime.fromMillis(ev.end_at, { zone: cfg.timezone }).startOf("day"); // exclusive end
    const days = Math.max(1, Math.round(e.diff(s, "days").days));
    return days * t.all_day_hours_per_day;
  }
  return Math.max(0, (ev.end_at - ev.start_at) / 3_600_000);
}

/**
 * The hours total an event type's check-ins credit, or null when the type credits no hours.
 * Only "core" events count toward attendance rate; bonus and volunteer events are optional.
 */
export function hoursCategory(t: EventType | null | undefined): HoursCategory | null {
  if (!t || !t.counts_for_hours) return null;
  return t.hours_category ?? "core";
}
