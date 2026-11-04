/** Timezone-aware formatting/helpers (luxon; works in Workers via Intl). */
import { DateTime } from "luxon";

/** "Tue, Nov 11 · 6:00 – 8:00 PM" (same day) or with both dates when it spans days. All-day: "Sat, Mar 7" / "Sat, Mar 7 – Sun, Mar 8". */
export function formatWhen(tz: string, startMs: number, endMs: number, allDay = false): string {
  const s = DateTime.fromMillis(startMs, { zone: tz });
  // Google all-day end dates are exclusive.
  const e = DateTime.fromMillis(allDay ? endMs - 1 : endMs, { zone: tz });
  if (allDay) {
    return s.hasSame(e, "day") ? s.toFormat("ccc, LLL d") : `${s.toFormat("ccc, LLL d")} – ${e.toFormat("ccc, LLL d")}`;
  }
  if (s.hasSame(e, "day")) {
    const sameMeridiem = s.toFormat("a") === e.toFormat("a");
    return `${s.toFormat("ccc, LLL d")} · ${s.toFormat(sameMeridiem ? "h:mm" : "h:mm a")} – ${e.toFormat("h:mm a")}`;
  }
  return `${s.toFormat("ccc, LLL d · h:mm a")} – ${e.toFormat("ccc, LLL d · h:mm a")}`;
}

/** "Nov 11, 6:00 PM" */
export function formatShort(tz: string, ms: number): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("LLL d, h:mm a");
}

/** "2026-11-11" in tz */
export function isoDate(tz: string, ms: number): string {
  return DateTime.fromMillis(ms, { zone: tz }).toISODate()!;
}
