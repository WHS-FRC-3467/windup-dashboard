import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import { getConfig } from "../src/config/load";
import { transportApp } from "../src/apps/transport/index";
import { transportMcpTools, scrub } from "../src/apps/transport/mcp";
import { checkRegistry } from "../src/apps/index";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const YAML =
  TEST_CONFIG_YAML +
  `
hub:
  apps:
    transport: { enabled: true }
transport:
  send_messages: true
  pickup_locations:
    - { id: whs, name: "Windham High School" }
  bus_templates:
    - id: bus
      label: Team bus
      capacity: 2
      depart: { location: whs, before_start: 90m }
      return: { after_end: 30m }
      chaperones: { min: 1, max: 2 }
  rules:
    - id: comp
      match: { title_contains: [competition] }
      buses: [bus]
      deadline_before: 2d
`;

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

function tool(name: string) {
  const t = transportMcpTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

/** No emails, phone numbers, parent tokens or private addresses in a tool's output. */
function expectPrivate(out: unknown) {
  const s = JSON.stringify(out);
  expect(s).not.toMatch(/@/);
  // The seeded phone numbers, in any formatting. Not a bare /555/: millisecond
  // timestamps in the output can contain "555" by chance.
  expect(s).not.toMatch(/(?<!\d)\(?207\)?[-\s.]*555[-\s.]?0\d{3}(?!\d)/);
  for (const phone of ["207-555-0123", "207-555-0456", "207-555-0777", "207 555 0100", "207-555-0199"]) {
    expect(s).not.toContain(phone);
  }
  expect(s).not.toMatch(/token|\/p\//i);
  expect(s).not.toContain("12 Elm Street");
  expect(s).not.toContain("avatar");
}

describe("transport MCP tools", () => {
  let env: any;
  let ctx: any;
  let fetchMock: ReturnType<typeof vi.fn>;
  let teventId: string;
  let attId: string;
  let busId: number;
  let carId: number;
  let pendingCarId: number;
  let start: number;

  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const t = tool(name);
    return (await t.run(ctx, t.input.parse(args))) as any;
  };

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, YAML);
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const now = Date.now();
    start = now + 5 * DAY;
    const users: [string, string][] = [
      ["U1", "Alice Anders"],
      ["U2", "Ben Brown"],
      ["U3", "Cara Cole"],
      ["U4", "Dan Diaz"],
      ["U5", "Ben Bishop"],
    ];
    for (const [id, name] of users) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, avatar_url, is_bot, deleted, updated_at) VALUES (?1, ?1, ?2, ?3, ?4, 0, 0, ?5)")
        .bind(id, name, `${id.toLowerCase()}@student.example.com`, `https://avatars.example/${id}.png`, now)
        .run();
      await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(id).run();
    }
    attId = await insertEvent(env, { type_id: "competition", title: "District Competition", start_at: start, end_at: start + 8 * HOUR });
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U1', 'verified', ?2)").bind(attId, now).run();
    await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U5', 'not_attending', ?2, ?2)").bind(attId, now).run();

    teventId = "te_1";
    await env.DB.prepare(
      `INSERT INTO transport_events (id, calendar_id, gcal_event_id, rule_id, event_id, title, location, start_at, end_at, created_at, updated_at)
       VALUES (?1, 'cal@test', 'g1', 'comp', ?2, 'District Competition', 'Big Arena', ?3, ?4, ?5, ?5)`,
    )
      .bind(teventId, attId, start, start + 8 * HOUR, now)
      .run();
    const vehicle = async (cols: Record<string, unknown>) => {
      const row = { tevent_id: teventId, created_at: now, updated_at: now, ...cols };
      const keys = Object.keys(row);
      const r = await env.DB.prepare(`INSERT INTO transport_vehicles (${keys.join(",")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(",")})`)
        .bind(...Object.values(row))
        .run();
      return Number(r.meta.last_row_id);
    };
    busId = await vehicle({
      kind: "bus",
      label: "Team bus",
      leg: "both",
      capacity: 2,
      depart_at: start - 90 * 60_000,
      return_at: start + 8.5 * HOUR,
      depart_location: "Windham High School",
      template_id: "bus",
      notes: "Questions? Call 207-555-0199 or mail bus@team3467.org",
    });
    carId = await vehicle({
      kind: "car",
      label: "Cara's car",
      leg: "to",
      capacity: 3,
      depart_at: start - HOUR,
      depart_location: "12 Elm Street",
      driver_kind: "parent",
      driver_name: "Pat Cole",
      driver_phone: "207-555-0123",
      offered_by: "U3",
    });
    pendingCarId = await vehicle({ kind: "car", label: "Dan's car", leg: "both", capacity: 2, driver_kind: "student", driver_user_id: "U4", driver_phone: "207-555-0456", offered_by: "U4", status: "pending_approval" });
    await env.DB.prepare("INSERT INTO transport_chaperones (vehicle_id, person, name, phone, signed_up_at) VALUES (?1, 'mona@team3467.org', NULL, '207-555-0777', ?2)").bind(busId, now).run();
    await env.DB.prepare("INSERT INTO mentor_profiles (email, name, phone, updated_at) VALUES ('mona@team3467.org', 'Mona Mentor', '207-555-0777', ?1)").bind(now).run();
    const signup = (u: string, leg: string, mode: string, vid: number | null, extra: Record<string, unknown> = {}) => {
      const row: Record<string, unknown> = { tevent_id: teventId, user_id: u, leg, mode, vehicle_id: vid, approved_at: now, created_at: now, updated_at: now, ...extra };
      const keys = Object.keys(row);
      return env.DB.prepare(`INSERT INTO transport_signups (${keys.join(",")}) VALUES (${keys.map((_, i) => `?${i + 1}`).join(",")})`)
        .bind(...Object.values(row))
        .run();
    };
    await signup("U1", "to", "team_bus", busId);
    await signup("U1", "from", "team_bus", busId);
    await signup("U2", "to", "team_bus", busId);
    await signup("U3", "to", "carpool", carId);
    await signup("U3", "from", "parent_dropoff", null, { note: "Mom picks me up, text 207 555 0100" });
    await signup("U4", "to", "team_bus", busId, { waitlisted_at: now });
    await signup("U4", "from", "drive_self", null, { approved_at: null });
    await env.DB.prepare("INSERT INTO parent_links (token_hash, tevent_id, created_by, created_at) VALUES ('hash123', ?1, 'admin@team3467.org', ?2)").bind(teventId, now).run();

    ctx = { env, cfg: await getConfig(env), caller: { email: "v@example.com", name: "Vic", role: "mentor" }, waitUntil: () => {} };
  });
  afterEach(() => vi.unstubAllGlobals());

  it("are registered on the app, read-only and named transport_*", () => {
    expect(transportApp.mcpTools).toBe(transportMcpTools);
    expect(transportMcpTools.map((t) => t.name).sort()).toEqual([
      "transport_get_event",
      "transport_get_roll_call",
      "transport_list_events",
      "transport_needs_attention",
      "transport_person",
    ]);
    for (const t of transportMcpTools) {
      expect(t.access).toBe("read");
      expect(t.name.startsWith("transport_")).toBe(true);
      for (const [k, f] of Object.entries(t.input.shape)) expect((f as any).description, `${t.name}.${k}`).toBeTruthy();
    }
    expect(() => checkRegistry([transportApp])).not.toThrow();
  });

  it("transport_list_events: upcoming events with counts", async () => {
    const out = await run("transport_list_events");
    expect(out.events).toHaveLength(1);
    const e = out.events[0];
    expect(e).toMatchObject({ eventId: teventId, title: "District Competition", status: "scheduled", attendanceEventId: attId });
    expect(e.startAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*-0[45]:00$/);
    expect(e.vehicles).toEqual({ buses: 1, cars: 1, carsAwaitingApproval: 1, shuttles: 0 });
    expect(e.waitlisted).toBe(1);
    expect(e.counts.answered).toBe(4);
    expect(e.counts.busesWithoutChaperone).toBe(0);
    expectPrivate(out);

    // Past and cancelled events are hidden unless asked for.
    await env.DB.prepare("UPDATE transport_events SET status = 'cancelled'").run();
    expect((await run("transport_list_events")).events).toHaveLength(0);
    expect((await run("transport_list_events", { includeCancelled: true })).events).toHaveLength(1);
  });

  it("transport_get_event: the ride board without contact details", async () => {
    const out = await run("transport_get_event", { eventId: teventId });
    expect(out.event.eventId).toBe(teventId);
    const bus = out.vehicles.find((v: any) => v.vehicleId === busId);
    expect(bus.riders.to.map((p: any) => p.name)).toEqual(["Alice Anders", "Ben Brown"]);
    expect(bus.riders.to[0]).toEqual({ name: "Alice Anders", slackUserId: "U1", slip: "verified" });
    expect(bus.waitlist.to.map((p: any) => p.slackUserId)).toEqual(["U4"]);
    expect(bus.seatsLeft).toEqual({ to: 0, from: 1 });
    expect(bus.chaperones).toEqual({ names: ["Mona Mentor"], min: 1, max: 2 });
    expect(bus.departFrom).toBe("Windham High School");
    expect(bus.notes).toBe("Questions? Call [phone removed] or mail [email removed]");
    const car = out.vehicles.find((v: any) => v.vehicleId === carId);
    expect(car.driver).toMatchObject({ name: "Pat Cole", kind: "parent" });
    expect(car.departFrom).toBeNull(); // a home address, not a team pickup spot
    expect(car.offeredBy).toEqual({ name: "Cara Cole", slackUserId: "U3" });
    expect(out.otherArrangements.from[0].mode).toBe("Parent drop-off / pick-up");
    expect(out.otherArrangements.from[0].people.items[0].note).toBe("Mom picks me up, text [phone removed]");
    expect(out.needsAttention.noAnswer.to.items.map((p: any) => p.slackUserId)).toEqual([]); // U5 declined; others answered
    expect(out.needsAttention.noAnswer.from.items.map((p: any) => p.slackUserId)).toEqual(["U2"]);
    expect(out.needsAttention.pendingRiderApprovals.items).toEqual([expect.objectContaining({ slackUserId: "U4", leg: "from", mode: "Driving myself" })]);
    expect(out.needsAttention.pendingCarApprovals.items).toEqual([expect.objectContaining({ vehicleId: pendingCarId, driver: "Dan Diaz" })]);
    expect(out.parentPageActive).toBe(true);
    expectPrivate(out);

    // The linked attendance event id works too; unknown ids are a clear error.
    expect((await run("transport_get_event", { eventId: attId })).event.eventId).toBe(teventId);
    await expect(run("transport_get_event", { eventId: "nope" })).rejects.toThrow(/transport_list_events/);
  });

  it("transport_person: one student's rides; ambiguous names return candidates", async () => {
    const amb = await run("transport_person", { person: "ben" });
    expect(amb.found).toBe(false);
    expect(amb.candidates.map((c: any) => c.slackUserId).sort()).toEqual(["U2", "U5"]);
    expectPrivate(amb);

    const out = await run("transport_person", { person: "cara" });
    expect(out.found).toBe(true);
    expect(out.person).toEqual({ name: "Cara Cole", slackUserId: "U3" });
    const e = out.events[0];
    expect(e.rides.to).toMatchObject({ mode: "Carpool", vehicle: { vehicleId: carId, label: "Cara's car", departFrom: null, driver: "Pat Cole" } });
    expect(e.rides.from).toMatchObject({ mode: "Parent drop-off / pick-up", vehicle: null, note: "Mom picks me up, text [phone removed]" });
    expect(e.carsOffered).toEqual([expect.objectContaining({ vehicleId: carId, label: "Cara's car" })]);
    expect(e.slip).toBe("missing");
    expectPrivate(out);

    const dan = await run("transport_person", { person: "U4" });
    expect(dan.events[0].rides.to).toMatchObject({ waitlisted: true, waitlistPosition: 1 });
    expect(dan.events[0].rides.from).toMatchObject({ approved: false, mode: "Driving myself" });
    expect((await run("transport_person", { person: "Zed Nobody" })).found).toBe(false);
  });

  it("transport_needs_attention: open gaps across upcoming events", async () => {
    const out = await run("transport_needs_attention");
    expect(out.events).toHaveLength(1);
    const e = out.events[0];
    expect(e.waitlisted.items).toEqual([expect.objectContaining({ slackUserId: "U4", vehicleId: busId, leg: "to", position: 1 })]);
    expect(e.busesNeedingChaperones).toEqual([]);
    expect(e.ridersWithSlipProblems.items.map((p: any) => p.slackUserId).sort()).toEqual(["U2", "U3", "U4"]);
    expectPrivate(out);

    await env.DB.prepare("DELETE FROM transport_chaperones").run();
    const again = await run("transport_needs_attention", { eventId: teventId });
    expect(again.events[0].busesNeedingChaperones).toEqual([{ vehicleId: busId, label: "Team bus", have: 0, min: 1 }]);
    // Outside the window: nothing listed.
    expect((await run("transport_needs_attention", { withinDays: 1 })).events).toHaveLength(0);
  });

  it("transport_get_roll_call: who is on board", async () => {
    await env.DB.prepare("INSERT INTO transport_boarding (vehicle_id, user_id, leg, boarded_at, boarded_by) VALUES (?1, 'U1', 'to', ?2, 'mona@team3467.org')")
      .bind(busId, Date.now())
      .run();
    const out = await run("transport_get_roll_call", { vehicleId: busId });
    expect(out.leg).toBe("to");
    expect(out.onBoard).toBe(1);
    expect(out.missing).toBe(1);
    expect(out.riders.items.map((r: any) => [r.slackUserId, r.onBoard])).toEqual([
      ["U1", true],
      ["U2", false],
    ]);
    expectPrivate(out);
    expect((await run("transport_get_roll_call", { vehicleId: busId, leg: "from" })).riders.items.map((r: any) => r.slackUserId)).toEqual(["U1"]);
    await expect(run("transport_get_roll_call", { vehicleId: carId, leg: "from" })).rejects.toThrow();
    await expect(run("transport_get_roll_call", { vehicleId: 9999 })).rejects.toThrow(/transport_get_event/);
  });

  it("list tools run a fixed number of D1 statements however many events there are", async () => {
    const measure = async () => {
      const c = countStatements(env);
      try {
        const list = await run("transport_list_events");
        const listCount = c.count;
        const gaps = await run("transport_needs_attention");
        return { events: list.events.length, list: listCount, gapEvents: gaps.eventsChecked, gaps: c.count - listCount };
      } finally {
        c.stop();
      }
    };
    const one = await measure();
    expect(one).toMatchObject({ events: 1, gapEvents: 1 });
    const now = Date.now();
    for (let i = 2; i <= 10; i++) {
      await env.DB.prepare(
        `INSERT INTO transport_events (id, calendar_id, gcal_event_id, rule_id, title, location, start_at, end_at, created_at, updated_at)
         VALUES (?1, 'cal@test', ?1, 'comp', ?2, 'Big Arena', ?3, ?4, ?5, ?5)`,
      )
        .bind(`te_${i}`, `Competition ${i}`, start + i * HOUR, start + (i + 8) * HOUR, now)
        .run();
      const r = await env.DB.prepare("INSERT INTO transport_vehicles (tevent_id, kind, label, leg, capacity, template_id, created_at, updated_at) VALUES (?1, 'bus', 'Team bus', 'both', 2, 'bus', ?2, ?2)")
        .bind(`te_${i}`, now)
        .run();
      await env.DB.prepare("INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, approved_at, created_at, updated_at) VALUES (?1, 'U2', 'to', 'team_bus', ?2, ?3, ?3, ?3)")
        .bind(`te_${i}`, Number(r.meta.last_row_id), now)
        .run();
    }
    const ten = await measure();
    expect(ten).toMatchObject({ events: 10, gapEvents: 10 });
    expect(ten.list).toBe(one.list);
    expect(ten.gaps).toBe(one.gaps);
    expect(ten.list).toBeLessThan(25);
    expect(ten.gaps).toBeLessThan(25);
  });

  it("change nothing and never call Slack", async () => {
    const snapshot = async () =>
      JSON.stringify(
        await Promise.all(
          ["transport_events", "transport_vehicles", "transport_signups", "transport_log", "responses", "transport_boarding", "parent_links"].map(
            async (t) => (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results,
          ),
        ),
      );
    const before = await snapshot();
    await run("transport_list_events", { includeRecent: true, includeCancelled: true, includeDisabled: true });
    await run("transport_get_event", { eventId: teventId });
    await run("transport_person", { person: "U4" });
    await run("transport_needs_attention");
    await run("transport_get_roll_call", { vehicleId: busId });
    expect(await snapshot()).toBe(before);
    expect(fetchMock.mock.calls.some((c) => String(typeof c[0] === "string" ? c[0] : (c[0] as any).url).includes("slack.com"))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("scrub removes emails and phone numbers but keeps dates", () => {
    expect(scrub("ride 2026-11-19, call (207) 555-0100 or a@b.co")).toBe("ride 2026-11-19, call [phone removed] or [email removed]");
    expect(scrub(null)).toBeNull();
  });
});
