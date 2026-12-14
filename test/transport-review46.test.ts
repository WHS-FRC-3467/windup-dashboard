/** Windup Transport: the server-side fixes from the review (#46). */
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

// Fan-out DMs are queued in the DM outbox; here they are sent as soon as they are queued.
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
import { staffEmailForSlack } from "../src/auth/staffSlack";
import { syncTransport } from "../src/apps/transport/sync";
import { onRsvpChange, runChaperoneCheck } from "../src/apps/transport/jobs";
import { slackViews } from "../src/apps/transport/slack";
import { VIEW_PICK } from "../src/apps/transport/notify";
import { getConfig } from "../src/config/load";

const DAY = 86_400_000;
const HOUR = 3_600_000;

const YAML =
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
  rules:
    - id: comp
      match: { title_contains: [competition] }
      buses: [bus]
      deadline_before: 2d
`;

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

function fakeWorld() {
  const dms: { user: string; text: string }[] = [];
  const cal: { id: string; summary: string; start: number; end: number }[] = [];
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
            status: "confirmed",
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

const app = new Hono();
app.route("/api/transport", transportApp.api! as any);

describe("Windup Transport review fixes (#46)", () => {
  let env: any;
  let world: ReturnType<typeof fakeWorld>;
  let start: number;
  let cfg: any;
  let id: string;
  let tz: string;

  async function session(kind: "google" | "slack", subject: string): Promise<string> {
    const sid = `s_${kind}_${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(sid, kind, subject, null, Date.now(), Date.now() + DAY)
      .run();
    return kind === "google" ? `att_dash=${sid}` : `att_student=${sid}`;
  }
  async function call(method: string, path: string, cookie: string | null, body?: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  }
  const bus = (): Promise<any> => env.DB.prepare("SELECT * FROM transport_vehicles WHERE kind = 'bus'").first();
  const signup = (u: string, leg: string): Promise<any> => env.DB.prepare("SELECT * FROM transport_signups WHERE user_id = ?1 AND leg = ?2").bind(u, leg).first();
  const admin = () => session("google", "admin@team3467.org");
  const sentTo = (u: string, text: string) => world.dms.filter((d) => d.user === u && d.text.includes(text));
  /** Link an Attendance event (posted to Slack) to the transport event. */
  async function linkEvent(): Promise<string> {
    const evId = await insertEvent(env, { type_id: "competition", title: "District Competition", calendar_id: "cal@test", gcal_event_id: "g1", start_at: start, end_at: start + 8 * HOUR, published_at: Date.now() });
    await syncTransport(env, cfg, Date.now());
    return evId;
  }

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, YAML);
    world = fakeWorld();
    cfg = await getConfig(env);
    tz = cfg.timezone;
    const now = Date.now();
    for (const [uid, name, email] of [
      ["U1", "Alice <Anders>", null],
      ["U2", "Ben Brown", null],
      ["U3", "Cara Cole", null],
      ["U4", "Dan Diaz", null],
      ["UMENTOR", "Mona Mentor", "admin@team3467.org"],
    ]) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?2, ?3, 0, 0, ?4)").bind(uid, name, email, now).run();
    }
    for (const u of ["U1", "U2", "U3", "U4"]) await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(u).run();
    start = DateTime.fromMillis(now, { zone: tz }).plus({ days: 10 }).set({ hour: 9, minute: 0, second: 0, millisecond: 0 }).toMillis();
    world.cal.push({ id: "g1", summary: "District Competition", start, end: start + 8 * HOUR });
    await syncTransport(env, cfg, now);
    id = ((await env.DB.prepare("SELECT id FROM transport_events").first()) as any).id;
  });
  afterEach(() => vi.unstubAllGlobals());

  it("1: staff can't cut a vehicle's capacity below its seated riders, and capacity 0 is refused", async () => {
    const b = await bus();
    for (const u of ["U1", "U2"]) expect((await call("PUT", `/api/transport/my/${id}/to`, await session("slack", u), { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
    const a = await admin();
    const res = await call("PATCH", `/api/transport/vehicles/${b.id}`, a, { capacity: 1 });
    expect(res.status).toBe(409);
    const body = (await res.json()) as any;
    expect(body.error).toBe("below_riders");
    expect(body.message).toContain("2 students are already riding");
    expect((await bus()).capacity).toBe(2);
    expect((await call("PATCH", `/api/transport/vehicles/${b.id}`, a, { capacity: 0 })).status).toBe(400);
    expect((await call("POST", `/api/transport/events/${id}/vehicles`, a, { kind: "car", label: "Van", leg: "both", capacity: 0 })).status).toBe(400);
    // Down to exactly the seated riders is fine, and so is a leg nobody rides yet.
    expect((await call("PATCH", `/api/transport/vehicles/${b.id}`, a, { capacity: 2, label: "Bus A" })).status).toBe(200);
  });

  it("2: Slack pick modal keeps the saved leg, runs its follow-up and says which leg failed", async () => {
    const evId = await linkEvent();
    const b = await bus();
    // The way home is full.
    for (const u of ["U1", "U2"]) expect((await call("PUT", `/api/transport/my/${id}/from`, await session("slack", u), { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
    const sel = (v: number) => ({ v: { selected_option: { value: String(v) } } });
    const sub = { type: "view_submission", user: { id: "U3" }, view: { callback_id: VIEW_PICK, private_metadata: JSON.stringify({ t: id, m: "team_bus" }), state: { values: { pick_to: sel(b.id), pick_from: sel(b.id) } } } };
    const out: any = await slackViews[VIEW_PICK]({ env, ctx: undefined as any, payload: sub });
    expect(out.response_action).toBe("errors");
    expect(out.errors.pick_from).toMatch(/^Getting there is saved\. Getting home wasn't: .*full/);
    expect(await signup("U3", "to")).toMatchObject({ vehicle_id: b.id });
    expect(await signup("U3", "from")).toBeNull();
    // Follow-up ran for the saved leg: attending recorded, confirmation DM naming the failed leg.
    expect(((await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = 'U3'").bind(evId).first()) as any).status).toBe("attending");
    expect(sentTo("U3", "Getting home wasn't saved")).toHaveLength(1);
    // Nothing saved: a plain error, no follow-up.
    const sub2 = { ...sub, user: { id: "U4" }, view: { ...sub.view, state: { values: { pick_from: sel(b.id) } } } };
    const out2: any = await slackViews[VIEW_PICK]({ env, ctx: undefined as any, payload: sub2 });
    expect(out2.errors.pick_from).not.toContain("saved");
    expect(world.dms.filter((d) => d.user === "U4")).toHaveLength(0);
  });

  it("3: a second live offer for the same event and leg is refused (guard in the insert)", async () => {
    const c1 = await session("slack", "U1");
    const offer = (leg: string) => call("POST", `/api/transport/my/${id}/offer`, c1, { leg, driverKind: "parent", driverName: "Pat Anders", driverPhone: "207-555-0101", capacity: 3 });
    const [a, b] = await Promise.all([offer("both"), offer("both")]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const refused = a.status === 409 ? a : b;
    expect(((await refused.json()) as any).error).toBe("already_offered");
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM transport_vehicles WHERE offered_by = 'U1'").first()) as any).n).toBe(1);
    // Managers were asked to approve once.
    expect(sentTo("UMENTOR", "needs approval")).toHaveLength(1);
    expect((await offer("to")).status).toBe(409);
    // Cancel it: a new offer is fine; separate cars for each way are fine too.
    const car = (await env.DB.prepare("SELECT id FROM transport_vehicles WHERE offered_by = 'U1'").first()) as any;
    expect((await call("DELETE", `/api/transport/my/${id}/offer/${car.id}`, c1)).status).toBe(200);
    expect((await offer("to")).status).toBe(200);
    expect((await offer("from")).status).toBe(200);
  });

  it("4: a student who said they're not attending can't take a ride; staff still can assign them", async () => {
    const evId = await linkEvent();
    await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U2', 'not_attending', ?2, ?2)").bind(evId, Date.now()).run();
    const c2 = await session("slack", "U2");
    const b = await bus();
    for (const [path, body] of [
      [`/api/transport/my/${id}/to`, { mode: "team_bus", vehicleId: b.id }],
      [`/api/transport/my/${id}/offer`, { leg: "both", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0102", capacity: 3 }],
    ] as const) {
      const res = await call(path.endsWith("offer") ? "POST" : "PUT", path, c2, body);
      expect(res.status).toBe(409);
      expect((await res.json()) as any).toMatchObject({ error: "not_attending", message: expect.stringContaining("Change your attendance answer") });
    }
    expect(await signup("U2", "to")).toBeNull();
    expect((await call("POST", `/api/transport/events/${id}/assign`, await admin(), { userId: "U2", leg: "to", mode: "team_bus", vehicleId: b.id })).status).toBe(200);
  });

  it("5: the chaperone alert fires when a bus is short inside 3 days, once per shortage, and re-arms", async () => {
    const b = await bus();
    const at = start - 2 * DAY;
    const addChap = () => env.DB.prepare("INSERT INTO transport_chaperones (vehicle_id, person, name, phone, signed_up_at) VALUES (?1, 'viewer@team3467.org', 'Vic', NULL, ?2)").bind(b.id, at).run();
    const dropChap = () => env.DB.prepare("DELETE FROM transport_chaperones WHERE vehicle_id = ?1").bind(b.id).run();
    const alerts = () => sentTo("UMENTOR", "needs chaperones").length;
    // Covered at the 3-day mark: no alert, nothing recorded.
    await addChap();
    expect(await runChaperoneCheck(env, cfg, start - 3 * DAY + HOUR)).toBe(0);
    // Loses the chaperone later: alerts, then stays quiet on the next ticks.
    await dropChap();
    expect(await runChaperoneCheck(env, cfg, at)).toBeGreaterThan(0);
    expect(alerts()).toBe(1);
    expect(await runChaperoneCheck(env, cfg, at + 5 * 60_000)).toBe(0);
    expect(alerts()).toBe(1);
    // Covered again (re-armed), then short again: a new alert.
    await addChap();
    expect(await runChaperoneCheck(env, cfg, at + 10 * 60_000)).toBe(0);
    await dropChap();
    await runChaperoneCheck(env, cfg, at + 15 * 60_000);
    expect(alerts()).toBe(2);
    // More than 3 days out: nothing.
    expect(await runChaperoneCheck(env, cfg, start - 4 * DAY)).toBe(0);
  });

  it("6: students and staff can clear a leg; the seat goes to the next waiter, who is told", async () => {
    const b = await bus();
    const c = Object.fromEntries(await Promise.all(["U1", "U2", "U3", "U4"].map(async (u) => [u, await session("slack", u)])));
    for (const u of ["U1", "U2"]) await call("PUT", `/api/transport/my/${id}/to`, c[u], { mode: "team_bus", vehicleId: b.id });
    for (const u of ["U3", "U4"]) await call("PUT", `/api/transport/my/${id}/to`, c[u], { mode: "team_bus", vehicleId: b.id, waitlist: true });
    const res = await call("DELETE", `/api/transport/my/${id}/to`, c.U1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await signup("U1", "to")).toBeNull();
    expect((await signup("U3", "to")).waitlisted_at).toBeNull();
    expect(sentTo("U3", "A seat opened up")).toHaveLength(1);
    expect(((await env.DB.prepare("SELECT actor FROM transport_log WHERE action = 'signup_cleared' AND user_id = 'U1'").first()) as any).actor).toBe("U1");
    expect((await call("DELETE", `/api/transport/my/${id}/sideways`, c.U1)).status).toBe(400);
    // Staff: admin or coordinator only; a mentor can't.
    expect((await call("DELETE", `/api/transport/events/${id}/signups/U2/to`, await session("google", "viewer@team3467.org"))).status).toBe(403);
    expect((await call("DELETE", `/api/transport/events/${id}/signups/nobody/to`, await admin())).status).toBe(400);
    const staff = await call("DELETE", `/api/transport/events/${id}/signups/U2/to`, await admin());
    expect(await staff.json()).toEqual({ ok: true });
    expect((await signup("U4", "to")).waitlisted_at).toBeNull();
    expect(sentTo("U4", "A seat opened up")).toHaveLength(1);
    expect(sentTo("U2", "A mentor cleared your ride")).toHaveLength(1);
    // Once sign-ups close, students can't clear (same rule as changing).
    await env.DB.prepare("UPDATE transport_events SET locked = 1 WHERE id = ?1").bind(id).run();
    const closed = await call("DELETE", `/api/transport/my/${id}/to`, c.U3);
    expect(closed.status).toBe(409);
    expect(await signup("U3", "to")).not.toBeNull();
  });

  it("7: no second prompt from the RSVP hook for a roster student who got the announcement", async () => {
    const evId = await linkEvent();
    const prompts = (u: string) => sentTo(u, "How are you getting").length;
    // Not announced yet: the hook prompts.
    await onRsvpChange(env, { eventId: evId, userId: "U1", status: "attending", previous: null });
    expect(prompts("U1")).toBe(1);
    await env.DB.prepare("UPDATE transport_events SET announced_at = ?2 WHERE id = ?1").bind(id, Date.now()).run();
    await onRsvpChange(env, { eventId: evId, userId: "U2", status: "attending", previous: null });
    expect(prompts("U2")).toBe(0);
    // Coming back from "not attending" (rides were removed then): prompted.
    await onRsvpChange(env, { eventId: evId, userId: "U3", status: "attending", previous: "not_attending" });
    expect(prompts("U3")).toBe(1);
    // Not on the roster: never got the announcement, so prompted.
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES ('U9', 'U9', 'Guest', NULL, 0, 0, ?1)").bind(Date.now()).run();
    await onRsvpChange(env, { eventId: evId, userId: "U9", status: "attending", previous: null });
    expect(prompts("U9")).toBe(1);
  });

  it("8: turning transport off tells riders and car owners; turning it on tells nobody", async () => {
    const b = await bus();
    await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U1"), { mode: "team_bus", vehicleId: b.id });
    await call("POST", `/api/transport/my/${id}/offer`, await session("slack", "U2"), { leg: "both", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0102", capacity: 3 });
    world.dms.length = 0;
    const a = await admin();
    expect((await call("PATCH", `/api/transport/events/${id}`, a, { enabled: false })).status).toBe(200);
    const told = world.dms.filter((d) => d.text.includes("no longer being organized")).map((d) => d.user).sort();
    expect(told).toEqual(["U1", "U2"]);
    expect((await call("PATCH", `/api/transport/events/${id}`, a, { enabled: false })).status).toBe(200);
    expect((await call("PATCH", `/api/transport/events/${id}`, a, { enabled: true })).status).toBe(200);
    expect(world.dms.filter((d) => d.text.includes("no longer being organized"))).toHaveLength(2);
  });

  it("15: a student sees the waiting-list count on their own car only; the event says what needs approval", async () => {
    const c = Object.fromEntries(await Promise.all(["U1", "U2", "U3"].map(async (u) => [u, await session("slack", u)])));
    await call("POST", `/api/transport/my/${id}/offer`, c.U1, { leg: "to", driverKind: "parent", driverName: "Pat", driverPhone: "207-555-0101", capacity: 1 });
    const car = (await env.DB.prepare("SELECT id FROM transport_vehicles WHERE offered_by = 'U1'").first()) as any;
    await call("POST", `/api/transport/vehicles/${car.id}/approve`, await admin());
    expect((await call("PUT", `/api/transport/my/${id}/to`, c.U2, { mode: "carpool", vehicleId: car.id })).status).toBe(200);
    expect((await call("PUT", `/api/transport/my/${id}/to`, c.U3, { mode: "carpool", vehicleId: car.id, waitlist: true })).status).toBe(200);
    const mine = (await (await call("GET", "/api/transport/my", c.U1)).json()) as any;
    const ev = mine.events[0];
    expect(ev.myCars[0].waitlist).toEqual({ to: 1, from: 0 });
    expect(JSON.stringify(ev.myCars)).not.toContain("Cara Cole");
    expect(ev.offerNeedsApproval).toEqual({ parent: true, student: true });
    // A rider of that car sees no waiting list.
    const rider = (await (await call("GET", "/api/transport/my", c.U2)).json()) as any;
    expect(rider.events[0].rides.to.vehicle.id).toBe(car.id);
    expect(rider.events[0].rides.to.vehicle.waitlist).toBeUndefined();
  });

  it("18: the event log lists actions newest first, names people (never emails) and pages with ?before", async () => {
    const b = await bus();
    await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U1"), { mode: "team_bus", vehicleId: b.id });
    await call("POST", `/api/transport/events/${id}/assign`, await admin(), { userId: "U2", leg: "to", mode: "team_bus", vehicleId: b.id });
    // A coordinator with no name anywhere is shown as "A mentor".
    await env.DB.prepare("INSERT INTO transport_log (tevent_id, user_id, action, detail, actor, at) VALUES (?1, NULL, 'event_settings', '{\"locked\":true}', 'coord@team3467.org', ?2)").bind(id, Date.now()).run();
    await env.DB.prepare("INSERT INTO transport_log (tevent_id, user_id, action, detail, actor, at) VALUES (?1, NULL, 'chaperone_added', ?2, 'system', ?3)")
      .bind(id, JSON.stringify({ vehicleId: 1, email: "coord@team3467.org" }), Date.now() - 1000)
      .run();
    const viewer = await session("google", "viewer@team3467.org");
    const res = await call("GET", `/api/transport/events/${id}/log`, viewer);
    expect(res.status).toBe(200);
    const { entries } = (await res.json()) as any;
    // A chaperone entry names the mentor; the email logged with it is not sent.
    expect(entries.find((e: any) => e.action === "chaperone_added").detail).toEqual({ vehicleId: 1, name: "A mentor" });
    expect(JSON.stringify(entries)).not.toContain("@");
    expect(entries[1]).toMatchObject({ action: "event_settings", actor: "A mentor", user: null, detail: { locked: true } });
    expect(entries.find((e: any) => e.action === "signup" && e.user?.id === "U2")).toMatchObject({ actor: "Mona Mentor", user: { id: "U2", name: "Ben Brown" } });
    expect(entries.find((e: any) => e.action === "signup" && e.user?.id === "U1")).toMatchObject({ actor: "Alice <Anders>" });
    expect(JSON.stringify(entries.map((e: any) => e.actor))).not.toContain("@");
    for (let i = 1; i < entries.length; i++) expect(entries[i].id).toBeLessThan(entries[i - 1].id);
    // Cap and paging.
    for (let i = 0; i < 120; i++) await env.DB.prepare("INSERT INTO transport_log (tevent_id, user_id, action, detail, actor, at) VALUES (?1, NULL, 'x', NULL, 'system', ?2)").bind(id, i).run();
    const page1 = ((await (await call("GET", `/api/transport/events/${id}/log`, viewer)).json()) as any).entries;
    expect(page1).toHaveLength(100);
    expect(page1[0].actor).toBe("Automatic");
    const page2 = ((await (await call("GET", `/api/transport/events/${id}/log?before=${page1[99].id}`, viewer)).json()) as any).entries;
    expect(page2[0].id).toBeLessThan(page1[99].id);
    expect(page1.length + page2.length).toBe(120 + entries.length);
    expect((await call("GET", `/api/transport/events/${id}/log?before=abc`, viewer)).status).toBe(400);
    expect((await call("GET", `/api/transport/events/${id}/log`, await session("slack", "U1"))).status).toBeGreaterThanOrEqual(401);
  });

  it("19: the printable manifest is escaped HTML with one section per vehicle and print page breaks", async () => {
    const b = await bus();
    await call("PUT", `/api/transport/my/${id}/to`, await session("slack", "U1"), { mode: "team_bus", vehicleId: b.id });
    await call("PUT", `/api/transport/my/${id}/from`, await session("slack", "U2"), { mode: "parent_dropoff", note: "Mom <picks up>" });
    await call("POST", `/api/transport/events/${id}/vehicles`, await admin(), { kind: "car", label: "Van & co", leg: "to", capacity: 3, driverName: "Dee", driverPhone: "207-555-0199" });
    const res = await call("GET", `/api/transport/events/${id}/manifest.html`, await session("google", "viewer@team3467.org"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain("Alice &lt;Anders&gt;");
    expect(html).not.toContain("Alice <Anders>");
    expect(html).toContain("Mom &lt;picks up&gt;");
    expect(html).toContain("Van &amp; co");
    expect(html).toContain("207-555-0199");
    expect(html.match(/<section class="vehicle">/g)).toHaveLength(2);
    expect(html).toContain("page-break-before");
    expect(html).toContain("Signature");
    expect(html).not.toContain("<script");
    expect((await call("GET", `/api/transport/events/${id}/manifest.html`, await session("slack", "U1"))).status).toBeGreaterThanOrEqual(401);
  });

  it("a student driver can't change or clear their own ride while people ride in their car", async () => {
    const c1 = await session("slack", "U1");
    const offered = await call("POST", `/api/transport/my/${id}/offer`, c1, { leg: "to", driverKind: "student", driverPhone: "207-555-0101", capacity: 3 });
    expect(offered.status).toBe(200);
    const car = (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE offered_by = 'U1'").first()) as any;
    expect(car.driver_user_id).toBe("U1");
    await env.DB.prepare("UPDATE transport_vehicles SET status = 'open' WHERE id = ?1").bind(car.id).run();
    const b = await bus();

    // Nobody in the car yet: the driver may still change their mind.
    expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus", vehicleId: b.id })).status).toBe(200);
    expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "student_driver", vehicleId: car.id })).status).toBe(200);

    // U2 rides with them: now the driver's own ride is fixed until the car is cancelled or changed.
    await env.DB.prepare(
      "INSERT INTO transport_signups (tevent_id, user_id, leg, mode, vehicle_id, approved_at, created_at, updated_at) VALUES (?1, 'U2', 'to', 'carpool', ?2, ?3, ?3, ?3)",
    )
      .bind(id, car.id, Date.now())
      .run();
    const swap = await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "team_bus", vehicleId: b.id });
    expect(swap.status).toBe(409);
    expect(((await swap.json()) as any).error).toBe("driving_riders");
    expect((await call("DELETE", `/api/transport/my/${id}/to`, c1)).status).toBe(409);
    expect((await signup("U1", "to")).vehicle_id).toBe(car.id);
    // Re-saving the ride they already have is fine, and so is cancelling the car (riders are told).
    expect((await call("PUT", `/api/transport/my/${id}/to`, c1, { mode: "student_driver", vehicleId: car.id })).status).toBe(200);
    expect((await call("DELETE", `/api/transport/my/${id}/offer/${car.id}`, c1)).status).toBe(200);
  });

  it("the staff email behind a Slack account: the Connect Slack link first, then an unambiguous roster email", async () => {
    const staff = cfg.access.admins[0];
    // UMENTOR's roster email is the admin's sign-in email.
    expect(await staffEmailForSlack(env, "UMENTOR")).toBe(staff);
    expect(await staffEmailForSlack(env, "U1")).toBeNull();
    // The admin connects a different Slack account: that one is theirs now, and the roster match is not.
    await env.DB.prepare("INSERT INTO staff_slack_links (email, slack_user_id, method, linked_by, linked_at) VALUES (?1, 'U4', 'slack_signin', ?1, ?2)").bind(staff, Date.now()).run();
    expect(await staffEmailForSlack(env, "U4")).toBe(staff);
    expect(await staffEmailForSlack(env, "UMENTOR")).toBeNull();
  });

  it("a student sees chaperones by name only, and no riders or driver phone while on the waiting list", async () => {
    const b = await bus();
    await env.DB.prepare("UPDATE transport_vehicles SET capacity = 1 WHERE id = ?1").bind(b.id).run();
    expect((await call("POST", `/api/transport/vehicles/${b.id}/chaperones`, await admin(), {})).status).toBeLessThan(300);
    const c = Object.fromEntries(await Promise.all(["U1", "U2"].map(async (u) => [u, await session("slack", u)])));
    await call("PUT", `/api/transport/my/${id}/to`, c.U1, { mode: "team_bus", vehicleId: b.id });
    await call("PUT", `/api/transport/my/${id}/to`, c.U2, { mode: "team_bus", vehicleId: b.id, waitlist: true });
    const mine = async (cookie: string) => ((await (await call("GET", "/api/transport/my", cookie)).json()) as any);
    const seated = JSON.stringify(await mine(c.U1));
    expect(seated).not.toContain(cfg.access.admins[0]);
    const waiting = await mine(c.U2);
    const ride = waiting.events.find((e: any) => e.event.id === id).rides.to;
    expect(ride.signup.waitlisted).toBe(true);
    expect(ride.vehicle.label).toBe(b.label);
    expect(ride.vehicle.riders).toEqual({ to: [], from: [] });
    expect(ride.vehicle.driverPhone).toBeNull();
  });
});
