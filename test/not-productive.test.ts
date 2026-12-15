import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({ ...(await orig<typeof import("../src/slack/roster")>()), getExpectedResponders: vi.fn(async () => ["U1", "U2"]) }));
vi.mock("../src/slack/publish", () => ({
  publishEvent: vi.fn(async () => {}),
  refreshEventMessage: vi.fn(async () => {}),
  announceCancellation: vi.fn(async () => ({ dmed: 0, postError: null })),
}));
vi.mock("../src/slack/jobs", () => ({ notifyResponsesReopened: vi.fn(async () => 0) }));
vi.mock("../src/jobs/preview", () => ({ previewMatches: vi.fn(async () => []) }));
vi.mock("../src/slips/index", () => ({ promptForSlip: vi.fn(async () => {}), notifySlipVerified: vi.fn(async () => true) }));

import { apiRoutes } from "../src/api/routes";
import { hubRoutes } from "../src/api/hub";
import { studentRoutes } from "../src/api/student";
import { attendanceMcpTools } from "../src/apps/attendance/mcp";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";
import type { AppEnv } from "../src/env";
import type { McpToolContext } from "../src/mcp/types";

const app = new Hono<AppEnv>();
app.route("/api", hubRoutes);
app.route("/api/student", studentRoutes);
app.route("/api", apiRoutes);

const HOUR = 3_600_000;
const DAY = 86_400_000;
const ADMIN = "admin@team3467.org";
const MENTOR = "viewer@team3467.org";

let env: any;
let e1: string; // 2 h meeting, U1 and U2 checked in
let e2: string; // 3 h meeting, U1 checked in

async function session(kind: "google" | "slack", subject: string): Promise<string> {
  const id = `s_${kind}_${subject}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, 'Test', ?4, ?5)")
    .bind(id, kind, subject, Date.now(), Date.now() + DAY)
    .run();
  return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
}

async function call(path: string, opts: { method?: string; body?: unknown; as?: string; student?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.as) headers.cookie = await session("google", opts.as);
  if (opts.student) headers.cookie = await session("slack", opts.student);
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.request(`https://ww.test${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
}

const mark = (eventId: string, userId: string, notProductive: boolean, as?: string, student?: string) =>
  call(`/api/events/${eventId}/checkins/${userId}/not-productive`, { method: "PUT", body: { notProductive }, as, student });

async function checkin(eventId: string, userId: string, at: number) {
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late) VALUES (?1, ?2, ?3, 'qr', 0)").bind(eventId, userId, at).run();
}

async function respond(eventId: string, userId: string, at: number) {
  await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, 'attending', ?3, ?3)")
    .bind(eventId, userId, at)
    .run();
}

async function people(): Promise<Record<string, any>> {
  const { people } = (await (await call("/api/people", { as: MENTOR })).json()) as any;
  return Object.fromEntries(people.map((p: any) => [p.userId, p]));
}

beforeEach(async () => {
  vi.clearAllMocks();
  env = makeEnv();
  await seedConfig(env);
  const base = Date.now() - 20 * DAY;
  const pub = { published_at: base - DAY };
  e1 = await insertEvent(env, { ...pub, title: "Build night", start_at: base, end_at: base + 2 * HOUR });
  e2 = await insertEvent(env, { ...pub, title: "Build day", start_at: base + 7 * DAY, end_at: base + 7 * DAY + 3 * HOUR });
  for (const [ev, at] of [
    [e1, base],
    [e2, base + 7 * DAY],
  ] as const) {
    await respond(ev, "U1", at - DAY);
    await checkin(ev, "U1", at);
  }
  await respond(e1, "U2", base - DAY);
  await checkin(e1, "U2", base);
});

describe("Not Productive: permissions", () => {
  it("only admins may mark or clear it; mentors get 403, students and anonymous callers 401", async () => {
    expect((await mark(e1, "U1", true)).status).toBe(401);
    expect((await mark(e1, "U1", true, undefined, "U1")).status).toBe(401);
    expect((await mark(e1, "U1", true, MENTOR)).status).toBe(403);
    expect(await env.DB.prepare("SELECT not_productive_by FROM checkins WHERE event_id = ?1 AND user_id = 'U1'").bind(e1).first("not_productive_by")).toBeNull();

    const r = await mark(e1, "U1", true, ADMIN);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, notProductive: true });
    const row = await env.DB.prepare("SELECT * FROM checkins WHERE event_id = ?1 AND user_id = 'U1'").bind(e1).first();
    expect(row).toMatchObject({ not_productive_by: ADMIN, method: "qr" });
    expect(row.not_productive_at).toBeGreaterThan(0);
    expect(await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'checkin_not_productive'").first("actor")).toBe(ADMIN);

    // Mentors can't clear it either; admins can.
    expect((await mark(e1, "U1", false, MENTOR)).status).toBe(403);
    expect((await mark(e1, "U1", false, ADMIN)).status).toBe(200);
    expect(await env.DB.prepare("SELECT not_productive_by FROM checkins WHERE event_id = ?1 AND user_id = 'U1'").bind(e1).first("not_productive_by")).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'checkin_not_productive_undo'").first("n")).toBe(1);
  });

  it("rejects someone who isn't checked in, an unknown event and a bad body", async () => {
    expect((await mark(e2, "U2", true, ADMIN)).status).toBe(400);
    expect((await mark("nope", "U1", true, ADMIN)).status).toBe(404);
    expect((await call(`/api/events/${e1}/checkins/U1/not-productive`, { method: "PUT", body: { notProductive: "yes" }, as: ADMIN })).status).toBe(400);
  });
});

describe("Not Productive: hours", () => {
  it("keeps the check-in but gives no hours for that event, everywhere hours are counted", async () => {
    let by = await people();
    expect(by.U1).toMatchObject({ hours: 5, checkins: 2, notProductive: 0, attendedEligible: 2 });

    await mark(e2, "U1", true, ADMIN);
    by = await people();
    // Still checked in and attended (rate unchanged); only the hours go.
    expect(by.U1).toMatchObject({ hours: 2, checkins: 2, notProductive: 1, attendedEligible: 2, attendanceRate: 1 });
    expect(by.U2).toMatchObject({ hours: 2, notProductive: 0 });

    // Event page: still in the check-in list, with the mark.
    const d = (await (await call(`/api/events/${e2}`, { as: MENTOR })).json()) as any;
    expect(d.counts.checkedIn).toBe(1);
    const u1 = d.people.find((p: any) => p.userId === "U1");
    expect(u1.checkin).toMatchObject({ method: "qr", notProductive: { by: ADMIN } });

    // Person page: timeline credits 0 h for that event.
    const p = (await (await call("/api/people/U1", { as: MENTOR })).json()) as any;
    expect(p.stats).toMatchObject({ hours: 2, notProductive: 1 });
    const tl = Object.fromEntries(p.timeline.map((t: any) => [t.eventId, t]));
    expect(tl[e2]).toMatchObject({ hours: 0 });
    expect(tl[e2].checkin.notProductive).toMatchObject({ by: ADMIN });
    expect(tl[e1]).toMatchObject({ hours: 2 });
    expect(tl[e1].checkin.notProductive).toBeNull();

    // Hours CSV: Hours, Check-ins, Not productive columns.
    const csv = await (await call("/api/export/hours.csv", { as: MENTOR })).text();
    expect(csv.split("\n")[0]).toContain("Hours,Core hours,Bonus hours,Volunteer hours,Check-ins,Not productive,Eligible events");
    expect(csv).toMatch(/U1,[^,]*,2,2,0,0,2,1,2,100,/);

    // Undo brings the hours back.
    await mark(e2, "U1", false, ADMIN);
    expect((await people()).U1).toMatchObject({ hours: 5, notProductive: 0 });
  });

  it("a cancelled event doesn't count toward the Not Productive total", async () => {
    await mark(e2, "U1", true, ADMIN);
    await env.DB.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?1").bind(e2).run();
    expect((await people()).U1).toMatchObject({ hours: 2, checkins: 1, notProductive: 0 });
  });

  it("undoing the check-in removes the mark with it", async () => {
    await mark(e2, "U1", true, ADMIN);
    expect((await call(`/api/events/${e2}/checkins/U1`, { method: "DELETE", as: ADMIN })).status).toBe(200);
    await checkin(e2, "U1", Date.now() - DAY);
    expect((await people()).U1).toMatchObject({ hours: 5, notProductive: 0 });
  });
});

describe("Not Productive: student view", () => {
  it("students' hours leave the event out, but they never see the mark (on themselves or anyone)", async () => {
    await mark(e2, "U1", true, ADMIN);
    const r = await call("/api/student/overview", { student: "U1" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as any;
    expect(body.stats).toEqual({ hours: 2, coreHours: 2, bonusHours: 0, volunteerHours: 0, checkins: 2, attendanceRate: 1, eligibleEvents: 2, attendedEligible: 2 });
    const past = Object.fromEntries(body.past.map((e: any) => [e.id, e]));
    expect(past[e2].checkin).toMatchObject({ method: "qr", notProductive: null });
    expect(JSON.stringify(body)).not.toContain(ADMIN);
    // The staff API (which holds other people's marks) is closed to students.
    expect((await call("/api/people", { student: "U1" })).status).toBe(401);
    expect((await call(`/api/events/${e2}`, { student: "U2" })).status).toBe(401);
  });
});

describe("Not Productive: Claude connector", () => {
  it("attendance tools leave the hours out and report the count, without the admin's email", async () => {
    await mark(e2, "U1", true, ADMIN);
    const ctx: McpToolContext = { env, cfg: testConfig(), caller: { email: "v@example.com", name: "Vic", role: "mentor" }, waitUntil: () => {} };
    const run = async (name: string, args: Record<string, unknown>) => {
      const tool = attendanceMcpTools.find((t) => t.name === name)!;
      const out = await tool.run(ctx, tool.input.parse(args));
      expect(JSON.stringify(out)).not.toContain("@");
      return out as any;
    };
    const report = await run("attendance_hours_report", {});
    expect(report.people.find((p: any) => p.userId === "U1")).toMatchObject({ hours: 2, checkins: 2, notProductive: 1 });
    const person = await run("attendance_person", { slackUserId: "U1" });
    expect(person.stats).toMatchObject({ hours: 2, checkins: 2, notProductive: 1 });
    expect(person.timeline.find((t: any) => t.eventId === e2)).toMatchObject({ hours: 0, notProductive: true });
    const ev = await run("attendance_get_event", { eventId: e2 });
    expect(ev.event.checkins.find((c: any) => c.userId === "U1")).toMatchObject({ notProductive: true });
  });
});
