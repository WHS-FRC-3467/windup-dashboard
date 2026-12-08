import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({ ...(await orig<typeof import("../src/slack/roster")>()), getExpectedResponders: vi.fn(async () => []) }));

import { apiRoutes } from "../src/api/routes";
import { recordRsvp } from "../src/db/rsvp";
import { syncCalendars } from "../src/jobs/sync";
import { drainDmOutbox } from "../src/slack/outbox";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig, TEST_CONFIG_YAML } from "./helpers/config";
import type { AppEnv } from "../src/env";

vi.mock("../src/google/auth", () => ({
  SCOPES: {
    calendarRead: "https://www.googleapis.com/auth/calendar.readonly",
    calendarEvents: "https://www.googleapis.com/auth/calendar.events",
    drive: "https://www.googleapis.com/auth/drive",
  },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

const app = new Hono<AppEnv>();
app.route("/api", apiRoutes);
const HOUR = 3_600_000;
const DAY = 86_400_000;
let env: any;

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

interface Slack {
  updates: any[];
  dms: { user: string; text: string }[];
}

/** Fake Slack (chat.update, DMs) and an optional calendar listing. */
function fakeWorld(calendarItems: unknown[] = []): Slack {
  const s: Slack = { updates: [], dms: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url === "https://slack.com/api/chat.update") {
        s.updates.push(body);
        return json({ ok: true, ts: body.ts, channel: body.channel });
      }
      if (url === "https://slack.com/api/conversations.open") return json({ ok: true, channel: { id: `D_${body.users}` } });
      if (url === "https://slack.com/api/chat.postMessage") {
        s.dms.push({ user: String(body.channel).replace(/^D_/, ""), text: body.text });
        return json({ ok: true, ts: "9.9", channel: body.channel });
      }
      if (url.startsWith("https://www.googleapis.com/calendar/")) return json({ items: calendarItems });
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
  return s;
}

async function call(method: string, path: string, body?: unknown, as = "admin@team3467.org") {
  const id = `s_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'T', ?3, ?4)")
    .bind(id, as, Date.now(), Date.now() + DAY)
    .run();
  const headers: Record<string, string> = { cookie: `att_dash=${id}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return app.request(`https://ww.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
}

const post = (path: string, body: unknown = {}, as?: string) => call("POST", path, body, as);

async function respond(eventId: string, userId: string, status: "attending" | "not_attending") {
  await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, 1, 1)")
    .bind(eventId, userId, status)
    .run();
}

async function checkin(eventId: string, userId: string, at: number) {
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late) VALUES (?1, ?2, ?3, 'qr', 0)").bind(eventId, userId, at).run();
}

const eventRow = (id: string) => env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();

const published = (over: Record<string, unknown> = {}) => ({
  start_at: Date.now() + 2 * DAY,
  end_at: Date.now() + 2 * DAY + 2 * HOUR,
  published_at: Date.now() - DAY,
  channel_id: "C0MEETING",
  message_ts: "1.1",
  ...over,
});

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
});
afterEach(() => vi.unstubAllGlobals());

describe("cancel an event from the dashboard", () => {
  it("closes responses, marks the Slack post cancelled and DMs only the people attending", async () => {
    const slack = fakeWorld();
    const id = await insertEvent(env, published());
    await respond(id, "U1", "attending");
    await respond(id, "U2", "attending");
    await respond(id, "U3", "not_attending");

    const res = await post(`/api/events/${id}/cancel`, { reason: "  Snow day  " });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, published: true, notified: 2, attending: 2, dmsSkipped: false, slackError: null });

    expect(await eventRow(id)).toMatchObject({ status: "cancelled", cancelled_by: "admin@team3467.org", change_note: "Snow day" });
    expect(slack.updates).toHaveLength(1);
    const u = slack.updates[0];
    expect(u).toMatchObject({ channel: "C0MEETING", ts: "1.1" });
    expect(u.blocks[0].text.text).toContain("CANCELLED");
    expect(JSON.stringify(u.attachments)).toContain("Snow day");
    expect(JSON.stringify(u.attachments)).not.toContain('"type":"actions"'); // buttons removed
    expect(u.attachments[0].color).toBe("#C62828");

    // The DMs are queued by the request and sent by the every-minute outbox run.
    expect(slack.dms).toHaveLength(0);
    await drainDmOutbox(env);
    expect(slack.dms.map((d) => d.user).sort()).toEqual(["U1", "U2"]);
    expect(slack.dms[0].text).toContain("has been cancelled");
    expect(slack.dms[0].text).toContain("Reason: Snow day");
    const logged = (await env.DB.prepare("SELECT user_id, kind, event_id, ok FROM dm_log ORDER BY user_id").all()).results;
    expect(logged).toEqual([
      { user_id: "U1", kind: "event_cancelled", event_id: id, ok: 1 },
      { user_id: "U2", kind: "event_cancelled", event_id: id, ok: 1 },
    ]);

    const audit = await env.DB.prepare("SELECT * FROM audit_log WHERE action = 'event_cancel'").first();
    expect(JSON.parse(audit.detail)).toMatchObject({ eventId: id, reason: "Snow day", notified: 2 });

    // Responses and check-ins are closed; cancelling twice is refused.
    expect((await recordRsvp(env, testConfig(), id, "U4", "attending", "channel")).kind).toBe("cancelled");
    expect((await post(`/api/events/${id}/checkins`, { userId: "U1" })).status).toBe(400);
    expect((await post(`/api/events/${id}/cancel`, {})).status).toBe(400);
  });

  it("works without a reason and without a Slack post (nobody to DM)", async () => {
    const slack = fakeWorld();
    const id = await insertEvent(env);
    await respond(id, "U1", "attending");
    const res = await post(`/api/events/${id}/cancel`);
    expect(await res.json()).toMatchObject({ ok: true, published: false, notified: 0 });
    expect(await eventRow(id)).toMatchObject({ status: "cancelled", change_note: null });
    expect(slack.updates).toHaveLength(0);
    expect(slack.dms).toHaveLength(0);
  });

  it("still DMs attendees when the post can't be updated, and reports the Slack error", async () => {
    const slack = fakeWorld();
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (url === "https://slack.com/api/chat.update") return json({ ok: false, error: "message_not_found" });
      return base(input, init);
    });
    const id = await insertEvent(env, published());
    await respond(id, "U1", "attending");
    const r = (await (await post(`/api/events/${id}/cancel`)).json()) as any;
    expect(r).toMatchObject({ notified: 1, attending: 1 });
    expect(r.slackError).toContain("message_not_found");
    await drainDmOutbox(env);
    expect(slack.dms).toHaveLength(1);
  });

  it("doesn't DM anyone for an event that already ended, and drops it from hours and check-in stats", async () => {
    const slack = fakeWorld();
    const start = Date.now() - 3 * DAY;
    const id = await insertEvent(env, published({ start_at: start, end_at: start + 2 * HOUR, published_at: start - DAY }));
    await respond(id, "U1", "attending");
    await checkin(id, "U1", start);

    const stat = async () => {
      const { people } = (await (await call("GET", "/api/people")).json()) as any;
      return people.find((p: any) => p.userId === "U1");
    };
    expect(await stat()).toMatchObject({ hours: 2, checkins: 1, eligibleEvents: 1 });

    const r = (await (await post(`/api/events/${id}/cancel`, { reason: "Logged by mistake" })).json()) as any;
    expect(r).toMatchObject({ notified: 0, dmsSkipped: true });
    expect(slack.dms).toHaveLength(0);
    expect(slack.updates).toHaveLength(1); // the post is still marked cancelled
    expect(await stat()).toMatchObject({ hours: 0, checkins: 0, eligibleEvents: 0, attendanceRate: null });
    // The check-in row is kept, so reinstating brings the hours back.
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM checkins WHERE event_id = ?1").bind(id).first()).toMatchObject({ n: 1 });

    expect((await post(`/api/events/${id}/reinstate`)).status).toBe(200);
    expect(await stat()).toMatchObject({ hours: 2, checkins: 1, eligibleEvents: 1 });
  });

  it("only admins can cancel or reinstate", async () => {
    fakeWorld();
    const id = await insertEvent(env, published());
    expect((await post(`/api/events/${id}/cancel`, {}, "viewer@team3467.org")).status).toBe(403);
    expect((await eventRow(id)).status).toBe("scheduled");
    expect((await post(`/api/events/nope/cancel`)).status).toBe(404);
  });

  it("the event detail says who cancelled it", async () => {
    fakeWorld();
    const id = await insertEvent(env, published());
    await post(`/api/events/${id}/cancel`, { reason: "Snow day" });
    const d = (await (await call("GET", `/api/events/${id}`)).json()) as any;
    expect(d).toMatchObject({ status: "cancelled", cancelledBy: "admin@team3467.org", changeNote: "Snow day" });
    expect(typeof d.cancelledAt).toBe("number");
  });
});

describe("reinstate", () => {
  it("restores the event and its Slack buttons without DMing anyone", async () => {
    const slack = fakeWorld();
    const id = await insertEvent(env, published());
    await respond(id, "U1", "attending");
    await post(`/api/events/${id}/cancel`, { reason: "Snow day" });
    slack.dms.length = 0;
    slack.updates.length = 0;

    const res = await post(`/api/events/${id}/reinstate`);
    expect(await res.json()).toMatchObject({ ok: true, slackError: null });
    expect(await eventRow(id)).toMatchObject({ status: "scheduled", cancelled_by: null, cancelled_at: null, change_note: "Event reinstated" });
    expect(slack.dms).toHaveLength(0);
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0].blocks[0].text.text).not.toContain("CANCELLED");
    expect(JSON.stringify(slack.updates[0].attachments)).toContain('"type":"actions"');
    expect((await recordRsvp(env, testConfig(), id, "U2", "attending", "channel")).kind).toBe("recorded");
    expect(await env.DB.prepare("SELECT * FROM audit_log WHERE action = 'event_reinstate'").first()).toBeTruthy();
  });

  it("refuses events cancelled on the calendar or not cancelled", async () => {
    fakeWorld();
    const cal = await insertEvent(env, published({ status: "cancelled" }));
    const res = await post(`/api/events/${cal}/reinstate`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toBe("calendar_cancelled");
    const live = await insertEvent(env, published());
    expect((await post(`/api/events/${live}/reinstate`)).status).toBe(400);
  });
});

describe("calendar sync and dashboard cancels", () => {
  it("doesn't reinstate (or re-announce) an event an admin cancelled", async () => {
    const start = new Date(Date.now() + 2 * DAY);
    start.setUTCHours(23, 0, 0, 0);
    const end = new Date(start.getTime() + 2 * HOUR);
    const id = await insertEvent(env, published({ gcal_event_id: "m1", title: "Team meeting", start_at: start.getTime(), end_at: end.getTime() }));
    const slack = fakeWorld([
      { id: "m1", status: "confirmed", summary: "Team meeting", start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() }, location: "Shop" },
    ]);
    await post(`/api/events/${id}/cancel`, { reason: "Snow day" });
    slack.updates.length = 0;

    await syncCalendars(env, testConfig(), new Date());
    expect(await eventRow(id)).toMatchObject({ status: "cancelled", change_note: "Snow day" });
    expect(slack.updates).toHaveLength(0);
  });
});

describe("Windup Transport", () => {
  const yaml = `${TEST_CONFIG_YAML}
hub:
  apps:
    transport: { enabled: true }
`;

  it("cancels the linked transport plan straight away", async () => {
    await seedConfig(env, yaml);
    fakeWorld();
    const id = await insertEvent(env, published());
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO transport_events (id, calendar_id, gcal_event_id, event_id, title, start_at, end_at, created_at, updated_at)
       VALUES ('t1', 'cal@test', 'gx', ?1, 'Team meeting', ?2, ?3, ?4, ?4)`,
    )
      .bind(id, now + 2 * DAY, now + 2 * DAY + 2 * HOUR, now)
      .run();
    await post(`/api/events/${id}/cancel`);
    expect(await env.DB.prepare("SELECT status FROM transport_events WHERE id = 't1'").first()).toMatchObject({ status: "cancelled" });
  });

  it("leaves transport alone when the app is off", async () => {
    fakeWorld();
    const id = await insertEvent(env, published());
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO transport_events (id, calendar_id, gcal_event_id, event_id, title, start_at, end_at, created_at, updated_at)
       VALUES ('t1', 'cal@test', 'gx', ?1, 'Team meeting', ?2, ?3, ?4, ?4)`,
    )
      .bind(id, now + 2 * DAY, now + 2 * DAY + 2 * HOUR, now)
      .run();
    await post(`/api/events/${id}/cancel`);
    expect(await env.DB.prepare("SELECT status FROM transport_events WHERE id = 't1'").first()).toMatchObject({ status: "scheduled" });
  });
});

describe("Google Calendar edits (calendar_edits)", () => {
  const yaml = `${TEST_CONFIG_YAML}
calendar_edits:
  enabled: true
  act_as: admin@team3467.org
`;
  let cal: { summary: string; description?: string };
  let calls: { method: string; url: string; body?: any }[];
  let calFails: number | null;

  /** fakeWorld plus a Google Calendar event (GET / PATCH). */
  function withCalendar(): Slack {
    const slack = fakeWorld();
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/cal%40test/events/")) {
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });
        if (calFails) return new Response("nope", { status: calFails });
        if (method === "PATCH") cal = { ...cal, ...body };
        return json(cal);
      }
      return base(input, init);
    });
    return slack;
  }

  beforeEach(async () => {
    await seedConfig(env, yaml);
    cal = { summary: "Team Meeting - WHS", description: "Bring safety glasses." };
    calls = [];
    calFails = null;
  });

  it("renames the calendar event as the act_as user, without emailing guests, and restores it on reinstate", async () => {
    withCalendar();
    const id = await insertEvent(env, published({ gcal_event_id: "abc_20261110T230000Z" }));
    const r = (await (await post(`/api/events/${id}/cancel`, { reason: "Snow day" })).json()) as any;
    expect(r.calendar).toEqual({ state: "updated" });
    expect(cal).toEqual({ summary: "❌ CANCELLED: Team Meeting - WHS", description: "❌ Cancelled in Windup Dashboard: Snow day\n\nBring safety glasses." });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.url).toContain("/events/abc_20261110T230000Z?sendUpdates=none");
    // acted as the configured user with the calendar.events scope
    const { googleFetch } = await import("../src/google/auth");
    const edits = vi.mocked(googleFetch).mock.calls.filter((c) => String(c[2]).includes("/events/"));
    expect(edits.length).toBeGreaterThan(0);
    for (const c of edits) {
      expect(c[1]).toEqual(["https://www.googleapis.com/auth/calendar.events"]);
      expect(c[4]).toEqual({ subject: "admin@team3467.org" });
    }

    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'event_cancel'").first();
    expect(JSON.parse(audit.detail).calendar).toEqual({ state: "updated" });

    const back = (await (await post(`/api/events/${id}/reinstate`)).json()) as any;
    expect(back.calendar).toEqual({ state: "updated" });
    expect(cal).toEqual({ summary: "Team Meeting - WHS", description: "Bring safety glasses." });
  });

  it("still cancels (and reinstates) when Google refuses, and says why", async () => {
    const slack = withCalendar();
    calFails = 403;
    const id = await insertEvent(env, published());
    await respond(id, "U1", "attending");
    const r = (await (await post(`/api/events/${id}/cancel`)).json()) as any;
    expect(r.calendar.state).toBe("failed");
    expect(r.calendar.error).toContain("403");
    expect((await eventRow(id)).status).toBe("cancelled");
    await drainDmOutbox(env);
    expect(slack.dms).toHaveLength(1);
    const back = (await (await post(`/api/events/${id}/reinstate`)).json()) as any;
    expect(back.calendar.state).toBe("failed");
    expect((await eventRow(id)).status).toBe("scheduled");
  });

  it("doesn't touch the calendar when switched off", async () => {
    await seedConfig(env, TEST_CONFIG_YAML);
    withCalendar();
    const id = await insertEvent(env, published());
    const r = (await (await post(`/api/events/${id}/cancel`)).json()) as any;
    expect(r.calendar).toEqual({ state: "off" });
    expect(calls).toHaveLength(0);
    const d = (await (await call("GET", `/api/events/${id}`)).json()) as any;
    expect(d.calendarEdits).toBe(false);
  });

  it("calendar sync ignores a leftover CANCELLED prefix after a reinstate", async () => {
    const start = new Date(Date.now() + 2 * DAY);
    start.setUTCHours(23, 0, 0, 0);
    const end = new Date(start.getTime() + 2 * HOUR);
    const id = await insertEvent(env, published({ gcal_event_id: "m1", title: "Team meeting", location: "Shop", start_at: start.getTime(), end_at: end.getTime() }));
    const slack = fakeWorld([
      { id: "m1", status: "confirmed", summary: "❌ CANCELLED: Team meeting", start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() }, location: "Shop" },
    ]);
    await syncCalendars(env, testConfig(), new Date());
    expect(await eventRow(id)).toMatchObject({ status: "scheduled", title: "Team meeting" });
    expect(slack.updates).toHaveLength(0);
  });
});
