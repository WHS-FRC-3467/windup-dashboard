/**
 * Windup Transport dashboard API, mounted by the hub at /api/transport. Endpoints and DTOs: ./types.ts.
 * Staff routes: Google session (requireMentor); writes need canManageTransport, except signing
 * yourself up as a chaperone / stepping down and roll call (any staff). Student routes (/my...):
 * Slack session, own data only.
 */
import { Hono, type Context } from "hono";
import { DateTime } from "luxon";
import { z } from "zod";
import type { AppEnv, Env } from "../../env";
import { canManageTransport, parseConfigYaml, TransportMode, type AppConfig } from "../../config/schema";
import { getConfig } from "../../config/load";
import { audit, requireStudent, requireMentor } from "../../auth/session";
import { ApiError, jsonBody, jsonErrorHandler, notFound, sameOriginOnly } from "../../api/http";
import { csvResponse, type Cell } from "../../api/csv";
import { isoDate, formatShort } from "../../lib/time";
import { esc } from "../../slack/blocks";
import type { BoardingLeg, Leg, MentorProfile, MyTransport, PreviewResult, RollCall, RulePreviewItem, TransportBoard, TransportLogEntry } from "./types";
import { MODE_LABELS } from "./types";
import { getTEvent, getVehicle, isClosed, legCovers, LEGS, logTransport, type TEventRow, type VehicleRow } from "./db";
import { buildBoard, loadEventData, loadEventsData, myEvent, person, pickupLocationsOf, rollCallRiders, summaryOf, vehicleDto } from "./board";
import { loadUsers } from "../../api/data";
import { MANIFEST_CSV_HEADER, manifestCsvRows, manifestHtml, manifestOf } from "./manifest";
import {
  addChaperone,
  addVehicle,
  approveSignup,
  approveVehicle,
  cancelVehicle,
  clearSignup,
  editOffer,
  notifyPromoted,
  offerCar,
  removeChaperone,
  setBoarding,
  setMiles,
  setShuttleRider,
  setSignup,
  updateVehicle,
  upsertProfile,
  type Actor,
} from "./ops";
import { createParentLink, parentUrl, revokeParentLinks } from "./parent";
import { createTemplateBuses, insertTEvent, listTransportCandidates, matchRule, riderIds, syncShuttles } from "./sync";
import { dm, dmManagers, dmMany, eventLine, legName, vehicleLine } from "./notify";
import { ensureAttending } from "./attend";

export const transportApi = new Hono<AppEnv>();
transportApi.onError(jsonErrorHandler);
transportApi.use("*", sameOriginOnly);
transportApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

// Staff routes need a Google session on the access list; /my* needs a Slack session.
for (const p of ["/events", "/events/*", "/vehicles/*", "/profile", "/preview", "/mileage.csv"]) transportApi.use(p, requireMentor);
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
const BoardingLegZ = z.enum(["to", "from", "day"]);
const VehicleLegZ = z.enum(["to", "from", "both"]);
const SlackId = z.string().regex(/^[UW][A-Z0-9]+$/, "Slack user id");
const Miles = z.number().min(0).max(10_000).nullable();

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
  // At least 1: nothing reads a 0-seat bus or car as anything but full (the form and bus templates also start at 1).
  capacity: z.number().int().min(1).max(200),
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
const MySignupZ = z.object({ mode: TransportMode, vehicleId: z.number().int().nullable().optional(), note: OptText(500), waitlist: z.boolean().optional() });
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
const OfferPatchZ = OfferZ.omit({ driverKind: true }).partial().extend({ miles: Miles.optional() });
const TrackZ = z.object({ calendarId: z.string().min(1).max(300), gcalEventId: z.string().min(1).max(300), buses: z.array(z.string().max(100)).max(20).optional() });
const PreviewZ = z.object({ yaml: z.string().max(500_000) });
const BoardingZ = z.object({ userId: SlackId, leg: BoardingLegZ, onBoard: z.boolean() });
const MilesZ = z.object({ miles: Miles });
const ShuttleRiderZ = z.object({ userId: SlackId, on: z.boolean() });
const ShuttleOnZ = z.object({ on: z.boolean() });
const PrefsZ = z.object({ pickupLocationId: z.string().max(100).nullable() });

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
  return { cfg, email: u.email, name: u.name, canEdit: canManageTransport(cfg, u.email, u.role), actor: { id: u.email, staff: true } };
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

const SLACK_ID_RE = /^[UW][A-Z0-9]+$/;

/**
 * Log entries of one event, newest first (at most 100, older than `before` when given). Actors are shown by
 * name, never by email: staff from their mentor profile, Slack account or last sign-in, students from Slack.
 * A fixed number of statements.
 */
export async function transportLog(env: Env, teventId: string, before: number | null): Promise<TransportLogEntry[]> {
  const rows = (
    await env.DB.prepare(
      `SELECT id, user_id, action, detail, actor, at FROM transport_log WHERE tevent_id = ?1 AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT 100`,
    )
      .bind(teventId, before)
      .all<{ id: number; user_id: string | null; action: string; detail: string | null; actor: string; at: number }>()
  ).results;
  if (!rows.length) return [];
  const slackIds = new Set<string>();
  const emails = new Set<string>();
  const details = rows.map((r): unknown => {
    if (r.detail === null) return null;
    try {
      return JSON.parse(r.detail);
    } catch {
      return r.detail;
    }
  });
  /** A chaperone entry's detail names the mentor by email: it is sent as their name instead. */
  const detailEmail = (d: unknown): string | null => {
    const e = d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>).email : null;
    return typeof e === "string" && e.includes("@") ? e.toLowerCase() : null;
  };
  rows.forEach((r, i) => {
    if (r.user_id) slackIds.add(r.user_id);
    if (SLACK_ID_RE.test(r.actor)) slackIds.add(r.actor);
    else if (r.actor.includes("@")) emails.add(r.actor.toLowerCase());
    const e = detailEmail(details[i]);
    if (e) emails.add(e);
  });
  const [user, staffNames] = await Promise.all([
    loadUsers(env, slackIds),
    emails.size
      ? env.DB.prepare(
          `SELECT e.value AS email, COALESCE(
             (SELECT NULLIF(TRIM(p.name), '') FROM mentor_profiles p WHERE lower(p.email) = e.value),
             (SELECT COALESCE(NULLIF(u.real_name, ''), NULLIF(u.display_name, ''), NULLIF(u.name, '')) FROM slack_users u WHERE lower(u.email) = e.value AND u.deleted = 0 ORDER BY u.rowid LIMIT 1),
             (SELECT NULLIF(TRIM(s.name), '') FROM sessions s WHERE s.kind = 'google' AND lower(s.subject) = e.value ORDER BY s.created_at DESC LIMIT 1)
           ) AS name FROM json_each(?1) e`,
        )
          .bind(JSON.stringify([...emails]))
          .all<{ email: string; name: string | null }>()
          .then((r) => new Map(r.results.map((x) => [x.email, x.name])))
      : Promise.resolve(new Map<string, string | null>()),
  ]);
  const staffName = (email: string): string => {
    const n = staffNames.get(email.toLowerCase());
    return n && !n.includes("@") ? n : "A mentor";
  };
  const actorName = (a: string): string => {
    if (a === "system") return "Automatic";
    if (SLACK_ID_RE.test(a)) return user(a).name;
    return a.includes("@") ? staffName(a) : a;
  };
  return rows.map((r, i) => {
    let detail = details[i];
    const e = detailEmail(detail);
    if (e) {
      const { email: _email, ...rest } = detail as Record<string, unknown>;
      detail = { ...rest, name: staffName(e) };
    }
    return { id: r.id, at: r.at, action: r.action, actor: actorName(r.actor), user: r.user_id ? { id: r.user_id, name: user(r.user_id).name } : null, detail };
  });
}

async function boardFor(c: Context<AppEnv>, s: Staff, teventId: string): Promise<TransportBoard> {
  return buildBoard(c.env, s.cfg, await eventOr404(c.env, teventId), { email: s.email, canEdit: s.canEdit });
}

// ---------------------------------------------------------------------------
// Staff: events
// ---------------------------------------------------------------------------

/** Transport events the staff list shows: everything ending in the last 7 days or later. */
export async function staffEventRows(env: Env, now = Date.now()): Promise<TEventRow[]> {
  return (await env.DB.prepare("SELECT * FROM transport_events WHERE end_at >= ?1 ORDER BY start_at, title").bind(now - 7 * 86_400_000).all<TEventRow>()).results;
}

transportApi.get("/events", async (c) => {
  const s = await staff(c);
  const now = Date.now();
  const rows = await staffEventRows(c.env, now);
  const events = (await loadEventsData(c.env, s.cfg, rows)).map((d) => summaryOf(s.cfg, d, now));
  return c.json({ events });
});

/** Track a calendar event no rule matched (rule_id NULL); optional template buses. */
transportApi.post("/events", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const body = await jsonBody(c, TrackZ);
  if (!s.cfg.calendars.includes(body.calendarId)) throw new ApiError(400, "bad_request", "That calendar isn't in the settings.");
  const buses = [...new Set(body.buses ?? [])];
  for (const b of buses) if (!s.cfg.transport.bus_templates.some((t) => t.id === b)) throw new ApiError(400, "bad_request", `Unknown bus template "${b}".`);
  const existing = await c.env.DB.prepare("SELECT id FROM transport_events WHERE calendar_id = ?1 AND gcal_event_id = ?2")
    .bind(body.calendarId, body.gcalEventId)
    .first<{ id: string }>();
  if (existing) throw new ApiError(409, "already_tracked", "Transport already tracks that event.");
  const now = Date.now();
  let candidates;
  try {
    candidates = await listTransportCandidates(c.env, s.cfg, now);
  } catch (e) {
    throw new ApiError(502, "calendar_error", `Couldn't read the calendar: ${(e as Error).message}`);
  }
  const ce = candidates.find((e) => e.calendarId === body.calendarId && e.id === body.gcalEventId);
  if (!ce) throw notFound("That calendar event wasn't found (it may be cancelled or outside the transport window).");
  const linked = await c.env.DB.prepare("SELECT id, status FROM events WHERE calendar_id = ?1 AND gcal_event_id = ?2")
    .bind(ce.calendarId, ce.id)
    .first<{ id: string; status: string }>();
  const row = await insertTEvent(c.env, ce, null, linked, now);
  await createTemplateBuses(c.env, s.cfg, row, buses, now);
  await syncShuttles(c.env, s.cfg, row, now);
  await logTransport(c.env, row.id, null, "event_tracked", s.email, { manual: true, buses });
  await audit(c.env, s.email, "transport_event_track", { teventId: row.id, calendarId: ce.calendarId, gcalEventId: ce.id, buses });
  return c.json(await boardFor(c, s, row.id));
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
  // Turned off: the event disappears from students' My transport, so tell everyone who had a ride or a car
  // (the people a cancellation tells). A cancelled event already told them. Nothing is sent when it is turned on.
  if (ev.enabled && !next.enabled && ev.status !== "cancelled") {
    const users = await riderIds(c.env, ev.id);
    await later(
      c,
      dmMany(c.env, users, `🚫 Transport is no longer being organized for ${eventLine(s.cfg, ev)}, so your transport sign-up for it no longer counts. Ask a mentor if you still need a ride.`),
    );
  }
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
  // No `waitlist`: assigning onto a full vehicle is a 409, never a silent overbooking.
  const r = await setSignup(c.env, s.cfg, ev, body.userId, body.leg, { mode: body.mode, vehicleId: body.vehicleId ?? null, note: body.note ?? null }, s.actor);
  await audit(c.env, s.email, "transport_assign", { teventId: ev.id, ...body });
  const ride = r.vehicle ? vehicleLine(s.cfg, r.vehicle, body.leg) : MODE_LABELS[body.mode];
  await later(
    c,
    (async () => {
      await notifyPromoted(c.env, s.cfg, ev, r.promoted);
      await dm(c.env, body.userId, `🚌 A mentor set your ride for ${legName(body.leg)} to ${eventLine(s.cfg, ev)}: ${ride}.`);
    })(),
  );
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
  await audit(c.env, s.email, "transport_manifest_export", { teventId: ev.id });
  return csvResponse(`transport-${isoDate(s.cfg.timezone, ev.start_at)}-${ev.title}.csv`, MANIFEST_CSV_HEADER, manifestCsvRows(manifestOf(s.cfg, d)));
});

/** The same manifest as a printable page: white, black text, one section per vehicle (each on its own printed page). */
transportApi.get("/events/:id/manifest.html", async (c) => {
  const s = await staff(c);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const d = await loadEventData(c.env, s.cfg, ev);
  await audit(c.env, s.email, "transport_manifest_export", { teventId: ev.id, format: "html" });
  return new Response(manifestHtml(s.cfg, d, manifestOf(s.cfg, d)), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
});

/** What happened on an event's transport plan (transport_log), newest first, 100 at a time (any staff). */
transportApi.get("/events/:id/log", async (c) => {
  const ev = await eventOr404(c.env, c.req.param("id"));
  const raw = c.req.query("before");
  const before = raw === undefined || raw === "" ? null : Number(raw);
  if (before !== null && (!Number.isInteger(before) || before < 1)) throw new ApiError(400, "bad_request", "before must be a log entry id.");
  const body: { entries: TransportLogEntry[] } = { entries: await transportLog(c.env, ev.id, before) };
  return c.json(body);
});

/** Staff clear a student's answer for one leg. Their seat goes to the next waiter. */
transportApi.delete("/events/:id/signups/:userId/:leg", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const ev = await eventOr404(c.env, c.req.param("id"));
  const userId = SlackId.safeParse(c.req.param("userId"));
  const leg = LegZ.safeParse(c.req.param("leg"));
  if (!userId.success || !leg.success) throw new ApiError(400, "bad_request", 'Give a Slack user id and a leg ("to" or "from").');
  const r = await clearSignup(c.env, s.cfg, ev, userId.data, leg.data, s.actor);
  await audit(c.env, s.email, "transport_signup_clear", { teventId: ev.id, userId: userId.data, leg: leg.data, removed: r.rows.length > 0 });
  await later(
    c,
    (async () => {
      await notifyPromoted(c.env, s.cfg, ev, r.promoted);
      if (r.rows.length) await dm(c.env, userId.data, `A mentor cleared your ride for ${legName(leg.data)} to ${eventLine(s.cfg, ev)}. Pick a new one on the dashboard if you still need one.`);
    })(),
  );
  return c.json({ ok: true as const });
});

// ---------------------------------------------------------------------------
// Staff: vehicles and chaperones
// ---------------------------------------------------------------------------

transportApi.patch("/vehicles/:vid", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  // The edit form sends the vehicle's own kind back, "shuttle" included (updateVehicle refuses a change to or from a shuttle).
  const body = await jsonBody(c, VehicleInputZ.partial().extend({ kind: z.enum(["bus", "car", "shuttle"]).optional() }));
  const { dropped, promoted } = await updateVehicle(c.env, v, body, s.actor);
  // Which fields changed, not their values: the body can hold a driver's name and phone number.
  await audit(c.env, s.email, "transport_vehicle_update", { vehicleId: v.id, fields: Object.keys(body) });
  const after = (await getVehicle(c.env, v.id))!;
  const timesChanged =
    after.depart_at !== v.depart_at || after.return_at !== v.return_at || after.depart_location !== v.depart_location || after.driver_name !== v.driver_name || after.driver_phone !== v.driver_phone;
  const promotedIds = new Set(promoted.map((p) => p.userId));
  await later(
    c,
    (async () => {
      if (dropped.length) await dmMany(c.env, dropped, `⚠️ *${esc(after.label)}* no longer covers your leg for ${eventLine(s.cfg, ev)}. Please pick another ride.`);
      await notifyPromoted(c.env, s.cfg, ev, promoted);
      if (timesChanged) {
        const riders = (
          await c.env.DB.prepare(
            "SELECT DISTINCT user_id FROM transport_signups WHERE vehicle_id = ?1 AND waitlisted_at IS NULL UNION SELECT user_id FROM transport_shuttle_riders WHERE vehicle_id = ?1",
          )
            .bind(v.id)
            .all<{ user_id: string }>()
        ).results
          .map((r) => r.user_id)
          .filter((u) => !promotedIds.has(u));
        const lines =
          after.kind === "shuttle"
            ? [`• ${vehicleLine(s.cfg, after, "to")}`]
            : LEGS.filter((l) => legCovers(after.leg, l)).map((l) => `• ${legName(l)}: ${vehicleLine(s.cfg, after, l)}`);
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
  const promoted = await approveVehicle(c.env, v, s.actor);
  await audit(c.env, s.email, "transport_vehicle_approve", { vehicleId: v.id });
  await later(
    c,
    (async () => {
      if (v.offered_by) await dm(c.env, v.offered_by, `✅ A mentor approved *${esc(v.label)}* for ${eventLine(s.cfg, ev)}. Other students can now join it.`);
      await notifyPromoted(c.env, s.cfg, ev, promoted);
    })(),
  );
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
  const email = c.req.param("email"); // already decoded by Hono
  if (email.toLowerCase() !== s.email.toLowerCase()) mustEdit(s);
  await removeChaperone(c.env, v, email, s.actor);
  await audit(c.env, s.email, "transport_chaperone_remove", { vehicleId: v.id, email });
  return c.json(await boardFor(c, s, ev.id));
});

// ---------------------------------------------------------------------------
// Staff: departure roll call (any staff), mileage, shuttle riders
// ---------------------------------------------------------------------------

export function parseBoardingLeg(v: VehicleRow, raw: string | undefined): BoardingLeg {
  const leg = BoardingLegZ.safeParse(raw);
  if (!leg.success) throw new ApiError(400, "bad_request", 'leg must be "to", "from" or "day".');
  if (v.kind === "shuttle" ? leg.data !== "day" : leg.data === "day" || !legCovers(v.leg, leg.data)) {
    throw new ApiError(400, "wrong_leg", v.kind === "shuttle" ? 'Shuttles use leg "day".' : `${v.label} isn't going that way.`);
  }
  return leg.data;
}

export async function rollCall(env: Env, cfg: AppConfig, ev: TEventRow, v: VehicleRow, leg: BoardingLeg): Promise<RollCall> {
  const d = await loadEventData(env, cfg, ev);
  const marks = new Map(d.boarding.filter((b) => b.vehicle_id === v.id && b.leg === leg).map((b) => [b.user_id, b]));
  const riders = rollCallRiders(d, v, leg)
    .map((u) => {
      const b = marks.get(u);
      return { ...person(d, u), onBoard: !!b, boardedAt: b?.boarded_at ?? null, boardedBy: b?.boarded_by ?? null };
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const onBoard = riders.filter((r) => r.onBoard).length;
  return { event: summaryOf(cfg, d), vehicle: vehicleDto(cfg, d, v), leg, riders, onBoard, missing: riders.length - onBoard };
}

transportApi.get("/vehicles/:vid/rollcall", async (c) => {
  const s = await staff(c);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const leg = parseBoardingLeg(v, c.req.query("leg") ?? (v.kind === "shuttle" ? "day" : undefined));
  return c.json(await rollCall(c.env, s.cfg, ev, v, leg));
});

transportApi.post("/vehicles/:vid/boarding", async (c) => {
  const s = await staff(c);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const body = await jsonBody(c, BoardingZ);
  const leg = parseBoardingLeg(v, body.leg);
  if (v.status === "cancelled") throw new ApiError(409, "cancelled", "That vehicle was cancelled.");
  const d = await loadEventData(c.env, s.cfg, ev);
  if (!rollCallRiders(d, v, leg).includes(body.userId)) throw new ApiError(400, "not_a_rider", "That student isn't riding this vehicle on that leg.");
  await setBoarding(c.env, v, leg, body.userId, body.onBoard, s.email);
  return c.json(await rollCall(c.env, s.cfg, ev, v, leg));
});

transportApi.put("/vehicles/:vid/miles", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const body = await jsonBody(c, MilesZ);
  await setMiles(c.env, v, body.miles, s.actor);
  await audit(c.env, s.email, "transport_miles_set", { vehicleId: v.id, miles: body.miles });
  return c.json(await boardFor(c, s, ev.id));
});

transportApi.post("/vehicles/:vid/shuttle-riders", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { v, ev } = await vehicleOr404(c.env, c.req.param("vid"));
  const body = await jsonBody(c, ShuttleRiderZ);
  const changed = await setShuttleRider(c.env, s.cfg, ev, v, body.userId, body.on, s.actor);
  await audit(c.env, s.email, "transport_shuttle_rider", { vehicleId: v.id, ...body });
  if (changed) {
    const text = body.on
      ? `🚐 A mentor added you to *${esc(v.label)}* for ${eventLine(s.cfg, ev)}: ${vehicleLine(s.cfg, v, "to")}.`
      : `A mentor took you off *${esc(v.label)}* for ${eventLine(s.cfg, ev)}.`;
    await later(c, dm(c.env, body.userId, text));
  }
  return c.json(await boardFor(c, s, ev.id));
});

/** "YYYY-MM-DD" (team timezone; `to` is inclusive) or ms. */
function rangeBound(cfg: AppConfig, raw: string | undefined, end: boolean): number | null {
  if (!raw) return null;
  if (/^\d{10,}$/.test(raw)) return Number(raw);
  const d = DateTime.fromISO(raw, { zone: cfg.timezone });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !d.isValid) throw new ApiError(400, "bad_request", "from / to must be dates (YYYY-MM-DD).");
  return end ? d.endOf("day").toMillis() : d.startOf("day").toMillis();
}

transportApi.get("/mileage.csv", async (c) => {
  const s = await staff(c);
  const from = rangeBound(s.cfg, c.req.query("from"), false) ?? 0;
  const to = rangeBound(s.cfg, c.req.query("to"), true) ?? 8_640_000_000_000_000;
  const rows = (
    await c.env.DB.prepare(
      `SELECT v.*, e.title AS event_title, e.start_at AS event_start FROM transport_vehicles v JOIN transport_events e ON e.id = v.tevent_id
       WHERE v.kind = 'car' AND v.status != 'cancelled' AND v.miles IS NOT NULL AND e.start_at >= ?1 AND e.start_at <= ?2
       ORDER BY e.start_at, v.id`,
    )
      .bind(from, to)
      .all<VehicleRow & { event_title: string; event_start: number }>()
  ).results;
  const names = new Map<string, string>();
  for (const r of rows) {
    if (r.driver_name || !r.driver_user_id || names.has(r.driver_user_id)) continue;
    const u = await c.env.DB.prepare("SELECT real_name, display_name, name FROM slack_users WHERE user_id = ?1")
      .bind(r.driver_user_id)
      .first<{ real_name: string | null; display_name: string | null; name: string | null }>();
    names.set(r.driver_user_id, u?.real_name || u?.display_name || u?.name || r.driver_user_id);
  }
  const tz = s.cfg.timezone;
  const out: Cell[][] = rows.map((r) => [
    isoDate(tz, r.event_start),
    r.event_title,
    r.label,
    r.driver_name ?? (r.driver_user_id ? names.get(r.driver_user_id) : "") ?? "",
    r.driver_kind ?? "",
    r.miles ?? null,
  ]);
  await audit(c.env, s.email, "transport_mileage_export", { from: c.req.query("from") ?? null, to: c.req.query("to") ?? null });
  return csvResponse(`mileage${c.req.query("from") ? `-${c.req.query("from")}` : ""}${c.req.query("to") ? `-to-${c.req.query("to")}` : ""}.csv`, ["date", "event", "car", "driver", "driver kind", "miles"], out);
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

/** Which upcoming calendar events each rule of `cfg` catches. */
async function previewItems(env: Env, cfg: AppConfig): Promise<RulePreviewItem[]> {
  let events;
  try {
    events = await listTransportCandidates(env, cfg, Date.now());
  } catch (e) {
    throw new ApiError(502, "calendar_error", `Couldn't read the calendar: ${(e as Error).message}`);
  }
  const tracked = new Set(
    (await env.DB.prepare("SELECT calendar_id || '|' || gcal_event_id AS k FROM transport_events").all<{ k: string }>()).results.map((r) => r.k),
  );
  return events
    .filter((e) => e.start >= Date.now() - 86_400_000)
    .sort((a, b) => a.start - b.start)
    .map((e) => ({
      title: e.title,
      startAt: e.start,
      allDay: e.allDay,
      ruleId: matchRule(cfg, e)?.id ?? null,
      tracked: tracked.has(`${e.calendarId}|${e.id}`),
      calendarId: e.calendarId,
      gcalEventId: e.id,
      location: e.location,
    }));
}

transportApi.get("/preview", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const body: PreviewResult = { items: await previewItems(c.env, s.cfg) };
  return c.json(body);
});

/** Preview unsaved settings: the YAML is parsed and validated, never stored. */
transportApi.post("/preview", async (c) => {
  const s = await staff(c);
  mustEdit(s);
  const { yaml } = await jsonBody(c, PreviewZ);
  const parsed = parseConfigYaml(yaml);
  if (!parsed.ok) return c.json({ items: [], errors: parsed.errors } satisfies PreviewResult);
  const body: PreviewResult = { items: await previewItems(c.env, parsed.config) };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// Students (own data only)
// ---------------------------------------------------------------------------

async function myPickupOf(env: Env, cfg: AppConfig, userId: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT pickup_location_id FROM transport_prefs WHERE user_id = ?1").bind(userId).first<{ pickup_location_id: string | null }>();
  const id = r?.pickup_location_id ?? null;
  return id && cfg.transport.pickup_locations.some((l) => l.id === id) ? id : null;
}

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
  const myPickup = await myPickupOf(env, cfg, userId);
  const events = (await loadEventsData(env, cfg, rows)).map((d) => myEvent(cfg, d, userId, now, myPickup));
  return { events, pickupLocations: pickupLocationsOf(cfg), myPickup };
}

const me = (c: Context<AppEnv>) => c.get("slackUser")!.userId;

async function studentEvent(env: Env, id: string): Promise<TEventRow> {
  const ev = await getTEvent(env, id);
  if (!ev || !ev.enabled) throw notFound("Transport event not found.");
  return ev;
}

/** After a student picked a ride: mark them attending if unanswered, then the rest after responding. */
async function afterStudentRide(c: Context<AppEnv>, cfg: AppConfig, ev: TEventRow, work: () => Promise<unknown>): Promise<void> {
  const attend = await ensureAttending(c.env, cfg, ev, me(c), "dashboard");
  await later(
    c,
    (async () => {
      if (attend) await attend();
      await work();
    })(),
  );
}

transportApi.get("/my", async (c) => {
  const cfg = await getConfig(c.env);
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.put("/my/prefs", async (c) => {
  const cfg = await getConfig(c.env);
  const { pickupLocationId } = await jsonBody(c, PrefsZ);
  if (pickupLocationId !== null && !cfg.transport.pickup_locations.some((l) => l.id === pickupLocationId)) {
    throw new ApiError(400, "bad_request", "Pick one of the team's pickup spots.");
  }
  if (pickupLocationId === null) await c.env.DB.prepare("DELETE FROM transport_prefs WHERE user_id = ?1").bind(me(c)).run();
  else
    await c.env.DB.prepare(
      `INSERT INTO transport_prefs (user_id, pickup_location_id, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (user_id) DO UPDATE SET pickup_location_id = excluded.pickup_location_id, updated_at = excluded.updated_at`,
    )
      .bind(me(c), pickupLocationId, Date.now())
      .run();
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.put("/my/:eventId/:leg", async (c) => {
  const cfg = await getConfig(c.env);
  const leg = LegZ.safeParse(c.req.param("leg"));
  if (!leg.success) throw new ApiError(400, "bad_request", 'leg must be "to" or "from".');
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const body = await jsonBody(c, MySignupZ);
  const r = await setSignup(c.env, cfg, ev, me(c), leg.data as Leg, body, { id: me(c), staff: false });
  await afterStudentRide(c, cfg, ev, () => notifyPromoted(c.env, cfg, ev, r.promoted));
  return c.json(await myTransport(c.env, cfg, me(c)));
});

/** Clear my answer for one leg (until sign-ups close). A seat I held goes to the next waiter. */
transportApi.delete("/my/:eventId/:leg", async (c) => {
  const cfg = await getConfig(c.env);
  const leg = LegZ.safeParse(c.req.param("leg"));
  if (!leg.success) throw new ApiError(400, "bad_request", 'leg must be "to" or "from".');
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const r = await clearSignup(c.env, cfg, ev, me(c), leg.data, { id: me(c), staff: false });
  await later(c, notifyPromoted(c.env, cfg, ev, r.promoted));
  return c.json({ ok: true as const });
});

transportApi.put("/my/:eventId/shuttles/:vid", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const n = Number(c.req.param("vid"));
  const v = Number.isInteger(n) ? await getVehicle(c.env, n) : null;
  if (!v || v.tevent_id !== ev.id || v.kind !== "shuttle") throw notFound("Shuttle not found.");
  const { on } = await jsonBody(c, ShuttleOnZ);
  await setShuttleRider(c.env, cfg, ev, v, me(c), on, { id: me(c), staff: false });
  if (on) await afterStudentRide(c, cfg, ev, async () => {});
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.post("/my/:eventId/offer", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const body = await jsonBody(c, OfferZ);
  const r = await offerCar(c.env, cfg, ev, me(c), body, { id: me(c), staff: false });
  const v = (await getVehicle(c.env, r.vehicleId))!;
  await afterStudentRide(c, cfg, ev, async () => {
    await notifyPromoted(c.env, cfg, ev, r.promoted);
    if (r.pending) await dmManagers(c.env, cfg, `🚗 *${esc(v.label)}* (${v.capacity} seats) was offered for ${eventLine(cfg, ev)} and needs approval on the Transport board.`);
  });
  return c.json(await myTransport(c.env, cfg, me(c)));
});

async function myCarOr404(env: Env, ev: TEventRow, vid: string, userId: string): Promise<VehicleRow> {
  const n = Number(vid);
  const v = Number.isInteger(n) ? await getVehicle(env, n) : null;
  if (!v || v.tevent_id !== ev.id || v.offered_by !== userId) throw notFound("Car not found.");
  return v;
}

transportApi.patch("/my/:eventId/offer/:vid", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const v = await myCarOr404(c.env, ev, c.req.param("vid"), me(c));
  const body = await jsonBody(c, OfferPatchZ);
  const r = await editOffer(c.env, cfg, ev, v, me(c), body);
  const after = (await getVehicle(c.env, v.id))!;
  await later(
    c,
    (async () => {
      if (r.pendingAgain) await dmManagers(c.env, cfg, `🚗 *${esc(after.label)}* for ${eventLine(cfg, ev)} has a new driver or phone number and needs approval again on the Transport board.`);
      if (r.dropped.length) await dmMany(c.env, r.dropped, `⚠️ *${esc(after.label)}* no longer covers your leg for ${eventLine(cfg, ev)}. Please pick another ride.`);
      await notifyPromoted(c.env, cfg, ev, r.promoted);
      if (r.ridersAffected) {
        const promoted = new Set(r.promoted.map((p) => p.userId));
        const riders = (await c.env.DB.prepare("SELECT DISTINCT user_id FROM transport_signups WHERE vehicle_id = ?1 AND waitlisted_at IS NULL").bind(v.id).all<{ user_id: string }>()).results
          .map((x) => x.user_id)
          .filter((u) => u !== me(c) && !promoted.has(u));
        const lines = LEGS.filter((l) => legCovers(after.leg, l)).map((l) => `• ${legName(l)}: ${vehicleLine(cfg, after, l)}`);
        await dmMany(c.env, riders, `🔄 Your ride for ${eventLine(cfg, ev)} changed:\n${lines.join("\n")}`);
      }
    })(),
  );
  return c.json(await myTransport(c.env, cfg, me(c)));
});

transportApi.delete("/my/:eventId/offer/:vid", async (c) => {
  const cfg = await getConfig(c.env);
  const ev = await studentEvent(c.env, c.req.param("eventId"));
  const v = await myCarOr404(c.env, ev, c.req.param("vid"), me(c));
  if (isClosed(cfg, ev)) throw new ApiError(409, "closed", "Transport sign-ups for this event are closed. Ask a mentor to cancel your car.");
  const riders = await cancelVehicle(c.env, v, { id: me(c), staff: false });
  await later(c, dmMany(c.env, riders.filter((u) => u !== me(c)), `❌ *${esc(v.label)}* for ${eventLine(cfg, ev)} was cancelled. Please pick another ride.`));
  return c.json(await myTransport(c.env, cfg, me(c)));
});
