/** Read side: build the DTOs in ./types.ts from the transport tables. */
import type { Env } from "../../env";
import type { AppConfig, TransportMode } from "../../config/schema";
import { loadUsers } from "../../api/data";
import type {
  ChaperoneDto,
  Leg,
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
  chaperoneLimits,
  chaperonesOf,
  deadlineOf,
  eventContext,
  isClosed,
  legCovers,
  LEGS,
  modesOf,
  noAnswerFor,
  parentLinkExpiry,
  signupsOf,
  vehiclesOf,
  type ChaperoneRow,
  type EventContext,
  type ParentLinkRow,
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
  ctx: EventContext;
  user: (id: string) => { name: string; avatar: string | null };
  profiles: Map<string, { name: string | null; phone: string | null }>;
}

export async function loadEventData(env: Env, cfg: AppConfig, ev: TEventRow): Promise<EventData> {
  const [vehicles, signups, chaperones, ctx] = await Promise.all([
    vehiclesOf(env, ev.id),
    signupsOf(env, ev.id),
    chaperonesOf(env, ev.id),
    eventContext(env, cfg, ev),
  ]);
  const ids = new Set<string>([...ctx.roster, ...signups.map((s) => s.user_id)]);
  for (const v of vehicles) {
    if (v.offered_by) ids.add(v.offered_by);
    if (v.driver_user_id) ids.add(v.driver_user_id);
  }
  const user = await loadUsers(env, ids);
  const profiles = new Map<string, { name: string | null; phone: string | null }>();
  if (chaperones.length) {
    const rows = (await env.DB.prepare("SELECT email, name, phone FROM mentor_profiles").all<{ email: string; name: string | null; phone: string | null }>()).results;
    for (const r of rows) profiles.set(r.email.toLowerCase(), r);
  }
  return { ev, vehicles, signups, chaperones, ctx, user, profiles };
}

export function person(d: EventData, userId: string): PersonRef {
  const u = d.user(userId);
  return { userId, name: u.name, avatarUrl: u.avatar, slip: d.ctx.slipFor(userId) };
}

/** Riders who take a seat (the offering student of a parent car and the student driver don't count). */
function seatTakers(v: VehicleRow, riders: SignupRow[]): SignupRow[] {
  return riders.filter((s) => s.user_id !== v.offered_by && s.user_id !== v.driver_user_id);
}

export function seatsLeft(v: VehicleRow, signups: SignupRow[], leg: Leg): number {
  if (v.status === "cancelled" || !legCovers(v.leg, leg)) return 0;
  const taken = seatTakers(
    v,
    signups.filter((s) => s.vehicle_id === v.id && s.leg === leg),
  ).length;
  return Math.max(0, v.capacity - taken);
}

export function vehicleDto(cfg: AppConfig, d: EventData, v: VehicleRow): VehicleDto {
  const lim = chaperoneLimits(cfg, v);
  const riders = (leg: Leg) =>
    d.signups
      .filter((s) => s.vehicle_id === v.id && s.leg === leg && s.user_id !== v.driver_user_id)
      .map((s) => person(d, s.user_id))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const chaperones: ChaperoneDto[] = d.chaperones
    .filter((c) => c.vehicle_id === v.id)
    .map((c) => {
      const p = d.profiles.get(c.person.toLowerCase());
      return { email: c.person, name: c.name ?? p?.name ?? null, phone: c.phone ?? p?.phone ?? null };
    });
  return {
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
    offeredBy: v.offered_by ? person(d, v.offered_by) : null,
    chaperones,
    chaperoneMin: lim.min,
    chaperoneMax: lim.max,
    riders: { to: riders("to"), from: riders("from") },
    seatsLeft: { to: seatsLeft(v, d.signups, "to"), from: seatsLeft(v, d.signups, "from") },
  };
}

export function signupDto(s: SignupRow): SignupDto {
  return { userId: s.user_id, leg: s.leg, mode: s.mode, vehicleId: s.vehicle_id, note: s.note, approved: s.approved_at !== null };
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
  };
}

export async function latestParentLink(env: Env, teventId: string): Promise<ParentLinkRow | null> {
  return env.DB.prepare("SELECT * FROM parent_links WHERE tevent_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1").bind(teventId).first<ParentLinkRow>();
}

export async function buildBoard(env: Env, cfg: AppConfig, ev: TEventRow, me: { email: string; canEdit: boolean }, now = Date.now()): Promise<TransportBoard> {
  const d = await loadEventData(env, cfg, ev);
  const buckets = {} as TransportBoard["buckets"];
  for (const leg of LEGS) {
    const byMode = new Map<TransportMode, (PersonRef & { note: string | null; approved: boolean })[]>();
    for (const s of d.signups) {
      if (s.leg !== leg || s.vehicle_id !== null) continue;
      const list = byMode.get(s.mode) ?? [];
      list.push({ ...person(d, s.user_id), note: s.note, approved: s.approved_at !== null });
      byMode.set(s.mode, list);
    }
    buckets[leg] = [...byMode.entries()].map(([mode, people]) => ({
      mode,
      people: people.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" })),
    }));
  }
  const noAnswer = {} as TransportBoard["noAnswer"];
  for (const leg of LEGS) {
    noAnswer[leg] = noAnswerFor(d.ctx, d.signups, leg)
      .map((u) => person(d, u))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }
  const link = await latestParentLink(env, ev.id);
  const myEmail = me.email.toLowerCase();
  const profile = await env.DB.prepare("SELECT phone FROM mentor_profiles WHERE lower(email) = ?1").bind(myEmail).first<{ phone: string | null }>();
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
      phone: profile?.phone ?? null,
    },
    pickupLocations: cfg.transport.pickup_locations.map((l) => ({ id: l.id, name: l.name, mapUrl: l.map_url ?? null })),
  };
}

/** Open vehicles running on `leg` with free seats (plus `currentId`, the student's current vehicle). */
export function vehicleOptions(d: EventData, leg: Leg, kind?: "bus" | "car", currentId: number | null = null): VehicleOption[] {
  return d.vehicles
    .filter((v) => v.status === "open" && legCovers(v.leg, leg) && (!kind || v.kind === kind))
    .map((v) => ({
      id: v.id,
      kind: v.kind,
      label: v.label,
      seatsLeft: seatsLeft(v, d.signups, leg),
      departAt: v.depart_at,
      returnAt: v.return_at,
      departLocation: v.depart_location,
      driverName: v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : null),
    }))
    .filter((o) => o.seatsLeft > 0 || o.id === currentId);
}

/** One student's view of one event. Only their own signups; vehicle details only for their own vehicle / cars. */
export function myEvent(cfg: AppConfig, d: EventData, userId: string, now = Date.now()): MyTransportEvent {
  const rides = {} as Record<Leg, MyRide>;
  for (const leg of LEGS) {
    const s = d.signups.find((x) => x.user_id === userId && x.leg === leg) ?? null;
    const v = s?.vehicle_id ? d.vehicles.find((x) => x.id === s.vehicle_id) : undefined;
    rides[leg] = { leg, signup: s ? signupDto(s) : null, vehicle: v ? vehicleDto(cfg, d, v) : null, options: vehicleOptions(d, leg, undefined, s?.vehicle_id ?? null) };
  }
  return {
    event: summaryOf(cfg, d, now),
    modes: modesOf(cfg, d.ev),
    closed: isClosed(cfg, d.ev, now),
    rides,
    myCars: d.vehicles.filter((v) => v.offered_by === userId && v.status !== "cancelled").map((v) => vehicleDto(cfg, d, v)),
    slip: d.ctx.slipFor(userId),
    rsvp: d.ctx.linked ? (d.ctx.rsvp.get(userId) ?? null) : null,
  };
}
