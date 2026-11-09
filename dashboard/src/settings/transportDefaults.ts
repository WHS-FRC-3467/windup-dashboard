/** Pure helpers for the Windup Transport settings form (kept free of React so tests can import them). */

/** `base`, or `base2`, `base3`… whichever isn't taken yet. */
export function uniqueId(base: string, taken: readonly unknown[]): string {
  const ids = new Set(taken.map((x) => (x && typeof x === "object" ? String((x as { id?: unknown }).id ?? "") : String(x))));
  if (!ids.has(base)) return base;
  let n = 2;
  while (ids.has(`${base}${n}`)) n++;
  return `${base}${n}`;
}

export function newPickupLocation(existing: readonly unknown[]) {
  return { id: uniqueId("pickup", existing), name: "New pickup spot" };
}

export function newBusTemplate(existing: readonly unknown[], firstLocationId: string | undefined) {
  return {
    id: uniqueId("bus", existing),
    label: "Team bus",
    capacity: 30,
    depart: { location: firstLocationId ?? "whs", before_start: "90m", all_day_at: "06:00" },
    return: { after_end: "0m", all_day_at: "18:00" },
    chaperones: { min: 1, max: 1 },
  };
}

/** Defaults for a rule's daily hotel ↔ venue shuttles (mirror TransportRule.daily_shuttle in the schema). */
export const DAILY_SHUTTLE_DEFAULTS = { enabled: false, label: "Daily shuttle", capacity: 30, from: "Team hotel", depart_at: "07:30", return_at: "18:30" } as const;

/** A rule's daily_shuttle block with defaults filled in (for showing placeholders and state). */
export function dailyShuttleOf(rule: any): { enabled: boolean; label: string; capacity: number; from: string; depart_at: string; return_at: string } {
  const d = rule?.daily_shuttle && typeof rule.daily_shuttle === "object" ? rule.daily_shuttle : {};
  return {
    enabled: d.enabled === true,
    label: typeof d.label === "string" && d.label ? d.label : DAILY_SHUTTLE_DEFAULTS.label,
    capacity: typeof d.capacity === "number" ? d.capacity : DAILY_SHUTTLE_DEFAULTS.capacity,
    from: typeof d.from === "string" && d.from ? d.from : DAILY_SHUTTLE_DEFAULTS.from,
    depart_at: typeof d.depart_at === "string" && d.depart_at ? d.depart_at : DAILY_SHUTTLE_DEFAULTS.depart_at,
    return_at: typeof d.return_at === "string" && d.return_at ? d.return_at : DAILY_SHUTTLE_DEFAULTS.return_at,
  };
}

/** Whether a "HH:MM" 24-hour time is valid (empty is allowed: the default applies). */
export const validTimeOfDay = (s: unknown) => s === undefined || s === null || s === "" || (typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s));

export function newTransportRule(existing: readonly unknown[]) {
  return {
    id: uniqueId("rule", existing),
    match: { title_contains: ["change me"] },
    modes: ["team_bus", "carpool", "drive_self", "student_driver", "parent_dropoff"],
    buses: [],
    deadline_before: "2d",
    reminders: [{ before: "3d" }, { before: "1d" }],
    require_slip: true,
    approval: { drive_self: true, student_driver: true, carpool: true },
    daily_shuttle: { ...DAILY_SHUTTLE_DEFAULTS },
  };
}

/** Add or remove `item` from a list, keeping `order` (e.g. the mode order) when given. */
export function toggleIn<T>(list: readonly T[] | undefined, item: T, on: boolean, order?: readonly T[]): T[] {
  const cur = (list ?? []).filter((x) => x !== item);
  const next = on ? [...cur, item] : cur;
  return order ? order.filter((x) => next.includes(x)).concat(next.filter((x) => !order.includes(x))) : next;
}

/** Whether a hub app is on in raw (un-defaulted) YAML, mirroring appEnabled() in the schema. */
export function rawAppEnabled(raw: any, appId: string, offByDefault: ReadonlySet<string>): boolean {
  const entry = raw?.hub?.apps?.[appId];
  if (entry && typeof entry === "object") return entry.enabled !== false; // listed: enabled defaults to true
  return !offByDefault.has(appId);
}
