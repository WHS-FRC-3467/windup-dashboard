/**
 * Windup Transport tools for the Claude connector (/mcp). See docs/MCP_PLAN.md and the contract in
 * src/mcp/types.ts. All of them only read: none creates, changes, assigns or messages anything
 * (no dm(), no RSVP writes). They build on the same functions as the staff dashboard API
 * (buildBoard, summaryOf, myTransport, rollCall), then keep only what Claude needs:
 * people are names and Slack ids; no emails, phones, parent links, avatars or private addresses.
 */
import { DateTime } from "luxon";
import { z } from "zod";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { notFound } from "../../api/http";
import { displayName, type SlackUserRow } from "../../db/types";
import { defineTool, type McpTool, type McpToolContext } from "../../mcp/types";
import type { BoardingLeg, Leg, PersonRef, TransportBoard, TransportEventSummary, VehicleDto } from "./types";
import { MODE_LABELS } from "./types";
import { getTEvent, getVehicle, pickupByName, type TEventRow } from "./db";
import { buildBoard, buildBoards, loadEventsData, summaryOf } from "./board";
import { myTransport, parseBoardingLeg, rollCall, staffEventRows } from "./api";

/** Rows per list, so answers stay small. */
export const MAX_ROWS = 100;

// ---------------------------------------------------------------------------
// Shaping helpers (privacy: names and Slack ids only)
// ---------------------------------------------------------------------------

const iso = (cfg: AppConfig, ms: number | null | undefined): string | null =>
  ms === null || ms === undefined ? null : DateTime.fromMillis(ms, { zone: cfg.timezone }).toISO();

/** Free text typed by students or mentors, with anything that looks like an email or phone number removed. */
export function scrub(text: string | null | undefined): string | null {
  if (!text) return null;
  return text
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[^\s@<>()]+/g, "[email removed]")
    .replace(/\+?\(?\d[\d\s().-]{5,}\d/g, (m) => {
      const digits = m.replace(/\D/g, "").length;
      if (/^\d{4}-\d{2}-\d{2}$/.test(m.trim())) return m; // a date
      return digits >= 7 ? "[phone removed]" : m;
    });
}

interface PersonOut {
  name: string;
  slackUserId: string;
  /** Permission slip from Windup Attendance. */
  slip: string;
}

const personOut = (p: PersonRef): PersonOut => ({ name: p.name, slackUserId: p.userId, slip: p.slip });

/** A capped list with its full length, so Claude knows when it was cut. */
function capped<T>(rows: T[], max = MAX_ROWS): { total: number; truncated: boolean; items: T[] } {
  return { total: rows.length, truncated: rows.length > max, items: rows.slice(0, max) };
}

/**
 * Where a vehicle leaves from. Buses and shuttles leave from the team's pickup spots; a student's
 * car may leave from a home address, so it is shown only when it is one of the configured pickup spots.
 */
function departFrom(cfg: AppConfig, v: Pick<VehicleDto, "kind" | "departLocation">): string | null {
  if (!v.departLocation) return null;
  if (v.kind !== "car") return v.departLocation;
  return pickupByName(cfg, v.departLocation)?.name ?? null;
}

function chaperoneNames(v: VehicleDto): string[] {
  return v.chaperones.map((c) => c.name ?? "Mentor (no name on file)");
}

function vehicleOut(cfg: AppConfig, v: VehicleDto) {
  const people = (list: PersonRef[] | undefined) => (list ?? []).slice(0, MAX_ROWS).map(personOut);
  const boarded: Partial<Record<BoardingLeg, number>> = {};
  for (const [leg, ids] of Object.entries(v.boarded ?? {})) boarded[leg as BoardingLeg] = ids?.length ?? 0;
  return {
    vehicleId: v.id,
    kind: v.kind,
    label: v.label,
    /** to = to the event, from = home, both = round trip. */
    direction: v.leg,
    status: v.status,
    capacity: v.capacity,
    seatsLeft: v.kind === "shuttle" ? { day: v.seatsLeft.to } : v.seatsLeft,
    serviceDate: v.serviceDate ?? null,
    departAt: iso(cfg, v.departAt),
    returnAt: iso(cfg, v.returnAt),
    departFrom: departFrom(cfg, v),
    driver: v.kind === "car" ? { name: v.driverName, kind: v.driverKind, slackUserId: v.driverUserId } : null,
    offeredBy: v.offeredBy ? { name: v.offeredBy.name, slackUserId: v.offeredBy.userId } : null,
    chaperones: v.kind === "bus" ? { names: chaperoneNames(v), min: v.chaperoneMin, max: v.chaperoneMax } : undefined,
    riders: v.kind === "shuttle" ? undefined : { to: people(v.riders.to), from: people(v.riders.from) },
    shuttleRiders: v.kind === "shuttle" ? people(v.shuttleRiders) : undefined,
    waitlist: v.waitlist ? { to: people(v.waitlist.to), from: people(v.waitlist.from) } : undefined,
    boardedCount: boarded,
    notes: scrub(v.notes),
  };
}

function eventOut(cfg: AppConfig, e: TransportEventSummary) {
  return {
    eventId: e.id,
    title: e.title,
    location: e.location,
    startAt: iso(cfg, e.startAt),
    endAt: iso(cfg, e.endAt),
    allDay: e.allDay,
    status: e.status,
    transportEnabled: e.enabled,
    attendanceEventId: e.attendanceEventId,
    modes: e.modes.map((m) => MODE_LABELS[m] ?? m),
    signupDeadline: iso(cfg, e.deadlineAt),
    signupsClosed: e.closed,
    lockedByAdmin: !!e.locked,
    counts: e.counts,
  };
}

/** A transport event by its transport id, or by its linked Windup Attendance event id. */
async function findTEvent(env: Env, id: string): Promise<TEventRow> {
  const ev =
    (await getTEvent(env, id)) ??
    (await env.DB.prepare("SELECT * FROM transport_events WHERE event_id = ?1 ORDER BY start_at LIMIT 1").bind(id).first<TEventRow>());
  if (!ev) throw notFound(`No transport event with id "${id}". Use transport_list_events to find event ids.`);
  return ev;
}

const board = (ctx: McpToolContext, ev: TEventRow) => buildBoard(ctx.env, ctx.cfg, ev, { email: ctx.caller.email, canEdit: false });

const legs: Leg[] = ["to", "from"];

/** Things on one board a mentor should look at (shared by get_event and needs_attention). */
function gapsOf(cfg: AppConfig, b: TransportBoard) {
  const open = b.vehicles.filter((v) => v.status === "open");
  const waitlisted = open.flatMap((v) =>
    legs.flatMap((leg) => (v.waitlist?.[leg] ?? []).map((p, i) => ({ ...personOut(p), leg, vehicle: v.label, vehicleId: v.id, position: i + 1 }))),
  );
  const riders = new Map<string, PersonRef>();
  // Everyone with a ride answer (as in summaryOf's slipsMissing count), plus shuttle riders.
  for (const v of b.vehicles) {
    for (const p of [...v.riders.to, ...v.riders.from, ...(v.waitlist?.to ?? []), ...(v.waitlist?.from ?? []), ...(v.shuttleRiders ?? [])]) riders.set(p.userId, p);
  }
  for (const leg of legs) for (const bucket of b.buckets[leg]) for (const p of bucket.people) riders.set(p.userId, p);
  return {
    noAnswer: { to: capped(b.noAnswer.to.map(personOut)), from: capped(b.noAnswer.from.map(personOut)) },
    waitlisted: capped(waitlisted),
    pendingRiderApprovals: capped(b.pendingSignups.map((p) => ({ ...personOut(p), leg: p.leg, mode: MODE_LABELS[p.mode] ?? p.mode }))),
    pendingCarApprovals: capped(
      b.vehicles
        .filter((v) => v.status === "pending_approval")
        .map((v) => ({ vehicleId: v.id, label: v.label, offeredBy: v.offeredBy?.name ?? null, driver: v.driverName, driverKind: v.driverKind })),
    ),
    busesNeedingChaperones: open
      .filter((v) => v.kind === "bus" && v.chaperones.length < v.chaperoneMin)
      .map((v) => ({ vehicleId: v.id, label: v.label, have: v.chaperones.length, min: v.chaperoneMin })),
    ridersWithSlipProblems: capped([...riders.values()].filter((p) => p.slip === "missing" || p.slip === "rejected").map(personOut)),
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const listEvents = defineTool({
  name: "transport_list_events",
  title: "List transport events",
  description:
    "Lists events that Windup Transport organizes rides for (competitions, trips), soonest first, with counts: students who answered, " +
    "roster students with no ride answer yet, free seats, pending approvals, buses without enough chaperones and riders missing a permission slip. " +
    "Use it first to answer 'what trips are coming up?' or to find an eventId for the other transport_ tools. Read-only.",
  input: z.object({
    includeRecent: z.boolean().default(false).describe("Also list events that ended in the last 7 days (default: only events that have not ended)."),
    includeCancelled: z.boolean().default(false).describe("Also list cancelled events."),
    includeDisabled: z.boolean().default(false).describe("Also list events where an admin switched transport off."),
    limit: z.number().int().min(1).max(MAX_ROWS).default(50).describe("Maximum events to return (1-100, default 50)."),
  }),
  access: "read",
  async run(ctx, input) {
    const now = Date.now();
    const rows = (await staffEventRows(ctx.env, now)).filter(
      (ev) => (input.includeRecent || ev.end_at >= now) && (input.includeCancelled || ev.status !== "cancelled") && (input.includeDisabled || ev.enabled),
    );
    const events = [];
    for (const d of await loadEventsData(ctx.env, ctx.cfg, rows.slice(0, input.limit))) {
      const live = d.vehicles.filter((v) => v.status !== "cancelled");
      events.push({
        ...eventOut(ctx.cfg, summaryOf(ctx.cfg, d, now)),
        vehicles: {
          buses: live.filter((v) => v.kind === "bus").length,
          cars: live.filter((v) => v.kind === "car" && v.status === "open").length,
          carsAwaitingApproval: live.filter((v) => v.kind === "car" && v.status === "pending_approval").length,
          shuttles: live.filter((v) => v.kind === "shuttle").length,
        },
        waitlisted: d.signups.filter((s) => s.vehicle_id !== null && s.waitlisted_at !== null && s.waitlisted_at !== undefined).length,
      });
    }
    return { timezone: ctx.cfg.timezone, total: rows.length, truncated: rows.length > input.limit, events };
  },
});

const getEvent = defineTool({
  name: "transport_get_event",
  title: "Get an event's ride board",
  description:
    "The ride board for one transport event: every bus, car and shuttle with departure times, pickup spot, driver or chaperones, seats left, " +
    "who is seated on each leg (to the event / home) and the waiting lists; students going another way (parent drop-off, driving themselves) " +
    "grouped by mode; roster students with no answer; and what still needs a mentor (pending approvals, buses short of chaperones, slip problems). " +
    "Use it for questions about one event ('who is on the bus to Districts?', 'who still needs a ride home?'). Read-only.",
  input: z.object({
    eventId: z.string().min(1).describe("Transport event id from transport_list_events (a Windup Attendance event id also works when the event is linked)."),
  }),
  access: "read",
  async run(ctx, input) {
    const ev = await findTEvent(ctx.env, input.eventId);
    const b = await board(ctx, ev);
    const other = (leg: Leg) =>
      b.buckets[leg].map((g) => ({
        mode: MODE_LABELS[g.mode] ?? g.mode,
        people: capped(g.people.map((p) => ({ ...personOut(p), approved: p.approved, note: scrub(p.note) }))),
      }));
    return {
      timezone: ctx.cfg.timezone,
      event: eventOut(ctx.cfg, b.event),
      vehicles: b.vehicles.filter((v) => v.status !== "cancelled").map((v) => vehicleOut(ctx.cfg, v)),
      cancelledVehicles: b.vehicles.filter((v) => v.status === "cancelled").map((v) => ({ vehicleId: v.id, label: v.label, kind: v.kind })),
      otherArrangements: { to: other("to"), from: other("from") },
      needsAttention: gapsOf(ctx.cfg, b),
      parentPageActive: !!b.parentLink?.active,
    };
  },
});

/** Slack users matching a name (or Slack id); exact matches first. */
async function findPeople(env: Env, query: string): Promise<SlackUserRow[]> {
  const q = query.trim();
  if (/^[UW][A-Z0-9]{2,}$/.test(q)) {
    const row = await env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(q).first<SlackUserRow>();
    return [row ?? ({ user_id: q, name: null, real_name: null, display_name: null } as unknown as SlackUserRow)];
  }
  const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = (
    await env.DB.prepare(
      `SELECT * FROM slack_users WHERE deleted = 0 AND is_bot = 0
         AND (lower(real_name) LIKE ?1 ESCAPE '\\' OR lower(display_name) LIKE ?1 ESCAPE '\\' OR lower(name) LIKE ?1 ESCAPE '\\')
       ORDER BY COALESCE(display_name, real_name, name) LIMIT 50`,
    )
      .bind(like)
      .all<SlackUserRow>()
  ).results;
  const exact = rows.filter((r) => [r.real_name, r.display_name, r.name].some((n) => n && n.toLowerCase() === q.toLowerCase()));
  return exact.length === 1 ? exact : rows;
}

const personTool = defineTool({
  name: "transport_person",
  title: "A student's rides",
  description:
    "One student's transport for upcoming events: for each event, how they get there and home (mode, vehicle, departure time, waiting-list place, " +
    "approval), cars they offered, daily shuttles they ride, their permission slip and their attendance RSVP. " +
    "Use it for 'how is Alex getting to Districts?' or 'is Sam on a bus?'. If the name matches several students it returns the candidates; " +
    "ask which one, then call again with the slackUserId. Read-only.",
  input: z.object({
    person: z.string().trim().min(2).max(100).describe("The student's name or part of it (e.g. 'Alex' or 'Alex Kim'), or their Slack user id (e.g. 'U012ABCDEF')."),
  }),
  access: "read",
  async run(ctx, input) {
    const matches = await findPeople(ctx.env, input.person);
    if (matches.length === 0) return { found: false, message: `No student matches "${input.person}".` };
    if (matches.length > 1) {
      return {
        found: false,
        message: `${matches.length} people match "${input.person}". Ask which one, then call again with their slackUserId.`,
        candidates: matches.slice(0, 20).map((u) => ({ name: displayName(u, u.user_id), slackUserId: u.user_id })),
      };
    }
    const userId = matches[0].user_id;
    const mine = await myTransport(ctx.env, ctx.cfg, userId);
    const events = mine.events.slice(0, MAX_ROWS).map((e) => {
      const ride = (leg: Leg) => {
        const r = e.rides[leg];
        if (!r.signup) return null;
        const v = r.vehicle;
        return {
          mode: MODE_LABELS[r.signup.mode] ?? r.signup.mode,
          vehicle: v
            ? {
                vehicleId: v.id,
                kind: v.kind,
                label: v.label,
                departAt: iso(ctx.cfg, leg === "to" ? v.departAt : (v.returnAt ?? v.departAt)),
                departFrom: departFrom(ctx.cfg, v),
                driver: v.kind === "car" ? v.driverName : null,
              }
            : null,
          waitlisted: !!r.signup.waitlisted,
          waitlistPosition: r.signup.waitlistPosition ?? null,
          approved: r.signup.approved,
          note: scrub(r.signup.note),
        };
      };
      return {
        eventId: e.event.id,
        title: e.event.title,
        startAt: iso(ctx.cfg, e.event.startAt),
        endAt: iso(ctx.cfg, e.event.endAt),
        status: e.event.status,
        signupsClosed: e.closed,
        rsvp: e.rsvp,
        slip: e.slip,
        rides: { to: ride("to"), from: ride("from") },
        carsOffered: e.myCars.map((v) => ({ vehicleId: v.id, label: v.label, status: v.status, direction: v.leg, capacity: v.capacity, seatsLeft: v.seatsLeft })),
        shuttles: (e.shuttles ?? []).filter((s) => s.signedUp).map((s) => ({ date: s.date, vehicleId: s.vehicle.id, label: s.vehicle.label })),
      };
    });
    return {
      found: true,
      timezone: ctx.cfg.timezone,
      person: { name: displayName(matches[0], userId), slackUserId: userId },
      note: "rides.to / rides.from are null when the student hasn't answered for that leg.",
      events,
    };
  },
});

const needsAttention = defineTool({
  name: "transport_needs_attention",
  title: "Transport gaps",
  description:
    "What still needs a mentor across upcoming transport events (or one event): roster students with no ride answer per leg, students on waiting lists, " +
    "riders and cars waiting for approval, buses short of chaperones, and riders whose permission slip is missing or rejected. Events with nothing open are left out. " +
    "Use it for 'who still needs a ride?' or 'what do I need to sort out for transport this week?'. Read-only.",
  input: z.object({
    eventId: z.string().min(1).optional().describe("Only this transport event (id from transport_list_events). Omit for every upcoming event."),
    withinDays: z.number().int().min(1).max(365).default(30).describe("Only events starting within this many days (default 30). Ignored with eventId."),
  }),
  access: "read",
  async run(ctx, input) {
    const now = Date.now();
    const rows = input.eventId
      ? [await findTEvent(ctx.env, input.eventId)]
      : (await staffEventRows(ctx.env, now)).filter(
          (ev) => ev.end_at >= now && ev.start_at <= now + input.withinDays * 86_400_000 && ev.status === "scheduled" && ev.enabled,
        );
    const events = [];
    for (const b of await buildBoards(ctx.env, ctx.cfg, rows.slice(0, 25), { email: ctx.caller.email, canEdit: false })) {
      const gaps = gapsOf(ctx.cfg, b);
      const open =
        gaps.noAnswer.to.total +
        gaps.noAnswer.from.total +
        gaps.waitlisted.total +
        gaps.pendingRiderApprovals.total +
        gaps.pendingCarApprovals.total +
        gaps.busesNeedingChaperones.length +
        gaps.ridersWithSlipProblems.total;
      if (open === 0 && !input.eventId) continue;
      events.push({
        eventId: b.event.id,
        title: b.event.title,
        startAt: iso(ctx.cfg, b.event.startAt),
        signupDeadline: iso(ctx.cfg, b.event.deadlineAt),
        signupsClosed: b.event.closed,
        ...gaps,
      });
    }
    return { timezone: ctx.cfg.timezone, eventsChecked: Math.min(rows.length, 25), truncated: rows.length > 25, events };
  },
});

const rollCallTool = defineTool({
  name: "transport_get_roll_call",
  title: "Roll call for a vehicle",
  description:
    "Departure roll call for one bus, car or shuttle: each rider and whether a mentor marked them on board, with counts of on board and missing. " +
    "Use it on travel day ('is everyone on bus 1?', 'who hasn't boarded for the ride home?'). Get vehicleId from transport_get_event. Read-only.",
  input: z.object({
    vehicleId: z.number().int().positive().describe("Vehicle id from transport_get_event."),
    leg: z
      .enum(["to", "from", "day"])
      .optional()
      .describe("'to' = going to the event, 'from' = going home, 'day' = a daily shuttle. Omit to pick it from the vehicle and the time (before the event starts: 'to', after: 'from')."),
  }),
  access: "read",
  async run(ctx, input) {
    const v = await getVehicle(ctx.env, input.vehicleId);
    if (!v) throw notFound(`No vehicle with id ${input.vehicleId}. Use transport_get_event to find vehicle ids.`);
    const ev = await getTEvent(ctx.env, v.tevent_id);
    if (!ev) throw notFound("That vehicle's event no longer exists.");
    let raw: string | undefined = input.leg;
    if (!raw) raw = v.kind === "shuttle" ? "day" : v.leg !== "both" ? v.leg : Date.now() < ev.start_at ? "to" : "from";
    const leg = parseBoardingLeg(v, raw);
    const rc = await rollCall(ctx.env, ctx.cfg, ev, v, leg);
    return {
      timezone: ctx.cfg.timezone,
      event: { eventId: rc.event.id, title: rc.event.title, startAt: iso(ctx.cfg, rc.event.startAt) },
      vehicle: { vehicleId: rc.vehicle.id, kind: rc.vehicle.kind, label: rc.vehicle.label, departAt: iso(ctx.cfg, leg === "from" ? rc.vehicle.returnAt : rc.vehicle.departAt) },
      leg,
      onBoard: rc.onBoard,
      missing: rc.missing,
      riders: capped(rc.riders.map((r) => ({ ...personOut(r), onBoard: r.onBoard, boardedAt: iso(ctx.cfg, r.boardedAt) }))),
    };
  },
});

export const transportMcpTools: McpTool[] = [listEvents, getEvent, personTool, needsAttention, rollCallTool];
