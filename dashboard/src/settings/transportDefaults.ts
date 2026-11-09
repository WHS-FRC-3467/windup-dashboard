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
