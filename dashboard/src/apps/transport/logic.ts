/** Pure helpers for the Windup Transport pages (no React, so tests can import them). */
import type { BoardingLeg, PersonRef, RollCall, RulePreviewItem, VehicleDto, VehicleKind } from "../../../../src/apps/transport/types";

/** Daily shuttles are listed in their own section, never under the to/from leg toggles. */
export const isShuttle = (v: { kind: VehicleKind }) => v.kind === "shuttle";

/** Short label for a vehicle's kind. */
export function kindLabel(v: { kind: VehicleKind; driverKind?: string | null }): string {
  if (v.kind === "bus") return "Bus";
  if (v.kind === "shuttle") return "Daily shuttle";
  return v.driverKind === "student" ? "Student driver" : "Car";
}

/** Shuttles in day order (then by label). */
export function sortShuttles<T extends { serviceDate?: string | null; label: string; departAt?: number | null }>(list: readonly T[]): T[] {
  return list.slice().sort((a, b) => (a.serviceDate ?? "").localeCompare(b.serviceDate ?? "") || (a.departAt ?? 0) - (b.departAt ?? 0) || a.label.localeCompare(b.label));
}

/** "2026-03-14" → "Sat, Mar 14" (the date is already in the team timezone, so format it as UTC). */
export function fmtServiceDate(iso: string | null | undefined): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso ?? "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(Date.UTC(y, m - 1, d));
}

/** The roll call leg for a vehicle: shuttles use "day"; others the requested leg if they run it. */
export function rollCallLeg(v: { kind: VehicleKind; leg: string }, wanted: string | null | undefined): BoardingLeg {
  if (v.kind === "shuttle") return "day";
  if (wanted === "to" || wanted === "from") return v.leg === "both" || v.leg === wanted ? wanted : (v.leg as BoardingLeg);
  return v.leg === "from" ? "from" : "to";
}

/** Riders for a roll call leg (shuttles use shuttleRiders). */
export function ridersFor(v: VehicleDto, leg: BoardingLeg): PersonRef[] {
  if (leg === "day") return v.shuttleRiders ?? [];
  return v.riders[leg] ?? [];
}

/** How many of a vehicle's riders are marked on board for a leg, or null when the server didn't say. */
export function boardedCount(v: VehicleDto, leg: BoardingLeg): number | null {
  const ids = v.boarded?.[leg];
  if (!ids) return null;
  const riders = new Set(ridersFor(v, leg).map((r) => r.userId));
  return ids.filter((id) => riders.has(id)).length;
}

/** Roll call order: missing riders first (alphabetical), then those on board. */
export function rollCallOrder<T extends { name: string; onBoard: boolean }>(riders: readonly T[]): T[] {
  return riders.slice().sort((a, b) => Number(a.onBoard) - Number(b.onBoard) || a.name.localeCompare(b.name));
}

/** "12 of 14 on board · 2 missing". */
export function rollCallSummary(rc: Pick<RollCall, "riders" | "onBoard" | "missing">): string {
  const total = rc.riders.length;
  if (total === 0) return "No riders";
  if (rc.missing === 0) return `All ${total} on board`;
  return `${rc.onBoard} of ${total} on board · ${rc.missing} missing`;
}

/** Apply a boarding toggle locally (optimistic update) and recount. */
export function applyBoarding(rc: RollCall, userId: string, onBoard: boolean, by: string | null = null, now = Date.now()): RollCall {
  const riders = rc.riders.map((r) => (r.userId === userId ? { ...r, onBoard, boardedAt: onBoard ? now : null, boardedBy: onBoard ? by : null } : r));
  const on = riders.filter((r) => r.onBoard).length;
  return { ...rc, riders, onBoard: on, missing: riders.length - on };
}

/**
 * Group people by their preferred pickup spot (location name), in the order of `locations`,
 * then unknown ids, then "No pickup spot set". Returns null when nobody has one set.
 */
export function groupByPickup<T extends PersonRef>(people: readonly T[], locations: readonly { id: string; name: string }[]): { key: string; label: string; people: T[] }[] | null {
  if (!people.some((p) => p.pickup)) return null;
  const groups = new Map<string, T[]>();
  for (const p of people) {
    const k = p.pickup ?? "";
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const order = locations.map((l) => l.id);
  const keys = [...groups.keys()].sort((a, b) => {
    if (a === "") return 1;
    if (b === "") return -1;
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib) || a.localeCompare(b);
  });
  return keys.map((k) => ({ key: k || "none", label: k ? locations.find((l) => l.id === k)?.name ?? k : "No pickup spot set", people: groups.get(k)! }));
}

/** Calendar events a coordinator can track by hand: no rule matched and not tracked yet. */
export const trackable = (items: readonly RulePreviewItem[]) => items.filter((i) => i.ruleId === null && !i.tracked && !!i.calendarId && !!i.gcalEventId);

/** Mileage CSV link for a date range ("YYYY-MM-DD" days, inclusive), converted with `dayStart` (team timezone). */
export function mileageCsvUrl(from: string, to: string, dayStart: (iso: string) => number): string {
  const q = new URLSearchParams();
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) q.set("from", String(dayStart(from)));
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    // End of the "to" day: start of the next day minus 1 ms.
    const [y, m, d] = to.split("-").map(Number);
    const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    q.set("to", String(dayStart(next) - 1));
  }
  const s = q.toString();
  return `/api/transport/mileage.csv${s ? `?${s}` : ""}`;
}

/** Parse a miles input: "" → null, otherwise a non-negative number rounded to 0.1 (NaN when invalid). */
export function parseMiles(s: string): number | null {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  if (!Number.isFinite(n) || n < 0 || n > 5000) return NaN;
  return Math.round(n * 10) / 10;
}

/** Only real ("tel"-able) phones get a link. */
export function telHref(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[^\d+]/g, "");
  return digits.replace(/\D/g, "").length >= 7 ? `tel:${digits}` : null;
}

/** Whether a slip badge should be shown (students see other riders' slips as "hidden"). */
export const showSlip = (slip: string | null | undefined) => !!slip && slip !== "hidden";
