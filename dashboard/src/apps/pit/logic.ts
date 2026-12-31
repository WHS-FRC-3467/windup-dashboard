/** Small rules for the Pit pages. Pure, so tests can import them. */
import { dayStart, fmtDate, fmtTime, isoDay, timezone } from "../../format";

/** The pit computer reports every 30 seconds. After this long without one, what it said may be out of date. */
export const QUIET_MS = 3 * 60_000;

/** "HH:MM" in the team time zone, for <input type=time>. */
export function clock(ms: number): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: timezone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);
}
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** A day and a time in the team time zone, as ms. Correct on the days the clocks change. */
export function at(day: string, time: string): number {
  const t = dayStart(day) + minutes(time) * 60_000;
  return t + (minutes(time) - minutes(clock(t))) * 60_000;
}

/** A shift's start and end. An end at or before the start means the next day. */
export function shiftTimes(day: string, start: string, end: string): { startAt: number; endAt: number } | null {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || !/^\d\d:\d\d$/.test(start) || !/^\d\d:\d\d$/.test(end)) return null;
  const startAt = at(day, start);
  const nextDay = isoDay(at(day, "12:00") + 86_400_000);
  return { startAt, endAt: at(minutes(end) > minutes(start) ? day : nextDay, end) };
}

export const timeRange = (s: { startAt: number; endAt: number }) => `${fmtTime(s.startAt)} – ${fmtTime(s.endAt)}`;

export function byDay<T extends { startAt: number }>(shifts: T[]): { day: string; label: string; shifts: T[] }[] {
  const days = new Map<string, T[]>();
  for (const s of shifts) days.set(isoDay(s.startAt), [...(days.get(isoDay(s.startAt)) ?? []), s]);
  return [...days].map(([day, list]) => ({ day, label: fmtDate(list[0].startAt), shifts: list }));
}
