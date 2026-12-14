/** Read side: build the DTOs in ./types.ts from the transport tables. */
import type { Env } from "../../env";
import type { AppConfig, TransportMode } from "../../config/schema";
import { loadUsers } from "../../api/data";
import type {
  BoardingLeg,
  ChaperoneDto,
  Leg,
  MyCarDto,
  MyRide,
  MyTransportEvent,
  PersonRef,
  SignupDto,
  TransportBoard,
  TransportEventSummary,
  VehicleDto,
  VehicleOption,
} from "./types";
import {
  approvalOf,
  chaperoneLimits,
  deadlineOf,
  eventContexts,
  groupRows,
  isClosed,
  legCovers,
  LEGS,
  mapUrlFor,
  modesOf,
  noAnswerFor,
  parentLinkExpiry,
  pickupByName,
  pickupPrefs,
  selectIn,
  type BoardingRow,
  type ChaperoneRow,
  type EventContext,
  type ParentLinkRow,
  type ShuttleRiderRow,
  type SignupRow,
  type TEventRow,
  type VehicleRow,
} from "./db";

/** Everything about one event, loaded once. */
export interface EventData {
  ev: TEventRow;
  vehicles: VehicleRow[];
  signups: SignupRow[];
  chaperones: ChaperoneRow[];
  shuttleRiders: ShuttleRiderRow[];
  boarding: BoardingRow[];
  /** Students' preferred pickup location ids. */
  prefs: Map<string, string>;
  ctx: EventContext;
  user: (id: string) => { name: string; avatar: string | null };
  profiles: Map<string, { name: string | null; phone: string | null }>;
}

/**
 * loadEventData for many events (same order as `evs`, same data per event) with a fixed number of
 * statements however many events there are: one per table with `tevent_id IN (...)` (split every
 * IN_CHUNK ids, D1 allows 100 bound parameters), grouped in memory. Use it wherever a list of
 * events is built: a query per event runs into the Workers free plan's 50 queries per invocation.
 */
export async function loadEventsData(env: Env, cfg: AppConfig, evs: TEventRow[]): Promise<EventData[]> {
  if (!evs.length) return [];
  const ids = evs.map((e) => e.id);
  const [vehicleRows, signupRows, chaperoneRows, shuttleRows, boardingRows, prefs, contexts] = await Promise.all([
    selectIn<VehicleRow>(env, ids, (ph) => `SELECT * FROM transport_vehicles WHERE tevent_id IN (${ph}) ORDER BY kind DESC, id`),
    selectIn<SignupRow>(env, ids, (ph) => `SELECT * FROM transport_signups WHERE tevent_id IN (${ph})`),
    selectIn<ChaperoneRow>(
      env,
      ids,
      (ph) => `SELECT c.* FROM transport_chaperones c JOIN transport_vehicles v ON v.id = c.vehicle_id WHERE v.tevent_id IN (${ph}) ORDER BY c.signed_up_at`,
    ),
    selectIn<ShuttleRiderRow>(
      env,
      ids,
      (ph) => `SELECT r.* FROM transport_shuttle_riders r JOIN transport_vehicles v ON v.id = r.vehicle_id WHERE v.tevent_id IN (${ph}) ORDER BY r.created_at, r.user_id`,
    ),
    selectIn<BoardingRow>(env, ids, (ph) => `SELECT b.* FROM transport_boarding b JOIN transport_vehicles v ON v.id = b.vehicle_id WHERE v.tevent_id IN (${ph})`),
    pickupPrefs(env),
    eventContexts(env, cfg, evs),
  ]);
  // Chaperones, shuttle riders and boarding marks belong to a vehicle; the vehicle says which event.
  const eventOfVehicle = new Map(vehicleRows.map((v) => [v.id, v.tevent_id]));
  const vehiclesBy = groupRows(vehicleRows, (v) => v.tevent_id);
  const signupsBy = groupRows(signupRows, (s) => s.tevent_id);
  const chaperonesBy = groupRows(chaperoneRows, (c) => eventOfVehicle.get(c.vehicle_id));
  const shuttleBy = groupRows(shuttleRows, (r) => eventOfVehicle.get(r.vehicle_id));
  const boardingBy = groupRows(boardingRows, (b) => eventOfVehicle.get(b.vehicle_id));

  const userIds = new Set<string>([...signupRows.map((s) => s.user_id), ...shuttleRows.map((r) => r.user_id)]);
  for (const c of contexts.values()) for (const u of c.roster) userIds.add(u);
  for (const v of vehicleRows) {
    if (v.offered_by) userIds.add(v.offered_by);
    if (v.driver_user_id) userIds.add(v.driver_user_id);
  }
  const user = await loadUsers(env, userIds);
  const allProfiles = new Map<string, { name: string | null; phone: string | null }>();
  if (chaperoneRows.length) {
    const rows = (await env.DB.prepare("SELECT email, name, phone FROM mentor_profiles").all<{ email: string; name: string | null; phone: string | null }>()).results;
    for (const r of rows) allProfiles.set(r.email.toLowerCase(), r);
  }
  return evs.map((ev) => {
    const chaperones = chaperonesBy.get(ev.id) ?? [];
    return {
      ev,
      vehicles: vehiclesBy.get(ev.id) ?? [],
      signups: signupsBy.get(ev.id) ?? [],
      chaperones,
      shuttleRiders: shuttleBy.get(ev.id) ?? [],
      boarding: boardingBy.get(ev.id) ?? [],
      prefs,
      ctx: contexts.get(ev.id)!,
      user,
      profiles: chaperones.length ? allProfiles : new Map(),
    };
  });
}

export async function loadEventData(env: Env, cfg: AppConfig, ev: TEventRow): Promise<EventData> {
  return (await loadEventsData(env, cfg, [ev]))[0];
}

/**
 * A person as seen by `viewer`: undefined/null = staff (real slip, pickup preference);
 * a student's Slack id = student view (other people's slip is "hidden", no pickup preference).
 */
export function person(d: EventData, userId: string, viewer?: string | null): PersonRef {
  const u = d.user(userId);
  if (viewer) return { userId, name: u.name, avatarUrl: u.avatar, slip: viewer === userId ? d.ctx.slipFor(userId) : "hidden" };
  return { userId, name: u.name, avatarUrl: u.avatar, slip: d.ctx.slipFor(userId), pickup: d.prefs.get(userId) ?? null };
}

const byName = (a: PersonRef, b: PersonRef) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

/** A signup that holds a seat (not waiting for one). */
export const isSeated = (s: Pick<SignupRow, "waitlisted_at">) => s.waitlisted_at === null || s.waitlisted_at === undefined;

/** Riders who take a seat (the offering student of a parent car and the student driver don't count). */
function seatTakers(v: VehicleRow, riders: SignupRow[]): SignupRow[] {
  return riders.filter((s) => s.user_id !== v.offered_by && s.user_id !== v.driver_user_id);
}

/** Seated (not waitlisted) riders of a vehicle on one leg. */
export function seatedOn(signups: SignupRow[], vehicleId: number, leg: Leg): SignupRow[] {
  return signups.filter((s) => s.vehicle_id === vehicleId && s.leg === leg && isSeated(s));
}

/** Waiting list of a vehicle on one leg, earliest first. */
export function waitlistOn(signups: SignupRow[], vehicleId: number, leg: Leg): SignupRow[] {
  return signups
    .filter((s) => s.vehicle_id === vehicleId && s.leg === leg && !isSeated(s))
    .sort((a, b) => a.waitlisted_at! - b.waitlisted_at! || a.created_at - b.created_at || a.user_id.localeCompare(b.user_id));
}

/** Seated riders who take a seat (for capacity checks). */
export function seatsTaken(v: VehicleRow, signups: SignupRow[], leg: Leg): number {
  return seatTakers(v, seatedOn(signups, v.id, leg)).length;
}

/** Free seats on a bus or car for a leg (shuttles: see shuttleSeatsLeft). */
export function seatsLeft(v: VehicleRow, signups: SignupRow[], leg: Leg): number {
  if (v.status === "cancelled" || v.kind === "shuttle" || !legCovers(v.leg, leg)) return 0;
  return Math.max(0, v.capacity - seatsTaken(v, signups, leg));
}

export function shuttleSeatsLeft(d: Pick<EventData, "shuttleRiders">, v: VehicleRow): number {
  if (v.status === "cancelled") return 0;
  return Math.max(0, v.capacity - d.shuttleRiders.filter((r) => r.vehicle_id === v.id).length);
}

/** Who rides a vehicle on a roll-call leg (to / from: seated riders minus a student driver; day: shuttle riders). */
export function rollCallRiders(d: EventData, v: VehicleRow, leg: BoardingLeg): string[] {
  if (v.kind === "shuttle") return leg === "day" ? d.shuttleRiders.filter((r) => r.vehicle_id === v.id).map((r) => r.user_id) : [];
  if (leg === "day" || !legCovers(v.leg, leg)) return [];
  return seatedOn(d.signups, v.id, leg)
    .filter((s) => s.user_id !== v.driver_user_id)
    .map((s) => s.user_id);
}

/**
 * Vehicle DTO. `viewer` undefined = staff view (waitlist, boarding, real slips, pickup prefs);
 * a student's Slack id = student view (others' slips hidden, no waitlist names, no boarding).
 */
export function vehicleDto(cfg: AppConfig, d: EventData, v: VehicleRow, viewer?: string): VehicleDto {
  const lim = chaperoneLimits(cfg, v);
  const riders = (leg: Leg) =>
    v.kind === "shuttle"
      ? []
      : seatedOn(d.signups, v.id, leg)
          .filter((s) => s.user_id !== v.driver_user_id)
          .map((s) => person(d, s.user_id, viewer))
          .sort(byName);
  const chaperones: ChaperoneDto[] = d.chaperones
    .filter((c) => c.vehicle_id === v.id)
    .map((c) => {
      const p = d.profiles.get(c.person.toLowerCase());
      // Students get a chaperone's name and phone, never the email (the page falls back to "Mentor").
      return { email: viewer ? "" : c.person, name: c.name ?? p?.name ?? (viewer ? "Mentor" : null), phone: c.phone ?? p?.phone ?? null };
    });
  const shuttleLeft = v.kind === "shuttle" ? shuttleSeatsLeft(d, v) : 0;
  const dto: VehicleDto = {
    id: v.id,
    kind: v.kind,
    label: v.label,
    leg: v.leg,
    capacity: v.capacity,
    departAt: v.depart_at,
    returnAt: v.return_at,
    departLocation: v.depart_location,
    notes: v.notes,
    templateId: v.template_id,
    status: v.status,
    driverKind: v.driver_kind,
    driverName: v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : null),
    driverPhone: v.driver_phone,
    driverUserId: v.driver_user_id,
    offeredBy: v.offered_by ? person(d, v.offered_by, viewer) : null,
    chaperones,
    chaperoneMin: lim.min,
    chaperoneMax: lim.max,
    riders: { to: riders("to"), from: riders("from") },
    seatsLeft: v.kind === "shuttle" ? { to: shuttleLeft, from: shuttleLeft } : { to: seatsLeft(v, d.signups, "to"), from: seatsLeft(v, d.signups, "from") },
    serviceDate: v.service_date ?? null,
    departMapUrl: mapUrlFor(cfg, v.depart_location),
    miles: v.miles ?? null,
  };
  if (v.kind === "shuttle") {
    dto.shuttleRiders = d.shuttleRiders
      .filter((r) => r.vehicle_id === v.id)
      .map((r) => person(d, r.user_id, viewer))
      .sort(byName);
  }
  if (!viewer) {
    dto.waitlist = {
      to: waitlistOn(d.signups, v.id, "to").map((s) => person(d, s.user_id)),
      from: waitlistOn(d.signups, v.id, "from").map((s) => person(d, s.user_id)),
    };
    const boarded: Partial<Record<BoardingLeg, string[]>> = {};
    for (const b of d.boarding) {
      if (b.vehicle_id !== v.id) continue;
      (boarded[b.leg as BoardingLeg] ??= []).push(b.user_id);
    }
    dto.boarded = boarded;
  }
  return dto;
}

export function signupDto(s: SignupRow, d?: Pick<EventData, "signups">): SignupDto {
  const waitlisted = !isSeated(s) && s.vehicle_id !== null;
  let waitlistPosition: number | null = null;
  if (waitlisted && d) waitlistPosition = waitlistOn(d.signups, s.vehicle_id!, s.leg).findIndex((x) => x.user_id === s.user_id) + 1 || null;
  return {
    userId: s.user_id,
    leg: s.leg,
    mode: s.mode,
    vehicleId: s.vehicle_id,
    note: s.note,
    approved: s.approved_at !== null,
    waitlisted,
    waitlistPosition,
  };
}

export function summaryOf(cfg: AppConfig, d: EventData, now = Date.now()): TransportEventSummary {
  const { ev } = d;
  const open = d.vehicles.filter((v) => v.status === "open");
  const noTo = noAnswerFor(d.ctx, d.signups, "to");
  const noFrom = noAnswerFor(d.ctx, d.signups, "from");
  const riders = new Set(d.signups.map((s) => s.user_id));
  return {
    id: ev.id,
    title: ev.title,
    location: ev.location,
    startAt: ev.start_at,
    endAt: ev.end_at,
    allDay: !!ev.all_day,
    status: ev.status,
    enabled: !!ev.enabled,
    ruleId: ev.rule_id,
    attendanceEventId: ev.event_id,
    modes: modesOf(cfg, ev),
    deadlineAt: deadlineOf(cfg, ev),
    closed: isClosed(cfg, ev, now),
    locked: !!ev.locked,
    modesOverridden: ev.modes !== null,
    deadlineOverridden: ev.deadline_at !== null,
    counts: {
      answered: riders.size,
      noAnswer: new Set([...noTo, ...noFrom]).size,
      seatsLeft: open.reduce((n, v) => n + seatsLeft(v, d.signups, "to") + seatsLeft(v, d.signups, "from"), 0),
      pendingApprovals: d.vehicles.filter((v) => v.status === "pending_approval").length + d.signups.filter((s) => s.approved_at === null).length,
      busesWithoutChaperone: open.filter((v) => v.kind === "bus" && d.chaperones.filter((c) => c.vehicle_id === v.id).length < chaperoneLimits(cfg, v).min)
        .length,
      slipsMissing: [...riders].filter((u) => ["missing", "rejected"].includes(d.ctx.slipFor(u))).length,
    },
    venueMapUrl: mapUrlFor(cfg, ev.location),
    manual: ev.rule_id === null,
  };
}

export async function latestParentLink(env: Env, teventId: string): Promise<ParentLinkRow | null> {
  return env.DB.prepare("SELECT * FROM parent_links WHERE tevent_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(teventId).first<ParentLinkRow>();
}

export const pickupLocationsOf = (cfg: AppConfig) => cfg.transport.pickup_locations.map((l) => ({ id: l.id, name: l.name, mapUrl: l.map_url ?? null }));

export async function buildBoard(env: Env, cfg: AppConfig, ev: TEventRow, me: { email: string; canEdit: boolean }, now = Date.now()): Promise<TransportBoard> {
  return (await buildBoards(env, cfg, [ev], me, now))[0];
}

/** buildBoard for many events (same order as `evs`) with a fixed number of statements: see loadEventsData. */
export async function buildBoards(env: Env, cfg: AppConfig, evs: TEventRow[], me: { email: string; canEdit: boolean }, now = Date.now()): Promise<TransportBoard[]> {
  if (!evs.length) return [];
  const myEmail = me.email.toLowerCase();
  const [data, linkRows, profile] = await Promise.all([
    loadEventsData(env, cfg, evs),
    // Newest first, as latestParentLink() picks it.
    selectIn<ParentLinkRow>(
      env,
      evs.map((e) => e.id),
      (ph) => `SELECT * FROM parent_links WHERE tevent_id IN (${ph}) ORDER BY created_at DESC, rowid DESC`,
    ),
    env.DB.prepare("SELECT phone FROM mentor_profiles WHERE lower(email) = ?1").bind(myEmail).first<{ phone: string | null }>(),
  ]);
  const linksBy = groupRows(linkRows, (l) => l.tevent_id);
  return data.map((d) => boardOf(cfg, d, linksBy.get(d.ev.id)?.[0] ?? null, me, profile?.phone ?? null, now));
}

function boardOf(cfg: AppConfig, d: EventData, link: ParentLinkRow | null, me: { email: string; canEdit: boolean }, myPhone: string | null, now: number): TransportBoard {
  const { ev } = d;
  const buckets = {} as TransportBoard["buckets"];
  for (const leg of LEGS) {
    const byMode = new Map<TransportMode, (PersonRef & { note: string | null; approved: boolean })[]>();
    for (const s of d.signups) {
      if (s.leg !== leg || s.vehicle_id !== null) continue;
      const list = byMode.get(s.mode) ?? [];
      list.push({ ...person(d, s.user_id), note: s.note, approved: s.approved_at !== null });
      byMode.set(s.mode, list);
    }
    buckets[leg] = [...byMode.entries()].map(([mode, people]) => ({ mode, people: people.sort(byName) }));
  }
  const noAnswer = {} as TransportBoard["noAnswer"];
  for (const leg of LEGS) {
    noAnswer[leg] = noAnswerFor(d.ctx, d.signups, leg)
      .map((u) => person(d, u))
      .sort(byName);
  }
  const myEmail = me.email.toLowerCase();
  return {
    event: summaryOf(cfg, d, now),
    vehicles: d.vehicles.map((v) => vehicleDto(cfg, d, v)),
    buckets,
    noAnswer,
    pendingSignups: d.signups.filter((s) => s.approved_at === null).map((s) => ({ ...person(d, s.user_id), leg: s.leg, mode: s.mode })),
    parentLink: link
      ? { active: link.revoked_at === null && now <= parentLinkExpiry(cfg, ev), createdAt: link.created_at, viewCount: link.view_count, expiresAt: parentLinkExpiry(cfg, ev) }
      : null,
    canEdit: me.canEdit,
    me: {
      email: me.email,
      chaperoning: [...new Set(d.chaperones.filter((c) => c.person.toLowerCase() === myEmail).map((c) => c.vehicle_id))],
      phone: myPhone,
    },
    pickupLocations: pickupLocationsOf(cfg),
  };
}

export interface OptionFilter {
  kind?: "bus" | "car";
  /** The student's current vehicle (always listed). */
  currentId?: number | null;
  /** List full vehicles too (marked `full`, for the waiting list). */
  includeFull?: boolean;
  /** The student's preferred pickup location id: matching vehicles are `nearMe` and listed first. */
  myPickup?: string | null;
}

/** Open buses and cars running on `leg`: nearMe first, then most seats left. */
export function vehicleOptions(cfg: AppConfig, d: EventData, leg: Leg, f: OptionFilter = {}): VehicleOption[] {
  return d.vehicles
    .filter((v) => v.status === "open" && v.kind !== "shuttle" && legCovers(v.leg, leg) && (!f.kind || v.kind === f.kind))
    .map((v): VehicleOption => {
      const left = seatsLeft(v, d.signups, leg);
      const pickupLocationId = pickupByName(cfg, v.depart_location)?.id ?? null;
      return {
        id: v.id,
        kind: v.kind,
        label: v.label,
        seatsLeft: left,
        departAt: v.depart_at,
        returnAt: v.return_at,
        departLocation: v.depart_location,
        driverName: v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : null),
        full: left === 0,
        nearMe: !!f.myPickup && pickupLocationId === f.myPickup,
        pickupLocationId,
        departMapUrl: mapUrlFor(cfg, v.depart_location),
      };
    })
    .filter((o) => o.seatsLeft > 0 || o.id === f.currentId || !!f.includeFull)
    .sort((a, b) => Number(!!b.nearMe) - Number(!!a.nearMe) || b.seatsLeft - a.seatsLeft);
}

/** One student's view of one event. Only their own signups; vehicle details only for their own vehicle / cars / shuttles. */
export function myEvent(cfg: AppConfig, d: EventData, userId: string, now = Date.now(), myPickup: string | null = null): MyTransportEvent {
  const rides = {} as Record<Leg, MyRide>;
  for (const leg of LEGS) {
    const s = d.signups.find((x) => x.user_id === userId && x.leg === leg) ?? null;
    const v = s?.vehicle_id ? d.vehicles.find((x) => x.id === s.vehicle_id) : undefined;
    let dto = v ? vehicleDto(cfg, d, v, userId) : null;
    // On the waiting list they are not in the vehicle yet: they see when and where it leaves,
    // but not who is riding or the driver's phone number until a seat is theirs.
    if (dto && s && !isSeated(s)) dto = { ...dto, riders: { to: [], from: [] }, driverPhone: null };
    rides[leg] = {
      leg,
      signup: s ? signupDto(s, d) : null,
      vehicle: dto,
      options: vehicleOptions(cfg, d, leg, { currentId: s?.vehicle_id ?? null, includeFull: true, myPickup }),
    };
  }
  const shuttles = d.vehicles
    .filter((v) => v.kind === "shuttle" && v.status === "open")
    .sort((a, b) => (a.service_date ?? "").localeCompare(b.service_date ?? "") || a.id - b.id)
    .map((v) => ({
      date: v.service_date ?? "",
      vehicle: vehicleDto(cfg, d, v, userId),
      signedUp: d.shuttleRiders.some((r) => r.vehicle_id === v.id && r.user_id === userId),
      full: shuttleSeatsLeft(d, v) === 0,
    }));
  const appr = approvalOf(cfg, d.ev);
  return {
    event: summaryOf(cfg, d, now),
    modes: modesOf(cfg, d.ev),
    closed: isClosed(cfg, d.ev, now),
    rides,
    // My own cars carry how many wait for a seat in them (a count per leg, no names).
    myCars: d.vehicles
      .filter((v) => v.offered_by === userId && v.status !== "cancelled")
      .map((v): MyCarDto => ({
        ...vehicleDto(cfg, d, v, userId),
        waitlist: { to: waitlistOn(d.signups, v.id, "to").length, from: waitlistOn(d.signups, v.id, "from").length },
      })),
    slip: d.ctx.slipFor(userId),
    rsvp: d.ctx.linked ? (d.ctx.rsvp.get(userId) ?? null) : null,
    shuttles,
    offerNeedsApproval: { parent: appr.carpool, student: appr.student_driver },
  };
}
