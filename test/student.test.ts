import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({
  ...(await orig<typeof import("../src/slack/roster")>()),
  getExpectedResponders: vi.fn(async () => ["U1", "U2"]),
}));
vi.mock("../src/slack/publish", async (orig) => ({ ...(await orig<typeof import("../src/slack/publish")>()), refreshEventMessage: vi.fn(async () => {}) }));
vi.mock("../src/slips/index", async (orig) => ({ ...(await orig<typeof import("../src/slips/index")>()), promptForSlip: vi.fn(async () => {}) }));

import { refreshEventMessage } from "../src/slack/publish";
import { promptForSlip } from "../src/slips/index";
import { hubRoutes } from "../src/api/hub";
import { studentRoutes } from "../src/api/student";
import { authRoutes } from "../src/api/auth";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig } from "./helpers/config";
import type { AppEnv } from "../src/env";

const app = new Hono<AppEnv>();
app.route("/auth", authRoutes);
app.route("/api", hubRoutes);
app.route("/api/student", studentRoutes);

const DAY = 86_400_000;
let env: any;

async function session(kind: "google" | "slack", subject: string): Promise<string> {
  const id = `s_${kind}_${subject}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, 'Pat Student', ?4, ?5)")
    .bind(id, kind, subject, Date.now(), Date.now() + DAY)
    .run();
  return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
}

async function call(path: string, cookie?: string, opts: { method?: string; body?: unknown; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.origin) headers.origin = opts.origin;
  return app.request(`https://ww.test${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
}

beforeEach(async () => {
  vi.clearAllMocks();
  env = makeEnv();
  await seedConfig(env);
});

describe("/api/me", () => {
  it("returns a student for a Slack session and 401 with no session", async () => {
    expect((await call("/api/me")).status).toBe(401);
    const res = await call("/api/me", await session("slack", "U1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "student", role: "student", slackUserId: "U1", email: null, transportManager: false, apps: ["attendance"] });
  });

  it("prefers the mentor session; a Google account off the allowlist falls back to Slack, else 403", async () => {
    const staff = await call("/api/me", await session("google", "admin@team3467.org"));
    expect(await staff.json()).toMatchObject({ kind: "staff", role: "admin", transportManager: true });
    const outsider = await session("google", "someone@else.org");
    expect((await call("/api/me", outsider)).status).toBe(403);
    const both = `${outsider}; ${await session("slack", "U2")}`;
    expect(await (await call("/api/me", both)).json()).toMatchObject({ kind: "student", slackUserId: "U2" });
  });

  it("logout ends both sessions", async () => {
    const cookie = `${await session("google", "admin@team3467.org")}; ${await session("slack", "U1")}`;
    const res = await call("/auth/logout", cookie, { method: "POST", origin: "https://ww.test" });
    expect(res.status).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n).toBe(0);
  });
});

describe("student API", () => {
  it("requires a Slack session (a mentor Google session is not enough)", async () => {
    expect((await call("/api/student/overview")).status).toBe(401);
    expect((await call("/api/student/overview", await session("google", "admin@team3467.org"))).status).toBe(401);
  });

  it("overview lists published upcoming events with only my own answers, slips and check-ins", async () => {
    const now = Date.now();
    const comp = await insertEvent(env, { type_id: "competition", title: "District Event", published_at: now, start_at: now + 10 * DAY, end_at: now + 11 * DAY, all_day: 1 });
    const meet = await insertEvent(env, { title: "Team meeting", published_at: now });
    await insertEvent(env, { title: "Not posted yet", published_at: null });
    const past = await insertEvent(env, { title: "Old meeting", published_at: now - 9 * DAY, start_at: now - 7 * DAY, end_at: now - 7 * DAY + 7_200_000 });
    const ins = (e: string, u: string, s: string) =>
      env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)").bind(e, u, s, now).run();
    await ins(comp, "U1", "attending");
    await ins(meet, "U2", "attending"); // someone else's answer
    await ins(past, "U1", "attending");
    await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method) VALUES (?1, 'U1', ?2, 'qr')").bind(past, now - 7 * DAY).run();
    await env.DB.prepare("INSERT INTO slips (event_id, user_id, status, updated_at) VALUES (?1, 'U1', 'submitted', ?2)").bind(comp, now).run();

    const res = await call("/api/student/overview", await session("slack", "U1"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.upcoming.map((e: any) => e.title)).toEqual(["Team meeting", "District Event"]);
    const [m, c] = body.upcoming;
    expect(m.rsvp).toBeNull();
    expect(c).toMatchObject({ rsvp: "attending", slip: { required: true, status: "submitted" } });
    expect(c.slip.deadline).toBeTypeOf("number");
    expect(body.past.map((e: any) => e.title)).toEqual(["Old meeting"]);
    expect(body.past[0].checkin).toMatchObject({ method: "qr" });
    expect(body.stats.checkins).toBe(1);
    expect(body.stats.hours).toBeCloseTo(2);
  });

  it("a manual check-in does not show the student which mentor entered it", async () => {
    const now = Date.now();
    const past = await insertEvent(env, { title: "Old meeting", published_at: now - 9 * DAY, start_at: now - 7 * DAY, end_at: now - 7 * DAY + 7_200_000 });
    await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, by_email) VALUES (?1, 'U1', ?2, 'manual', 'mentor@example.org')")
      .bind(past, now - 7 * DAY)
      .run();
    const res = await call("/api/student/overview", await session("slack", "U1"));
    const text = await res.text();
    expect(JSON.parse(text).past[0].checkin).toMatchObject({ method: "manual", byEmail: null, notProductive: null });
    expect(text).not.toContain("mentor@example.org");
  });

  it("RSVP from the dashboard follows the same rules as Slack", async () => {
    const now = Date.now();
    const comp = await insertEvent(env, { type_id: "competition", published_at: now, start_at: now + 10 * DAY, end_at: now + 11 * DAY });
    const cookie = await session("slack", "U1");
    const res = await call(`/api/student/events/${comp}/rsvp`, cookie, { method: "POST", body: { status: "attending" }, origin: "https://ww.test" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: "recorded", event: { rsvp: "attending" } });
    const log = await env.DB.prepare("SELECT source, previous FROM response_log WHERE event_id = ?1").bind(comp).first();
    expect(log).toMatchObject({ source: "dashboard", previous: null });
    expect(refreshEventMessage).toHaveBeenCalledWith(expect.anything(), comp);
    expect(promptForSlip).toHaveBeenCalledWith(expect.anything(), comp, "U1");

    // Locked: competition locks 3 days before start.
    const soon = await insertEvent(env, { type_id: "competition", published_at: now, start_at: now + DAY, end_at: now + 2 * DAY });
    const locked = await call(`/api/student/events/${soon}/rsvp`, cookie, { method: "POST", body: { status: "attending" }, origin: "https://ww.test" });
    expect(await locked.json()).toMatchObject({ result: "locked", event: { locked: true, rsvp: null } });

    // Unpublished events can't be answered; cross-site posts are refused.
    const hidden = await insertEvent(env, { published_at: null });
    expect((await call(`/api/student/events/${hidden}/rsvp`, cookie, { method: "POST", body: { status: "attending" }, origin: "https://ww.test" })).status).toBe(404);
    expect((await call(`/api/student/events/${comp}/rsvp`, cookie, { method: "POST", body: { status: "not_attending" }, origin: "https://evil.example" })).status).toBe(403);
  });
});
