/**
 * Write side of Windup Transport, shared by the dashboard API and the Slack modals.
 * Throws ApiError (status + message) on bad input, so both callers can show the message.
 *
 * Capacity is enforced inside one conditional INSERT ... SELECT ... WHERE (count) < capacity
 * statement: D1 runs statements one at a time, so two students can't both take the last seat.
 * Waitlisted signups (waitlisted_at set) never count toward capacity; when a seat may have
 * freed, promoteWaitlist() moves the earliest waiter in with the same single-statement check.
 */
import type { Env } from "../../env";
import type { AppConfig, TransportMode } from "../../config/schema";
import { ApiError } from "../../api/http";
import type { BoardingLeg, Leg, MySignupInput, OfferInput, OfferPatch, VehicleInput } from "./types";
import {
  approvalOf,
  chaperoneLimits,
  getVehicle,
  isClosed,
  legCovers,
  legsOf,
  logTransport,
  modesOf,
  selectIn,
  slackUserRow,
  vehiclesOf,
  signupsOf,
  type SignupRow,
  type TEventRow,
  type VehicleRow,
} from "./db";
import { isSeated, seatsLeft, seatsTaken } from "./board";
import { displayName } from "../../db/types";
import { dm, dmQueue, eventLine, legName, vehicleLine } from "./notify";

/** Who is making a change. `id` is an email (staff), a Slack id (student) or "system". */
export interface Actor {
  id: string;
  staff: boolean;
}

const clean = (s: string | null | undefined, max = 500): string | null => {
  const t = (s ?? "").trim();
  return t ? t.slice(0, max) : null;
};

function assertOpenEvent(ev: TEventRow): void {
  if (ev.status === "cancelled") throw new ApiError(409, "cancelled", "This event was cancelled.");
  if (!ev.enabled) throw new ApiError(409, "disabled", "Transport isn't tracked for this event.");
}

function assertStudentMayChange(cfg: AppConfig, ev: TEventRow, actor: Actor, now: number): void {
  if (!actor.staff && isClosed(cfg, ev, now)) throw new ApiError(409, "closed", "Transport sign-ups for this event are closed. Ask a mentor to change your ride.");
}

/**
 * A student who answered "not attending" in Windup Attendance can't take a ride (seat, waiting list,
 * shuttle or their own car): answering "not attending" removes their rides (onRsvpChange in ./jobs.ts),
 * and "a ride implies attending" (./attend.ts) never overrides that answer. Staff may still assign them.
 */
async function assertNotDeclined(env: Env, ev: TEventRow, userId: string, actor: Actor): Promise<void> {
  if (actor.staff || !ev.event_id) return;
  const r = await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2").bind(ev.event_id, userId).first<{ status: string }>();
  if (r?.status === "not_attending") {
    throw new ApiError(409, "not_attending", 'You said you\'re not going to this event. Change your attendance answer to "I will attend" first, then pick a ride.');
  }
}

export async function getSignup(env: Env, teventId: string, userId: string, leg: Leg): Promise<SignupRow | null> {
  return env.DB.prepare("SELECT * FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 AND leg = ?3").bind(teventId, userId, leg).first<SignupRow>();
}

// ---------------------------------------------------------------------------
// Waiting list
// ---------------------------------------------------------------------------

/** A waitlisted student who got a seat. */
export interface Promoted {
  userId: string;
  vehicleId: number;
  leg: Leg;
}

/** Seats taken on vehicle ?1, leg ?2 (seated, not the offering student or student driver). SQL fragment for capacity checks. */
const SEATS_TAKEN_SQL = `(SELECT COUNT(*) FROM transport_signups s
   WHERE s.vehicle_id = v.id AND s.leg = ?2 AND s.waitlisted_at IS NULL
     AND s.user_id != COALESCE(v.offered_by, '') AND s.user_id != COALESCE(v.driver_user_id, ''))`;

/**
 * Move waitlisted students into free seats on one vehicle and leg, earliest first. Each move is one
 * statement that only succeeds if the student is still the earliest waiter and a seat is free.
 */
export async function promoteWaitlist(env: Env, vehicleId: number, leg: Leg, now = Date.now()): Promise<Promoted[]> {
  const out: Promoted[] = [];
  for (let guard = 0; guard < 500; guard++) {
    const next = await env.DB.prepare(
      `SELECT * FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2 AND waitlisted_at IS NOT NULL
       ORDER BY waitlisted_at, created_at, user_id LIMIT 1`,
    )
      .bind(vehicleId, leg)
      .first<SignupRow>();
    if (!next) break;
    const r = await env.DB.prepare(
      `UPDATE transport_signups SET waitlisted_at = NULL, updated_at = ?4
       WHERE tevent_id = ?3 AND user_id = ?5 AND leg = ?2 AND vehicle_id = ?1 AND waitlisted_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM transport_vehicles v WHERE v.id = ?1 AND v.status = 'open' AND ${SEATS_TAKEN_SQL} < v.capacity)`,
    )
      .bind(vehicleId, leg, next.tevent_id, now, next.user_id)
      .run();
    if (!r.meta.changes) {
      // Someone else promoted (or moved) this student meanwhile: look again; otherwise the vehicle is full.
      const still = await getSignup(env, next.tevent_id, next.user_id, leg);
      if (still && still.vehicle_id === vehicleId && !isSeated(still)) break;
      continue;
    }
    out.push({ userId: next.user_id, vehicleId, leg });
    await logTransport(env, next.tevent_id, next.user_id, "waitlist_promoted", "system", { vehicleId, leg });
  }
  return out;
}

async function promoteAll(env: Env, v: Pick<VehicleRow, "id" | "leg">, now: number): Promise<Promoted[]> {
  const out: Promoted[] = [];
  for (const leg of legsOf(v.leg)) out.push(...(await promoteWaitlist(env, v.id, leg, now)));
  return out;
}

/** Tell promoted students they have a seat (dm() is silent while transport.send_messages is off). */
export async function notifyPromoted(env: Env, cfg: AppConfig, ev: TEventRow, promoted: Promoted[]): Promise<void> {
  if (!promoted.length) return;
  const vehicles = new Map(
    (
      await selectIn<VehicleRow>(
        env,
        promoted.map((p) => p.vehicleId),
        (ph) => `SELECT * FROM transport_vehicles WHERE id IN (${ph})`,
      )
    ).map((v) => [v.id, v]),
  );
  await dmQueue(
    env,
    promoted.flatMap((p) => {
      const v = vehicles.get(p.vehicleId);
      return v ? [{ userId: p.userId, text: `🎉 A seat opened up: you're off the waiting list for ${legName(p.leg)} to ${eventLine(cfg, ev)}. Your ride: ${vehicleLine(cfg, v, p.leg)}.` }] : [];
    }),
  );
}

// ---------------------------------------------------------------------------
// Signups
// ---------------------------------------------------------------------------

export interface SignupResult {
  previous: SignupRow | null;
  row: SignupRow;
  vehicle: VehicleRow | null;
  /** The student is on the vehicle's waiting list (no seat yet). */
  waitlisted: boolean;
  /** Students moved off a waiting list because this change freed a seat. */
  promoted: Promoted[];
}

const UPSERT = `ON CONFLICT (tevent_id, user_id, leg) DO UPDATE SET mode = excluded.mode, vehicle_id = excluded.vehicle_id, note = excluded.note,
    approved_by = excluded.approved_by, approved_at = excluded.approved_at, updated_at = excluded.updated_at,
    waitlisted_at = CASE
      WHEN excluded.waitlisted_at IS NOT NULL AND transport_signups.vehicle_id IS excluded.vehicle_id AND transport_signups.waitlisted_at IS NOT NULL
      THEN transport_signups.waitlisted_at ELSE excluded.waitlisted_at END`;

/** Set a student's answer for one leg. With `input.waitlist`, a full vehicle puts the student on its waiting list. */
/**
 * A student who is driving other people can't walk away from the car by changing their own
 * ride: the car would stay open with them named as its driver and the riders still in it, and
 * nobody would be told. They cancel or change the car first (which tells the riders). Staff may.
 * `keepVehicleId`: the vehicle the new sign-up stays in, if any.
 */
async function assertNotLeavingRiders(env: Env, ev: TEventRow, userId: string, leg: Leg, actor: Actor, keepVehicleId: number | null): Promise<void> {
  if (actor.staff) return;
  const [vs, ss] = await Promise.all([vehiclesOf(env, ev.id), signupsOf(env, ev.id)]);
  for (const v of vs) {
    if (v.kind !== "car" || v.driver_user_id !== userId || v.status === "cancelled" || !legCovers(v.leg, leg) || v.id === keepVehicleId) continue;
    if (ss.some((s) => s.vehicle_id === v.id && s.leg === leg && s.user_id !== userId)) {
      throw new ApiError(409, "driving_riders", `People are signed up to ride in ${v.label}. Cancel or change your car first, so they are told.`);
    }
  }
}

export async function setSignup(
  env: Env,
  cfg: AppConfig,
  ev: TEventRow,
  userId: string,
  leg: Leg,
  input: MySignupInput,
  actor: Actor,
  now = Date.now(),
): Promise<SignupResult> {
  assertOpenEvent(ev);
  assertStudentMayChange(cfg, ev, actor, now);
  const mode: TransportMode = input.mode;
  if (!actor.staff && !modesOf(cfg, ev).includes(mode)) throw new ApiError(400, "mode_not_allowed", "That option isn't available for this event.");
  await assertNotDeclined(env, ev, userId, actor);

  let vehicle: VehicleRow | null = null;
  if (mode === "team_bus" || mode === "carpool" || mode === "student_driver") {
    const kind = mode === "team_bus" ? "bus" : "car";
    if (input.vehicleId != null) {
      vehicle = await getVehicle(env, input.vehicleId);
      if (!vehicle || vehicle.tevent_id !== ev.id || vehicle.status === "cancelled") throw new ApiError(404, "not_found", "That vehicle doesn't exist.");
      if (vehicle.kind !== kind) throw new ApiError(400, "bad_request", mode === "team_bus" ? "Pick a bus." : "Pick a car.");
      if (!legCovers(vehicle.leg, leg)) throw new ApiError(400, "wrong_leg", `${vehicle.label} isn't going that way.`);
    } else if (mode === "team_bus") {
      const [vs, ss] = await Promise.all([vehiclesOf(env, ev.id), signupsOf(env, ev.id)]);
      vehicle = vs.find((v) => v.kind === "bus" && v.status === "open" && seatsLeft(v, ss, leg) > 0) ?? null;
      if (!vehicle) throw new ApiError(409, "full", "There's no team bus with free seats for that leg.");
    } else if (mode === "student_driver") {
      const vs = await vehiclesOf(env, ev.id);
      vehicle = vs.find((v) => v.kind === "car" && v.driver_user_id === userId && v.status !== "cancelled" && legCovers(v.leg, leg)) ?? null;
      if (!vehicle && !actor.staff) throw new ApiError(400, "offer_first", "Offer your car first (seats and phone number).");
    } else {
      throw new ApiError(400, "bad_request", "Pick a car.");
    }
    if (vehicle) {
      const own = vehicle.offered_by === userId || vehicle.driver_user_id === userId;
      if (vehicle.status === "pending_approval" && !own) throw new ApiError(409, "pending_approval", "That car is waiting for a mentor's approval.");
      if (mode === "student_driver" && vehicle.driver_user_id !== userId) throw new ApiError(400, "bad_request", "You can only drive your own car.");
    }
  }

  await assertNotLeavingRiders(env, ev, userId, leg, actor, mode === "student_driver" ? (vehicle?.id ?? null) : null);

  const previous = await getSignup(env, ev.id, userId, leg);
  const keepApproval = previous && previous.mode === mode && previous.approved_at !== null;
  const needsApproval = mode === "drive_self" && approvalOf(cfg, ev).drive_self && !actor.staff && !keepApproval;
  const approvedBy = needsApproval ? null : keepApproval ? previous!.approved_by : actor.staff ? actor.id : "auto";
  const approvedAt = needsApproval ? null : keepApproval ? previous!.approved_at : now;
  const note = clean(input.note);
  const vid = vehicle?.id ?? null;
  let waitlisted = false;

  const cols = "(tevent_id, user_id, leg, mode, vehicle_id, note, approved_by, approved_at, created_at, updated_at, waitlisted_at)";
  if (vid === null) {
    await env.DB.prepare(`INSERT INTO transport_signups ${cols} VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?8, NULL) ${UPSERT}`)
      .bind(ev.id, userId, leg, mode, note, approvedBy, approvedAt, now)
      .run();
  } else {
    // One statement: only writes if the vehicle is still open (or is the student's own) and has a free seat.
    const r = await env.DB.prepare(
      `INSERT INTO transport_signups ${cols}
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, NULL
       WHERE EXISTS (
         SELECT 1 FROM transport_vehicles v
         WHERE v.id = ?5 AND v.tevent_id = ?1 AND v.status != 'cancelled' AND (
           ?2 = COALESCE(v.offered_by, '') OR ?2 = COALESCE(v.driver_user_id, '') OR (
             v.status = 'open' AND (
               SELECT COUNT(*) FROM transport_signups s
               WHERE s.vehicle_id = v.id AND s.leg = ?3 AND s.user_id != ?2 AND s.waitlisted_at IS NULL
                 AND s.user_id != COALESCE(v.offered_by, '') AND s.user_id != COALESCE(v.driver_user_id, '')
             ) < v.capacity)))
       ${UPSERT}`,
    )
      .bind(ev.id, userId, leg, mode, vid, note, approvedBy, approvedAt, now)
      .run();
    if (!r.meta.changes) {
      if (!input.waitlist || vehicle!.status !== "open") throw new ApiError(409, "full", `${vehicle!.label} is full for that leg. Pick another ride or join its waiting list.`);
      // Full: join the waiting list (keeps an earlier place on the same vehicle's list).
      const w = await env.DB.prepare(
        `INSERT INTO transport_signups ${cols}
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?9
         WHERE EXISTS (SELECT 1 FROM transport_vehicles v WHERE v.id = ?5 AND v.tevent_id = ?1 AND v.status = 'open')
         ${UPSERT}`,
      )
        .bind(ev.id, userId, leg, mode, vid, note, approvedBy, approvedAt, now)
        .run();
      if (!w.meta.changes) throw new ApiError(409, "full", `${vehicle!.label} isn't taking riders right now.`);
      waitlisted = true;
    }
  }
  const row = (await getSignup(env, ev.id, userId, leg))!;
  waitlisted = !isSeated(row);
  await logTransport(env, ev.id, userId, waitlisted ? "waitlist_joined" : "signup", actor.id, {
    leg,
    mode,
    vehicleId: vid,
    previous: previous ? { mode: previous.mode, vehicleId: previous.vehicle_id, waitlisted: !isSeated(previous) } : null,
  });
  // Left a seat on another vehicle (or gave it up for a waiting list): the next waiter moves in.
  let promoted: Promoted[] = [];
  if (previous?.vehicle_id && isSeated(previous) && (previous.vehicle_id !== vid || waitlisted)) promoted = await promoteWaitlist(env, previous.vehicle_id, leg, now);
  return { previous, row, vehicle, waitlisted, promoted };
}

/** Remove a student's answers (one leg or both). Seats they held go to the next waiter. */
export async function removeSignups(
  env: Env,
  ev: TEventRow,
  userId: string,
  actor: Actor,
  leg?: Leg,
  now = Date.now(),
  action: "signup_removed" | "signup_cleared" = "signup_removed",
): Promise<{ rows: SignupRow[]; promoted: Promoted[] }> {
  const rows = (
    await env.DB.prepare(`SELECT * FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 ${leg ? "AND leg = ?3" : ""}`)
      .bind(...(leg ? [ev.id, userId, leg] : [ev.id, userId]))
      .all<SignupRow>()
  ).results;
  if (!rows.length) return { rows, promoted: [] };
  await env.DB.prepare(`DELETE FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 ${leg ? "AND leg = ?3" : ""}`)
    .bind(...(leg ? [ev.id, userId, leg] : [ev.id, userId]))
    .run();
  await logTransport(env, ev.id, userId, action, actor.id, { legs: rows.map((r) => r.leg) });
  const promoted: Promoted[] = [];
  for (const r of rows) if (r.vehicle_id && isSeated(r)) promoted.push(...(await promoteWaitlist(env, r.vehicle_id, r.leg, now)));
  return { rows, promoted };
}

/**
 * Clear one leg's answer (the student themself, or staff). Same rules as changing it: the event must be
 * open, and students only until sign-ups close. A seat they held goes to the next waiter (`promoted`;
 * the caller tells them with notifyPromoted). No answer for that leg is not an error.
 */
export async function clearSignup(env: Env, cfg: AppConfig, ev: TEventRow, userId: string, leg: Leg, actor: Actor, now = Date.now()): Promise<{ rows: SignupRow[]; promoted: Promoted[] }> {
  assertOpenEvent(ev);
  assertStudentMayChange(cfg, ev, actor, now);
  await assertNotLeavingRiders(env, ev, userId, leg, actor, null);
  return removeSignups(env, ev, userId, actor, leg, now, "signup_cleared");
}

export async function approveSignup(env: Env, ev: TEventRow, userId: string, leg: Leg, actor: Actor, now = Date.now()): Promise<SignupRow> {
  const r = await env.DB.prepare("UPDATE transport_signups SET approved_by = ?4, approved_at = ?5, updated_at = ?5 WHERE tevent_id = ?1 AND user_id = ?2 AND leg = ?3")
    .bind(ev.id, userId, leg, actor.id, now)
    .run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "No such sign-up.");
  await logTransport(env, ev.id, userId, "signup_approved", actor.id, { leg });
  return (await getSignup(env, ev.id, userId, leg))!;
}

// ---------------------------------------------------------------------------
// Vehicles
// ---------------------------------------------------------------------------

export type NewVehicle = Omit<VehicleRow, "id" | "tevent_id" | "created_at" | "updated_at" | "approved_by" | "approved_at" | "miles" | "miles_by" | "cancelled_by" | "staff_edited"> & {
  approved_by?: string | null;
  approved_at?: number | null;
};

/**
 * Insert a vehicle; returns its id. With `oneOfferPerStudent` (student offers), the insert is skipped and
 * 0 returned when `v.offered_by` already has a live car for this event on an overlapping leg: the check is
 * part of the INSERT statement, so a double submit can't create two cars.
 */
export async function insertVehicle(env: Env, ev: Pick<TEventRow, "id">, v: NewVehicle, now = Date.now(), opts: { oneOfferPerStudent?: boolean } = {}): Promise<number> {
  const guard =
    opts.oneOfferPerStudent && v.offered_by
      ? `WHERE NOT EXISTS (SELECT 1 FROM transport_vehicles o WHERE o.tevent_id = ?1 AND o.offered_by = ?15 AND o.status != 'cancelled'
           AND (o.leg = 'both' OR ?4 = 'both' OR o.leg = ?4))`
      : "";
  const r = await env.DB.prepare(
    `INSERT INTO transport_vehicles (tevent_id, kind, label, leg, capacity, depart_at, return_at, depart_location, notes, template_id,
       driver_kind, driver_user_id, driver_name, driver_phone, offered_by, status, approved_by, approved_at, created_by, created_at, updated_at, service_date)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20, ?21 ${guard}`,
  )
    .bind(
      ev.id,
      v.kind,
      v.label,
      v.leg,
      v.capacity,
      v.depart_at,
      v.return_at,
      v.depart_location,
      v.notes,
      v.template_id,
      v.driver_kind,
      v.driver_user_id,
      v.driver_name,
      v.driver_phone,
      v.offered_by,
      v.status,
      v.approved_by ?? null,
      v.approved_at ?? null,
      v.created_by,
      now,
      v.service_date ?? null,
    )
    .run();
  if (!r.meta.changes) return 0;
  return Number(r.meta.last_row_id);
}

/** Staff add a bus or car. */
export async function addVehicle(env: Env, ev: TEventRow, input: VehicleInput, actor: Actor, now = Date.now()): Promise<number> {
  assertOpenEvent(ev);
  if (input.kind === "shuttle") throw new ApiError(400, "bad_request", "Daily shuttles come from the transport rule (daily_shuttle), not by hand.");
  const id = await insertVehicle(
    env,
    ev,
    {
      kind: input.kind,
      label: input.label.trim(),
      leg: input.leg,
      capacity: input.capacity,
      depart_at: input.departAt ?? null,
      return_at: input.returnAt ?? null,
      depart_location: clean(input.departLocation, 200),
      notes: clean(input.notes),
      template_id: null,
      driver_kind: input.kind === "car" ? (input.driverKind ?? "parent") : null,
      driver_user_id: null,
      driver_name: clean(input.driverName, 100),
      driver_phone: clean(input.driverPhone, 40),
      offered_by: null,
      status: "open",
      approved_by: actor.id,
      approved_at: now,
      created_by: actor.id,
    },
    now,
  );
  await logTransport(env, ev.id, null, "vehicle_added", actor.id, { vehicleId: id, kind: input.kind, label: input.label });
  return id;
}

/** Delete signups (seated and waiting) on legs the vehicle no longer covers. Returns the students dropped. */
async function dropUncoveredLegs(env: Env, v: VehicleRow, nextLeg: VehicleRow["leg"]): Promise<string[]> {
  const dropped: string[] = [];
  for (const leg of ["to", "from"] as Leg[]) {
    if (legCovers(nextLeg, leg) || !legCovers(v.leg, leg)) continue;
    const rows = (await env.DB.prepare("SELECT user_id FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2").bind(v.id, leg).all<{ user_id: string }>()).results;
    await env.DB.prepare("DELETE FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2").bind(v.id, leg).run();
    dropped.push(...rows.map((r) => r.user_id));
  }
  return dropped;
}

/** The columns of a daily shuttle that come from rule.daily_shuttle, so the shuttle sync would overwrite them. */
export const SHUTTLE_RULE_FIELDS = ["label", "capacity", "depart_at", "return_at", "depart_location"] as const;
export type ShuttleRuleField = (typeof SHUTTLE_RULE_FIELDS)[number];

/** The columns of a daily shuttle that staff edited by hand (transport_vehicles.staff_edited). */
export function staffEditedFields(v: Pick<VehicleRow, "staff_edited">): ShuttleRuleField[] {
  if (!v.staff_edited) return [];
  try {
    const list: unknown = JSON.parse(v.staff_edited);
    return Array.isArray(list) ? SHUTTLE_RULE_FIELDS.filter((f) => list.includes(f)) : [];
  } catch {
    return [];
  }
}

/**
 * A smaller capacity must still seat everyone already seated, on every leg the vehicle keeps (riders
 * of a leg it stops covering are dropped anyway). Shuttles count their riders. One statement.
 */
async function assertCapacityHoldsRiders(env: Env, v: VehicleRow, next: VehicleRow): Promise<void> {
  if (v.kind === "shuttle") {
    const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_shuttle_riders WHERE vehicle_id = ?1").bind(v.id).first<{ n: number }>();
    const n = r?.n ?? 0;
    if (n > next.capacity) throw new ApiError(409, "below_riders", `${n} student${n === 1 ? " is" : "s are"} already riding ${v.label}. Keep at least ${n} seats, or take riders off first.`);
    return;
  }
  const rows = (
    await env.DB.prepare(
      `SELECT s.leg AS leg, COUNT(*) AS n FROM transport_signups s JOIN transport_vehicles v ON v.id = s.vehicle_id
       WHERE s.vehicle_id = ?1 AND s.waitlisted_at IS NULL AND s.user_id != COALESCE(v.offered_by, '') AND s.user_id != COALESCE(v.driver_user_id, '')
       GROUP BY s.leg`,
    )
      .bind(v.id)
      .all<{ leg: Leg; n: number }>()
  ).results;
  for (const leg of legsOf(next.leg)) {
    const n = rows.find((r) => r.leg === leg)?.n ?? 0;
    if (n > next.capacity) {
      throw new ApiError(409, "below_riders", `${n} student${n === 1 ? " is" : "s are"} already riding ${v.label} ${legName(leg)}. Keep at least ${n} seats, or move riders to another ride first.`);
    }
  }
}

/**
 * Staff edit a vehicle. Returns riders dropped because the vehicle no longer covers their leg, and waiters who got a seat.
 * On a daily shuttle, the rule-driven columns the edit changed are remembered in staff_edited, so the next sync keeps them.
 */
export async function updateVehicle(env: Env, v: VehicleRow, patch: Partial<VehicleInput>, actor: Actor, now = Date.now()): Promise<{ dropped: string[]; promoted: Promoted[] }> {
  if (patch.kind !== undefined && (patch.kind === "shuttle") !== (v.kind === "shuttle")) throw new ApiError(400, "bad_request", "A daily shuttle can't become a bus or car (or the other way round).");
  const next: VehicleRow = {
    ...v,
    kind: patch.kind ?? v.kind,
    label: patch.label !== undefined ? patch.label.trim() : v.label,
    leg: v.kind === "shuttle" ? v.leg : (patch.leg ?? v.leg),
    capacity: patch.capacity ?? v.capacity,
    depart_at: patch.departAt !== undefined ? patch.departAt : v.depart_at,
    return_at: patch.returnAt !== undefined ? patch.returnAt : v.return_at,
    depart_location: patch.departLocation !== undefined ? clean(patch.departLocation, 200) : v.depart_location,
    notes: patch.notes !== undefined ? clean(patch.notes) : v.notes,
    driver_kind: patch.driverKind !== undefined ? patch.driverKind : v.driver_kind,
    driver_name: patch.driverName !== undefined ? clean(patch.driverName, 100) : v.driver_name,
    driver_phone: patch.driverPhone !== undefined ? clean(patch.driverPhone, 40) : v.driver_phone,
  };
  if (next.capacity < v.capacity) await assertCapacityHoldsRiders(env, v, next);
  if (v.kind === "shuttle" && actor.staff && actor.id !== "system") {
    const edited = new Set<ShuttleRuleField>(staffEditedFields(v));
    for (const f of SHUTTLE_RULE_FIELDS) if (next[f] !== v[f]) edited.add(f);
    next.staff_edited = edited.size ? JSON.stringify(SHUTTLE_RULE_FIELDS.filter((f) => edited.has(f))) : null;
  }
  await env.DB.prepare(
    `UPDATE transport_vehicles SET kind = ?2, label = ?3, leg = ?4, capacity = ?5, depart_at = ?6, return_at = ?7, depart_location = ?8,
       notes = ?9, driver_kind = ?10, driver_name = ?11, driver_phone = ?12, updated_at = ?13, staff_edited = ?14 WHERE id = ?1`,
  )
    .bind(
      v.id,
      next.kind,
      next.label,
      next.leg,
      next.capacity,
      next.depart_at,
      next.return_at,
      next.depart_location,
      next.notes,
      next.driver_kind,
      next.driver_name,
      next.driver_phone,
      now,
      next.staff_edited ?? null,
    )
    .run();
  const dropped = await dropUncoveredLegs(env, v, next.leg);
  await logTransport(env, v.tevent_id, null, "vehicle_updated", actor.id, { vehicleId: v.id, patch });
  const promoted = next.kind !== "shuttle" && next.status === "open" ? await promoteAll(env, next, now) : [];
  return { dropped, promoted };
}

/**
 * Cancel a vehicle: its riders (seated, waiting, or on a shuttle) lose it. Returns the affected students.
 * cancelled_by records who did it: the shuttle sync never recreates a day's shuttle that staff cancelled.
 */
export async function cancelVehicle(env: Env, v: VehicleRow, actor: Actor, now = Date.now()): Promise<string[]> {
  const riders = (
    await env.DB.prepare("SELECT user_id FROM transport_signups WHERE vehicle_id = ?1 UNION SELECT user_id FROM transport_shuttle_riders WHERE vehicle_id = ?1")
      .bind(v.id)
      .all<{ user_id: string }>()
  ).results.map((r) => r.user_id);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM transport_signups WHERE vehicle_id = ?1").bind(v.id),
    env.DB.prepare("DELETE FROM transport_shuttle_riders WHERE vehicle_id = ?1").bind(v.id),
    // An already-cancelled vehicle keeps its first cancelled_by.
    env.DB.prepare(
      "UPDATE transport_vehicles SET cancelled_by = CASE WHEN status = 'cancelled' THEN cancelled_by ELSE ?3 END, status = 'cancelled', updated_at = ?2 WHERE id = ?1",
    ).bind(v.id, now, actor.id),
  ]);
  await logTransport(env, v.tevent_id, null, "vehicle_cancelled", actor.id, { vehicleId: v.id, riders });
  return riders;
}

export async function approveVehicle(env: Env, v: VehicleRow, actor: Actor, now = Date.now()): Promise<Promoted[]> {
  if (v.status === "cancelled") throw new ApiError(409, "cancelled", "That vehicle was cancelled.");
  await env.DB.prepare("UPDATE transport_vehicles SET status = 'open', approved_by = ?2, approved_at = ?3, updated_at = ?3 WHERE id = ?1").bind(v.id, actor.id, now).run();
  await logTransport(env, v.tevent_id, v.offered_by, "vehicle_approved", actor.id, { vehicleId: v.id });
  return promoteAll(env, v, now);
}

/** The offering student rides in (or drives) their own car on `legs`. Seats they held elsewhere go to waiters. */
async function seatOwner(env: Env, ev: TEventRow, userId: string, vehicleId: number, mode: TransportMode, legs: Leg[], now: number): Promise<Promoted[]> {
  const promoted: Promoted[] = [];
  for (const leg of legs) {
    const prev = await getSignup(env, ev.id, userId, leg);
    await env.DB.prepare(
      `INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, note, approved_by, approved_at, created_at, updated_at, waitlisted_at)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'auto', ?6, ?6, ?6, NULL)
       ON CONFLICT (tevent_id, user_id, leg) DO UPDATE SET mode = excluded.mode, vehicle_id = excluded.vehicle_id, note = NULL,
         approved_by = excluded.approved_by, approved_at = excluded.approved_at, updated_at = excluded.updated_at, waitlisted_at = NULL`,
    )
      .bind(ev.id, userId, leg, mode, vehicleId, now)
      .run();
    if (prev?.vehicle_id && prev.vehicle_id !== vehicleId && isSeated(prev)) promoted.push(...(await promoteWaitlist(env, prev.vehicle_id, leg, now)));
  }
  return promoted;
}

/** A student offers their family's car (parent) or their own (student driver). */
export async function offerCar(
  env: Env,
  cfg: AppConfig,
  ev: TEventRow,
  userId: string,
  input: OfferInput,
  actor: Actor,
  now = Date.now(),
): Promise<{ vehicleId: number; pending: boolean; promoted: Promoted[] }> {
  assertOpenEvent(ev);
  assertStudentMayChange(cfg, ev, actor, now);
  const mode: TransportMode = input.driverKind === "parent" ? "carpool" : "student_driver";
  if (!actor.staff && !modesOf(cfg, ev).includes(mode)) throw new ApiError(400, "mode_not_allowed", "That option isn't available for this event.");
  await assertNotDeclined(env, ev, userId, actor);
  const phone = clean(input.driverPhone, 40);
  if (!phone) throw new ApiError(400, "bad_request", "Add the driver's phone number.");
  let driverName = clean(input.driverName, 100);
  if (input.driverKind === "parent" && !driverName) throw new ApiError(400, "bad_request", "Add the driver's name.");
  if (input.driverKind === "student" && !driverName) driverName = displayName(await slackUserRow(env, userId), userId);
  const appr = approvalOf(cfg, ev);
  const pending = input.driverKind === "parent" ? appr.carpool : appr.student_driver;
  const vehicleId = await insertVehicle(
    env,
    ev,
    {
      kind: "car",
      label: `${driverName}'s car`,
      leg: input.leg,
      capacity: input.capacity,
      depart_at: input.departAt ?? null,
      return_at: input.returnAt ?? null,
      depart_location: clean(input.departLocation, 200),
      notes: clean(input.notes),
      template_id: null,
      driver_kind: input.driverKind,
      driver_user_id: input.driverKind === "student" ? userId : null,
      driver_name: driverName,
      driver_phone: phone,
      offered_by: userId,
      status: pending ? "pending_approval" : "open",
      approved_by: pending ? null : "auto",
      approved_at: pending ? null : now,
      created_by: actor.id,
    },
    now,
    { oneOfferPerStudent: true },
  );
  if (!vehicleId) {
    throw new ApiError(409, "already_offered", "You already offered a car for this event. Change or cancel it on My transport instead of offering another.");
  }
  const promoted = await seatOwner(env, ev, userId, vehicleId, mode, legsOf(input.leg), now);
  await logTransport(env, ev.id, userId, "vehicle_offered", actor.id, { vehicleId, driverKind: input.driverKind, capacity: input.capacity, leg: input.leg, pending });
  return { vehicleId, pending, promoted };
}

export interface OfferEditResult {
  /** The car needs a mentor's approval again (driver changed). */
  pendingAgain: boolean;
  /** Riders whose leg the car no longer covers. */
  dropped: string[];
  /** Times, place or driver changed: riders should hear about it. */
  ridersAffected: boolean;
  promoted: Promoted[];
}

/**
 * The offering student edits their car. Everything but `miles` only before sign-ups close;
 * `miles` only once the event has started. Capacity can't drop below the seated riders.
 * A new driver name or phone needs approval again (when the rule requires it): riders keep their
 * seats, but nobody new can join until a mentor approves.
 */
export async function editOffer(env: Env, cfg: AppConfig, ev: TEventRow, v: VehicleRow, userId: string, patch: OfferPatch, now = Date.now()): Promise<OfferEditResult> {
  if (v.offered_by !== userId || v.kind !== "car") throw new ApiError(404, "not_found", "Car not found.");
  if (v.status === "cancelled") throw new ApiError(409, "cancelled", "That car was cancelled.");
  const { miles, ...rest } = patch;
  const editing = Object.values(rest).some((x) => x !== undefined);
  if (editing) {
    assertOpenEvent(ev);
    if (isClosed(cfg, ev, now)) throw new ApiError(409, "closed", "Transport sign-ups for this event are closed. Ask a mentor to change your car.");
  }
  if (miles !== undefined && now < ev.start_at) throw new ApiError(409, "too_early", "You can log miles once the event has started.");

  const signups = await signupsOf(env, ev.id);
  const nextLeg = rest.leg ?? v.leg;
  const capacity = rest.capacity ?? v.capacity;
  if (rest.capacity !== undefined) {
    for (const leg of legsOf(nextLeg)) {
      const taken = seatsTaken(v, signups, leg);
      if (taken > capacity) throw new ApiError(409, "below_riders", `${taken} student${taken === 1 ? " is" : "s are"} already riding ${legName(leg)}. Ask them to change rides first.`);
    }
  }
  let driverName = v.driver_name;
  if (rest.driverName !== undefined) {
    driverName = clean(rest.driverName, 100);
    if (!driverName) {
      if (v.driver_kind === "parent") throw new ApiError(400, "bad_request", "Add the driver's name.");
      driverName = displayName(await slackUserRow(env, userId), userId);
    }
  }
  let driverPhone = v.driver_phone;
  if (rest.driverPhone !== undefined) {
    driverPhone = clean(rest.driverPhone, 40);
    if (!driverPhone) throw new ApiError(400, "bad_request", "Add the driver's phone number.");
  }
  const driverChanged = driverName !== v.driver_name || driverPhone !== v.driver_phone;
  const appr = approvalOf(cfg, ev);
  const needsApproval = v.driver_kind === "parent" ? appr.carpool : appr.student_driver;
  const pendingAgain = driverChanged && needsApproval && v.status === "open";
  const label = driverName !== v.driver_name && v.label === `${v.driver_name}'s car` ? `${driverName}'s car` : v.label;
  const next: VehicleRow = {
    ...v,
    label,
    leg: nextLeg,
    capacity,
    depart_at: rest.departAt !== undefined ? rest.departAt : v.depart_at,
    return_at: rest.returnAt !== undefined ? rest.returnAt : v.return_at,
    depart_location: rest.departLocation !== undefined ? clean(rest.departLocation, 200) : v.depart_location,
    notes: rest.notes !== undefined ? clean(rest.notes) : v.notes,
    driver_name: driverName,
    driver_phone: driverPhone,
    status: pendingAgain ? "pending_approval" : v.status,
    approved_by: pendingAgain ? null : v.approved_by,
    approved_at: pendingAgain ? null : v.approved_at,
    miles: miles !== undefined ? miles : (v.miles ?? null),
    miles_by: miles !== undefined ? userId : (v.miles_by ?? null),
  };
  await env.DB.prepare(
    `UPDATE transport_vehicles SET label = ?2, leg = ?3, capacity = ?4, depart_at = ?5, return_at = ?6, depart_location = ?7, notes = ?8,
       driver_name = ?9, driver_phone = ?10, status = ?11, approved_by = ?12, approved_at = ?13, miles = ?14, miles_by = ?15, updated_at = ?16 WHERE id = ?1`,
  )
    .bind(
      v.id,
      next.label,
      next.leg,
      next.capacity,
      next.depart_at,
      next.return_at,
      next.depart_location,
      next.notes,
      next.driver_name,
      next.driver_phone,
      next.status,
      next.approved_by,
      next.approved_at,
      next.miles,
      next.miles_by,
      now,
    )
    .run();
  const dropped = (await dropUncoveredLegs(env, v, next.leg)).filter((u) => u !== userId);
  const promoted: Promoted[] = [];
  // Newly covered legs: the offering student rides along.
  const added = legsOf(next.leg).filter((l) => !legCovers(v.leg, l));
  if (added.length) promoted.push(...(await seatOwner(env, ev, userId, v.id, v.driver_kind === "student" ? "student_driver" : "carpool", added, now)));
  if (next.status === "open" && (next.capacity > v.capacity || added.length)) promoted.push(...(await promoteAll(env, next, now)));
  const ridersAffected =
    driverChanged || next.depart_at !== v.depart_at || next.return_at !== v.return_at || next.depart_location !== v.depart_location;
  await logTransport(env, ev.id, userId, "vehicle_edited", userId, { vehicleId: v.id, patch, pendingAgain });
  return { pendingAgain, dropped, ridersAffected, promoted };
}

/** Staff record a car's round-trip miles (null clears it). */
export async function setMiles(env: Env, v: VehicleRow, miles: number | null, actor: Actor, now = Date.now()): Promise<void> {
  if (v.kind !== "car") throw new ApiError(400, "bad_request", "Miles are logged for cars only.");
  await env.DB.prepare("UPDATE transport_vehicles SET miles = ?2, miles_by = ?3, updated_at = ?4 WHERE id = ?1").bind(v.id, miles, miles === null ? null : actor.id, now).run();
  await logTransport(env, v.tevent_id, null, "miles_set", actor.id, { vehicleId: v.id, miles });
}

// ---------------------------------------------------------------------------
// Daily shuttles
// ---------------------------------------------------------------------------

/** Add (on) or remove (off) a student on a daily shuttle. Adding is one capacity-checked statement (409 when full). Returns whether anything changed. */
export async function setShuttleRider(env: Env, cfg: AppConfig, ev: TEventRow, v: VehicleRow, userId: string, on: boolean, actor: Actor, now = Date.now()): Promise<boolean> {
  if (v.kind !== "shuttle" || v.tevent_id !== ev.id) throw new ApiError(404, "not_found", "That shuttle doesn't exist.");
  assertOpenEvent(ev);
  assertStudentMayChange(cfg, ev, actor, now);
  if (!on) {
    const r = await env.DB.prepare("DELETE FROM transport_shuttle_riders WHERE vehicle_id = ?1 AND user_id = ?2").bind(v.id, userId).run();
    if (r.meta.changes) await logTransport(env, ev.id, userId, "shuttle_left", actor.id, { vehicleId: v.id });
    return r.meta.changes > 0;
  }
  if (v.status !== "open") throw new ApiError(409, "cancelled", "That shuttle was cancelled.");
  await assertNotDeclined(env, ev, userId, actor);
  const exists = await env.DB.prepare("SELECT 1 AS x FROM transport_shuttle_riders WHERE vehicle_id = ?1 AND user_id = ?2").bind(v.id, userId).first();
  if (exists) return false;
  const r = await env.DB.prepare(
    `INSERT INTO transport_shuttle_riders (vehicle_id, user_id, created_at)
     SELECT ?1, ?2, ?3 WHERE EXISTS (
       SELECT 1 FROM transport_vehicles v WHERE v.id = ?1 AND v.kind = 'shuttle' AND v.status = 'open'
         AND (SELECT COUNT(*) FROM transport_shuttle_riders r WHERE r.vehicle_id = ?1) < v.capacity)
     ON CONFLICT (vehicle_id, user_id) DO NOTHING`,
  )
    .bind(v.id, userId, now)
    .run();
  if (!r.meta.changes) {
    const again = await env.DB.prepare("SELECT 1 AS x FROM transport_shuttle_riders WHERE vehicle_id = ?1 AND user_id = ?2").bind(v.id, userId).first();
    if (again) return false;
    throw new ApiError(409, "full", `${v.label} is full.`);
  }
  await logTransport(env, ev.id, userId, "shuttle_joined", actor.id, { vehicleId: v.id });
  return true;
}

/** Take a student off every shuttle of an event (e.g. they're not attending). */
export async function removeShuttleRides(env: Env, ev: TEventRow, userId: string, actor: Actor): Promise<number> {
  const r = await env.DB.prepare("DELETE FROM transport_shuttle_riders WHERE user_id = ?2 AND vehicle_id IN (SELECT id FROM transport_vehicles WHERE tevent_id = ?1)")
    .bind(ev.id, userId)
    .run();
  if (r.meta.changes) await logTransport(env, ev.id, userId, "shuttle_left", actor.id, { all: true });
  return r.meta.changes;
}

// ---------------------------------------------------------------------------
// Roll call
// ---------------------------------------------------------------------------

export async function setBoarding(env: Env, v: VehicleRow, leg: BoardingLeg, userId: string, onBoard: boolean, by: string, now = Date.now()): Promise<void> {
  if (onBoard) {
    await env.DB.prepare(
      `INSERT INTO transport_boarding (vehicle_id, leg, user_id, boarded_at, boarded_by) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (vehicle_id, leg, user_id) DO NOTHING`,
    )
      .bind(v.id, leg, userId, now, by)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM transport_boarding WHERE vehicle_id = ?1 AND leg = ?2 AND user_id = ?3").bind(v.id, leg, userId).run();
  }
  await logTransport(env, v.tevent_id, userId, onBoard ? "boarded" : "unboarded", by, { vehicleId: v.id, leg });
}

// ---------------------------------------------------------------------------
// Chaperones
// ---------------------------------------------------------------------------

export async function addChaperone(
  env: Env,
  cfg: AppConfig,
  v: VehicleRow,
  who: { email: string; name: string | null; phone: string | null },
  actor: Actor,
  now = Date.now(),
): Promise<void> {
  if (v.kind !== "bus") throw new ApiError(400, "bad_request", "Only buses have chaperones.");
  if (v.status === "cancelled") throw new ApiError(409, "cancelled", "That bus was cancelled.");
  const email = who.email.trim().toLowerCase();
  const assignedBy = actor.id.toLowerCase() === email ? null : actor.id;
  const existing = await env.DB.prepare("SELECT 1 AS x FROM transport_chaperones WHERE vehicle_id = ?1 AND person = ?2").bind(v.id, email).first();
  if (existing) {
    await env.DB.prepare("UPDATE transport_chaperones SET name = COALESCE(?3, name), phone = COALESCE(?4, phone) WHERE vehicle_id = ?1 AND person = ?2")
      .bind(v.id, email, clean(who.name, 100), clean(who.phone, 40))
      .run();
    return;
  }
  const { max } = chaperoneLimits(cfg, v);
  const r = await env.DB.prepare(
    `INSERT INTO transport_chaperones (vehicle_id, person, name, phone, signed_up_at, assigned_by)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE (SELECT COUNT(*) FROM transport_chaperones WHERE vehicle_id = ?1) < ?7`,
  )
    .bind(v.id, email, clean(who.name, 100), clean(who.phone, 40), now, assignedBy, max)
    .run();
  if (!r.meta.changes) throw new ApiError(409, "full", `${v.label} already has ${max} chaperone${max === 1 ? "" : "s"}.`);
  await logTransport(env, v.tevent_id, null, "chaperone_added", actor.id, { vehicleId: v.id, email });
}

export async function removeChaperone(env: Env, v: VehicleRow, email: string, actor: Actor): Promise<void> {
  const r = await env.DB.prepare("DELETE FROM transport_chaperones WHERE vehicle_id = ?1 AND lower(person) = lower(?2)").bind(v.id, email).run();
  if (!r.meta.changes) throw new ApiError(404, "not_found", "That person isn't chaperoning this bus.");
  await logTransport(env, v.tevent_id, null, "chaperone_removed", actor.id, { vehicleId: v.id, email });
}

export async function upsertProfile(env: Env, email: string, name: string | null, phone: string | null, now = Date.now()): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO mentor_profiles (email, name, phone, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (email) DO UPDATE SET name = COALESCE(excluded.name, name), phone = excluded.phone, updated_at = excluded.updated_at`,
  )
    .bind(email.toLowerCase(), name, clean(phone, 40), now)
    .run();
}
