import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { DateTime } from "luxon";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";
import { attendanceMcpTools } from "../src/apps/attendance/mcp";
import { attendanceApp } from "../src/apps/attendance";
import type { McpToolContext } from "../src/mcp/types";

const TZ = "America/New_York";
const H = 3_600_000;
const D = 86_400_000;

let env: any;
let ctx: McpToolContext;
let fetchCalls: string[];
const ids: Record<string, string> = {};

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const tool = attendanceMcpTools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const out = await tool.run(ctx, tool.input.parse(args));
  const json = JSON.stringify(out);
  // Privacy: never an email (nor slip file ids) in any output.
  expect(json).not.toContain("@");
  expect(json).not.toContain("DRIVEFILE");
  return out;
}

async function user(id: string, name: string, real: string | null, display: string | null) {
  await env.DB.prepare(
    "INSERT INTO slack_users (user_id, name, real_name, display_name, email, is_bot, deleted, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, 0)",
  )
    .bind(id, name, real, display, `${name}@school.example`)
    .run();
  await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(id).run();
}

async function rsvp(eventId: string, userId: string, status: string, at: number, previous: string | null = null) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)",
  )
    .bind(eventId, userId, status, at)
    .run();
  await env.DB.prepare("INSERT INTO response_log (event_id, user_id, action, previous, at, source) VALUES (?1, ?2, ?3, ?4, ?5, 'channel')")
    .bind(eventId, userId, status, previous, at)
    .run();
}

async function checkin(eventId: string, userId: string, at: number, late = 0, byEmail: string | null = null) {
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late, by_email) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(eventId, userId, at, byEmail ? "manual" : "qr", late, byEmail)
    .run();
}

beforeEach(async () => {
  fetchCalls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: unknown) => {
      fetchCalls.push(String(u));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  );
  env = makeEnv();
  await seedConfig(env);
  ctx = { env, cfg: testConfig(), caller: { email: "v@example.com", name: "Vic", role: "mentor" }, waitUntil: () => {} };
  const now = Date.now();

  await user("U1", "sam1", "Sam Smith", "Sam S");
  await user("U2", "alex", "Alex Lee", null);
  await user("U3", "sam3", "Sam Jones", null);

  // Past meeting: U1 said yes and checked in late (manually, by a mentor); U2 said yes, didn't come.
  ids.past = await insertEvent(env, { title: "Build meeting", start_at: now - 3 * D, end_at: now - 3 * D + 2 * H, published_at: now - 5 * D });
  await rsvp(ids.past, "U1", "not_attending", now - 4 * D - H);
  await rsvp(ids.past, "U1", "attending", now - 4 * D, "not_attending");
  await rsvp(ids.past, "U2", "attending", now - 4 * D);
  await checkin(ids.past, "U1", now - 3 * D + 20 * 60_000, 1, "mentor@team.example");

  // Cancelled meeting: U1's check-in must not count.
  ids.cancelled = await insertEvent(env, {
    title: "Cancelled meeting",
    start_at: now - 2 * D,
    end_at: now - 2 * D + 3 * H,
    published_at: now - 5 * D,
    status: "cancelled",
  });
  await checkin(ids.cancelled, "U1", now - 2 * D);

  // Past all-day competition (2 days, exclusive end): credits 2 × 8 h. Needs slips.
  const day = DateTime.fromMillis(now, { zone: TZ }).startOf("day").minus({ days: 5 });
  ids.comp = await insertEvent(env, {
    type_id: "competition",
    title: "District competition",
    start_at: day.toMillis(),
    end_at: day.plus({ days: 2 }).toMillis(),
    all_day: 1,
    published_at: now - 20 * D,
  });
  await rsvp(ids.comp, "U1", "attending", now - 10 * D);
  await rsvp(ids.comp, "U2", "attending", now - 10 * D);
  await checkin(ids.comp, "U1", day.plus({ hours: 8 }).toMillis());
  await env.DB.prepare(
    "INSERT INTO slips (event_id, user_id, status, drive_file_ids, submitted_at, verified_by, verified_at, updated_at) VALUES (?1, 'U1', 'verified', '[\"DRIVEFILE1\"]', 1, 'mentor@team.example', 2, 2)",
  )
    .bind(ids.comp)
    .run();
  await env.DB.prepare("INSERT INTO slip_log (event_id, user_id, action, files, note, by_email, at) VALUES (?1, 'U1', 'verified', NULL, NULL, 'mentor@team.example', ?2)")
    .bind(ids.comp, now - 6 * D)
    .run();
  await env.DB.prepare("INSERT INTO dm_log (user_id, kind, event_id, text, ok, at) VALUES ('U2', 'slip_reminder', ?1, 'secret dm text', 1, ?2)")
    .bind(ids.comp, now - 6 * D)
    .run();

  // Happening now: U2 checked in, U1 said yes but hasn't.
  ids.now = await insertEvent(env, { title: "Tonight meeting", start_at: now - 30 * 60_000, end_at: now + 90 * 60_000, published_at: now - D });
  await rsvp(ids.now, "U1", "attending", now - D);
  await checkin(ids.now, "U2", now - 10 * 60_000);
});

afterEach(() => {
  // No tool may talk to Slack (or anything else).
  expect(fetchCalls.filter((u) => u.includes("slack.com"))).toEqual([]);
  expect(fetchCalls).toEqual([]);
  vi.unstubAllGlobals();
});

const date = (ms: number) => DateTime.fromMillis(ms, { zone: TZ }).toISODate()!;

describe("attendance MCP tools", () => {
  it("are registered on the app with the attendance_ prefix, read-only, with described inputs", () => {
    expect(attendanceApp.mcpTools).toBe(attendanceMcpTools);
    expect(attendanceMcpTools.map((t) => t.name).sort()).toEqual([
      "attendance_activity",
      "attendance_get_event",
      "attendance_here_now",
      "attendance_hours_report",
      "attendance_list_events",
      "attendance_person",
      "attendance_roster_review",
    ]);
    for (const t of attendanceMcpTools) {
      expect(t.access).toBe("read");
      expect(t.description.length).toBeGreaterThan(40);
      for (const [k, v] of Object.entries<any>(t.input.shape)) expect(v.description, `${t.name}.${k}`).toBeTruthy();
    }
  });

  it("attendance_list_events lists events with counts and hides cancelled ones by default", async () => {
    const now = Date.now();
    const args = { from: date(now - 7 * D), to: date(now + D) };
    const r = await call("attendance_list_events", args);
    const titles = r.events.map((e: any) => e.title);
    expect(titles).toContain("Build meeting");
    expect(titles).toContain("District competition");
    expect(titles).not.toContain("Cancelled meeting");
    const past = r.events.find((e: any) => e.id === ids.past);
    expect(past.counts).toMatchObject({ yes: 2, no: 0, noAnswer: 1, checkedIn: 1 });
    expect(past.start).toMatch(/^\d{4}-\d{2}-\d{2}T.*-0[45]:00$/);
    expect(past.startMs).toBeTypeOf("number");

    const all = await call("attendance_list_events", { ...args, includeCancelled: true });
    expect(all.events.map((e: any) => e.title)).toContain("Cancelled meeting");

    const comps = await call("attendance_list_events", { ...args, typeId: "competition" });
    expect(comps.events.map((e: any) => e.id)).toEqual([ids.comp]);
  });

  it("attendance_get_event gives RSVPs, check-ins with late flag, and missing slips for the roster", async () => {
    const r = await call("attendance_get_event", { eventId: ids.past });
    expect(r.event.rsvps.map((p: any) => [p.userId, p.rsvp])).toEqual(
      expect.arrayContaining([
        ["U1", "yes"],
        ["U2", "yes"],
      ]),
    );
    expect(r.event.noAnswer.map((p: any) => p.userId)).toEqual(["U3"]);
    expect(r.event.checkins).toEqual([expect.objectContaining({ userId: "U1", late: true, method: "manual" })]);
    expect(r.event.missingSlips).toBeNull();

    const comp = await call("attendance_get_event", { eventId: ids.comp });
    expect(comp.event.slipRequired).toBe(true);
    expect(comp.event.missingSlips).toEqual([{ userId: "U2", name: "Alex Lee", slipStatus: "missing" }]);

    await expect(call("attendance_get_event", { eventId: "nope" })).rejects.toThrow(/No event/);
  });

  it("attendance_here_now shows the current event and who has checked in", async () => {
    const r = await call("attendance_here_now");
    expect(r.happeningNow).toBe(true);
    expect(r.events).toHaveLength(1);
    expect(r.events[0].id).toBe(ids.now);
    expect(r.events[0].checkedIn.map((p: any) => p.userId)).toEqual(["U2"]);
    expect(r.events[0].saidYesNotCheckedIn.map((p: any) => p.userId)).toEqual(["U1"]);
  });

  it("attendance_here_now ignores cancelled events", async () => {
    await env.DB.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?1").bind(ids.now).run();
    const r = await call("attendance_here_now");
    expect(r.happeningNow).toBe(false);
    expect(r.events).toEqual([]);
  });

  it("attendance_person returns candidates when a name is ambiguous", async () => {
    const r = await call("attendance_person", { name: "sam" });
    expect(r.found).toBe(false);
    expect(r.ambiguous).toBe(true);
    expect(r.candidates.map((c: any) => c.userId).sort()).toEqual(["U1", "U3"]);

    // A one-word exact name doesn't settle it: "Jake" is also Jake Kistler's first name. Exact match first.
    await user("U4", "jake", "Jake", null);
    await user("U5", "jkistler", "Jake Kistler", null);
    const jake = await call("attendance_person", { name: "jake" });
    expect(jake.ambiguous).toBe(true);
    expect(jake.candidates.map((c: any) => c.userId)).toEqual(["U4", "U5"]);
    // A full name does.
    expect((await call("attendance_person", { name: "jake kistler" })).person.userId).toBe("U5");

    const none = await call("attendance_person", { name: "Nobody" });
    expect(none.found).toBe(false);
  });

  it("attendance_person gives hours (cancelled excluded, all-day credited) and a timeline", async () => {
    const r = await call("attendance_person", { name: "SAM SMITH" });
    expect(r.found).toBe(true);
    expect(r.person.userId).toBe("U1");
    // 2 h meeting + 2 all-day days × 8 h; the cancelled meeting's 3 h don't count.
    expect(r.stats.hours).toBe(18);
    expect(r.stats.checkins).toBe(2);
    const titles = r.timeline.map((t: any) => t.title);
    expect(titles).toContain("Cancelled meeting");
    expect(r.timeline.find((t: any) => t.eventId === ids.cancelled).hours).toBe(0);
    expect(r.timeline.find((t: any) => t.eventId === ids.comp).slip).toMatchObject({ status: "verified", verified: true });

    // Events that haven't started go under upcoming, never in the history.
    const future = await insertEvent(env, { title: "Next week meeting", start_at: Date.now() + 7 * D, end_at: Date.now() + 7 * D + 2 * H, published_at: Date.now() - D });
    await rsvp(future, "U1", "attending", Date.now() - H);
    const withFuture = await call("attendance_person", { slackUserId: "U1" });
    expect(withFuture.timeline.map((t: any) => t.eventId)).not.toContain(future);
    expect(withFuture.timeline.map((t: any) => t.eventId)).toContain(ids.past);
    expect(withFuture.upcoming).toMatchObject([{ eventId: future, rsvp: "yes" }]);

    const byId = await call("attendance_person", { slackUserId: "U1" });
    expect(byId.stats.hours).toBe(18);
    expect((await call("attendance_person", { slackUserId: "U999" })).found).toBe(false);
    await expect(call("attendance_person", {})).rejects.toThrow(/name or a slackUserId/);
  });

  it("attendance_hours_report matches computePeopleStats and filters", async () => {
    const r = await call("attendance_hours_report");
    expect(r.people[0]).toMatchObject({ userId: "U1", hours: 18 });
    const below = await call("attendance_hours_report", { belowHours: 10 });
    expect(below.people.map((p: any) => p.userId).sort()).toEqual(["U2", "U3"]);
    expect(below.order).toBe("least");
    const group = await call("attendance_hours_report", { usergroup: "@s_students" });
    expect(group.total).toBe(3);
    const empty = await call("attendance_hours_report", { usergroup: "nope" });
    expect(empty.total).toBe(0);
    // Only the last 2 days: just the meeting happening now (U2 checked in, 2 h).
    const recent = await call("attendance_hours_report", { from: date(Date.now() - D) });
    expect(recent.people.find((p: any) => p.userId === "U1").hours).toBe(0);
    expect(recent.people.find((p: any) => p.userId === "U2").hours).toBe(2);
  });

  it("attendance_activity lists RSVP changes and slip actions, never bot DMs", async () => {
    const r = await call("attendance_activity");
    const kinds = r.items.map((i: any) => i.kind);
    expect(kinds).toContain("changed");
    expect(kinds).toContain("slip_verified");
    expect(kinds).not.toContain("dm");
    expect(JSON.stringify(r)).not.toContain("secret dm text");
    const slip = r.items.find((i: any) => i.kind === "slip_verified");
    expect(slip.slip).toEqual({ photos: null, note: null, byMentor: true });

    const forEvent = await call("attendance_activity", { eventId: ids.past });
    expect(forEvent.items.every((i: any) => i.eventId === ids.past)).toBe(true);
    expect(forEvent.items.find((i: any) => i.kind === "changed")).toMatchObject({ userId: "U1", answer: "yes", previous: "no" });

    const limited = await call("attendance_activity", { limit: 1 });
    expect(limited.items).toHaveLength(1);
    expect(limited.more).toBe(true);
  });

  it("rejects bad dates", async () => {
    const t = attendanceMcpTools.find((x) => x.name === "attendance_list_events")!;
    expect(() => t.input.parse({ from: "next week", to: "2026-01-01" })).toThrow();
    await expect(call("attendance_list_events", { from: "2026-02-30", to: "2026-03-01" })).rejects.toThrow(/valid date/);
  });
});
