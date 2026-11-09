/**
 * Write side of Windup Transport, shared by the dashboard API and the Slack modals.
 * Throws ApiError (status + message) on bad input, so both callers can show the message.
 *
 * Capacity is enforced inside one conditional INSERT ... SELECT ... WHERE (count) < capacity
 * statement: D1 runs statements one at a time, so two students can't both take the last seat.
 */
import type { Env } from "../../env";
import type { AppConfig, TransportMode } from "../../config/schema";
import { ApiError } from "../../api/http";
import type { Leg, MySignupInput, OfferInput, VehicleInput } from "./types";
import {
  approvalOf,
  chaperoneLimits,
  getVehicle,
  isClosed,
  legCovers,
  legsOf,
  logTransport,
  modesOf,
  slackUserRow,
  vehiclesOf,
  signupsOf,
  type SignupRow,
  type TEventRow,
  type VehicleRow,
} from "./db";
import { seatsLeft } from "./board";
import { displayName } from "../../db/types";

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

export async function getSignup(env: Env, teventId: string, userId: string, leg: Leg): Promise<SignupRow | null> {
  return env.DB.prepare("SELECT * FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 AND leg = ?3").bind(teventId, userId, leg).first<SignupRow>();
}

export interface SignupResult {
  previous: SignupRow | null;
  row: SignupRow;
  vehicle: VehicleRow | null;
}

/** Set a student's answer for one leg. */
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

  const previous = await getSignup(env, ev.id, userId, leg);
  const keepApproval = previous && previous.mode === mode && previous.approved_at !== null;
  const needsApproval = mode === "drive_self" && approvalOf(cfg, ev).drive_self && !actor.staff && !keepApproval;
  const approvedBy = needsApproval ? null : keepApproval ? previous!.approved_by : actor.staff ? actor.id : "auto";
  const approvedAt = needsApproval ? null : keepApproval ? previous!.approved_at : now;
  const note = clean(input.note);
  const vid = vehicle?.id ?? null;

  const upsert = `ON CONFLICT (tevent_id, user_id, leg) DO UPDATE SET mode = excluded.mode, vehicle_id = excluded.vehicle_id, note = excluded.note,
    approved_by = excluded.approved_by, approved_at = excluded.approved_at, updated_at = excluded.updated_at`;
  if (vid === null) {
    await env.DB.prepare(
      `INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, note, approved_by, approved_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?8) ${upsert}`,
    )
      .bind(ev.id, userId, leg, mode, note, approvedBy, approvedAt, now)
      .run();
  } else {
    // One statement: only writes if the vehicle is still open (or is the student's own) and has a free seat.
    const r = await env.DB.prepare(
      `INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, note, approved_by, approved_at, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9
       WHERE EXISTS (
         SELECT 1 FROM transport_vehicles v
         WHERE v.id = ?5 AND v.tevent_id = ?1 AND v.status != 'cancelled' AND (
           ?2 = COALESCE(v.offered_by, '') OR ?2 = COALESCE(v.driver_user_id, '') OR (
             v.status = 'open' AND (
               SELECT COUNT(*) FROM transport_signups s
               WHERE s.vehicle_id = v.id AND s.leg = ?3 AND s.user_id != ?2
                 AND s.user_id != COALESCE(v.offered_by, '') AND s.user_id != COALESCE(v.driver_user_id, '')
             ) < v.capacity)))
       ${upsert}`,
    )
      .bind(ev.id, userId, leg, mode, vid, note, approvedBy, approvedAt, now)
      .run();
    if (!r.meta.changes) throw new ApiError(409, "full", `${vehicle!.label} is full for that leg. Pick another ride.`);
  }
  const row = (await getSignup(env, ev.id, userId, leg))!;
  await logTransport(env, ev.id, userId, "signup", actor.id, {
    leg,
    mode,
    vehicleId: vid,
    previous: previous ? { mode: previous.mode, vehicleId: previous.vehicle_id } : null,
  });
  return { previous, row, vehicle };
}

/** Remove a student's answers (one leg or both). Returns the removed rows. */
export async function removeSignups(env: Env, ev: TEventRow, userId: string, actor: Actor, leg?: Leg): Promise<SignupRow[]> {
  const rows = (
    await env.DB.prepare(`SELECT * FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 ${leg ? "AND leg = ?3" : ""}`)
      .bind(...(leg ? [ev.id, userId, leg] : [ev.id, userId]))
      .all<SignupRow>()
  ).results;
  if (!rows.length) return [];
  await env.DB.prepare(`DELETE FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2 ${leg ? "AND leg = ?3" : ""}`)
    .bind(...(leg ? [ev.id, userId, leg] : [ev.id, userId]))
    .run();
  await logTransport(env, ev.id, userId, "signup_removed", actor.id, { legs: rows.map((r) => r.leg) });
  return rows;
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

export async function insertVehicle(
  env: Env,
  ev: TEventRow,
  v: Omit<VehicleRow, "id" | "tevent_id" | "created_at" | "updated_at" | "approved_by" | "approved_at"> & { approved_by?: string | null; approved_at?: number | null },
  now = Date.now(),
): Promise<number> {
  const r = await env.DB.prepare(
    `INSERT INTO transport_vehicles (tevent_id, kind, label, leg, capacity, depart_at, return_at, depart_location, notes, template_id,
       driver_kind, driver_user_id, driver_name, driver_phone, offered_by, status, approved_by, approved_at, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20)`,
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
    )
    .run();
  return Number(r.meta.last_row_id);
}

/** Staff add a bus or car. */
export async function addVehicle(env: Env, ev: TEventRow, input: VehicleInput, actor: Actor, now = Date.now()): Promise<number> {
  assertOpenEvent(ev);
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

/** Staff edit a vehicle. Returns riders dropped because the vehicle no longer covers their leg. */
export async function updateVehicle(env: Env, v: VehicleRow, patch: Partial<VehicleInput>, actor: Actor, now = Date.now()): Promise<string[]> {
  const next: VehicleRow = {
    ...v,
    kind: patch.kind ?? v.kind,
    label: patch.label !== undefined ? patch.label.trim() : v.label,
    leg: patch.leg ?? v.leg,
    capacity: patch.capacity ?? v.capacity,
    depart_at: patch.departAt !== undefined ? patch.departAt : v.depart_at,
    return_at: patch.returnAt !== undefined ? patch.returnAt : v.return_at,
    depart_location: patch.departLocation !== undefined ? clean(patch.departLocation, 200) : v.depart_location,
    notes: patch.notes !== undefined ? clean(patch.notes) : v.notes,
    driver_kind: patch.driverKind !== undefined ? patch.driverKind : v.driver_kind,
    driver_name: patch.driverName !== undefined ? clean(patch.driverName, 100) : v.driver_name,
    driver_phone: patch.driverPhone !== undefined ? clean(patch.driverPhone, 40) : v.driver_phone,
  };
  await env.DB.prepare(
    `UPDATE transport_vehicles SET kind = ?2, label = ?3, leg = ?4, capacity = ?5, depart_at = ?6, return_at = ?7, depart_location = ?8,
       notes = ?9, driver_kind = ?10, driver_name = ?11, driver_phone = ?12, updated_at = ?13 WHERE id = ?1`,
  )
    .bind(v.id, next.kind, next.label, next.leg, next.capacity, next.depart_at, next.return_at, next.depart_location, next.notes, next.driver_kind, next.driver_name, next.driver_phone, now)
    .run();
  const dropped: string[] = [];
  for (const leg of ["to", "from"] as Leg[]) {
    if (legCovers(next.leg, leg) || !legCovers(v.leg, leg)) continue;
    const rows = (await env.DB.prepare("SELECT user_id FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2").bind(v.id, leg).all<{ user_id: string }>()).results;
    await env.DB.prepare("DELETE FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2").bind(v.id, leg).run();
    dropped.push(...rows.map((r) => r.user_id));
  }
  await logTransport(env, v.tevent_id, null, "vehicle_updated", actor.id, { vehicleId: v.id, patch });
  return dropped;
}

/** Cancel a vehicle: its riders lose their answer for that leg. Returns the affected students. */
export async function cancelVehicle(env: Env, v: VehicleRow, actor: Actor, now = Date.now()): Promise<string[]> {
  const riders = (await env.DB.prepare("SELECT DISTINCT user_id FROM transport_signups WHERE vehicle_id = ?1").bind(v.id).all<{ user_id: string }>()).results.map(
    (r) => r.user_id,
  );
  await env.DB.batch([
    env.DB.prepare("DELETE FROM transport_signups WHERE vehicle_id = ?1").bind(v.id),
    env.DB.prepare("UPDATE transport_vehicles SET status = 'cancelled', updated_at = ?2 WHERE id = ?1").bind(v.id, now),
  ]);
  await logTransport(env, v.tevent_id, null, "vehicle_cancelled", actor.id, { vehicleId: v.id, riders });
  return riders;
}

export async function approveVehicle(env: Env, v: VehicleRow, actor: Actor, now = Date.now()): Promise<void> {
  if (v.status === "cancelled") throw new ApiError(409, "cancelled", "That vehicle was cancelled.");
  await env.DB.prepare("UPDATE transport_vehicles SET status = 'open', approved_by = ?2, approved_at = ?3, updated_at = ?3 WHERE id = ?1").bind(v.id, actor.id, now).run();
  await logTransport(env, v.tevent_id, v.offered_by, "vehicle_approved", actor.id, { vehicleId: v.id });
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
): Promise<{ vehicleId: number; pending: boolean }> {
  assertOpenEvent(ev);
  assertStudentMayChange(cfg, ev, actor, now);
  const mode: TransportMode = input.driverKind === "parent" ? "carpool" : "student_driver";
  if (!actor.staff && !modesOf(cfg, ev).includes(mode)) throw new ApiError(400, "mode_not_allowed", "That option isn't available for this event.");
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
  );
  // The offering student rides in (or drives) their own car on the legs it covers.
  for (const leg of legsOf(input.leg)) {
    await env.DB.prepare(
      `INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, note, approved_by, approved_at, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'auto', ?6, ?6, ?6)
       ON CONFLICT (tevent_id, user_id, leg) DO UPDATE SET mode = excluded.mode, vehicle_id = excluded.vehicle_id, note = NULL,
         approved_by = excluded.approved_by, approved_at = excluded.approved_at, updated_at = excluded.updated_at`,
    )
      .bind(ev.id, userId, leg, mode, vehicleId, now)
      .run();
  }
  await logTransport(env, ev.id, userId, "vehicle_offered", actor.id, { vehicleId, driverKind: input.driverKind, capacity: input.capacity, leg: input.leg, pending });
  return { vehicleId, pending };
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
