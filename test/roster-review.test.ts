import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { DateTime } from "luxon";

vi.mock("../src/slack/roster", async (orig) => ({
  ...(await orig<typeof import("../src/slack/roster")>()),
  getExpectedResponders: vi.fn(async () => ["U1", "U2"]),
}));
vi.mock("../src/slack/publish", async (orig) => ({ ...(await orig<typeof import("../src/slack/publish")>()), refreshEventMessage: vi.fn(async () => {}) }));
vi.mock("../src/slips/index", async (orig) => ({ ...(await orig<typeof import("../src/slips/index")>()), promptForSlip: vi.fn(async () => {}) }));

import { apiRoutes } from "../src/api/routes";
import { studentRoutes } from "../src/api/student";
import { rosterReview, personWithProgress } from "../src/api/review";
import { eventKind, inLetterWindow, seasonLabel, seasonOf } from "../src/lib/review";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { attendanceMcpTools } from "../src/apps/attendance/mcp";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import type { AppEnv } from "../src/env";
import type { McpToolContext } from "../src/mcp/types";

const app = new Hono<AppEnv>();
app.route("/api/student", studentRoutes);
app.route("/api", apiRoutes);

const HOUR = 3_600_000;
const DAY = 86_400_000;
const TZ = "America/New_York";
const ADMIN = "admin@team3467.org";
const VIEWER = "viewer@team3467.org";

// The test config, with District Events counted from competitions titled "district", and bonus, outreach
// and fundraiser types (listed before "meeting" so they match first).
const YAML = TEST_CONFIG_YAML.replace(
  "    checkin: { enabled: true, opens_before: 60m, late_after: 30m }\n  - id: meeting\n",
  `    checkin: { enabled: true, opens_before: 60m, late_after: 30m }
    kind: district_event
    kind_title_contains: [district]
  - id: bonus_meeting
    match: { title_contains: [extra meeting] }
    channel: C0MEETING
    publish: { mode: weekly, day: sunday, at: "18:00", horizon: 7d }
    hours_category: bonus
  - id: outreach
    match: { title_contains: [outreach] }
    channel: C0MEETING
    publish: { mode: lead_time, lead: 14d, at: "09:00" }
    hours_category: volunteer
    kind: outreach
  - id: fundraiser
    match: { title_contains: [fundraiser] }
    channel: C0MEETING
    publish: { mode: lead_time, lead: 14d, at: "09:00" }
    hours_category: volunteer
    kind: fundraiser
  - id: meeting
`,
);

function config(yaml = YAML): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const at = (y: number, m: number, d: number, h = 18) => DateTime.fromObject({ year: y, month: m, day: d, hour: h }, { zone: TZ }).toMillis();
const day = (y: number, m: number, d: number) => DateTime.fromObject({ year: y, month: m, day: d }, { zone: TZ }).toMillis();
// "Now" is in the 2026–27 season; the fixture is the whole 2025–26 season.
const NOW = at(2026, 12, 15, 12);

let env: any;
let cfg: AppConfig;

async function checkin(eventId: string, userId: string, notProductive = false) {
  const ev = await env.DB.prepare("SELECT start_at FROM events WHERE id = ?1").bind(eventId).first();
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late, not_productive_by) VALUES (?1, ?2, ?3, 'manual', 0, ?4)")
    .bind(eventId, userId, ev.start_at, notProductive ? ADMIN : null)
    .run();
}

async function ev(type_id: string, title: string, start: number, end: number, allDay = false) {
  return insertEvent(env, { type_id, title, start_at: start, end_at: end, all_day: allDay ? 1 : 0, published_at: start - 7 * DAY });
}

async function login(kind: "google" | "slack", subject: string): Promise<string> {
  const id = `s_${kind}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, 'Test', ?4, ?5)")
    .bind(id, kind, subject, Date.now(), Date.now() + DAY)
    .run();
  return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
}

async function call(path: string, cookie: string, opts: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { cookie };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.request(`https://ww.test${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
}

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env, YAML);
  cfg = config();
  // September 2025: two 3 h meetings. U1 both, U2 the first.
  const s1 = await ev("meeting", "Team meeting", at(2025, 9, 8), at(2025, 9, 8) + 3 * HOUR);
  const s2 = await ev("meeting", "Team meeting", at(2025, 9, 15), at(2025, 9, 15) + 3 * HOUR);
  await checkin(s1, "U1");
  await checkin(s2, "U1");
  await checkin(s1, "U2");
  // October: two 3 h meetings, only U1. A 5 h outreach event, U1.
  for (const d of [6, 13]) await checkin(await ev("meeting", "Team meeting", at(2025, 10, d), at(2025, 10, d) + 3 * HOUR), "U1");
  await checkin(await ev("outreach", "Library outreach", at(2025, 10, 20), at(2025, 10, 20) + 5 * HOUR), "U1");
  // November: a 4 h extra meeting (bonus), U1.
  await checkin(await ev("bonus_meeting", "Extra meeting", at(2025, 11, 2), at(2025, 11, 2) + 4 * HOUR), "U1");
  // March: two one-day District Events (8 h each) and a scrimmage (not a District Event), all U1.
  for (const d of [7, 21]) await checkin(await ev("competition", "NE District Event", day(2026, 3, d), day(2026, 3, d + 1), true), "U1");
  await checkin(await ev("competition", "Week Zero competition scrimmage", day(2026, 2, 14), day(2026, 2, 15), true), "U1");
  // June: a fundraiser, U1. In the season (membership) but after May (not the letter).
  await checkin(await ev("fundraiser", "Bottle drive fundraiser", at(2026, 6, 6, 10), at(2026, 6, 6, 13)), "U1");
});

describe("season math", () => {
  it("names seasons by their start year and knows the letter window", () => {
    expect(seasonOf(cfg, at(2025, 9, 1, 0))).toBe(2025);
    expect(seasonOf(cfg, at(2025, 8, 31, 23))).toBe(2024);
    expect(seasonOf(cfg, NOW)).toBe(2026);
    expect(seasonLabel(cfg, 2025)).toBe("2025–26");
    expect(inLetterWindow(cfg, at(2026, 5, 31))).toBe(true);
    expect(inLetterWindow(cfg, at(2026, 6, 1))).toBe(false);
    expect(inLetterWindow(cfg, at(2025, 9, 1))).toBe(true);
  });

  it("counts an event kind only for titles that match kind_title_contains", () => {
    const comp = cfg.event_types.find((t) => t.id === "competition")!;
    expect(eventKind(comp, { title: "NE District Granite State Event" })).toBe("district_event");
    expect(eventKind(comp, { title: "Week Zero competition scrimmage" })).toBeNull();
    expect(eventKind(cfg.event_types.find((t) => t.id === "outreach"), { title: "anything" })).toBe("outreach");
    expect(eventKind(cfg.event_types.find((t) => t.id === "meeting"), { title: "Team meeting" })).toBeNull();
  });

  it("has defaults that follow the handbook, and validates", () => {
    const rr = config(TEST_CONFIG_YAML).roster_review;
    expect(rr).toMatchObject({ threshold: 0.5, season_start_month: 9, membership: { outreach: 1, fundraisers: 1 } });
    expect(rr.varsity).toMatchObject({ enabled: true, hours_required: 400, hours_categories: ["core", "bonus"], district_events: 2, seasons: 2, hours_end_month: 5 });
    expect(parseConfigYaml(YAML.replace("kind: outreach", "kind: party")).ok).toBe(false);
    expect(parseConfigYaml(`${TEST_CONFIG_YAML}\nroster_review: { threshold: 1.5 }\n`).ok).toBe(false);
  });
});

describe("roster review", () => {
  it("shows each month's core attendance and flags ended months below the threshold", async () => {
    const r = await rosterReview(env, cfg, 2025, NOW);
    expect(r.label).toBe("2025–26");
    expect(r.months.map((m) => m.key)).toEqual(["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08"]);
    expect(r.months.every((m) => m.ended)).toBe(true);
    const u1 = r.people.find((p) => p.userId === "U1")!;
    const u2 = r.people.find((p) => p.userId === "U2")!;
    expect(u1.months["2025-09"]).toMatchObject({ eligible: 2, attended: 2, rate: 1, flagged: false });
    // Exactly 50% is not below the threshold.
    expect(u2.months["2025-09"]).toMatchObject({ eligible: 2, attended: 1, rate: 0.5, flagged: false });
    expect(u2.months["2025-10"]).toMatchObject({ eligible: 2, attended: 0, rate: 0, flagged: true });
    // Optional bonus events never count: November had none that are core.
    expect(u2.months["2025-11"]).toMatchObject({ eligible: 0, rate: null, flagged: false });
    // Core events in the season: 4 meetings + 3 competitions.
    expect(u1.year).toMatchObject({ eligible: 7, attended: 7, flagged: false });
    expect(u2.year).toMatchObject({ eligible: 7, attended: 1, flagged: true });
    expect(u2.flaggedMonths).toBe(3); // Oct, Feb (scrimmage), Mar (District Events)
    expect(r.seasons.map((s) => s.season)).toEqual([2026, 2025]);
    // The wording for the column popups comes from the active config.
    expect(r.requirements.membership).toEqual(["An outreach event", "Help with a fundraiser"]);
    expect(r.requirements.varsity).toContain("400 qualified meeting hours");
    expect(r.requirements.letterHoursWindow).toBe("September to May");
  });

  it("doesn't flag the month in progress", async () => {
    const r = await rosterReview(env, cfg, 2025, at(2025, 10, 10, 12));
    expect(r.months.map((m) => m.key)).toEqual(["2025-09", "2025-10"]);
    const u2 = r.people.find((p) => p.userId === "U2")!;
    expect(u2.months["2025-10"]).toMatchObject({ attended: 0, eligible: 1, flagged: false });
  });

  it("reviews only the students: members of the roster groups, never mentors or excluded users", async () => {
    const member = (g: string, u: string) => env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES (?1, ?2)").bind(g, u).run();
    // A mentor (in the mentor group only) and an excluded user who both checked in.
    const s = await ev("meeting", "Team meeting", at(2025, 9, 22), at(2025, 9, 22) + 3 * HOUR);
    await checkin(s, "U_MENTOR");
    await checkin(s, "U_EXCLUDED");
    await member("S_STUDENTS", "U1");
    await member("S_STUDENTS", "U2");
    await member("S_STUDENTS", "U_EXCLUDED");
    await member("S_MENTORS", "U_MENTOR");
    const ids = async (c: AppConfig) => (await rosterReview(env, c, 2025, NOW)).people.map((p) => p.userId).sort();
    // Default: roster.default_usergroups, less roster.exclude_slack_users.
    expect(await ids(cfg)).toEqual(["U1", "U2"]);
    // roster_review.usergroups wins over the roster's groups.
    expect(await ids(config(`${YAML}\nroster_review: { usergroups: [S_MENTORS] }\n`))).toEqual(["U_MENTOR"]);
    // Nobody in the groups yet (roster not synced): everyone, as before.
    expect(await ids(config(`${YAML}\nroster_review: { usergroups: [S_EMPTY] }\n`))).toEqual(["U1", "U2", "U_EXCLUDED", "U_MENTOR"]);
  });

  it("the connector tool returns flagged students without notes", async () => {
    await env.DB.prepare("INSERT INTO roster_notes (user_id, month, note, updated_by, updated_at) VALUES ('U2', '2025-10', 'private note', ?1, 1)").bind(ADMIN).run();
    const tool = attendanceMcpTools.find((t) => t.name === "attendance_roster_review")!;
    const ctx = { env, cfg, email: VIEWER, role: "mentor" } as unknown as McpToolContext;
    const out = (await tool.run(ctx, tool.input.parse({ season: 2025 }))) as any;
    expect(out.students.map((s: any) => s.userId)).toEqual(["U2"]);
    expect(JSON.stringify(out)).not.toContain("private note");
    expect(JSON.stringify(out)).not.toContain("@");
    const one = (await tool.run(ctx, tool.input.parse({ slackUserId: "U1" }))) as any;
    expect(one).toMatchObject({ found: true, season: "2026–27" });
  });
});

describe("varsity letter and membership progress", () => {
  const progressFor = async (c: AppConfig, userId = "U1") => (await personWithProgress(env, c, userId, at(2026, 7, 1, 12))).progress;

  it("counts qualified hours (core and bonus, Sep–May), District Events, fundraisers and outreach", async () => {
    const p = await progressFor(cfg);
    expect(p).toMatchObject({ season: 2025, label: "2025–26", ended: false });
    const v = Object.fromEntries(p.varsity!.requirements.map((r) => [r.id, r]));
    // Core: 4 meetings × 3 h + 3 competition days × 8 h = 36; bonus 4. Outreach (volunteer) and the June fundraiser don't count.
    expect(v.hours).toMatchObject({ have: 40, need: 400, done: false });
    expect(v.district_events).toMatchObject({ have: 2, need: 2, done: true });
    expect(v.outreach).toMatchObject({ have: 1, done: true });
    expect(v.fundraisers).toMatchObject({ have: 0, done: false }); // June is after the letter window
    expect(v.seasons).toMatchObject({ have: 1, need: 2, done: false });
    expect(v.leadership).toMatchObject({ have: 0, manual: true, done: false });
    const m = Object.fromEntries(p.membership.requirements.map((r) => [r.id, r]));
    expect(m.outreach.done).toBe(true);
    expect(m.fundraisers.done).toBe(true); // the whole season counts for membership
    expect(p.membership).toMatchObject({ met: 2, total: 2 });
  });

  it("hours_categories decides which hours qualify, and Not productive check-ins never do", async () => {
    const coreOnly = config(`${YAML}\nroster_review: { varsity: { hours_categories: [core] } }\n`);
    expect((await progressFor(coreOnly)).varsity!.requirements.find((r) => r.id === "hours")!.have).toBe(36);
    const all = config(`${YAML}\nroster_review: { varsity: { hours_categories: [core, bonus, volunteer] } }\n`);
    expect((await progressFor(all)).varsity!.requirements.find((r) => r.id === "hours")!.have).toBe(45); // + 5 h outreach (May window excludes the fundraiser)
    // A Not productive check-in at an outreach event: no hours and no outreach credit.
    await checkin(await ev("outreach", "Park outreach", at(2025, 12, 6, 10), at(2025, 12, 6, 12)), "U2", true);
    const u2 = await progressFor(cfg, "U2");
    expect(u2.membership.requirements.find((r) => r.id === "outreach")!.have).toBe(0);
  });

  it("is hidden when switched off, and leaves out requirements set to 0", async () => {
    const off = config(`${YAML}\nroster_review: { varsity: { enabled: false }, membership: { fundraisers: 0 } }\n`);
    const p = await progressFor(off);
    expect(p.varsity).toBeNull();
    expect(p.membership.requirements.map((r) => r.id)).toEqual(["outreach"]);
  });
});

describe("API", () => {
  it("mentors read the review and write notes; an empty note deletes; students can't", async () => {
    const mentor = await login("google", VIEWER);
    const res = await call("/api/roster-review?season=2025", mentor);
    expect(res.status).toBe(200);
    expect((await res.json()).people.length).toBe(2);

    const put = await call("/api/roster-review/notes", mentor, { method: "PUT", body: { userId: "U2", month: "2025-10", note: " Check-in with two mentors. " } });
    expect(put.status).toBe(200);
    expect((await put.json()).note).toMatchObject({ userId: "U2", month: "2025-10", note: "Check-in with two mentors.", updatedBy: VIEWER });
    const review = await (await call("/api/roster-review?season=2025", mentor)).json();
    expect(review.notes).toHaveLength(1);
    const person = await (await call("/api/people/U2", mentor)).json();
    expect(person.reviewNotes).toHaveLength(1);
    expect(person.stats.buckets).toBeUndefined();
    // The note text stays out of the audit log.
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'roster_note_save'").first();
    expect(audit.detail).not.toContain("Check-in");

    expect((await call("/api/roster-review/notes", mentor, { method: "PUT", body: { userId: "U2", month: "2025-13", note: "x" } })).status).toBe(400);
    await call("/api/roster-review/notes", mentor, { method: "PUT", body: { userId: "U2", month: "2025-10", note: "  " } });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM roster_notes").first()).n).toBe(0);

    const student = await login("slack", "U2");
    expect((await call("/api/roster-review", student)).status).toBe(401);
  });

  it("only admins tick leadership or set seasons before Windup, and the student sees their progress without notes", async () => {
    const season = seasonOf(cfg, Date.now());
    const mentor = await login("google", VIEWER);
    const admin = await login("google", ADMIN);
    expect((await call("/api/people/U1/leadership", mentor, { method: "PUT", body: { season, done: true } })).status).toBe(403);
    expect((await call("/api/people/U1/leadership", admin, { method: "PUT", body: { season, done: true, note: "Build captain" } })).status).toBe(200);
    expect((await call("/api/people/U1/prior-seasons", admin, { method: "PUT", body: { seasons: 1 } })).status).toBe(200);
    await call("/api/roster-review/notes", mentor, { method: "PUT", body: { userId: "U1", month: "2025-10", note: "staff only" } });

    const detail = await (await call("/api/people/U1", mentor)).json();
    const lead = detail.progress.varsity.requirements.find((r: any) => r.id === "leadership");
    expect(lead).toMatchObject({ done: true, hint: "Build captain" });
    expect(detail.priorSeasons).toBe(1);

    const overview = await (await call("/api/student/overview", await login("slack", "U1"))).json();
    expect(overview.progress.varsity.requirements.find((r: any) => r.id === "leadership").done).toBe(true);
    expect(overview.progress.varsity.requirements.find((r: any) => r.id === "seasons").hint).toContain("1 before Windup");
    expect(JSON.stringify(overview)).not.toContain("staff only");
    expect(JSON.stringify(overview)).not.toContain(ADMIN);
  });
});
