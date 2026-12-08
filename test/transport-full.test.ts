/** Windup Transport, rest of docs/TRANSPORT_PLAN.md: waitlists, roll call, pickup spots, shuttles, mileage, and the gap fixes. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { DateTime } from "luxon";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

// Transport queues its fan-out DMs in the DM outbox, which a cron trigger of its own sends a minute
// later. Here they are sent as soon as they are queued (by the real drain), so each test sees them.
vi.mock("../src/slack/outbox", async (orig) => {
  const actual = (await orig()) as typeof import("../src/slack/outbox");
  return {
    ...actual,
    queueDms: async (...args: Parameters<typeof actual.queueDms>) => {
      const n = await actual.queueDms(...args);
      for (let left = n; left > 0; left -= actual.DRAIN_MAX) await actual.drainDmOutbox(args[0]);
      return n;
    },
  };
});

import { transportApp } from "../src/apps/transport/index";
import { syncTransport } from "../src/apps/transport/sync";
import { onRsvpChange, runTomorrow } from "../src/apps/transport/jobs";
import { promoteWaitlist } from "../src/apps/transport/ops";
import { slackViews } from "../src/apps/transport/slack";
import { VIEW_PICK } from "../src/apps/transport/notify";
import { getConfig } from "../src/config/load";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TZ = "America/New_York";

function transportYaml(opts: { shuttle?: boolean; quiet?: boolean; extraRule?: string } = {}) {
  return (
    TEST_CONFIG_YAML.replace("viewers: [viewer@team3467.org]", "viewers: [viewer@team3467.org, coord@team3467.org]") +
    `
hub:
  apps:
    transport: { enabled: true }
transport:
  send_messages: ${opts.quiet ? "false" : "true"}
  coordinators: [coord@team3467.org]
  pickup_locations:
    - { id: whs, name: "Windham High School", map_url: "https://maps.example/whs" }
    - { id: gor, name: "Gorham Park" }
  bus_templates:
    - id: bus
      label: Team bus
      capacity: 2
      depart: { location: whs, before_start: 90m }
      return: { after_end: 30m }
      chaperones: { min: 1, max: 1 }
  rules:
    - id: comp
      match: { title_contains: [competition] }
      buses: [bus]
      deadline_before: 2d
${opts.shuttle ? "      daily_shuttle: { enabled: true, label: Hotel shuttle, capacity: 1, from: Team hotel, depart_at: \"07:30\", return_at: \"18:30\" }\n" : ""}${opts.extraRule ?? ""}`
  );
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

interface CalItem {
  id: string;
  summary: string;
  start: number;
  end: number;
  status?: string;
}

function fakeWorld() {
  const dms: { user: string; text: string }[] = [];
  const cal: CalItem[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      if (url === "https://slack.com/api/conversations.open") return json({ ok: true, channel: { id: `D_${JSON.parse(body).users}` } });
      if (url === "https://slack.com/api/chat.postMessage") {
        const b = JSON.parse(body);
        dms.push({ user: b.channel.replace(/^D_/, ""), text: b.text });
        return json({ ok: true, ts: "1.1", channel: b.channel });
      }
      if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/")) {
        return json({
          items: cal.map((e) => ({
            id: e.id,
            status: e.status ?? "confirmed",
            summary: e.summary,
            location: "Arena",
            start: { dateTime: new Date(e.start).toISOString() },
            end: { dateTime: new Date(e.end).toISOString() },
          })),
        });
      }
      return json({ ok: false, error: "not_mocked" }, 500);
    }),
  );
  return { dms, cal };
}


/** Count the D1 statements run through env.DB (each first/all/raw/run, and each statement of a batch). `stop()` puts the real DB back. */
function countStatements(env: any): { count: number; stop: () => void } {
  const db = env.DB;
  const c = { count: 0, stop: () => void (env.DB = db) };
  const wrap = (stmt: any): any => ({
    bind: (...a: unknown[]) => wrap(stmt.bind(...a)),
    first: (...a: unknown[]) => (c.count++, stmt.first(...a)),
    all: () => (c.count++, stmt.all()),
    raw: () => (c.count++, stmt.raw()),
    run: () => (c.count++, stmt.run()),
    _exec: () => stmt._exec(),
  });
  env.DB = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (list: any[]) => ((c.count += list.length), db.batch(list)),
    exec: (sql: string) => db.exec(sql),
  };
  return c;
}

const app = new Hono();
app.route("/api/transport", transportApp.api! as any);
app.route("/p", transportApp.pages!.routes as any);

describe("Windup Transport (full plan)", () => {
  let env: any;
  let world: ReturnType<typeof fakeWorld>;
  let start: number;

  async function session(kind: "google" | "slack", subject: string): Promise<string> {
    const id = `s_${kind}_${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, subject, Date.now(), Date.now() + DAY)
      .run();
    return kind === "google" ? `att_dash=${id}` : `att_student=${id}`;
  }
  async function call(method: string, path: string, cookie: string | null, body?: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  }
  const tevent = (): Promise<any> => env.DB.prepare("SELECT * FROM transport_events ORDER BY created_at LIMIT 1").first();
  const bus = (): Promise<any> => env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'bus'").first();
  const seated = async (vid: number, leg = "to") =>
    (await env.DB.prepare("SELECT user_id FROM transport_signups WHERE vehicle_id = ?1 AND leg = ?2 AND waitlisted_at IS NULL ORDER BY user_id").bind(vid, leg).all()).results.map(
      (r: any) => r.user_id,
    );

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, transportYaml());
    world = fakeWorld();
    const now = Date.now();
    for (const [id, name] of [
      ["U1", "Alice Anders"],
      ["U2", "Ben Brown"],
      ["U3", "Cara Cole"],
      ["U4", "Dan Diaz"],
      ["U5", "Eve Evans"],
      ["UMENTOR", "Mona Mentor"],
    ]) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?2, ?3, 0, 0, ?4)")
        .bind(id, name, id === "UMENTOR" ? "admin@team3467.org" : null, now)
        .run();
    }
    for (const u of ["U1", "U2", "U3", "U4", "U5"]) await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(u).run();
    // 09:00 local, 10 days out.
    start = DateTime.fromMillis(now, { zone: TZ }).plus({ days: 10 }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 }).toMillis();
    world.cal.push({ id: "g1", summary: "District Competition", start, end: start + 8 * HOUR }, { id: "g2", summary: "Team meeting", start, end: start + HOUR });
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("with a synced one-day event", () => {
    let id: string;
    let cfg: any;
    beforeEach(async () => {
      cfg = await getConfig(env);
      await syncTransport(env, cfg, Date.now());
      id = (await tevent()).id;
    });

    it("waitlist: join when full, earliest waiter is promoted atomically, never past capacity; cancel clears it", async () => {
      const b = await bus();
      const c = Object.fromEntries(await Promise.all(["U1", "U2", "U3", "U4", "U5"].map(async (u) => [u, await session("slack", u)])));
      const put = (u: string, body: any) => call("PUT", `/api/transport/my/${id}/to`, c[u], body);
      expect((await put("U1", { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
      expect((await put("U2", { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
      expect((await put("U3", { mode: "team_bus", vehicleId: b.id })).status).toBe(409);
      let res = await put("U3", { mode: "team_bus", vehicleId: b.id, waitlist: true });
      expect(res.status).toBe(200);
      let mine = (await res.json()) as any;
      expect(mine.events[0].rides.to.signup).toMatchObject({ waitlisted: true, waitlistPosition: 1, vehicleId: b.id });
      expect(mine.events[0].rides.to.options.find((o: any) => o.id === b.id)).toMatchObject({ full: true, seatsLeft: 0 });
      mine = (await (await put("U4", { mode: "team_bus", vehicleId: b.id, waitlist: true })).json()) as any;
      expect(mine.events[0].rides.to.signup.waitlistPosition).toBe(2);
      // Joining again keeps the earlier place.
      await put("U3", { mode: "team_bus", vehicleId: b.id, waitlist: true });

      const coord = await session("google", "coord@team3467.org");
      let board = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      expect(board.vehicles[0].waitlist.to.map((p: any) => p.userId)).toEqual(["U3", "U4"]);
      expect(board.vehicles[0].seatsLeft.to).toBe(0);
      // Staff can't overbook.
      expect((await call("POST", `/api/transport/events/${id}/assign`, coord, { userId: "U5", leg: "to", mode: "team_bus", vehicleId: b.id })).status).toBe(409);

      // A seat frees: the earliest waiter (U3) gets it, U4 keeps waiting.
      expect((await put("U1", { mode: "parent_dropoff" })).status).toBe(200);
      expect(await seated(b.id)).toEqual(["U2", "U3"]);
      expect(world.dms.some((d) => d.user === "U3" && d.text.includes("off the waiting list"))).toBe(true);
      expect(world.dms.some((d) => d.user === "U4" && d.text.includes("off the waiting list"))).toBe(false);
      mine = (await (await call("GET", "/api/transport/my", c.U4)).json()) as any;
      expect(mine.events[0].rides.to.signup.waitlistPosition).toBe(1);

      // Racing promotions for one free seat: exactly one move.
      await env.DB.prepare("DELETE FROM transport_signups WHERE user_id = 'U2'").run();
      const [p1, p2] = await Promise.all([promoteWaitlist(env, b.id, "to"), promoteWaitlist(env, b.id, "to")]);
      expect(p1.length + p2.length).toBe(1);
      expect(await seated(b.id)).toEqual(["U3", "U4"]);
      expect((await promoteWaitlist(env, b.id, "to")).length).toBe(0);

      // Capacity raised -> the next waiter moves in.
      await put("U5", { mode: "team_bus", vehicleId: b.id, waitlist: true });
      await call("PATCH", `/api/transport/vehicles/${b.id}`, coord, { capacity: 3 });
      expect(await seated(b.id)).toEqual(["U3", "U4", "U5"]);

      // Cancelling the bus clears seats and the waiting list; everyone is told.
      await call("PATCH", `/api/transport/vehicles/${b.id}`, coord, { capacity: 3 });
      await put("U1", { mode: "team_bus", vehicleId: b.id, waitlist: true });
      expect((await call("DELETE", `/api/transport/vehicles/${b.id}`, coord)).status).toBe(200);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_signups WHERE vehicle_id = ?1").bind(b.id).first()).n).toBe(0);
      expect(world.dms.some((d) => d.user === "U1" && d.text.includes("was cancelled"))).toBe(true);
    });

    it("roll call: any staff, students 401, counts and boarded per leg", async () => {
      const b = await bus();
      const c1 = await session("slack", "U1");
      await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus", vehicleId: b.id });
      await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U2"), { mode: "team_bus", vehicleId: b.id });
      expect((await call("GET", `/api/transport/vehicles/${b.id}/rollcall?leg=to`, c1)).status).toBe(401);
      expect((await call("POST", `/api/transport/vehicles/${b.id}/boarding`, c1, { userId: "U1", leg: "to", onBoard: true })).status).toBe(401);
      const viewer = await session("google", "viewer@team3467.org");
      let rc = (await (await call("GET", `/api/transport/vehicles/${b.id}/rollcall?leg=to`, viewer)).json()) as any;
      expect(rc).toMatchObject({ leg: "to", onBoard: 0, missing: 2 });
      const res = await call("POST", `/api/transport/vehicles/${b.id}/boarding`, viewer, { userId: "U1", leg: "to", onBoard: true });
      expect(res.status).toBe(200);
      rc = await res.json();
      expect(rc).toMatchObject({ onBoard: 1, missing: 1 });
      expect(rc.riders.find((r: any) => r.userId === "U1")).toMatchObject({ onBoard: true, boardedBy: "viewer@team3467.org" });
      expect((await call("POST", `/api/transport/vehicles/${b.id}/boarding`, viewer, { userId: "U3", leg: "to", onBoard: true })).status).toBe(400);
      expect((await call("GET", `/api/transport/vehicles/${b.id}/rollcall?leg=day`, viewer)).status).toBe(400);
      const board = (await (await call("GET", `/api/transport/events/${id}`, viewer)).json()) as any;
      expect(board.vehicles[0].boarded).toEqual({ to: ["U1"] });
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_log WHERE action = 'boarded'").first()).n).toBe(1);
      // Unmark.
      rc = await (await call("POST", `/api/transport/vehicles/${b.id}/boarding`, viewer, { userId: "U1", leg: "to", onBoard: false })).json();
      expect(rc.onBoard).toBe(0);
      // Students never see roll call.
      const mine = (await (await call("GET", "/api/transport/my", c1)).json()) as any;
      expect(mine.events[0].rides.to.vehicle.boarded).toBeUndefined();
    });

    it("pickup prefs: validation, nearMe ordering, map links, staff see the pref", async () => {
      const [c1, c2, c3] = [await session("slack", "U1"), await session("slack", "U2"), await session("slack", "U3")];
      expect((await call("PUT", "/api/transport/my/prefs", c1, { pickupLocationId: "nope" })).status).toBe(400);
      const r = await call("PUT", "/api/transport/my/prefs", c1, { pickupLocationId: "gor" });
      expect(r.status).toBe(200);
      expect(((await r.json()) as any).myPickup).toBe("gor");
      const coord = await session("google", "coord@team3467.org");
      await call("POST", `/api/transport/my/${id}/offer`, c2, { leg: "both", driverKind: "parent", driverName: "Pat Brown", driverPhone: "207-555-0102", capacity: 4, departLocation: "Portland Library" });
      await call("POST", `/api/transport/my/${id}/offer`, c3, { leg: "both", driverKind: "parent", driverName: "Sam Cole", driverPhone: "207-555-0103", capacity: 1, departLocation: "gorham park" });
      for (const v of (await env.DB.prepare("SELECT id FROM transport_vehicles WHERE kind = 'car'").all()).results) await call("POST", `/api/transport/vehicles/${(v as any).id}/approve`, coord);
      const mine = (await (await call("GET", "/api/transport/my", c1)).json()) as any;
      expect(mine.pickupLocations.map((l: any) => l.id)).toEqual(["whs", "gor"]);
      const opts = mine.events[0].rides.to.options;
      expect(opts.map((o: any) => o.label)).toEqual(["Sam Cole's car", "Pat Brown's car", "Team bus"]);
      expect(opts[0]).toMatchObject({ nearMe: true, pickupLocationId: "gor" });
      expect(opts[1]).toMatchObject({ nearMe: false, pickupLocationId: null, departMapUrl: "https://www.google.com/maps/search/?api=1&query=Portland%20Library" });
      expect(opts[2]).toMatchObject({ pickupLocationId: "whs", departMapUrl: "https://maps.example/whs" });
      expect(mine.events[0].event.venueMapUrl).toBe("https://www.google.com/maps/search/?api=1&query=Arena");
      await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus" });
      const board = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      expect(board.vehicles.find((v: any) => v.kind === "bus").riders.to[0]).toMatchObject({ userId: "U1", pickup: "gor" });
      // Clearing the pref deletes the row.
      await call("PUT", "/api/transport/my/prefs", c1, { pickupLocationId: null });
      expect(await env.DB.prepare("SELECT * FROM transport_prefs").first()).toBeNull();
    });

    it("mileage: staff any time, offering student only after start; CSV rows", async () => {
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "parent", driverName: "Pat Anders", driverPhone: "207-555-0101", capacity: 2 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      expect((await call("PATCH", `/api/transport/my/${id}/offer/${car.id}`, c1, { miles: 40 })).status).toBe(409);
      expect((await call("PATCH", `/api/transport/my/${id}/offer/${car.id}`, c2, { miles: 40 })).status).toBe(404);
      const viewer = await session("google", "viewer@team3467.org");
      expect((await call("PUT", `/api/transport/vehicles/${car.id}/miles`, viewer, { miles: 10 })).status).toBe(403);
      const coord = await session("google", "coord@team3467.org");
      const b = await bus();
      expect((await call("PUT", `/api/transport/vehicles/${b.id}/miles`, coord, { miles: 10 })).status).toBe(400);
      let board = (await (await call("PUT", `/api/transport/vehicles/${car.id}/miles`, coord, { miles: 10 })).json()) as any;
      expect(board.vehicles.find((v: any) => v.id === car.id).miles).toBe(10);
      // The event started: the student can log miles (sign-ups are closed, other edits aren't allowed).
      const startedAt = Date.now() - HOUR;
      await env.DB.prepare("UPDATE transport_events SET start_at = ?2 WHERE id = ?1").bind(id, startedAt).run();
      expect((await call("PATCH", `/api/transport/my/${id}/offer/${car.id}`, c1, { miles: 42.5 })).status).toBe(200);
      expect((await call("PATCH", `/api/transport/my/${id}/offer/${car.id}`, c1, { capacity: 3 })).status).toBe(409);
      expect((await call("GET", "/api/transport/mileage.csv", c1)).status).toBe(401);
      // The event's local date (an hour ago is yesterday just after midnight).
      const today = DateTime.fromMillis(startedAt).setZone(TZ).toISODate();
      const csv = await (await call("GET", `/api/transport/mileage.csv?from=${today}&to=${today}`, viewer)).text();
      expect(csv).toContain("date,event,car,driver,driver kind,miles");
      expect(csv).toContain(`${today},District Competition,Pat Anders's car,Pat Anders,parent,42.5`);
      const none = await (await call("GET", "/api/transport/mileage.csv?from=2020-01-01&to=2020-01-02", viewer)).text();
      expect(none.trim().split("\n").length).toBe(1);
      expect((await call("GET", "/api/transport/mileage.csv?from=nope", viewer)).status).toBe(400);
    });

    it("a ride implies attending only when messages are on and the event is posted", async () => {
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR });
      await syncTransport(env, cfg, Date.now());
      const status = async (u: string) => (await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2").bind(evId, u).first())?.status;
      // Not posted to Slack yet: no RSVP.
      expect((await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U1"), { mode: "parent_dropoff" })).status).toBe(200);
      expect(await status("U1")).toBeUndefined();
      // Posted, but Transport messages off: no RSVP (it would update the Slack post / DM a slip prompt).
      await env.DB.prepare("UPDATE events SET published_at = ?2 WHERE id = ?1").bind(evId, Date.now()).run();
      await seedConfig(env, transportYaml({ quiet: true }));
      expect((await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U2"), { mode: "parent_dropoff" })).status).toBe(200);
      expect(await status("U2")).toBeUndefined();
      expect(world.dms).toEqual([]);
    });

    it("a ride implies attending: records when unanswered, never overrides not attending, right source", async () => {
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR, published_at: Date.now() });
      await syncTransport(env, cfg, Date.now());
      const now = Date.now();
      await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U2', 'not_attending', ?2, ?2)").bind(evId, now).run();
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus" })).status).toBe(200);
      // "Not attending" is never overridden: that student is refused until they change their answer (#46).
      const refused = await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "parent_dropoff" });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as any).error).toBe("not_attending");
      const status = async (u: string) => (await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = ?2").bind(evId, u).first())?.status;
      expect(await status("U1")).toBe("attending");
      expect(await status("U2")).toBe("not_attending");
      expect((await env.DB.prepare("SELECT source FROM response_log WHERE user_id = 'U1'").first()).source).toBe("dashboard");
      // No "how are you getting there" prompt: the hub hook sees the ride.
      expect(world.dms.some((d) => d.user === "U1" && d.text.includes("How are you getting"))).toBe(false);

      // From Slack: source reminder_dm.
      const b = await bus();
      const sub = { type: "view_submission", user: { id: "U3" }, view: { callback_id: VIEW_PICK, private_metadata: JSON.stringify({ t: id, m: "team_bus" }), state: { values: { pick_from: { v: { selected_option: { value: String(b.id) } } } } } } };
      expect(await slackViews[VIEW_PICK]({ env, ctx: undefined as any, payload: sub })).toBeNull();
      expect(await status("U3")).toBe("attending");
      expect((await env.DB.prepare("SELECT source FROM response_log WHERE user_id = 'U3'").first()).source).toBe("reminder_dm");

      // Locked responses: the ride is kept, nothing recorded.
      await env.DB.prepare("UPDATE events SET responses_override = 'closed', responses_override_at = ?2 WHERE id = ?1").bind(evId, now - 1000).run();
      expect((await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U4"), { mode: "parent_dropoff" })).status).toBe(200);
      expect(await status("U4")).toBeUndefined();
    });

    it("students see other riders' slips as hidden; staff see the real state", async () => {
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR });
      await syncTransport(env, cfg, Date.now());
      await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U1', 'verified', ?2), (?1, 'U2', 'submitted', ?2)").bind(evId, Date.now()).run();
      const b = await bus();
      const c1 = await session("slack", "U1");
      await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus", vehicleId: b.id });
      await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U2"), { mode: "team_bus", vehicleId: b.id });
      const mine = (await (await call("GET", "/api/transport/my", c1)).json()) as any;
      const slips = Object.fromEntries(mine.events[0].rides.to.vehicle.riders.to.map((p: any) => [p.userId, p.slip]));
      expect(slips).toEqual({ U1: "verified", U2: "hidden" });
      expect(mine.events[0].slip).toBe("verified");
      expect(JSON.stringify(mine)).not.toContain("submitted");
      expect(mine.events[0].rides.to.vehicle.waitlist).toBeUndefined();
      const coord = await session("google", "coord@team3467.org");
      const board = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      expect(Object.fromEntries(board.vehicles[0].riders.to.map((p: any) => [p.userId, p.slip]))).toEqual({ U1: "verified", U2: "submitted" });
    });

    it("student edits their offer: capacity floor, driver change needs approval again (riders keep seats)", async () => {
      const [c1, c2, c3, c4] = [await session("slack", "U1"), await session("slack", "U2"), await session("slack", "U3"), await session("slack", "U4")];
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "parent", driverName: "Pat Anders", driverPhone: "207-555-0101", capacity: 2 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      const coord = await session("google", "coord@team3467.org");
      await call("POST", `/api/transport/vehicles/${car.id}/approve`, coord);
      await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id });
      await call("PUT", `/api/transport/my/${id}/to`, c3, { mode: "carpool", vehicleId: car.id });
      const patch = (cookie: string, body: any) => call("PATCH", `/api/transport/my/${id}/offer/${car.id}`, cookie, body);
      expect((await patch(c1, { capacity: 1 })).status).toBe(409);
      expect((await patch(c2, { capacity: 3 })).status).toBe(404);
      let res = await patch(c1, { capacity: 3, departLocation: "Windham High School" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as any).events[0].myCars[0]).toMatchObject({ capacity: 3, status: "open", departLocation: "Windham High School" });
      res = await patch(c1, { driverName: "Sam Anders", driverPhone: "207-555-0199" });
      const myCar = ((await res.json()) as any).events[0].myCars[0];
      expect(myCar).toMatchObject({ status: "pending_approval", driverName: "Sam Anders", label: "Sam Anders's car" });
      expect(myCar.riders.to.map((r: any) => r.userId).sort()).toEqual(["U1", "U2", "U3"]);
      expect((await call("PUT", `/api/transport/my/${id}/to`, c4, { mode: "carpool", vehicleId: car.id })).status).toBe(409);
      expect(world.dms.some((d) => d.user === "UMENTOR" && d.text.includes("needs approval again"))).toBe(true);
      expect(world.dms.some((d) => d.user === "U2" && d.text.includes("Your ride for"))).toBe(true);
    });

    it("an offering student who declines loses their car; riders are told and nobody is promoted into it", async () => {
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR });
      await syncTransport(env, cfg, Date.now());
      const [c1, c2, c3] = [await session("slack", "U1"), await session("slack", "U2"), await session("slack", "U3")];
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0101", capacity: 1 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      await call("POST", `/api/transport/vehicles/${car.id}/approve`, await session("google", "coord@team3467.org"));
      await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id });
      await call("PUT", `/api/transport/my/${id}/to`, c3, { mode: "carpool", vehicleId: car.id, waitlist: true });
      await onRsvpChange(env, { eventId: evId, userId: "U1", status: "not_attending", previous: "attending" });
      expect((await env.DB.prepare("SELECT status FROM transport_vehicles WHERE id = ?1").bind(car.id).first()).status).toBe("cancelled");
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_signups WHERE vehicle_id = ?1").bind(car.id).first()).n).toBe(0);
      expect(world.dms.some((d) => d.user === "U2" && d.text.includes("isn't going"))).toBe(true);
      expect(world.dms.some((d) => d.user === "U3" && d.text.includes("off the waiting list"))).toBe(false);
    });
  });

  it("track a calendar event no rule matched: survives sync, still moves and cancels", async () => {
    const cfg = await getConfig(env);
    await syncTransport(env, cfg, Date.now());
    const coord = await session("google", "coord@team3467.org");
    const pv = (await (await call("GET", "/api/transport/preview", coord)).json()) as any;
    const meeting = pv.items.find((i: any) => i.title === "Team meeting");
    expect(meeting).toMatchObject({ ruleId: null, tracked: false, calendarId: "cal@test", gcalEventId: "g2", location: "Arena" });
    expect((await call("GET", "/api/transport/preview", await session("google", "viewer@team3467.org"))).status).toBe(403);
    expect((await call("POST", "/api/transport/events", await session("google", "viewer@team3467.org"), { calendarId: "cal@test", gcalEventId: "g2" })).status).toBe(403);
    const res = await call("POST", "/api/transport/events", coord, { calendarId: "cal@test", gcalEventId: "g2", buses: ["bus"] });
    expect(res.status).toBe(200);
    const board = (await res.json()) as any;
    expect(board.event).toMatchObject({ title: "Team meeting", ruleId: null, manual: true });
    expect(board.vehicles.map((v: any) => v.kind)).toEqual(["bus"]);
    expect((await call("POST", "/api/transport/events", coord, { calendarId: "cal@test", gcalEventId: "g2", buses: [] })).status).toBe(409);
    const row = () => env.DB.prepare("SELECT * FROM transport_events WHERE gcal_event_id = 'g2'").first();
    await syncTransport(env, cfg, Date.now());
    expect((await row()).status).toBe("scheduled");
    world.cal[1].start += HOUR;
    world.cal[1].end += HOUR;
    await syncTransport(env, cfg, Date.now());
    expect((await row())).toMatchObject({ status: "scheduled", start_at: start + HOUR, rule_id: null });
    world.cal.splice(1, 1);
    await syncTransport(env, cfg, Date.now());
    expect((await row()).status).toBe("cancelled");
  });

  it("event lists run a fixed number of D1 statements however many events there are", async () => {
    const cfg = await getConfig(env);
    const coord = await session("google", "coord@team3467.org");
    const u1 = await session("slack", "U1");
    // More competitions, each linked to an attendance event, with a bus, a rider and a chaperone.
    const grow = async (from: number, to: number) => {
      for (let i = from; i < to; i++) {
        const [s, e] = [start + i * DAY, start + i * DAY + 8 * HOUR];
        world.cal.push({ id: `c${i}`, summary: `Competition ${i}`, start: s, end: e });
        await insertEvent(env, { type_id: "competition", title: `Competition ${i}`, calendar_id: "cal@test", gcal_event_id: `c${i}`, start_at: s, end_at: e });
      }
      await syncTransport(env, cfg, Date.now());
      const buses = (await env.DB.prepare("SELECT v.id, v.tevent_id FROM transport_vehicles v WHERE v.kind = 'bus'").all()).results as any[];
      for (const b of buses) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, approved_at, created_at, updated_at) VALUES (?1, 'U1', 'to', 'team_bus', ?2, ?3, ?3, ?3)`,
        )
          .bind(b.tevent_id, b.id, Date.now())
          .run();
        await env.DB.prepare("INSERT OR IGNORE INTO transport_chaperones (vehicle_id, person, name, phone, signed_up_at) VALUES (?1, 'viewer@team3467.org', 'Vic', NULL, ?2)")
          .bind(b.id, Date.now())
          .run();
      }
    };
    const measure = async () => {
      const c = countStatements(env);
      try {
        const staff = (await (await call("GET", "/api/transport/events", coord)).json()) as any;
        const staffCount = c.count;
        const mine = (await (await call("GET", "/api/transport/my", u1)).json()) as any;
        return { staffEvents: staff.events.length, staff: staffCount, myEvents: mine.events.length, my: c.count - staffCount, counts: staff.events.map((e: any) => e.counts.answered) };
      } finally {
        c.stop();
      }
    };
    await grow(1, 2);
    await measure(); // warm-up: the first request also refreshes the session row
    const two = await measure();
    expect(two).toMatchObject({ staffEvents: 2, myEvents: 2, counts: [1, 1] });
    await grow(2, 10);
    const ten = await measure();
    expect(ten).toMatchObject({ staffEvents: 10, myEvents: 10 });
    expect(ten.counts).toEqual(Array(10).fill(1));
    // Same number of statements for 10 events as for 2, and well under the free plan's 50 per invocation.
    expect(ten.staff).toBe(two.staff);
    expect(ten.my).toBe(two.my);
    expect(ten.staff).toBeLessThan(25);
    expect(ten.my).toBeLessThan(25);
  });

  it("POST /preview checks unsaved YAML: errors, or items for that config", async () => {
    const coord = await session("google", "coord@team3467.org");
    let r = (await (await call("POST", "/api/transport/preview", coord, { yaml: "timezone: [nope" })).json()) as any;
    expect(r.items).toEqual([]);
    expect(r.errors.length).toBeGreaterThan(0);
    const extra = `    - id: meet\n      match: { title_contains: [meeting] }\n`;
    const res = await call("POST", "/api/transport/preview", coord, { yaml: transportYaml({ extraRule: extra }) });
    expect(res.status).toBe(200);
    r = await res.json();
    expect(r.errors).toBeUndefined();
    expect(r.items.find((i: any) => i.title === "Team meeting").ruleId).toBe("meet");
    // Nothing was saved.
    expect((await getConfig(env)).transport.rules.map((x: any) => x.id)).toEqual(["comp"]);
  });

  describe("daily shuttles", () => {
    // Three local days: day 1 09:00 to day 3 17:00.
    const multiDay = () => ({ start, end: start + 2 * DAY + 8 * HOUR });
    const shuttles = async () =>
      (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'shuttle' AND status = 'open' ORDER BY service_date").all()).results as any[];
    const day = (n: number) => DateTime.fromMillis(start, { zone: TZ }).plus({ days: n }).toISODate();

    it("are off by default", async () => {
      Object.assign(world.cal[0], multiDay());
      await syncTransport(env, await getConfig(env), Date.now());
      expect(await shuttles()).toEqual([]);
    });

    it("one per day; move drops and adds days; capacity race; parent page, manifest and evening-before DM", async () => {
      await seedConfig(env, transportYaml({ shuttle: true }));
      const cfg = await getConfig(env);
      Object.assign(world.cal[0], multiDay());
      await syncTransport(env, cfg, Date.now());
      const id = (await tevent()).id;
      let s = await shuttles();
      expect(s.map((v) => v.service_date)).toEqual([day(0), day(1), day(2)]);
      const d1 = DateTime.fromISO(day(1)!, { zone: TZ });
      expect(s[1]).toMatchObject({
        label: `Hotel shuttle · ${d1.toFormat("ccc LLL d")}`,
        depart_at: d1.set({ hour: 7, minute: 30 }).toMillis(),
        return_at: d1.set({ hour: 18, minute: 30 }).toMillis(),
        depart_location: "Team hotel",
        capacity: 1,
        leg: "both",
      });
      // Idempotent.
      await syncTransport(env, cfg, Date.now());
      expect((await shuttles()).length).toBe(3);

      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      const res = await Promise.all([
        call("PUT", `/api/transport/my/${id}/shuttles/${s[1].id}`, c1, { on: true }),
        call("PUT", `/api/transport/my/${id}/shuttles/${s[1].id}`, c2, { on: true }),
      ]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = res[0].status === 200 ? "U1" : "U2";
      const loser = winner === "U1" ? "U2" : "U1";
      const winnerCookie = winner === "U1" ? c1 : c2;
      const mine = (await (await call("GET", "/api/transport/my", winnerCookie)).json()) as any;
      expect(mine.events[0].shuttles.map((x: any) => [x.date, x.signedUp, x.full])).toEqual([
        [day(0), false, false],
        [day(1), true, true],
        [day(2), false, false],
      ]);
      expect(mine.events[0].shuttles[1].vehicle.seatsLeft).toEqual({ to: 0, from: 0 });
      // Staff add the other student to day 1; full -> 409; then remove.
      const coord = await session("google", "coord@team3467.org");
      expect((await call("POST", `/api/transport/vehicles/${s[1].id}/shuttle-riders`, coord, { userId: loser, on: true })).status).toBe(409);
      let board = (await (await call("POST", `/api/transport/vehicles/${s[0].id}/shuttle-riders`, coord, { userId: loser, on: true })).json()) as any;
      expect(board.vehicles.find((v: any) => v.id === s[0].id)).toMatchObject({ serviceDate: day(0), shuttleRiders: [expect.objectContaining({ userId: loser })] });

      // Roll call on a shuttle uses leg "day".
      const rc = (await (await call("GET", `/api/transport/vehicles/${s[1].id}/rollcall?leg=day`, coord)).json()) as any;
      expect(rc.riders.map((r: any) => r.userId)).toEqual([winner]);

      // Parent page and manifest.
      const link = (await (await call("POST", `/api/transport/events/${id}/parent-link`, coord)).json()) as any;
      const html = await (await app.request(new URL(link.url).pathname, {}, env)).text();
      expect(html).toContain("Hotel shuttle");
      expect(html).toContain(winner === "U1" ? "Alice Anders" : "Ben Brown");
      expect(html).toContain("https://www.google.com/maps/search/?api=1&amp;query=Team%20hotel");
      const csv = await (await call("GET", `/api/transport/events/${id}/manifest.csv`, coord)).text();
      expect(csv).toMatch(/Hotel shuttle · [^,]+,day,/);

      // Evening before day 1 (19:00 local on day 0): the rider gets one DM.
      const eve = DateTime.fromISO(day(0)!, { zone: TZ }).set({ hour: 19 }).toMillis();
      await runTomorrow(env, cfg, eve);
      await runTomorrow(env, cfg, eve + HOUR);
      expect(world.dms.filter((d) => d.user === winner && d.text.includes("Your shuttle tomorrow")).length).toBe(1);

      // The event moves a day later: day 0 is dropped (its rider is told), a new last day is added.
      world.cal[0].start += DAY;
      world.cal[0].end += DAY;
      await syncTransport(env, cfg, Date.now());
      s = await shuttles();
      expect(s.map((v) => v.service_date)).toEqual([day(1), day(2), day(3)]);
      expect(world.dms.some((d) => d.user === loser && d.text.includes("no longer runs that day"))).toBe(true);
      expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_shuttle_riders WHERE user_id = ?1").bind(loser).first()).n).toBe(0);
      // Shuttle times follow the day; the kept day keeps its rider.
      expect((await env.DB.prepare("SELECT user_id FROM transport_shuttle_riders WHERE vehicle_id = ?1").bind(s[0].id).all()).results).toEqual([{ user_id: winner }]);
    });
  });

  it("daily shuttles: staff changes survive the sync (cancelled day stays cancelled, edited fields are kept, rule changes reach the rest)", async () => {
    await seedConfig(env, transportYaml({ shuttle: true }));
    let cfg = await getConfig(env);
    world.cal[0].end = start + 2 * DAY + 8 * HOUR; // three local days
    await syncTransport(env, cfg, Date.now());
    const open = async () => (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'shuttle' AND status = 'open' ORDER BY service_date").all()).results as any[];
    const total = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_vehicles WHERE kind = 'shuttle'").first()).n;
    const s = await open();
    expect(s.length).toBe(3);
    const coord = await session("google", "coord@team3467.org");

    // Staff cancel day 1 and edit day 0 the way the dashboard form does (it sends every field).
    expect((await call("DELETE", `/api/transport/vehicles/${s[1].id}`, coord)).status).toBe(200);
    const early = s[0].depart_at - HOUR;
    const edit = await call("PATCH", `/api/transport/vehicles/${s[0].id}`, coord, {
      kind: "shuttle",
      label: "Early shuttle",
      leg: "both",
      capacity: 5,
      departAt: early,
      returnAt: s[0].return_at,
      departLocation: s[0].depart_location,
      notes: null,
      driverKind: null,
      driverName: null,
      driverPhone: null,
    });
    expect(edit.status).toBe(200);

    await syncTransport(env, cfg, Date.now());
    await syncTransport(env, cfg, Date.now());
    let now = await open();
    expect(now.map((v) => v.id)).toEqual([s[0].id, s[2].id]); // day 1 was not created again
    expect(await total()).toBe(3);
    expect(now[0]).toMatchObject({ label: "Early shuttle", capacity: 5, depart_at: early, return_at: s[0].return_at, depart_location: "Team hotel" });
    expect(await env.DB.prepare("SELECT status, cancelled_by FROM transport_vehicles WHERE id = ?1").bind(s[1].id).first()).toEqual({ status: "cancelled", cancelled_by: "coord@team3467.org" });

    // The rule changes in Settings: the shuttle nobody edited follows it; the edited one keeps the
    // fields staff changed and takes the rest from the rule.
    await seedConfig(env, transportYaml({ shuttle: true }).replace("capacity: 1, from: Team hotel", "capacity: 4, from: Hotel lobby"));
    cfg = await getConfig(env);
    await syncTransport(env, cfg, Date.now());
    now = await open();
    expect(now.map((v) => v.id)).toEqual([s[0].id, s[2].id]);
    expect(await total()).toBe(3);
    expect(now[1]).toMatchObject({ capacity: 4, depart_location: "Hotel lobby", label: s[2].label });
    expect(now[0]).toMatchObject({ label: "Early shuttle", capacity: 5, depart_at: early, depart_location: "Hotel lobby" });

    // The staff actions are still audited and logged.
    const audits = (await env.DB.prepare("SELECT action FROM audit_log WHERE actor = 'coord@team3467.org' ORDER BY id").all()).results.map((r: any) => r.action);
    expect(audits).toEqual(["transport_vehicle_cancel", "transport_vehicle_update"]);
    const logs = (await env.DB.prepare("SELECT action FROM transport_log WHERE actor = 'coord@team3467.org' ORDER BY id").all()).results.map((r: any) => r.action);
    expect(logs).toEqual(["vehicle_cancelled", "vehicle_updated"]);
  });

  it("quiet mode: waitlist promotion, shuttles and car cancellation send nothing", async () => {
    await seedConfig(env, transportYaml({ shuttle: true, quiet: true }));
    const cfg = await getConfig(env);
    world.cal[0].end = start + 2 * DAY;
    await syncTransport(env, cfg, Date.now());
    const id = (await tevent()).id;
    const b = await bus();
    const c = Object.fromEntries(await Promise.all(["U1", "U2", "U3", "U4"].map(async (u) => [u, await session("slack", u)])));
    for (const u of ["U1", "U2"]) await call("PUT", `/api/transport/my/${id}/to`, c[u], { mode: "team_bus", vehicleId: b.id });
    await call("PUT", `/api/transport/my/${id}/to`, c.U3, { mode: "team_bus", vehicleId: b.id, waitlist: true });
    await call("PUT", `/api/transport/my/${id}/to`, c.U1, { mode: "parent_dropoff" });
    expect(await seated(b.id)).toEqual(["U2", "U3"]);
    const coord = await session("google", "coord@team3467.org");
    await call("POST", `/api/transport/my/${id}/offer`, c.U4, { leg: "both", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0101", capacity: 2 });
    const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
    await call("POST", `/api/transport/vehicles/${car.id}/approve`, coord);
    await call("PUT", `/api/transport/my/${id}/from`, c.U1, { mode: "carpool", vehicleId: car.id });
    await call("DELETE", `/api/transport/vehicles/${car.id}`, coord);
    const sh = (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'shuttle' ORDER BY service_date").all()).results as any[];
    expect(sh.length).toBe(3);
    await call("PUT", `/api/transport/my/${id}/shuttles/${sh[0].id}`, c.U2, { on: true });
    world.cal[0].start += DAY; // drops day 0
    await syncTransport(env, cfg, Date.now());
    for (const at of [DateTime.fromISO(sh[1].service_date, { zone: TZ }).minus({ hours: 4 }).toMillis()]) await runTomorrow(env, cfg, at);
    expect(world.dms).toEqual([]);
  });
});
