/**
 * Windup Transport dashboard API, mounted by the hub at /api/transport. Endpoints and DTOs: ./types.ts.
 * Staff routes: Google session (requireViewer); writes need canManageTransport, except signing
 * yourself up as a chaperone / stepping down. Student routes (/my...): Slack session, own data only.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv, Env } from "../../env";
import { canManageTransport, roleForEmail, TransportMode, type AppConfig } from "../../config/schema";
import { getConfig } from "../../config/load";
import { audit, requireStudent, requireViewer } from "../../auth/session";
import { ApiError, jsonBody, jsonErrorHandler, notFound, sameOriginOnly } from "../../api/http";
import { csvResponse, type Cell } from "../../api/csv";
import { isoDate, formatShort } from "../../lib/time";
import { esc } from "../../slack/blocks";
import type { Leg, MentorProfile, MyTransport, RulePreviewItem, TransportBoard } from "./types";
import { MODE_LABELS } from "./types";
import { getTEvent, getVehicle, isClosed, legCovers, LEGS, logTransport, type TEventRow, type VehicleRow } from "./db";
import { buildBoard, loadEventData, myEvent, person, summaryOf } from "./board";
import {
  addChaperone,
  addVehicle,
  approveSignup,
  approveVehicle,
  cancelVehicle,
  offerCar,
  removeChaperone,
  setSignup,
  updateVehicle,
  upsertProfile,
  type Actor,
} from "./ops";
import { createParentLink, parentUrl, revokeParentLinks } from "./parent";
import { listTransportCandidates, matchRule } from "./sync";
import { dm, dmManagers, dmMany, eventLine, legName, vehicleLine } from "./notify";

export const transportApi = new Hono<AppEnv>();
transportApi.onError(jsonErrorHandler);
transportApi.use("*", sameOriginOnly);
transportApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

// Staff routes need a Google session on the access list; /my* needs a Slack session.
for (const p of ["/events", "/events/*", "/vehicles/*", "/profile", "/preview"]) transportApi.use(p, requireViewer);
for (const p of ["/my", "/my/*"]) transportApi.use(p, requireStudent);

/** Run slow work (Slack DMs) after the response when possible. */
async function later(c: Context<AppEnv>, work: Promise<unknown>): Promise<void> {
  const p = work.catch((e) => console.error("transport background work failed", e));
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    await p; // no execution context (tests)
  }
}

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

const Phone = z.string().trim().max(40);
const OptText = (max: number) => z.string().max(max).nullable().optional();
const Ms = z.number().int().nonnegative();
const LegZ = z.enum(["to", "from"]);
const VehicleLegZ = z.enum(["to", "from", "both"]);
const SlackId = z.string().regex(/^[UW][A-Z0-9]+$/, "Slack user id");

const SettingsPatch = z.object({
  enabled: z.boolean().optional(),
  modes: z.array(TransportMode).min(1).nullable().optional(),
  deadlineAt: Ms.nullable().optional(),
  locked: z.boolean().optional(),
});

const VehicleInputZ = z.object({
  kind: z.enum(["bus", "car"]),
  label: z.string().trim().min(1).max(100),
  leg: VehicleLegZ,
  capacity: z.number().int().min(0).max(200),
  departAt: Ms.nullable().optional(),
  returnAt: Ms.nullable().optional(),
  departLocation: OptText(200),
  notes: OptText(500),
  driverKind: z.enum(["parent", "student"]).nullable().optional(),
  driverName: OptText(100),
  driverPhone: Phone.nullable().optional(),
});

const ChaperoneInputZ = z.object({ email: z.string().email().optional(), name: OptText(100), phone: Phone.nullable().optional() });
const AssignInputZ = z.object({ userId: SlackId, leg: LegZ, mode: TransportMode, vehicleId: z.number().int().nullable().optional(), note: OptText(500) });
const ApproveSignupZ = z.object({ userId: SlackId, leg: LegZ });
const ProfileZ = z.object({ phone: Phone });
const MySignupZ = z.object({ mode: TransportMode, vehicleId: z.number().int().nullable().optional(), note: OptText(500) });
const OfferZ = z.object({
  leg: VehicleLegZ,
  driverKind: z.enum(["parent", "student"]),
  driverName: OptText(100),
  driverPhone: Phone.min(3),
  capacity: z.number().int().min(1).max(12),
  departAt: Ms.nullable().optional(),
  returnAt: Ms.nullable().optional(),
  departLocation: OptText(200),
  notes: OptText(500),
});

// ---------------------------------------------------------------------------
// Staff helpers
// ---------------------------------------------------------------------------

interface Staff {
  cfg: AppConfig;
  email: string;
  name: string | null;
  canEdit: boolean;
  actor: Actor;
}

async function staff(c: Context<AppEnv>): Promise<Staff> {
  const cfg = await getConfig(c.env);
  const u = c.get("user")!;
  return { cfg, email: u.email, name: u.name, canEdit: canManageTransport(cfg, u.email), actor: { id: u.email, staff: true } };
}

function mustEdit(s: Staff): void {
  if (!s.canEdit) throw new ApiError(403, "forbidden", "Only admins and transport coordinators can change transport.");
}

async function eventOr404(env: Env, id: string): Promise<TEventRow> {
  const ev = await getTEvent(env, id);
  if (!ev) throw notFound("Transport event not found.");
  return ev;
}

async function vehicleOr404(env: Env, vid: string): Promise<{ v: VehicleRow; ev: TEventRow }> {
  const n = Number(vid);
  const v = Number.isInteger(n) ? await getVehicle(env, n) : null;
  if (!v) throw notFound("Vehicle not found.");
  return { v, ev: await eventOr404(env, v.tevent_id) };
}

async function boardFor(c: Context<AppEnv>, s: Staff, teventId: string): Promise<TransportBoard> {
  return buildBoard(c.env, s.cfg, await eventOr404(c.env, teventId), { email: s.email, canEdit: s.canEdit });
}

// ---------------------------------------------------------------------------
// Staff: events
// ---------------------------------------------------------------------------

transportApi.get("/events", async (c) => {
  const s = await staff(c);
  const now = Date.now();
  const rows = (await c.env.DB.prepare("SELECT * FROM transport_events WHERE end_at >= ?1 ORDER BY start_at, title").bind(now - 7 * 86_400_000).all<TEventRow>())
    .results;
  const events = [];
  for (const ev of rows) events.push(summaryOf(s.cfg, await loadEventData(c.env, s.cfg, ev), now));
  return c.json({ events });
});

transportApi.get("/events/:id", async (c) => {
  const s = await staff(c);
  return c.json(await boardFor(c, s, c.req.param("id")));
});

transportApi.patch("/events/:id", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const body = await jsonBody(c, SettingsPatch);
  const next = {
    enabled: body.enabled === undefined ? ev.enabled : body.enabled ? 1 : 0,
    modes: body.modes === undefined ? ev.modes : body.modes === null ? null : JSON.stringify([...new Set(body.modes)]),
    deadline_at: body.deadlineAt === undefined ? ev.deadline_at : body.deadlineAt,
    locked: body.locked === undefined ? ev.locked : body.locked ? 1 : 0,
  };
  await c.env.DB.prepare("UPDATE transport_events SET enabled = ?2, modes = ?3, deadline_at = ?4, locked = ?5, updated_at = ?6 WHERE id = ?1")
    .bind(ev.id, next.enabled, next.modes, next.deadline_at, next.locked, Date.now())
    .run();
  await audit(c.env, s.email, "transport_event_settings", { teventId: ev.id, ...body });
  await logTransport(c.env, ev.id, null, "event_settings", s.email, body);
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/events/:id/vehicles", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const body = await jsonBody(c, VehicleInputZ);
  const id = await addVehicle(c.env, ev, body, s.actor);
  await audit(c.env, s.email, "transport_vehicle_add", { teventId: ev.id, vehicleId: id, label: body.label });
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/events/:id/assign", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const body = await jsonBody(c, AssignInputZ);
  const r = await setSignup(c.env, s.cfg, ev, body.userId, body.leg, { mode: body.mode, vehicleId: body.vehicleId ?? null, note: body.note ?? null }, s.actor);
  await audit(c.env, s.email, "transport_assign", { teventId: ev.id, ...body });
  const ride = r.vehicle ? vehicleLine(s.cfg, r.vehicle, body.leg) : MODE_LABELS[body.mode];
  await later(c, dm(c.env, body.userId, `🚌 A mentor set your ride for ${legName(body.leg)} to ${eventLine(s.cfg, ev)}: ${ride}.`));
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/events/:id/approve-signup", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const body = await jsonBody(c, ApproveSignupZ);
  const row = await approveSignup(c.env, ev, body.userId, body.leg, s.actor);
  await audit(c.env, s.email, "transport_signup_approve", { teventId: ev.id, ...body });
  await later(c, dm(c.env, body.userId, `✅ A mentor approved *${MODE_LABELS[row.mode]}* for ${legName(body.leg)} to ${eventLine(s.cfg, ev)}.`));
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/events/:id/parent-link", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const token = await createParentLink(c.env, ev.id, s.email);
  await audit(c.env, s.email, "transport_parent_link_create", { teventId: ev.id });
  return c.json({ url: parentUrl(c.env, token), board: await boardFor(c, s, ev.id) });
});

transportApi.delete("/events/:id/parent-link", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  await revokeParentLinks(c.env, ev.id);
  await audit(c.env, s.email, "transport_parent_link_revoke", { teventId: ev.id });
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.get("/events/:id/manifest.csv", async (c) => {
  const s = await staff(c);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const d = await loadEventData(c.env, s.cfg, ev);
  const rows: Cell[][] = [];
  const tz = s.cfg.timezone;
  for (const v of d.vehicles.filter((x) => x.status !== "cancelled")) {
    const ch = d.chaperones.filter((x) => x.vehicle_id === v.id);
    const who =
      v.kind === "bus"
        ? ch.map((x) => x.name ?? d.profiles.get(x.person.toLowerCase())?.name ?? x.person).join("; ")
        : (v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : ""));
    const phone = v.kind === "bus" ? ch.map((x) => x.phone ?? d.profiles.get(x.person.toLowerCase())?.phone ?? "").filter(Boolean).join("; ") : (v.driver_phone ?? "");
    for (const leg of LEGS) {
      if (!legCovers(v.leg, leg)) continue;
      const at = leg === "to" ? v.depart_at : v.return_at;
      for (const sgn of d.signups.filter((x) => x.vehicle_id === v.id && x.leg === leg && x.user_id !== v.driver_user_id)) {
        const p = person(d, sgn.user_id);
        rows.push([`${v.label}${v.status === "pending_approval" ? " (pending approval)" : ""}`, leg, at ? formatShort(tz, at) : "", p.name, p.slip, who, phone]);
      }
    }
  }
  for (const sgn of d.signups.filter((x) => x.vehicle_id === null)) {
    const p = person(d, sgn.user_id);
    rows.push([MODE_LABELS[sgn.mode], sgn.leg, "", p.name, p.slip, sgn.note ?? "", ""]);
  }
  await audit(c.env, s.email, "transport_manifest_export", { teventId: ev.id });
  return csvResponse(`transport-${isoDate(tz, ev.start_at)}-${ev.title}.csv`, ["vehicle", "leg", "departs", "rider", "slip", "driver/chaperone", "phone"], rows);
});

// ---------------------------------------------------------------------------
// Staff: vehicles and chaperones
// ---------------------------------------------------------------------------

transportApi.patch("/vehicles/:vid", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const body = await jsonBody(c, VehicleInputZ.partial());
  const dropped = await updateVehicle(c.env, v, body, s.actor);
  await audit(c.env, s.email, "transport_vehicle_update", { vehicleId: v.id, ...body });
  const after = (await getVehicle(c.env, v.id))!;
  const timesChanged =
    after.depart_at !== v.depart_at || after.return_at !== v.return_at || after.depart_location !== v.depart_location || after.driver_name !== v.driver_name || after.driver_phone !== v.driver_phone;
  await later(
    c,
    (async () => {
      if (dropped.length) await dmMany(c.env, dropped, `⚠️ *${esc(after.label)}* no longer covers your leg for ${eventLine(s.cfg, ev)}. Please pick another ride.`);
      if (timesChanged) {
        const riders = (await c.env.DB.prepare("SELECT DISTINCT user_id FROM transport_signups WHERE vehicle_id = ?1").bind(v.id).all<{ user_id: string }>()).results.map(
          (r) => r.user_id,
        );
        const lines = LEGS.filter((l) => legCovers(after.leg, l)).map((l) => `• ${legName(l)}: ${vehicleLine(s.cfg, after, l)}`);
        await dmMany(c.env, riders, `🔄 Your ride for ${eventLine(s.cfg, ev)} changed:\n${lines.join("\n")}`);
      }
    })(),
  );
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.delete("/vehicles/:vid", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const riders = await cancelVehicle(c.env, v, s.actor);
  await audit(c.env, s.email, "transport_vehicle_cancel", { vehicleId: v.id, riders });
  await later(c, dmMany(c.env, riders, `❌ *${esc(v.label)}* for ${eventLine(s.cfg, ev)} was cancelled by a mentor. Please pick another ride.`));
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/vehicles/:vid/approve", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  await approveVehicle(c.env, v, s.actor);
  await audit(c.env, s.email, "transport_vehicle_approve", { vehicleId: v.id });
  if (v.offered_by) await later(c, dm(c.env, v.offered_by, `✅ A mentor approved *${esc(v.label)}* for ${eventLine(s.cfg, ev)}. Other students can now join it.`));
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/vehicles/:vid/chaperones", async (c) => {
  const s = await staff(c);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const body = await jsonBody(c, ChaperoneInputZ);
  const self = !body.email || body.email.toLowerCase() === s.email.toLowerCase();
  if (!self) mustEdit(s);
  const email = self ? s.email : body.email!;
  const profile = await c.env.DB.prepare("SELECT name, phone FROM mentor_profiles WHERE email = ?1")
    .bind(email.toLowerCase())
    .first<{ name: string | null; phone: string | null }>();
  const name = body.name ?? profile?.name ?? (self ? s.name : null);
  const phone = body.phone ?? profile?.phone ?? null;
  await addChaperone(c.env, s.cfg, v, { email, name, phone }, s.actor);
  if (self && body.phone) await upsertProfile(c.env, email, name, body.phone);
  await audit(c.env, s.email, "transport_chaperone_add", { vehicleId: v.id, email });
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.delete("/vehicles/:vid/chaperones/:email", async (c) => {
  const s = await staff(c);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const email = decodeURIComponent(c.req.param("email"));
  if (email.toLowerCase() !== s.email.toLowerCase()) mustEdit(s);
  await removeChaperone(c.env, v, email, s.actor);
  await audit(c.env, s.email, "transport_chaperone_remove", { vehicleId: v.id, email });
  return c.json(await boardFor(c, s, ev.id));
});

// ---------------------------------------------------------------------------
// Staff: profile and rule preview
// ---------------------------------------------------------------------------

async function profileOf(env: Env, email: string, fallbackName: string | null): Promise<MentorProfile> {
  const p = await env.DB.prepare("SELECT name, phone FROM mentor_profiles WHERE email = ?1").bind(email.toLowerCase()).first<{ name: string | null; phone: string | null }>();
  return { email, name: p?.name ?? fallbackName, phone: p?.phone ?? null };
}

transportApi.get("/profile", async (c) => {
  const s = await staff(c);
  return c.json(await profileOf(c.env, s.email, s.name));
});

transportApi.put("/profile", async (c) => {
  const s = await staff(c);
  const body = await jsonBody(c, ProfileZ);
  await upsertProfile(c.env, s.email, s.name, body.phone);
  return c.json(await profileOf(c.env, s.email, s.name));
});

transportApi.get("/preview", async (c) => {
  const s = await staff(c);
  if (roleForEmail(s.cfg, s.email) !== "admin") throw new ApiError(403, "forbidden", "Admins only.");
  let events;
  try {
    events = await listTransportCandidates(c.env, s.cfg, Date.now());
  } catch (e) {
    throw new ApiError(502, "calendar_error", `Couldn't read the calendar: ${(e as Error).message}`);
  }
  const tracked = new Set(
    (await c.env.DB.prepare("SELECT calendar_id || '|' || gcal_event_id AS k FROM transport_events").all<{ k: string }>()).results.map((r) => r.k),
  );
  const items: RulePreviewItem[] = events
    .filter((e) => e.start >= Date.now() - 86_400_000)
    .sort((a, b) => a.start - b.start)
    .map((e) => ({ title: e.title, startAt: e.start, allDay: e.allDay, ruleId: matchRule(s.cfg, e)?.id ?? null, tracked: tracked.has(`${e.calendarId}|${e.id}`) }));
  return c.json({ items });
});

// ---------------------------------------------------------------------------
// Students (own data only)
// ---------------------------------------------------------------------------

export async function myTransport(env: Env, cfg: AppConfig, userId: string, now = Date.now()): Promise<MyTransport> {
  const rows = (
    await env.DB.prepare(
      `SELECT * FROM transport_events WHERE enabled = 1 AND end_at >= ?1
         AND (status = 'scheduled' OR id IN (SELECT tevent_id FROM transport_signups WHERE user_id = ?2))
       ORDER BY start_at, title`,
    )
      .bind(now, userId)
      .all<TEventRow>()
  ).results;
  const events = [];
  for (const ev of rows) events.push(myEvent(cfg, await loadEventData(env, cfg, ev), userId, now));
  return { events };
}

const me = (c: Context<AppEnv>) => c.get("slackUser")!.userId;

async function studentEvent(env: Env, id: string): Promise<TEventRow> {
  const ev = await getTEvent(env, id);
  if (!ev || !ev.enabled) throw notFound("Transport event not found.");
  return ev;
}

transportApi.get("/my", async (c) => {
  const cfg = await getConfig(c.env);
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.put("/my/:eventId/:leg", async (c) => {
  const cfg = await getConfig(c.env);
  const leg = LegZ.safeParse(c.req.param("leg"));
  if (!leg.success) throw new ApiError(400, "bad_request", 'leg must be "to" or "from".');
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const body = await jsonBody(c, MySignupZ);
  await setSignup(c.env, cfg, ev, me(c), leg.data as Leg, body, { id: me(c), staff: false });
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.post("/my/:eventId/offer", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const body = await jsonBody(c, OfferZ);
  const r = await offerCar(c.env, cfg, ev, me(c), body, { id: me(c), staff: false });
  if (r.pending) {
    const v = (await getVehicle(c.env, r.vehicleId))!;
    await later(c, dmManagers(c.env, cfg, `🚗 *${esc(v.label)}* (${v.capacity} seats) was offered for ${eventLine(cfg, ev)} and needs approval on the Transport board.`));
  }
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.delete("/my/:eventId/offer/:vid", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const n = Number(c.req.param("vid"));
  const v = Number.isInteger(n) ? await getVehicle(c.env, n) : null;
  if (!v || v.tevent_id !== ev.id || v.offered_by !== me(c)) throw notFound("Car not found.");
  if (isClosed(cfg, ev)) throw new ApiError(409, "closed", "Transport sign-ups for this event are closed. Ask a mentor to cancel your car.");
  const riders = await cancelVehicle(c.env, v, { id: me(c), staff: false });
  await later(c, dmMany(c.env, riders.filter((u) => u !== me(c)), `❌ *${esc(v.label)}* for ${eventLine(cfg, ev)} was cancelled. Please pick another ride.`));
  return c.json(await myTransport(c.env, cfg, me(c)));
});
