import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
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
import { syncTransport, templateTimes } from "../src/apps/transport/sync";
import { runReminders, runAnnounce, onRsvpChange, runChaperoneCheck } from "../src/apps/transport/jobs";
import { slackViews } from "../src/apps/transport/slack";
import { VIEW_PICK } from "../src/apps/transport/notify";
import { getConfig } from "../src/config/load";
import { MANAGER_GROUP_CHECK_CAP } from "../src/apps/transport/db";

const DAY = 86_400_000;
const HOUR = 3_600_000;

function transportYaml(opts: { showStudentPhone?: boolean } = {}) {
  return (
    TEST_CONFIG_YAML.replace("viewers: [viewer@team3467.org]", "viewers: [viewer@team3467.org, coord@team3467.org]") +
    `
hub:
  apps:
    transport: { enabled: true }
transport:
  send_messages: true
  coordinators: [coord@team3467.org]
  pickup_locations:
    - { id: whs, name: "Windham High School" }
  bus_templates:
    - id: bus
      label: Team bus
      capacity: 2
      depart: { location: whs, before_start: 90m }
      return: { after_end: 30m }
      chaperones: { min: 1, max: 1 }
  parent_view:
    show_student_driver_phone: ${opts.showStudentPhone ? "true" : "false"}
  rules:
    - id: comp
      match: { title_contains: [competition] }
      buses: [bus]
      deadline_before: 2d
      reminders: [{ before: 3d }]
`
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
  const views: any[] = [];
  const cal: CalItem[] = [];
  /** Google Group members, and every membership question asked of Google. */
  const groupAdmins = new Set<string>();
  const groupChecks: string[] = [];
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
      if (url === "https://slack.com/api/views.open") {
        views.push(JSON.parse(body));
        return json({ ok: true, view: { id: "V1" } });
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
      if (url.startsWith("https://admin.googleapis.com/admin/directory/v1/groups/") && url.includes("/hasMember/")) {
        const email = decodeURIComponent(url.split("/hasMember/")[1]);
        groupChecks.push(email);
        return json({ isMember: groupAdmins.has(email) });
      }
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
  return { dms, views, cal, groupAdmins, groupChecks };
}

const app = new Hono();
app.route("/api/transport", transportApp.api! as any);
app.route("/p", transportApp.pages!.routes as any);

describe("Windup Transport", () => {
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

  async function tevent(): Promise<any> {
    return env.DB.prepare("SELECT * FROM transport_events").first();
  }
  async function bus(): Promise<any> {
    return env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'bus'").first();
  }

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
      ["UMENTOR", "Mona Mentor"],
    ]) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?2, ?3, 0, 0, ?4)")
        .bind(id, name, id === "UMENTOR" ? "admin@team3467.org" : null, now)
        .run();
    }
    for (const u of ["U1", "U2", "U3", "U4"]) await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(u).run();
    start = now + 10 * DAY;
    world.cal.push({ id: "g1", summary: "District Competition", start, end: start + 8 * HOUR }, { id: "g2", summary: "Team meeting", start, end: start + HOUR });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("tracks matching events with template buses, moves bus times and cancels once", async () => {
    const cfg = await getConfig(env);
    await syncTransport(env, cfg, Date.now());
    const rows = (await env.DB.prepare("SELECT * FROM transport_events").all()).results;
    expect(rows.map((r: any) => r.title)).toEqual(["District Competition"]);
    expect(rows[0].rule_id).toBe("comp");
    const b = await bus();
    expect(b).toMatchObject({ label: "Team bus", capacity: 2, depart_location: "Windham High School", depart_at: start - 90 * 60_000, return_at: start + 8 * HOUR + 30 * 60_000 });

    const u1 = await session("slack", "U1");
    expect((await call("PUT", `/api/transport/my/${rows[0].id}/to`, u1, { mode: "team_bus" })).status).toBe(200);

    world.cal[0].start += HOUR;
    world.cal[0].end += HOUR;
    await syncTransport(env, cfg, Date.now());
    expect((await bus()).depart_at).toBe(start + HOUR - 90 * 60_000);
    expect(world.dms.some((d) => d.user === "U1" && d.text.includes("has moved"))).toBe(true);
    expect((await tevent()).change_note).toMatch(/Times changed/);

    world.cal.splice(0, 1); // vanished from the calendar
    await syncTransport(env, cfg, Date.now());
    await syncTransport(env, cfg, Date.now());
    expect((await tevent()).status).toBe("cancelled");
    expect(world.dms.filter((d) => d.user === "U1" && d.text.includes("cancelled")).length).toBe(1);
  });

  it("a cancelled event that comes back: bus times follow its new times and riders are told it is back on", async () => {
    const cfg = await getConfig(env);
    await syncTransport(env, cfg, Date.now());
    const id = (await tevent()).id;
    const u1 = await session("slack", "U1");
    expect((await call("PUT", `/api/transport/my/${id}/to`, u1, { mode: "team_bus" })).status).toBe(200);
    const backOn = () => world.dms.filter((d) => d.user === "U1" && d.text.includes("is back on"));

    world.cal[0].status = "cancelled";
    await syncTransport(env, cfg, Date.now());
    expect((await tevent()).status).toBe("cancelled");
    expect(world.dms.filter((d) => d.user === "U1" && d.text.includes("sign-up is cancelled")).length).toBe(1);

    // Back on the calendar, two hours later than when the bus times were worked out.
    world.cal[0].status = "confirmed";
    world.cal[0].start += 2 * HOUR;
    world.cal[0].end += 2 * HOUR;
    await syncTransport(env, cfg, Date.now());
    expect(await tevent()).toMatchObject({ status: "scheduled", start_at: start + 2 * HOUR });
    expect(await bus()).toMatchObject({ depart_at: start + 2 * HOUR - 90 * 60_000, return_at: start + 10 * HOUR + 30 * 60_000 });
    expect(await env.DB.prepare("SELECT vehicle_id FROM transport_signups WHERE user_id = 'U1' AND leg = 'to'").first()).toEqual({ vehicle_id: (await bus()).id });
    expect(backOn().length).toBe(1);
    expect(backOn()[0].text).toContain("your transport sign-up still stands");
    expect(backOn()[0].text).toContain("It has moved");
    expect(backOn()[0].text).toContain("Team bus now leaves at");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_log WHERE action = 'event_reinstated'").first()).n).toBe(1);
    // Said once.
    await syncTransport(env, cfg, Date.now());
    expect(backOn().length).toBe(1);

    // Cancelled and back at the same time: told it is back on, nothing about a move.
    world.cal[0].status = "cancelled";
    await syncTransport(env, cfg, Date.now());
    world.cal[0].status = "confirmed";
    await syncTransport(env, cfg, Date.now());
    expect(backOn().length).toBe(2);
    expect(backOn()[1].text).toContain("still stands");
    expect(backOn()[1].text).not.toContain("moved");
  });

  it("a reinstated event with messages off: bus times are still recomputed, nobody is DMed", async () => {
    await seedConfig(env, transportYaml().replace("send_messages: true", "send_messages: false"));
    const cfg = await getConfig(env);
    await syncTransport(env, cfg, Date.now());
    const id = (await tevent()).id;
    expect((await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U1"), { mode: "team_bus" })).status).toBe(200);
    world.cal[0].status = "cancelled";
    await syncTransport(env, cfg, Date.now());
    world.cal[0].status = "confirmed";
    world.cal[0].start += HOUR;
    world.cal[0].end += HOUR;
    await syncTransport(env, cfg, Date.now());
    expect((await tevent()).status).toBe("scheduled");
    expect((await bus()).depart_at).toBe(start + HOUR - 90 * 60_000);
    expect(world.dms).toEqual([]);
  });

  it("manager DMs reach admins who have the role through a Google Group: cache first, resolveRole for misses, capped", async () => {
    await seedConfig(
      env,
      transportYaml().replace("  admins: [admin@team3467.org]", "  admins: [admin@team3467.org]\n  admin_groups: [leads@team3467.org]\n  groups_act_as: admin@team3467.org"),
    );
    const cfg = await getConfig(env);
    expect(cfg.access.admin_groups).toEqual(["leads@team3467.org"]);
    await syncTransport(env, cfg, Date.now());
    const id = (await tevent()).id;
    // Gia is an admin only through the group; she has signed in to the dashboard and has a Slack account.
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES ('UGROUP', 'UGROUP', 'Gia Group', 'gia@team3467.org', 0, 0, ?1)")
      .bind(Date.now())
      .run();
    await session("google", "gia@team3467.org");
    world.groupAdmins.add("gia@team3467.org");
    const offer = async (u: string, driver: string) =>
      call("POST", `/api/transport/my/${id}/offer`, await session("slack", u), { leg: "both", driverKind: "parent", driverName: driver, driverPhone: "207-555-0101", capacity: 1 });
    const told = (u: string) => world.dms.filter((d) => d.user === u && d.text.includes("needs approval")).length;
    const stale = () => env.DB.prepare("UPDATE group_member_cache SET checked_at = ?1").bind(Date.now() - HOUR).run();

    expect((await offer("U1", "Pat Anders")).status).toBe(200);
    expect(told("UMENTOR")).toBe(1); // on the admins list
    expect(told("UGROUP")).toBe(1); // admin through the group
    expect(world.groupChecks).toEqual(["gia@team3467.org"]);

    // A fresh cache answer needs no Google call.
    expect((await offer("U2", "Sam Brown")).status).toBe(200);
    expect(told("UGROUP")).toBe(2);
    expect(world.groupChecks.length).toBe(1);

    // Many staff the cache doesn't answer for: only the cap is asked, and the known admin goes first.
    await stale();
    for (let i = 0; i < 12; i++) await session("google", `staff${i}@team3467.org`);
    world.groupChecks.length = 0;
    expect((await offer("U3", "Cy Cole")).status).toBe(200);
    expect(told("UGROUP")).toBe(3);
    expect(world.groupChecks.length).toBe(MANAGER_GROUP_CHECK_CAP);
    expect(world.groupChecks[0]).toBe("gia@team3467.org");
    expect(world.dms.every((d) => ["UMENTOR", "UGROUP"].includes(d.user) || !d.text.includes("needs approval"))).toBe(true);

    // Taken out of the group: resolveRole says no, so no DM.
    world.groupAdmins.clear();
    await stale();
    expect((await offer("U4", "Di Diaz")).status).toBe(200);
    expect(told("UGROUP")).toBe(3);
    expect(told("UMENTOR")).toBe(4);
  });

  describe("with a synced event", () => {
    let id: string;
    let cfg: any;
    beforeEach(async () => {
      cfg = await getConfig(env);
      await syncTransport(env, cfg, Date.now());
      id = (await tevent()).id;
    });

    it("capacity: two students racing for the last seat, exactly one wins", async () => {
      const b = await bus();
      const [c1, c2, c3] = [await session("slack", "U1"), await session("slack", "U2"), await session("slack", "U3")];
      expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
      const res = await Promise.all([
        call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "team_bus", vehicleId: b.id }),
        call("PUT", `/api/transport/my/${id}/to`, c3, { mode: "team_bus", vehicleId: b.id }),
      ]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
      const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_signups WHERE vehicle_id = ?1 AND leg = 'to'").bind(b.id).first();
      expect(n.n).toBe(2);
      // The other leg still has room.
      expect((await call("PUT", `/api/transport/my/${id}/from`, c3, { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
    });

    it("pending cars can't be joined; the offering student rides without taking a seat", async () => {
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      const offer = await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "parent", driverName: "Pat Anders", driverPhone: "207-555-0101", capacity: 1 });
      expect(offer.status).toBe(200);
      const my = (await offer.json()) as any;
      expect(my.events[0].myCars[0].status).toBe("pending_approval");
      expect(my.events[0].rides.to.signup).toMatchObject({ mode: "carpool" });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      expect((await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id })).status).toBe(409);
      // Managers were told it needs approval (admin has a Slack account with the same email).
      expect(world.dms.some((d) => d.user === "UMENTOR" && d.text.includes("needs approval"))).toBe(true);

      const coord = await session("google", "coord@team3467.org");
      expect((await call("POST", `/api/transport/vehicles/${car.id}/approve`, coord)).status).toBe(200);
      const join = await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id });
      expect(join.status).toBe(200);
      const ride = ((await join.json()) as any).events[0].rides.to;
      expect(ride.vehicle.seatsLeft.to).toBe(0);
      expect(ride.vehicle.riders.to.map((r: any) => r.userId).sort()).toEqual(["U1", "U2"]);
      const c3 = await session("slack", "U3");
      expect((await call("PUT", `/api/transport/my/${id}/to`, c3, { mode: "carpool", vehicleId: car.id })).status).toBe(409);
    });

    it("accepts carpool for a student-driver car", async () => {
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      const coord = await session("google", "coord@team3467.org");
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "to", driverKind: "student", driverPhone: "207-555-0199", capacity: 2 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      expect(car).toMatchObject({ driver_user_id: "U1", driver_name: "Alice Anders" });
      await call("POST", `/api/transport/vehicles/${car.id}/approve`, coord);
      expect((await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id })).status).toBe(200);
      const board = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      const v = board.vehicles.find((x: any) => x.id === car.id);
      expect(v.riders.to.map((r: any) => r.userId)).toEqual(["U2"]);
      expect(v.seatsLeft.to).toBe(1);
    });

    it("students can't change after the deadline, staff can", async () => {
      const coord = await session("google", "coord@team3467.org");
      const patch = await call("PATCH", `/api/transport/events/${id}`, coord, { deadlineAt: Date.now() - 1000 });
      expect(patch.status).toBe(200);
      const board = (await patch.json()) as any;
      expect(board.event).toMatchObject({ closed: true, deadlineOverridden: true, locked: false, modesOverridden: false });
      const c1 = await session("slack", "U1");
      expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "parent_dropoff" })).status).toBe(409);
      const assign = await call("POST", `/api/transport/events/${id}/assign`, coord, { userId: "U1", leg: "to", mode: "parent_dropoff" });
      expect(assign.status).toBe(200);
      expect(world.dms.some((d) => d.user === "U1" && d.text.includes("A mentor set your ride"))).toBe(true);
    });

    it("drive_self needs approval", async () => {
      const c1 = await session("slack", "U1");
      await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "drive_self" });
      const admin = await session("google", "admin@team3467.org");
      let board = (await (await call("GET", `/api/transport/events/${id}`, admin)).json()) as any;
      expect(board.pendingSignups.map((p: any) => p.userId)).toEqual(["U1"]);
      board = (await (await call("POST", `/api/transport/events/${id}/approve-signup`, admin, { userId: "U1", leg: "to" })).json()) as any;
      expect(board.pendingSignups).toEqual([]);
    });

    it("auth: students need a session and see only their own data; viewers can't write", async () => {
      expect((await call("GET", "/api/transport/my", null)).status).toBe(401);
      expect((await call("GET", "/api/transport/events", null)).status).toBe(401);
      // A student session is not a staff session.
      const c1 = await session("slack", "U1");
      expect((await call("GET", "/api/transport/events", c1)).status).toBe(401);
      const c2 = await session("slack", "U2");
      await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "parent_dropoff", note: "Mom" });
      const mine = (await (await call("GET", "/api/transport/my", c1)).json()) as any;
      expect(mine.events[0].rides.to.signup).toBeNull();
      expect(JSON.stringify(mine)).not.toContain("Mom");

      const viewer = await session("google", "viewer@team3467.org");
      expect((await call("GET", `/api/transport/events/${id}`, viewer)).status).toBe(200);
      expect((await call("PATCH", `/api/transport/events/${id}`, viewer, { locked: true })).status).toBe(403);
      expect((await call("POST", `/api/transport/events/${id}/parent-link`, viewer)).status).toBe(403);
      const coord = await session("google", "coord@team3467.org");
      expect((await call("PATCH", `/api/transport/events/${id}`, coord, { locked: true })).status).toBe(200);
      // Cross-site writes are blocked.
      const r = await app.request(`/api/transport/events/${id}`, { method: "PATCH", headers: { cookie: coord, origin: "https://evil.example" }, body: "{}" }, env);
      expect(r.status).toBe(403);
    });

    it("chaperones: self sign-up saves the phone, max is respected, step down works", async () => {
      const b = await bus();
      const viewer = await session("google", "viewer@team3467.org");
      const admin = await session("google", "admin@team3467.org");
      let res = await call("POST", `/api/transport/vehicles/${b.id}/chaperones`, viewer, { phone: "207-555-0111" });
      expect(res.status).toBe(200);
      const board = (await res.json()) as any;
      expect(board.me.chaperoning).toEqual([b.id]);
      expect(board.me.phone).toBe("207-555-0111");
      expect(board.vehicles[0].chaperones[0]).toMatchObject({ email: "viewer@team3467.org", phone: "207-555-0111" });
      expect((await call("POST", `/api/transport/vehicles/${b.id}/chaperones`, admin, {})).status).toBe(409);
      // A viewer can't assign or remove someone else.
      expect((await call("POST", `/api/transport/vehicles/${b.id}/chaperones`, viewer, { email: "x@team3467.org" })).status).toBe(403);
      expect((await call("DELETE", `/api/transport/vehicles/${b.id}/chaperones/admin%40team3467.org`, viewer)).status).toBe(403);
      // A literal "%" (sent as %25) is decoded once by the router, never twice into a 500.
      expect((await call("DELETE", `/api/transport/vehicles/${b.id}/chaperones/${encodeURIComponent("50%zz@team3467.org")}`, viewer)).status).toBe(403);
      res = await call("DELETE", `/api/transport/vehicles/${b.id}/chaperones/viewer%40team3467.org`, viewer);
      expect(res.status).toBe(200);
      expect((await call("POST", `/api/transport/vehicles/${b.id}/chaperones`, admin, {})).status).toBe(200);
    });

    it("chaperone check DMs managers about buses without a chaperone, once", async () => {
      expect(await runChaperoneCheck(env, cfg, start - 2 * DAY)).toBe(1);
      expect(await runChaperoneCheck(env, cfg, start - 2 * DAY)).toBe(0);
    });

    it("pairs slip states from Windup Attendance", async () => {
      // Link an attendance event (competition type requires slips).
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR });
      await syncTransport(env, cfg, Date.now());
      expect((await tevent()).event_id).toBe(evId);
      const now = Date.now();
      await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U1', 'verified', ?2), (?1, 'U2', 'submitted', ?2)").bind(evId, now).run();
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, is_bot, deleted, updated_at) VALUES ('U9', 'u9', 'Guest Nine', 0, 0, ?1)").bind(now).run();
      const coord = await session("google", "coord@team3467.org");
      for (const u of ["U1", "U2", "U3", "U9"]) await call("POST", `/api/transport/events/${id}/assign`, coord, { userId: u, leg: "to", mode: "parent_dropoff" });
      const board = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      const slips = Object.fromEntries(board.buckets.to[0].people.map((p: any) => [p.userId, p.slip]));
      expect(slips).toEqual({ U1: "verified", U2: "submitted", U3: "missing", U9: "not_required" });
      expect(board.event.counts.slipsMissing).toBe(1);
      expect(board.noAnswer.to.map((p: any) => p.userId)).toEqual(["U4"]);
    });

    it("RSVP not attending frees the seat and tells the driver; attending prompts", async () => {
      const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR });
      await syncTransport(env, cfg, Date.now());
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0101", capacity: 1 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      await env.DB.prepare("UPDATE transport_vehicles SET status = 'open' WHERE id = ?1").bind(car.id).run();
      expect((await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id })).status).toBe(200);
      await onRsvpChange(env, { eventId: evId, userId: "U2", status: "not_attending", previous: "attending" });
      expect(await env.DB.prepare("SELECT * FROM transport_signups WHERE user_id = 'U2'").first()).toBeNull();
      expect(world.dms.some((d) => d.user === "U1" && d.text.includes("Ben Brown won't be at"))).toBe(true);

      await onRsvpChange(env, { eventId: evId, userId: "U3", status: "attending", previous: null });
      expect(world.dms.some((d) => d.user === "U3" && d.text.includes("How are you getting"))).toBe(true);
    });

    it("parent link: valid, rotated, revoked, expired; hides unanswered students, Slack ids and student phones", async () => {
      const coord = await session("google", "coord@team3467.org");
      const [c1, c2] = [await session("slack", "U1"), await session("slack", "U2")];
      await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "both", driverKind: "student", driverPhone: "207-555-0199", capacity: 2 });
      const car = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'car'").first();
      await call("POST", `/api/transport/vehicles/${car.id}/approve`, coord);
      await call("PUT", `/api/transport/my/${id}/to`, c2, { mode: "carpool", vehicleId: car.id });
      await call("POST", `/api/transport/events/${id}/assign`, coord, { userId: "U3", leg: "to", mode: "drive_self" });

      const r = await call("POST", `/api/transport/events/${id}/parent-link`, coord);
      const { url, board } = (await r.json()) as any;
      expect(board.parentLink).toMatchObject({ active: true, viewCount: 0 });
      const path = new URL(url).pathname;
      const page = await app.request(path, {}, env);
      expect(page.status).toBe(200);
      expect(page.headers.get("x-robots-tag")).toContain("noindex");
      expect(page.headers.get("referrer-policy")).toBe("no-referrer");
      const html = await page.text();
      expect(html).toContain("Ben Brown");
      expect(html).toContain("Alice Anders");
      expect(html).toContain("Cara Cole"); // drives herself
      expect(html).not.toContain("Dan Diaz"); // no answer
      expect(html).not.toMatch(/U[1-4]|UMENTOR/);
      expect(html).not.toContain("555-0199");
      expect(html).toContain('name="robots" content="noindex');

      await seedConfig(env, transportYaml({ showStudentPhone: true }));
      expect(await (await app.request(path, {}, env)).text()).toContain("555-0199");

      // Rotate: the old link stops working.
      const r2 = (await (await call("POST", `/api/transport/events/${id}/parent-link`, coord)).json()) as any;
      expect((await app.request(path, {}, env)).status).toBe(404);
      const path2 = new URL(r2.url).pathname;
      expect((await app.request(path2, {}, env)).status).toBe(200);
      const b2 = (await (await call("GET", `/api/transport/events/${id}`, coord)).json()) as any;
      expect(b2.parentLink.viewCount).toBe(1);
      // Revoke.
      await call("DELETE", `/api/transport/events/${id}/parent-link`, coord);
      expect((await app.request(path2, {}, env)).status).toBe(404);
      // Expired.
      const r3 = (await (await call("POST", `/api/transport/events/${id}/parent-link`, coord)).json()) as any;
      await env.DB.prepare("UPDATE transport_events SET end_at = ?2 WHERE id = ?1").bind(id, Date.now() - 4 * DAY).run();
      expect((await app.request(new URL(r3.url).pathname, {}, env)).status).toBe(404);
      expect((await app.request("/p/not-a-real-token-at-all", {}, env)).status).toBe(404);
    });

    it("manifest CSV lists riders with slip and driver", async () => {
      const coord = await session("google", "coord@team3467.org");
      const b = await bus();
      await call("POST", `/api/transport/events/${id}/assign`, coord, { userId: "U1", leg: "to", mode: "team_bus", vehicleId: b.id });
      const res = await call("GET", `/api/transport/events/${id}/manifest.csv`, coord);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain("vehicle,leg,departs,rider,slip,driver/chaperone,phone");
      expect(text).toContain("Team bus,to,");
      expect(text).toContain("Alice Anders");
    });

    it("announces once and sends each reminder once to students without an answer", async () => {
      expect(await runAnnounce(env, cfg, Date.now())).toBe(4);
      expect(await runAnnounce(env, cfg, Date.now())).toBe(0);
      const c1 = await session("slack", "U1");
      await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "parent_dropoff" });
      await call("PUT", `/api/transport/my/${id}/from`, c1, { mode: "parent_dropoff" });
      // Deadline = start - 2d; reminder at deadline - 3d.
      const at = start - 5 * DAY + 1000;
      expect(await runReminders(env, cfg, at)).toBe(3);
      expect(await runReminders(env, cfg, at + HOUR)).toBe(0);
      expect(await runReminders(env, cfg, start - 6 * DAY)).toBe(0);
    });

    it("Slack pick modal signs up and reports a full bus inline", async () => {
      const b = await bus();
      const sub = (user: string) => ({
        type: "view_submission",
        user: { id: user },
        view: { callback_id: VIEW_PICK, private_metadata: JSON.stringify({ t: id, m: "team_bus" }), state: { values: { pick_to: { v: { selected_option: { value: String(b.id) } } } } } },
      });
      const ctx = undefined as any;
      expect(await slackViews[VIEW_PICK]({ env, ctx, payload: sub("U1") })).toBeNull();
      expect(await slackViews[VIEW_PICK]({ env, ctx, payload: sub("U2") })).toBeNull();
      const r: any = await slackViews[VIEW_PICK]({ env, ctx, payload: sub("U3") });
      expect(r.response_action).toBe("errors");
      expect(r.errors.pick_to).toMatch(/full/);
      expect(world.dms.some((d) => d.user === "U1" && d.text.includes("You're signed up"))).toBe(true);
    });
  });

  describe("transport.send_messages off (testing mode)", () => {
    it("sends no Slack message at all and holds announcements until messages are switched on", async () => {
      await seedConfig(env, transportYaml().replace("send_messages: true", "send_messages: false"));
      const cfg = await getConfig(env);
      expect(cfg.transport.send_messages).toBe(false);
      await syncTransport(env, cfg, Date.now());
      const id = (await tevent()).id;
      // Every scheduled job, at several times up to the event.
      for (const at of [Date.now(), start - 5 * DAY + 1000, start - 3 * DAY, start - DAY + 12 * HOUR]) {
        for (const j of transportApp.jobs!) await j.run({ env, cfg, now: new Date(at), summary: { errors: [] } as any });
      }
      // Student sign-up through the dashboard and the RSVP hook.
      const c1 = await session("slack", "U1");
      expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus" })).status).toBe(200);
      await onRsvpChange(env, { eventId: "none", userId: "U2", status: "attending", previous: null });
      // Calendar moves and cancellation.
      world.cal[0].start += HOUR;
      world.cal[0].end += HOUR;
      await syncTransport(env, cfg, Date.now());
      expect(world.dms).toEqual([]);
      expect((await tevent()).announced_at).toBeNull();

      // Switched on: the announcement still goes out (nothing was marked as sent while quiet).
      await seedConfig(env, transportYaml());
      const on = await getConfig(env);
      expect(await runAnnounce(env, on, Date.now())).toBeGreaterThan(0);
      expect(world.dms.length).toBeGreaterThan(0);
    });
  });

  it("all-day events use the template's time of day for bus departures", async () => {
    const cfg = await getConfig(env);
    // Apr 14–16, 2027 (exclusive end Apr 17), America/New_York.
    const t = templateTimes(cfg, "bus", { start_at: Date.parse("2027-04-14T04:00:00Z"), end_at: Date.parse("2027-04-17T04:00:00Z"), all_day: 1 });
    expect(t).toEqual({ depart_at: Date.parse("2027-04-14T10:00:00Z"), return_at: Date.parse("2027-04-16T22:00:00Z") });
    const timed = templateTimes(cfg, "bus", { start_at: start, end_at: start + HOUR, all_day: 0 });
    expect(timed).toEqual({ depart_at: start - 90 * 60_000, return_at: start + HOUR + 30 * 60_000 });
  });
});
