import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({ ...(await orig<typeof import("../src/slack/roster")>()), getExpectedResponders: vi.fn(async () => []) }));
vi.mock("../src/slack/publish", () => ({
  publishEvent: vi.fn(async () => {}),
  refreshEventMessage: vi.fn(async () => {}),
  announceCancellation: vi.fn(async () => ({ dmed: 0, postError: null })),
}));
vi.mock("../src/slack/jobs", () => ({ notifyResponsesReopened: vi.fn(async () => 0) }));
vi.mock("../src/jobs/preview", () => ({ previewMatches: vi.fn(async () => []) }));
vi.mock("../src/slips/index", () => ({ promptForSlip: vi.fn(async () => {}), notifySlipVerified: vi.fn(async () => true) }));

import { getExpectedResponders } from "../src/slack/roster";
import { publishEvent } from "../src/slack/publish";
import { previewMatches } from "../src/jobs/preview";
import { notifySlipVerified, promptForSlip } from "../src/slips/index";
import { apiRoutes } from "../src/api/routes";
import { hubRoutes } from "../src/api/hub";
import { authRoutes } from "../src/api/auth";
import { csvCell, toCsv } from "../src/api/csv";
import { base64ToUtf8, utf8ToBase64 } from "../src/api/github";
import { peopleInYaml, withoutPeople } from "../src/config/people";
import { recordRsvp } from "../src/db/rsvp";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig, TEST_CONFIG_YAML } from "./helpers/config";
import { base64urlEncode } from "../src/lib/crypto";
import type { AppEnv } from "../src/env";

const app = new Hono<AppEnv>();
app.route("/auth", authRoutes);
app.route("/api", hubRoutes);
app.route("/api", apiRoutes);

const HOUR = 3_600_000;
const DAY = 86_400_000;
const ADMIN = "admin@team3467.org";
const VIEWER = "viewer@team3467.org";

let env: any;

async function login(email: string): Promise<string> {
  const id = `sess_${email}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'Test', ?3, ?4)")
    .bind(id, email, Date.now(), Date.now() + DAY)
    .run();
  return `att_dash=${id}`;
}

async function call(path: string, opts: { method?: string; body?: unknown; as?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.as) headers.cookie = await login(opts.as);
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.request(
    `https://ww.test${path}`,
    { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) },
    env,
  );
}

async function user(id: string, display: string) {
  await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, display_name, updated_at) VALUES (?1, ?2, ?2, ?3, 0)").bind(id, id.toLowerCase(), display).run();
}

async function respond(eventId: string, userId: string, status: "attending" | "not_attending", at: number, previous: string | null = null) {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)
       ON CONFLICT(event_id, user_id) DO UPDATE SET status = ?3, responded_at = ?4`,
    ).bind(eventId, userId, status, at),
    env.DB.prepare("INSERT INTO response_log (event_id, user_id, action, previous, at, source) VALUES (?1, ?2, ?3, ?4, ?5, 'channel')").bind(
      eventId,
      userId,
      status,
      previous,
      at,
    ),
  ]);
}

async function checkin(eventId: string, userId: string, at: number, late = 0) {
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late) VALUES (?1, ?2, ?3, 'qr', ?4)").bind(eventId, userId, at, late).run();
}

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
  vi.mocked(getExpectedResponders).mockReset().mockResolvedValue([]);
  vi.mocked(publishEvent).mockReset().mockResolvedValue(undefined);
  vi.mocked(promptForSlip).mockReset().mockResolvedValue(undefined);
  vi.mocked(previewMatches).mockReset().mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("auth guards", () => {
  it("401 without a session, 403 when not on the allowlist", async () => {
    expect((await call("/api/me")).status).toBe(401);
    expect((await call("/api/events")).status).toBe(401);
    expect((await call("/api/config")).status).toBe(401);
    const r = await call("/api/me", { as: "stranger@gmail.com" });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: "forbidden" });
  });

  it("mentors can read but not use admin endpoints", async () => {
    const me = await call("/api/me", { as: VIEWER });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: VIEWER, role: "mentor", timezone: "America/New_York" });
    expect((await call("/api/events", { as: VIEWER })).status).toBe(200);
    expect((await call("/api/people", { as: VIEWER })).status).toBe(200);
    expect((await call("/api/config", { as: VIEWER })).status).toBe(403);
    expect((await call("/api/slack/meta", { as: VIEWER })).status).toBe(403);
    const id = await insertEvent(env);
    expect((await call(`/api/events/${id}/publish`, { method: "POST", body: {}, as: VIEWER })).status).toBe(403);
    expect((await call(`/api/events/${id}/cancel`, { method: "POST", body: {}, as: VIEWER })).status).toBe(403);
    expect((await call(`/api/events/${id}/slips/U1`, { method: "PUT", body: { status: "verified" }, as: VIEWER })).status).toBe(403);
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it("mentors record manual check-ins and may undo only their own", async () => {
    const id = await insertEvent(env);
    const ci = await call(`/api/events/${id}/checkins`, { method: "POST", body: { userId: "U1" }, as: VIEWER });
    expect(ci.status).toBe(200);
    expect(await env.DB.prepare("SELECT method, by_email FROM checkins WHERE event_id = ?1 AND user_id = 'U1'").bind(id).first()).toEqual({ method: "manual", by_email: VIEWER });
    expect(await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'checkin_manual'").first("actor")).toBe(VIEWER);

    // Someone else's check-in (a QR scan, or an admin's manual one) stays.
    await checkin(id, "U2", Date.now());
    expect((await call(`/api/events/${id}/checkins/U2`, { method: "DELETE", as: VIEWER })).status).toBe(403);
    await call(`/api/events/${id}/checkins`, { method: "POST", body: { userId: "U3" }, as: ADMIN });
    expect((await call(`/api/events/${id}/checkins/U3`, { method: "DELETE", as: VIEWER })).status).toBe(403);

    expect((await call(`/api/events/${id}/checkins/U1`, { method: "DELETE", as: VIEWER })).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM checkins WHERE event_id = ?1").bind(id).first("n")).toBe(2);
    expect((await call(`/api/events/${id}/checkins/U2`, { method: "DELETE", as: ADMIN })).status).toBe(200);
  });

  it("admins get admin endpoints; unknown endpoints are JSON 404", async () => {
    const r = await call("/api/config", { as: ADMIN });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ version: 1, yaml: TEST_CONFIG_YAML });
    const nf = await call("/api/nope", { as: ADMIN });
    expect(nf.status).toBe(404);
    expect(await nf.json()).toMatchObject({ error: "not_found" });
  });

  it("blocks cross-site state changes", async () => {
    const id = await insertEvent(env);
    const res = await app.request(
      `https://ww.test/api/events/${id}/publish`,
      { method: "POST", headers: { cookie: await login(ADMIN), origin: "https://evil.example", "content-type": "application/json" }, body: "{}" },
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe("events", () => {
  it("lists events with counts", async () => {
    vi.mocked(getExpectedResponders).mockImplementation(async (_e, _c, typeId) => (typeId === "meeting" ? ["U1", "U2", "U3"] : ["U1", "U2"]));
    const meeting = await insertEvent(env, { title: "Team meeting", published_at: Date.now() });
    const comp = await insertEvent(env, { type_id: "competition", title: "District competition", start_at: Date.now() + 30 * DAY, end_at: Date.now() + 30 * DAY + 8 * HOUR });
    await insertEvent(env, { title: "Old meeting", start_at: Date.now() - 200 * DAY, end_at: Date.now() - 200 * DAY + HOUR });
    const t = Date.now() - HOUR;
    await respond(meeting, "U1", "attending", t);
    await respond(meeting, "U2", "not_attending", t);
    await respond(meeting, "U4", "attending", t);
    await checkin(meeting, "U1", t);
    await respond(comp, "U1", "attending", t);
    await respond(comp, "U2", "attending", t);
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U2', 'submitted', 0)").bind(comp).run();

    const r = await call("/api/events", { as: VIEWER });
    const { events } = (await r.json()) as any;
    expect(events.map((e: any) => e.id)).toEqual([meeting, comp]); // default range excludes 200 days ago
    expect(events[0]).toMatchObject({
      published: true,
      typeName: "meeting",
      counts: { attending: 2, notAttending: 1, noResponse: 1, checkedIn: 1, slipsMissing: null },
    });
    expect(events[1]).toMatchObject({ published: false, counts: { attending: 2, notAttending: 0, noResponse: 0, slipsMissing: 1 } });

    const filtered = (await (await call("/api/events?type=competition", { as: VIEWER })).json()) as any;
    expect(filtered.events.map((e: any) => e.id)).toEqual([comp]);
    expect((await call("/api/events?from=garbage", { as: VIEWER })).status).toBe(400);
  });

  it("event detail returns the union of expected, responders and check-ins", async () => {
    vi.mocked(getExpectedResponders).mockResolvedValue(["U1", "U2", "U3"]);
    const id = await insertEvent(env, { type_id: "competition", title: "District competition", start_at: Date.now() + 30 * DAY, end_at: Date.now() + 31 * DAY });
    await user("U1", "Alice");
    await user("U4", "Dana");
    await respond(id, "U1", "attending", 1000);
    await respond(id, "U1", "not_attending", 2000, "attending");
    await respond(id, "U1", "attending", 3000, "not_attending");
    await respond(id, "U4", "not_attending", 1500);
    await checkin(id, "U5", 5000, 1);
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, drive_file_ids, submitted_at, updated_at) VALUES (?1, 'U1', 'submitted', '[\"f1\",\"f2\"]', 4000, 4000)")
      .bind(id)
      .run();

    const d = (await (await call(`/api/events/${id}`, { as: VIEWER })).json()) as any;
    const byId = Object.fromEntries(d.people.map((p: any) => [p.userId, p]));
    expect(Object.keys(byId).sort()).toEqual(["U1", "U2", "U3", "U4", "U5"]);
    expect(byId.U1).toMatchObject({ name: "Alice", rsvp: "attending", firstRespondedAt: 1000, respondedAt: 3000, changes: 3, expected: true });
    expect(byId.U1.slip).toMatchObject({ status: "submitted", fileIds: ["f1", "f2"] });
    expect(byId.U4).toMatchObject({ name: "Dana", rsvp: "not_attending", expected: false });
    expect(byId.U5).toMatchObject({ rsvp: null, checkin: { at: 5000, late: true, method: "qr" } });
    expect(byId.U2).toMatchObject({ rsvp: null, checkin: null, slip: null });
    expect(d).toMatchObject({ slipRequired: true, checkinEnabled: true, locked: false });
    expect(d.window.opensAt).toBe(d.startAt - HOUR);
    expect(d.window.lateAfter).toBe(d.startAt + 30 * 60_000);
    expect(d.counts).toMatchObject({ attending: 1, notAttending: 1, noResponse: 2, checkedIn: 1, slipsMissing: 0 });

    expect((await call("/api/events/does-not-exist", { as: VIEWER })).status).toBe(404);
  });
});

describe("admin event actions", () => {
  it("publishes, checks in manually, undoes, manages slips; all audited", async () => {
    const id = await insertEvent(env, { type_id: "competition", title: "District competition" });
    const pub = await call(`/api/events/${id}/publish`, { method: "POST", body: { repost: true }, as: ADMIN });
    expect(pub.status).toBe(200);
    expect(publishEvent).toHaveBeenCalledWith(env, id, { repost: true });

    vi.mocked(publishEvent).mockRejectedValueOnce(new Error("channel_not_found"));
    const bad = await call(`/api/events/${id}/publish`, { method: "POST", body: {}, as: ADMIN });
    expect(bad.status).toBe(502);
    expect(((await bad.json()) as any).message).toMatch(/channel_not_found/);

    const ci = await call(`/api/events/${id}/checkins`, { method: "POST", body: { userId: "U9" }, as: ADMIN });
    expect(ci.status).toBe(200);
    const row = await env.DB.prepare("SELECT * FROM checkins WHERE event_id = ?1").bind(id).first();
    expect(row).toMatchObject({ user_id: "U9", method: "manual", by_email: ADMIN });
    // A manual check-in also answers "attending" for them.
    expect(await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = 'U9'").bind(id).first("status")).toBe("attending");
    expect(await env.DB.prepare("SELECT source FROM response_log WHERE event_id = ?1 AND user_id = 'U9'").bind(id).first("source")).toBe("checkin");
    expect((await call(`/api/events/${id}/checkins`, { method: "POST", body: { userId: "not valid" }, as: ADMIN })).status).toBe(400);

    expect((await call(`/api/events/${id}/checkins/U9`, { method: "DELETE", as: ADMIN })).status).toBe(200);
    expect(await env.DB.prepare("SELECT * FROM checkins WHERE event_id = ?1").bind(id).first()).toBeNull();

    // Paper slip received.
    expect((await call(`/api/events/${id}/slips/U9`, { method: "PUT", body: { status: "verified" }, as: ADMIN })).status).toBe(200);
    let slip = await env.DB.prepare("SELECT * FROM slips WHERE event_id = ?1 AND user_id = 'U9'").bind(id).first();
    expect(slip).toMatchObject({ status: "verified", verified_by: ADMIN, drive_file_ids: null });
    expect(notifySlipVerified).toHaveBeenCalledWith(env, id, "U9");

    // Reject asks the student again.
    expect((await call(`/api/events/${id}/slips/U9`, { method: "PUT", body: { status: "rejected", note: "Unsigned" }, as: ADMIN })).status).toBe(200);
    slip = await env.DB.prepare("SELECT * FROM slips WHERE event_id = ?1 AND user_id = 'U9'").bind(id).first();
    expect(slip).toMatchObject({ status: "rejected", note: "Unsigned", verified_by: null });
    expect(promptForSlip).toHaveBeenCalledWith(env, id, "U9");
    expect((await call(`/api/events/${id}/slips/U9`, { method: "PUT", body: { status: "lost" }, as: ADMIN })).status).toBe(400);

    expect((await call(`/api/events/${id}/slips/U9`, { method: "DELETE", as: ADMIN })).status).toBe(200);
    expect(await env.DB.prepare("SELECT * FROM slips WHERE event_id = ?1").bind(id).first()).toBeNull();

    const actions = (await env.DB.prepare("SELECT action FROM audit_log ORDER BY id").all()).results.map((r: any) => r.action);
    expect(actions).toEqual([
      "event_repost",
      "event_publish_failed",
      "checkin_manual",
      "checkin_delete",
      "slip_verified",
      "slip_rejected",
      "slip_clear",
    ]);
  });
});

describe("activity", () => {
  it("labels first, changed and rejected-late responses and paginates", async () => {
    const cfg = testConfig();
    await user("U1", "Alice");
    const id = await insertEvent(env, { title: "Team meeting" });
    const locked = await insertEvent(env, { title: "Past meeting", start_at: Date.now() - HOUR, end_at: Date.now() + HOUR });
    await recordRsvp(env, cfg, id, "U1", "attending", "channel", 1000);
    await recordRsvp(env, cfg, id, "U1", "not_attending", "reminder_dm", 2000);
    await recordRsvp(env, cfg, locked, "U1", "attending", "channel", Date.now());

    const r = (await (await call("/api/activity", { as: VIEWER })).json()) as any;
    expect(r.items.map((i: any) => i.kind)).toEqual(["rejected_late", "changed", "first"]);
    expect(r.items[1]).toMatchObject({ userName: "Alice", eventTitle: "Team meeting", previous: "attending", action: "not_attending" });
    expect(r.nextBefore).toBeNull();

    const p1 = (await (await call("/api/activity?limit=2", { as: VIEWER })).json()) as any;
    expect(p1.items).toHaveLength(2);
    const p2 = (await (await call(`/api/activity?limit=2&before=${p1.nextBefore}`, { as: VIEWER })).json()) as any;
    expect(p2.items.map((i: any) => i.kind)).toEqual(["first"]);
    expect(p2.nextBefore).toBeNull();

    const byEvent = (await (await call(`/api/activity?event=${id}&user=U1`, { as: VIEWER })).json()) as any;
    expect(byEvent.items).toHaveLength(2);
    const byDate = (await (await call(`/api/activity?from=1500&to=2500`, { as: VIEWER })).json()) as any;
    expect(byDate.items.map((i: any) => i.at)).toEqual([2000]);
  });
});

describe("people stats", () => {
  it("computes hours and attendance rate", async () => {
    vi.mocked(getExpectedResponders).mockImplementation(async (_e, _c, typeId) => (typeId === "meeting" ? ["U1", "U2"] : []));
    const now = Date.now();
    const base = now - 30 * DAY;
    const pub = { published_at: base - DAY };
    // U1's first activity is before E1.
    const e0 = await insertEvent(env, { ...pub, title: "Earlier meeting", start_at: base - 10 * DAY, end_at: base - 10 * DAY + HOUR });
    const e1 = await insertEvent(env, { ...pub, start_at: base, end_at: base + 2 * HOUR });
    const e2 = await insertEvent(env, { ...pub, start_at: base + 7 * DAY, end_at: base + 7 * DAY + 3 * HOUR });
    const e3 = await insertEvent(env, { ...pub, status: "cancelled", start_at: base + 8 * DAY, end_at: base + 8 * DAY + 3 * HOUR });
    const e4 = await insertEvent(env, { published_at: null, start_at: base + 9 * DAY, end_at: base + 9 * DAY + 3 * HOUR });
    const future = await insertEvent(env, { ...pub, start_at: now + 5 * DAY, end_at: now + 5 * DAY + HOUR });
    void e0;
    void e4;
    await respond(e1, "U1", "attending", base - 5 * DAY);
    await checkin(e1, "U1", base);
    await checkin(e3, "U1", base + 8 * DAY); // cancelled: no hours, no check-in count, not eligible
    await respond(future, "U1", "attending", base);
    // U2 never did anything: no attendance rate yet.
    // U3 is not expected but walked in to E2.
    await checkin(e2, "U3", base + 7 * DAY);

    const { people } = (await (await call("/api/people", { as: VIEWER })).json()) as any;
    const by = Object.fromEntries(people.map((p: any) => [p.userId, p]));
    expect(by.U1).toMatchObject({ hours: 2, checkins: 1, responses: 2, attending: 2, eligibleEvents: 2, attendedEligible: 1, attendanceRate: 0.5 });
    expect(by.U2).toMatchObject({ hours: 0, eligibleEvents: 0, attendanceRate: null });
    expect(by.U3).toMatchObject({ hours: 3, eligibleEvents: 1, attendanceRate: 1 });

    const d = (await (await call("/api/people/U1", { as: VIEWER })).json()) as any;
    expect(d.stats.hours).toBe(2);
    const tl = Object.fromEntries(d.timeline.map((t: any) => [t.eventId, t]));
    expect(tl[e1]).toMatchObject({ rsvp: "attending", changes: 1, eligible: true, hours: 2 });
    expect(tl[e1].checkin).toMatchObject({ method: "qr" });
    expect(tl[e2]).toMatchObject({ rsvp: null, eligible: true, checkin: null });
    expect(tl[future]).toMatchObject({ eligible: false });

    expect((await call("/api/people/UNKNOWN", { as: VIEWER })).status).toBe(404);

    const csv = await (await call(`/api/export/hours.csv?from=${base - DAY}&to=${now}`, { as: VIEWER })).text();
    expect(csv).toContain("U1,,2,2,0,0,1,0,2,50,");
  });
});

describe("all-day hours", () => {
  it("credits all_day_hours_per_day per day for all-day events", async () => {
    // Two-day all-day competition (exclusive end), Nov 1-2 2026 in America/New_York.
    const start = Date.parse("2026-11-01T04:00:00Z");
    const end = Date.parse("2026-11-03T05:00:00Z");
    const id = await insertEvent(env, { type_id: "competition", title: "District competition", all_day: 1, start_at: start, end_at: end, published_at: start - 30 * DAY });
    await checkin(id, "U7", start + 9 * HOUR);
    const { people } = (await (await call("/api/people", { as: VIEWER })).json()) as any;
    expect(people.find((p: any) => p.userId === "U7")).toMatchObject({ hours: 16, checkins: 1 });
  });
});

describe("CSV", () => {
  it("escapes and guards against formula injection", () => {
    expect(csvCell('He said "hi", then left')).toBe('"He said ""hi"", then left"');
    expect(csvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(csvCell("=HYPERLINK(\"http://x\")")).toBe("\"'=HYPERLINK(\"\"http://x\"\")\"");
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell(null)).toBe("");
    expect(toCsv(["a", "b"], [[1, "x,y"]])).toBe('a,b\r\n1,"x,y"\r\n');
  });

  it("exports an event's people as an attachment", async () => {
    vi.mocked(getExpectedResponders).mockResolvedValue(["U1"]);
    const id = await insertEvent(env, { title: "Team meeting" });
    await user("U1", "=cmd|' /C calc'!A0");
    await user("U2", "Smith, Jo");
    await respond(id, "U2", "attending", 1000);
    const res = await call(`/api/export/events/${id}.csv`, { as: VIEWER });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename=".*Team_meeting\.csv"$/);
    const text = await res.text();
    expect(text).toContain("'=cmd|' /C calc'!A0,U1");
    expect(text).toContain('"Smith, Jo",U2');
    expect((await call(`/api/export/events/${id}.csv`)).status).toBe(401);
    for (const p of ["/api/export/events.csv", "/api/export/activity.csv?from=2026-01-01"]) {
      const r = await call(p, { as: VIEWER });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-disposition")).toMatch(/attachment/);
    }
  });
});

// ---------------------------------------------------------------------------
// Config save + GitHub commit
// ---------------------------------------------------------------------------
const NEW_YAML = TEST_CONFIG_YAML.replace("timezone: America/New_York", "timezone: America/Chicago") + "# Ünïcödé comment ✓\n";

function githubMock(opts: { repoYaml?: string; getStatus?: number; putStatus?: number; throws?: boolean } = {}) {
  const calls: { url: string; method: string; body?: any; headers: any }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(init.body as string) : undefined, headers: init.headers });
    if (opts.throws) throw new Error("network down");
    if (method === "GET") {
      if (opts.getStatus && opts.getStatus !== 200) return new Response(JSON.stringify({ message: "Not Found" }), { status: opts.getStatus });
      const b64 = utf8ToBase64(opts.repoYaml ?? TEST_CONFIG_YAML).replace(/(.{60})/g, "$1\n");
      return Response.json({ sha: "filesha1", content: b64, encoding: "base64" });
    }
    if (opts.putStatus && opts.putStatus !== 200) return new Response(JSON.stringify({ message: "Bad credentials" }), { status: opts.putStatus });
    return Response.json({ commit: { sha: "c0ffee", html_url: "https://github.com/WHS-FRC-3467/windup-dashboard/commit/c0ffee" } });
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

describe("config save", () => {
  it("validates and previews", async () => {
    const v = (await (await call("/api/config/validate", { method: "POST", body: { yaml: "calendars: []" }, as: ADMIN })).json()) as any;
    expect(v.ok).toBe(false);
    expect(v.errors.length).toBeGreaterThan(0);
    const ok = (await (await call("/api/config/validate", { method: "POST", body: { yaml: NEW_YAML }, as: ADMIN })).json()) as any;
    expect(ok).toEqual({ ok: true, errors: [] });
    const p = await call("/api/config/preview", { method: "POST", body: { yaml: NEW_YAML }, as: ADMIN });
    expect(p.status).toBe(200);
    expect(vi.mocked(previewMatches).mock.calls[0][1].timezone).toBe("America/Chicago");
  });

  it("rejects a stale baseVersion with 409", async () => {
    const calls = githubMock();
    const r = await call("/api/config", { method: "POST", body: { yaml: NEW_YAML, baseVersion: 0 }, as: ADMIN });
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).message).toMatch(/someone else saved first/i);
    expect(calls).toHaveLength(0);
  });

  it("rejects invalid YAML and removing yourself from admins", async () => {
    githubMock();
    expect((await call("/api/config", { method: "POST", body: { yaml: "nope: [", baseVersion: 1 }, as: ADMIN })).status).toBe(400);
    const r = await call("/api/config", { method: "POST", body: { yaml: NEW_YAML.replace("admins: [admin@team3467.org]", "admins: [other@team3467.org]"), baseVersion: 1 }, as: ADMIN });
    expect(r.status).toBe(400);
  });

  it("saves, commits to GitHub and records the commit url", async () => {
    const calls = githubMock();
    const r = await call("/api/config", { method: "POST", body: { yaml: NEW_YAML, baseVersion: 1 }, as: ADMIN });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ saved: true, version: 2, committed: true, commitUrl: "https://github.com/WHS-FRC-3467/windup-dashboard/commit/c0ffee" });
    expect(calls[0].url).toBe("https://api.github.com/repos/WHS-FRC-3467/windup-dashboard/contents/config/config.yaml?ref=main");
    expect(calls[0].headers).toMatchObject({ authorization: "Bearer ghp_test", "user-agent": "windup-dashboard", "x-github-api-version": "2022-11-28" });
    const put = calls[1];
    expect(put.method).toBe("PUT");
    expect(put.body).toMatchObject({ sha: "filesha1", branch: "main", message: "config: update from dashboard", committer: { name: "Windup Dashboard" } });
    // Emails stay private: the committed and stored YAML have the people lists emptied.
    const committed = base64ToUtf8(put.body.content);
    expect(committed).toBe(withoutPeople(NEW_YAML));
    expect(committed).not.toContain("@team3467.org");
    expect(committed).toContain("# Ünïcödé comment ✓");
    const row = await env.DB.prepare("SELECT version, yaml, commit_url, updated_by FROM config WHERE id = 1").first();
    expect(row).toMatchObject({ version: 2, yaml: committed, updated_by: ADMIN, commit_url: "https://github.com/WHS-FRC-3467/windup-dashboard/commit/c0ffee" });
    const priv = await env.DB.prepare("SELECT people FROM private_people WHERE id = 1").first<{ people: string }>();
    expect(JSON.parse(priv!.people)).toEqual({ admins: [ADMIN], viewers: [VIEWER], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
    // The Settings page still sees (and can edit) the lists, and access still works.
    const cfg = (await (await call("/api/config", { as: ADMIN })).json()) as any;
    expect(peopleInYaml(cfg.yaml)).toMatchObject({ admins: [ADMIN], viewers: [VIEWER] });
    expect(cfg.history[0]).toMatchObject({ version: 2, source: "dashboard", commitUrl: expect.stringContaining("c0ffee") });
    expect((await call("/api/config", { as: VIEWER })).status).toBe(403);
    // The next save from the old version conflicts.
    expect((await call("/api/config", { method: "POST", body: { yaml: TEST_CONFIG_YAML, baseVersion: 1 }, as: ADMIN })).status).toBe(409);
  });

  it("does not overwrite a repo copy that diverged, but keeps the save", async () => {
    const calls = githubMock({ repoYaml: TEST_CONFIG_YAML + "# edited in the repo\n" });
    const r = (await (await call("/api/config", { method: "POST", body: { yaml: NEW_YAML, baseVersion: 1 }, as: ADMIN })).json()) as any;
    expect(r).toMatchObject({ saved: true, version: 2, committed: false });
    expect(r.commitError).toMatch(/repo copy has changes that aren't deployed yet/);
    expect(calls.filter((c) => c.method === "PUT")).toHaveLength(0);
    expect(await env.DB.prepare("SELECT version, commit_url FROM config").first()).toMatchObject({ version: 2, commit_url: null });
  });

  it("keeps the save when GitHub fails", async () => {
    githubMock({ throws: true });
    const r = (await (await call("/api/config", { method: "POST", body: { yaml: NEW_YAML, baseVersion: 1 }, as: ADMIN })).json()) as any;
    expect(r).toMatchObject({ saved: true, version: 2, committed: false });
    expect(r.commitError).toMatch(/network down/);
    githubMock({ putStatus: 401, repoYaml: withoutPeople(NEW_YAML) });
    const third = NEW_YAML.replace("America/Chicago", "America/Denver");
    const r2 = (await (await call("/api/config", { method: "POST", body: { yaml: third, baseVersion: 2 }, as: ADMIN })).json()) as any;
    expect(r2).toMatchObject({ saved: true, version: 3, committed: false });
    expect(r2.commitError).toMatch(/401/);
    expect(await env.DB.prepare("SELECT version, yaml FROM config").first()).toMatchObject({ version: 3, yaml: withoutPeople(third) });
  });

  it("creates the file when it doesn't exist in the repo", async () => {
    const calls = githubMock({ getStatus: 404 });
    const r = (await (await call("/api/config", { method: "POST", body: { yaml: NEW_YAML, baseVersion: 1 }, as: ADMIN })).json()) as any;
    expect(r.committed).toBe(true);
    expect(calls[1].body.sha).toBeUndefined();
  });
});

describe("Slack meta", () => {
  it("lists channels (paginated) and user groups from the DB", async () => {
    await env.DB.prepare("INSERT INTO usergroups (id, handle, name, updated_at) VALUES ('S1', 'students', 'Students', 0)").run();
    const fn = vi.fn(async (url: string) => {
      const u = new URL(url);
      expect(u.pathname).toBe("/api/conversations.list");
      expect(u.searchParams.get("exclude_archived")).toBe("true");
      if (!u.searchParams.get("cursor")) return Response.json({ ok: true, channels: [{ id: "C2", name: "zeta" }], response_metadata: { next_cursor: "n1" } });
      return Response.json({ ok: true, channels: [{ id: "C1", name: "alpha", is_private: true }, { id: "C3", name: "old", is_archived: true }] });
    });
    vi.stubGlobal("fetch", fn);
    const r = (await (await call("/api/slack/meta", { as: ADMIN })).json()) as any;
    expect(r.channels).toEqual([
      { id: "C1", name: "alpha", isPrivate: true },
      { id: "C2", name: "zeta", isPrivate: false },
    ]);
    expect(r.usergroups).toEqual([{ id: "S1", handle: "students", name: "Students" }]);
  });
});

// ---------------------------------------------------------------------------
// Google sign-in
// ---------------------------------------------------------------------------
function idToken(claims: Record<string, unknown>) {
  return `${base64urlEncode(JSON.stringify({ alg: "RS256" }))}.${base64urlEncode(JSON.stringify(claims))}.sig`;
}

async function startLogin(redirect = "/events/abc") {
  const r = await app.request(`https://ww.test/auth/google/login?redirect=${encodeURIComponent(redirect)}`, {}, env);
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get("location")!);
  return { loc, state: loc.searchParams.get("state")!, nonce: loc.searchParams.get("nonce")! };
}

function tokenEndpoint(claims: Record<string, unknown>) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(String(init?.body)).toContain("grant_type=authorization_code");
    return Response.json({ id_token: idToken(claims) });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const goodClaims = (nonce: string, email = ADMIN) => ({
  iss: "https://accounts.google.com",
  aud: "google-client-id",
  exp: Math.floor(Date.now() / 1000) + 3600,
  email,
  email_verified: true,
  name: "Ada Admin",
  nonce,
});

const sessionCount = async () => ((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()) as any).n;

describe("Google sign-in", () => {
  it("redirects to Google with the right parameters", async () => {
    const { loc } = await startLogin("//evil.com");
    expect(loc.origin + loc.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(loc.searchParams.get("scope")).toBe("openid email profile");
    expect(loc.searchParams.get("prompt")).toBe("select_account");
    expect(loc.searchParams.get("redirect_uri")).toBe("https://ww.test/auth/google/callback");
    const st = await env.DB.prepare("SELECT redirect FROM oauth_states").first();
    expect(st.redirect).toBe("/"); // unsafe redirect replaced
  });

  it("signs in an allowlisted user and redirects back", async () => {
    const { state, nonce } = await startLogin();
    tokenEndpoint(goodClaims(nonce, "Admin@Team3467.org"));
    const r = await app.request(`https://ww.test/auth/google/callback?code=abc&state=${state}`, {}, env);
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/events/abc");
    expect(r.headers.get("set-cookie")).toMatch(/att_dash=/);
    const s = await env.DB.prepare("SELECT subject, kind FROM sessions").first();
    expect(s).toEqual({ subject: ADMIN, kind: "google" });
    // State is single-use.
    const again = await app.request(`https://ww.test/auth/google/callback?code=abc&state=${state}`, {}, env);
    expect(again.status).toBe(400);
    const audits = (await env.DB.prepare("SELECT action FROM audit_log").all()).results.map((a: any) => a.action);
    expect(audits).toContain("signin");
  });

  it("rejects a bad state", async () => {
    await startLogin();
    const fetchFn = tokenEndpoint(goodClaims("x"));
    const r = await app.request("https://ww.test/auth/google/callback?code=abc&state=forged", {}, env);
    expect(r.status).toBe(400);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(await sessionCount()).toBe(0);
  });

  it("rejects a nonce mismatch, wrong audience, wrong issuer and unverified email", async () => {
    for (const mutate of [
      (c: any) => ({ ...c, nonce: "other" }),
      (c: any) => ({ ...c, aud: "someone-else" }),
      (c: any) => ({ ...c, iss: "https://evil.example" }),
      (c: any) => ({ ...c, email_verified: false }),
    ]) {
      const { state, nonce } = await startLogin();
      tokenEndpoint(mutate(goodClaims(nonce)));
      const r = await app.request(`https://ww.test/auth/google/callback?code=abc&state=${state}`, {}, env);
      expect(r.status).toBe(400);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    expect(await sessionCount()).toBe(0);
  });

  it("shows a no-access page and creates no session for non-allowlisted emails", async () => {
    const { state, nonce } = await startLogin();
    tokenEndpoint(goodClaims(nonce, "random@gmail.com"));
    const r = await app.request(`https://ww.test/auth/google/callback?code=abc&state=${state}`, {}, env);
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("random@gmail.com");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await sessionCount()).toBe(0);
  });

  it("logs out", async () => {
    const cookie = await login(ADMIN);
    const r = await app.request("https://ww.test/auth/logout", { method: "POST", headers: { cookie } }, env);
    expect(r.status).toBe(200);
    expect(await sessionCount()).toBe(0);
  });
});
