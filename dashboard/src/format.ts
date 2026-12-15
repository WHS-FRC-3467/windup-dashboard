/** Date formatting in the team's configured timezone. */

let zone = "America/New_York";
export function setTimezone(tz: string) {
  zone = tz;
}
export const timezone = () => zone;

const cache = new Map<string, Intl.DateTimeFormat>();
function f(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = zone + JSON.stringify(opts);
  let fmt = cache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, ...opts });
    cache.set(key, fmt);
  }
  return fmt;
}

export const fmtDate = (ms: number) => f({ weekday: "short", month: "short", day: "numeric", year: "numeric" }).format(ms);
export const fmtTime = (ms: number) => f({ hour: "numeric", minute: "2-digit" }).format(ms);
export const fmtDateTime = (ms: number | null | undefined) =>
  ms ? f({ month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(ms) : "—";

export function fmtWhen(start: number, end: number, allDay = false): string {
  if (allDay) {
    const last = end - 1;
    return dayKey(start) === dayKey(last) ? fmtDate(start) : `${fmtDate(start)} – ${fmtDate(last)}`;
  }
  return dayKey(start) === dayKey(end) ? `${fmtDate(start)} · ${fmtTime(start)} – ${fmtTime(end)}` : `${fmtDateTime(start)} – ${fmtDateTime(end)}`;
}

const dayKey = (ms: number) => f({ year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);

/** "YYYY-MM-DD" in the team timezone (for <input type=date>). */
export function isoDay(ms: number): string {
  const parts = f({ year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ms);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Start of a "YYYY-MM-DD" day in the team timezone, as ms. */
export function dayStart(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  // Find the offset of the zone at roughly that time and correct for it.
  const guess = Date.UTC(y, m - 1, d);
  const parts = f({ year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(guess);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asIfUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return guess - (asIfUtc - guess);
}

export function relative(ms: number, now = Date.now()): string {
  const diff = ms - now;
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (abs < 60_000) return "just now";
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), "hour");
  return rtf.format(Math.round(diff / 86_400_000), "day");
}

export const pct = (r: number | null) => (r === null ? "—" : `${Math.round(r * 100)}%`);
export const hrs = (h: number) => (Math.round(h * 10) / 10).toString();

/** "Bonus hours" / "Volunteer hours" / "Core hours" for an event type's hours category. */
export function hoursCategoryLabel(c: "core" | "bonus" | "volunteer"): string {
  return c === "bonus" ? "Bonus hours" : c === "volunteer" ? "Volunteer hours" : "Core hours";
}
