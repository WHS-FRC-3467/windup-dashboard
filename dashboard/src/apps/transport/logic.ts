/** Pure helpers for the Windup Transport pages (no React, so tests can import them). */
import type { BoardingLeg, DriverKind, Leg, PersonRef, RollCall, RulePreviewItem, TransportMode, VehicleDto, VehicleKind, VehicleLeg } from "../../../../src/apps/transport/types";
import { MODE_LABELS } from "../../../../src/apps/transport/types";

/**
 * Where a vehicle leaves from on a leg. On the way home every bus and car leaves from the
 * event venue (as the parent page says); daily shuttles and the way there use the pickup place.
 */
export function legPlace(
  v: { kind: VehicleKind; departLocation: string | null; departMapUrl?: string | null },
  leg: BoardingLeg,
  event: { location: string | null; venueMapUrl?: string | null },
): { name: string | null; mapUrl: string | null; venue: boolean } {
  if (leg === "from" && v.kind !== "shuttle") return { name: event.location, mapUrl: event.venueMapUrl ?? null, venue: true };
  return { name: v.departLocation, mapUrl: v.departMapUrl ?? null, venue: false };
}

const legsOfVehicle = (leg: VehicleLeg): Leg[] => (leg === "both" ? ["to", "from"] : [leg]);

/**
 * The fewest seats a student's car can be set to: at least 1 (the server's rule for offers) and
 * no fewer than the riders already seated on any leg the car will run. The offering student and a
 * student driver ride along without taking a seat, so they aren't counted.
 */
export function seatFloor(car: Pick<VehicleDto, "riders" | "offeredBy" | "driverUserId"> | null | undefined, leg: VehicleLeg = "both"): { min: number; seated: number } {
  if (!car) return { min: 1, seated: 0 };
  const self = new Set([car.offeredBy?.userId, car.driverUserId].filter(Boolean));
  const seated = Math.max(0, ...legsOfVehicle(leg).map((l) => (car.riders[l] ?? []).filter((r) => !self.has(r.userId)).length));
  return { min: Math.max(1, seated), seated };
}

/** Seats a student may offer: whole numbers from `min` to 12. Returns a message or null. */
export function seatProblem(raw: string, floor: { min: number; seated: number }): string | null {
  const n = Number(raw);
  if (!raw.trim() || !Number.isInteger(n) || n < 1 || n > 12) return `Seats must be a whole number from ${floor.min} to 12.`;
  if (n < floor.min) return `${floor.seated} ${floor.seated === 1 ? "student already rides" : "students already ride"} with you, so keep at least ${floor.min} ${floor.min === 1 ? "seat" : "seats"}.`;
  return null;
}

/**
 * Whether a car offered by a student needs a mentor's approval. Uses the server's
 * `offerNeedsApproval` (a boolean, or one per driver kind) when it sends one; otherwise assumes yes.
 */
export function offerNeedsApproval(e: object, driverKind: DriverKind): boolean {
  const v = (e as { offerNeedsApproval?: unknown }).offerNeedsApproval;
  if (typeof v === "boolean") return v;
  if (v && typeof v === "object") {
    const k = (v as Partial<Record<DriverKind, unknown>>)[driverKind];
    if (typeof k === "boolean") return k;
  }
  return true;
}

/** How many wait for a seat on a car for a leg (the server sends a list of people, or a count). */
export function waitlistCount(v: { waitlist?: unknown }, leg: Leg): number {
  const w = v.waitlist as Partial<Record<Leg, unknown>> | number | null | undefined;
  if (!w || typeof w !== "object") return 0;
  const x = w[leg];
  if (Array.isArray(x)) return x.length;
  return typeof x === "number" && Number.isFinite(x) && x > 0 ? Math.floor(x) : 0;
}

/**
 * Keeps a polled view (roll call) from overwriting newer local changes. Every poll and every
 * change takes a ticket; a poll's answer is used only if it started after the last change was
 * saved and no change is in flight, and only if nothing newer was already shown.
 */
export class FreshGate {
  private seq = 0;
  private barrier = 0;
  private applied = 0;
  private pending = 0;
  private lastChange = 0;
  /** A poll starts. */
  poll(): number {
    return ++this.seq;
  }
  /** A local change starts (optimistic update shown). */
  change(): number {
    this.pending++;
    this.lastChange = ++this.seq;
    return this.lastChange;
  }
  /** A local change finished (saved or failed). Polls started before now are stale. */
  settle(): void {
    this.pending = Math.max(0, this.pending - 1);
    this.barrier = ++this.seq;
  }
  /** May a poll that started with `ticket` replace what's shown? */
  acceptPoll(ticket: number): boolean {
    if (this.pending > 0 || ticket <= this.barrier || ticket <= this.applied) return false;
    this.applied = ticket;
    return true;
  }
  /** May the server's answer to change `ticket` replace what's shown (call after settle)? */
  acceptChange(ticket: number): boolean {
    if (this.pending > 0 || ticket !== this.lastChange) return false;
    this.applied = this.seq;
    return true;
  }
}

/** Put one rider's row back as it was in `before` (a failed toggle), keeping other changes. */
export function restoreRider(rc: RollCall, before: RollCall, userId: string): RollCall {
  const old = before.riders.find((r) => r.userId === userId);
  if (!old) return rc;
  const riders = rc.riders.map((r) => (r.userId === userId ? old : r));
  const on = riders.filter((r) => r.onBoard).length;
  return { ...rc, riders, onBoard: on, missing: riders.length - on };
}

/** One entry of the transport log (GET /api/transport/events/:id/log). Mirrors TransportLogEntry on the server. */
export interface TransportLogEntry {
  id: number;
  at: number;
  action: string;
  actor: string;
  user: { id: string; name: string } | null;
  detail: unknown;
}

const LEG_WORDS: Record<string, string> = { to: "getting there", from: "getting home", day: "the shuttle" };
const legWord = (l: unknown) => (typeof l === "string" ? LEG_WORDS[l] ?? l : null);
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

const chaperone = (d: Record<string, unknown>) => (typeof d.name === "string" && d.name ? d.name : typeof d.email === "string" && d.email ? d.email : "A mentor");

/** Who did it: the bot, the student themself, or the staff member's sign-in. */
export function logActor(e: Pick<TransportLogEntry, "actor" | "user">): string {
  if (!e.actor || e.actor === "system") return "Automatic";
  if (e.user && e.actor === e.user.id) return e.user.name;
  return e.actor;
}

/**
 * A readable sentence for a log entry. `vehicleLabel` names a vehicle id (cancelled ones too).
 * Unknown actions fall back to the action name.
 */
export function logSentence(e: TransportLogEntry, vehicleLabel: (id: number) => string | null): string {
  const s = sentence(e, vehicleLabel);
  return s === e.action ? s : s.charAt(0).toUpperCase() + s.slice(1);
}

function sentence(e: TransportLogEntry, vehicleLabel: (id: number) => string | null): string {
  const d = isObj(e.detail) ? e.detail : {};
  const who = e.user?.name ?? "A student";
  const vid = typeof d.vehicleId === "number" ? d.vehicleId : null;
  const veh = (vid !== null ? vehicleLabel(vid) : null) ?? (typeof d.label === "string" ? d.label : null) ?? (vid !== null ? `vehicle #${vid}` : "a vehicle");
  const leg = legWord(d.leg);
  const forLeg = leg ? ` for ${leg}` : "";
  const mode = typeof d.mode === "string" ? MODE_LABELS[d.mode as TransportMode] ?? d.mode : null;
  switch (e.action) {
    case "signup":
      return vid !== null ? `${who} chose ${veh}${forLeg}` : `${who} chose ${mode ?? "a ride"}${forLeg}`;
    case "waitlist_joined":
      return `${who} joined the waiting list for ${veh}${forLeg}`;
    case "waitlist_promoted":
      return `${who} got a seat on ${veh} from the waiting list${forLeg}`;
    case "signup_removed":
    case "signup_cleared": {
      const legs = Array.isArray(d.legs) ? d.legs.map(legWord).filter(Boolean) : leg ? [leg] : [];
      return `${who}'s answer was cleared${legs.length ? ` for ${legs.join(" and ")}` : ""}`;
    }
    case "signup_approved":
      return `${who}'s answer${forLeg} was approved`;
    case "vehicle_added":
      return `${veh} was added`;
    case "vehicle_updated":
      return `${veh} was edited`;
    case "vehicle_cancelled": {
      const n = Array.isArray(d.riders) ? d.riders.length : 0;
      return `${veh} was cancelled${n ? ` (${n} ${n === 1 ? "rider" : "riders"} told)` : ""}`;
    }
    case "vehicle_approved":
      return `${veh} was approved`;
    case "vehicle_offered":
      return `${who} offered ${veh}${d.pending ? " (needs approval)" : ""}`;
    case "vehicle_edited":
      return `${who} edited ${veh}${d.pendingAgain ? "; it needs approval again" : ""}`;
    case "miles_set":
      return typeof d.miles === "number" ? `Miles for ${veh} set to ${d.miles}` : `Miles for ${veh} cleared`;
    case "shuttle_joined":
      return `${who} joined ${veh}`;
    case "shuttle_left":
      return d.all ? `${who} was taken off every daily shuttle` : `${who} left ${veh}`;
    case "boarded":
      return `${who} marked on board ${veh}${forLeg}`;
    case "unboarded":
      return `${who} marked not on board ${veh}${forLeg}`;
    case "chaperone_added":
      return `${chaperone(d)} is chaperoning ${veh}`;
    case "chaperone_removed":
      return `${chaperone(d)} no longer chaperones ${veh}`;
    case "event_cancelled":
      return "The event was cancelled on the calendar";
    case "event_moved":
      return "The event's time changed on the calendar";
    case "event_reinstated":
      return "The event was reinstated on the calendar";
    case "event_tracked":
      return d.manual ? "Transport was turned on for this event by hand" : "Transport started for this event (matched a rule)";
    case "event_settings": {
      const parts: string[] = [];
      if (typeof d.enabled === "boolean") parts.push(d.enabled ? "transport turned on" : "transport turned off");
      if (typeof d.locked === "boolean") parts.push(d.locked ? "sign-ups closed" : "sign-ups reopened");
      if ("modes" in d) parts.push(d.modes === null ? "ride options reset" : "ride options changed");
      if ("deadlineAt" in d) parts.push(d.deadlineAt === null ? "deadline reset" : "deadline changed");
      return parts.length ? `Event settings: ${parts.join(", ")}` : "Event settings changed";
    }
    case "shuttles_synced": {
      const a = typeof d.added === "number" ? d.added : 0;
      const c = typeof d.cancelled === "number" ? d.cancelled : 0;
      return `Daily shuttles updated: ${a} added, ${c} cancelled`;
    }
    default:
      return e.action;
  }
}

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
