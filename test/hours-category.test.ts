import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../src/slack/roster", async (orig) => ({
  ...(await orig<typeof import("../src/slack/roster")>()),
  getExpectedResponders: vi.fn(async () => ["U1", "U2"]),
}));

import { computePeopleStats } from "../src/api/data";
import { buildEventBlocks } from "../src/slack/blocks";
import { hoursCategory } from "../src/lib/hours";
import { attendanceMcpTools } from "../src/apps/attendance/mcp";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import type { McpToolContext } from "../src/mcp/types";

const HOUR = 3_600_000;
const DAY = 86_400_000;

// The test config plus a bonus type and a volunteer type, listed before "meeting" so they match first.
const YAML = TEST_CONFIG_YAML.replace(
  "  - id: meeting\n",
  `  - id: bonus_meeting
    match: { title_contains: [extra meeting, drive team] }
    channel: C0MEETING
    publish: { mode: weekly, day: sunday, at: "18:00", horizon: 7d }
    hours_category: bonus
  - id: volunteer
    match: { title_contains: [outreach] }
    channel: C0MEETING
    publish: { mode: lead_time, lead: 14d, at: "09:00" }
    hours_category: volunteer
  - id: meeting
`,
);

function config(): AppConfig {
  const r = parseConfigYaml(YAML);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

let env: any;
let cfg: AppConfig;

async function checkin(eventId: string, userId: string, at: number) {
  await env.DB.prepare("INSERT INTO checkins (event_id, user_id, checked_in_at, method, late) VALUES (?1, ?2, ?3, 'qr', 0)").bind(eventId, userId, at).run();
}

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env, YAML);
  cfg = config();
  const base = Date.now() - 20 * DAY;
  const pub = { published_at: base - DAY };
  // Core: 2 h meeting, both checked in. Then a 3 h meeting only U1 attended.
  const m1 = await insertEvent(env, { ...pub, type_id: "meeting", title: "Team meeting", start_at: base, end_at: base + 2 * HOUR });
  const m2 = await insertEvent(env, { ...pub, type_id: "meeting", title: "Team meeting", start_at: base + DAY, end_at: base + DAY + 3 * HOUR });
  // Bonus: 4 h extra Sunday meeting, only U1. Volunteer: 5 h outreach, only U2.
  const b = await insertEvent(env, { ...pub, type_id: "bonus_meeting", title: "Extra meeting", start_at: base + 2 * DAY, end_at: base + 2 * DAY + 4 * HOUR });
  const v = await insertEvent(env, { ...pub, type_id: "volunteer", title: "Library outreach", start_at: base + 3 * DAY, end_at: base + 3 * DAY + 5 * HOUR });
  await checkin(m1, "U1", base);
  await checkin(m1, "U2", base);
  await checkin(m2, "U1", base + DAY);
  await checkin(b, "U1", base + 2 * DAY);
  await checkin(v, "U2", base + 3 * DAY);
});

describe("hours categories", () => {
  it("defaults to core and validates the value", () => {
    expect(hoursCategory(config().event_types.find((t) => t.id === "meeting"))).toBe("core");
    expect(hoursCategory(config().event_types.find((t) => t.id === "bonus_meeting"))).toBe("bonus");
    expect(hoursCategory({ ...config().event_types[0]!, counts_for_hours: false })).toBeNull();
    expect(parseConfigYaml(YAML.replace("hours_category: bonus", "hours_category: extra")).ok).toBe(false);
  });

  it("splits hours into core, bonus and volunteer, all adding to the total", async () => {
    const { stats } = await computePeopleStats(env, cfg);
    const by = Object.fromEntries(stats.map((s) => [s.userId, s]));
    expect(by.U1).toMatchObject({ hours: 9, coreHours: 5, bonusHours: 4, volunteerHours: 0 });
    expect(by.U2).toMatchObject({ hours: 7, coreHours: 2, bonusHours: 0, volunteerHours: 5 });
  });

  it("never counts bonus or volunteer events toward attendance rate", async () => {
    const { stats } = await computePeopleStats(env, cfg);
    const by = Object.fromEntries(stats.map((s) => [s.userId, s]));
    // Two core meetings are eligible for both; U2 missed one core meeting and the bonus meeting.
    expect(by.U1).toMatchObject({ eligibleEvents: 2, attendedEligible: 2, attendanceRate: 1 });
    expect(by.U2).toMatchObject({ eligibleEvents: 2, attendedEligible: 1, attendanceRate: 0.5 });
  });

  it("marks timeline rows with their category, and missed optional events aren't eligible", async () => {
    const { timeline } = await computePeopleStats(env, cfg, { userId: "U2" });
    const bonus = timeline!.find((t) => t.typeId === "bonus_meeting")!;
    expect(bonus).toMatchObject({ hoursCategory: "bonus", eligible: false, hours: 0, checkin: null });
    const vol = timeline!.find((t) => t.typeId === "volunteer")!;
    expect(vol).toMatchObject({ hoursCategory: "volunteer", eligible: false, hours: 5 });
  });

  it("the connector's hours report carries the split", async () => {
    const tool = attendanceMcpTools.find((t) => t.name === "attendance_hours_report")!;
    const ctx = { env, cfg, email: "viewer@team3467.org", role: "mentor" } as unknown as McpToolContext;
    const out = (await tool.run(ctx, tool.input.parse({}))) as any;
    const u1 = out.people.find((p: any) => p.userId === "U1");
    expect(u1).toMatchObject({ hours: 9, coreHours: 5, bonusHours: 4, volunteerHours: 0 });
  });
});

describe("Slack post", () => {
  const ev = {
    id: "ev1",
    title: "Extra meeting",
    description: null,
    location: "Shop",
    start_at: Date.UTC(2026, 0, 4, 18),
    end_at: Date.UTC(2026, 0, 4, 21),
    all_day: 0,
    html_link: null,
    status: "scheduled" as const,
    change_note: null,
  };
  const base = { event: ev as any, timezone: "America/New_York", typeName: "Bonus meeting", attending: [], notAttending: [], noResponse: 0, locked: false, slipDeadline: null };
  const text = (blocks: any[]) => JSON.stringify(blocks);

  it("says a bonus or volunteer event is optional", () => {
    expect(text(buildEventBlocks({ ...base, hoursCategory: "bonus" }).blocks)).toContain("Bonus hours");
    expect(text(buildEventBlocks({ ...base, hoursCategory: "volunteer" }).blocks)).toContain("Volunteer hours");
  });

  it("adds nothing for core events", () => {
    const t = text(buildEventBlocks({ ...base, hoursCategory: "core" }).blocks);
    expect(t).not.toContain("Bonus hours");
    expect(t).not.toContain("Volunteer hours");
  });
});
