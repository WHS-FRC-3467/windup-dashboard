import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));
vi.mock("../src/slack/publish", () => ({
  publishEvent: vi.fn(async () => {}),
  refreshEventMessage: vi.fn(async () => {}),
  announceCancellation: vi.fn(async () => {}),
}));

import { refreshEventMessage, announceCancellation } from "../src/slack/publish";
import { syncCalendars } from "../src/jobs/sync";
import { previewMatches } from "../src/jobs/preview";
import { blackoutReason, coveredDates, computeBlackouts, isBlackoutEntry } from "../src/jobs/blackout";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { makeEnv, insertEvent } from "./helpers/d1";
import { TEST_CONFIG_YAML } from "./helpers/config";

const t = (iso: string) => Date.parse(iso);
const NOW = new Date("2026-11-04T17:00:00Z"); // Wed Nov 4 2026 noon EST
const NY = "America/New_York";

function blackoutConfig(): AppConfig {
  const yaml = TEST_CONFIG_YAML.replace(
    "    publish: { mode: weekly",
    '    blackout: { title_contains: ["no 3467 meeting", "no meeting"] }\n    publish: { mode: weekly',
  );
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}
const cfg = blackoutConfig();

type G = Record<string, unknown>;
let items: G[] = [];
const timed = (id: string, summary: string, start: string, end: string): G => ({ id, status: "confirmed", summary, start: { dateTime: start }, end: { dateTime: end } });
const allDay = (id: string, summary: string, start: string, endExcl: string): G => ({ id, status: "confirmed", summary, start: { date: start }, end: { date: endExcl } });
const row = (env: any, gid: string) => env.DB.prepare("SELECT * FROM events WHERE gcal_event_id = ?1").bind(gid).first();

beforeEach(() => {
  vi.clearAllMocks();
  items = [];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items }), { status: 200 })));
});
afterEach(() => vi.unstubAllGlobals());

describe("blackout helpers", () => {
  it("reason is the text in parentheses, else the title", () => {
    expect(blackoutReason("NO 3467 Meeting (Elections)")).toBe("Elections");
    expect(blackoutReason("No meeting")).toBe("No meeting");
  });
  it("covered dates: all-day spans start..end-exclusive; timed = start date", () => {
    const ev = { start: t("2026-11-26T05:00:00Z"), end: t("2026-11-29T05:00:00Z"), allDay: true };
    expect(coveredDates(ev, NY)).toEqual(["2026-11-26", "2026-11-27", "2026-11-28"]);
    expect(coveredDates({ start: t("2026-11-10T23:30:00Z"), end: t("2026-11-11T01:00:00Z"), allDay: false }, NY)).toEqual(["2026-11-10"]);
  });
  it("detects blackout entries case-insensitively and maps them per type", () => {
    expect(isBlackoutEntry(cfg, { title: "no 3467 MEETING (Elections)" })).toBe(true);
    expect(isBlackoutEntry(cfg, { title: "Team Meeting - WHS" })).toBe(false);
    const m = computeBlackouts(cfg, [
      { calendarId: "c", id: "b", status: "confirmed", title: "NO 3467 Meeting (Elections)", description: null, location: null, start: t("2026-11-03T05:00:00Z"), end: t("2026-11-04T05:00:00Z"), allDay: true, htmlLink: null },
    ]);
    expect([...m.keys()]).toEqual(["meeting"]);
    expect(m.get("meeting")!.get("2026-11-03")).toEqual({ title: "NO 3467 Meeting (Elections)", reason: "Elections" });
  });
});

describe("sync with blackouts", () => {
  let env: any;
  beforeEach(() => {
    env = makeEnv();
  });

  it("all-day blackout prevents a same-day timed meeting; the blackout entry itself is not inserted", async () => {
    items = [
      allDay("b1", "NO 3467 Meeting (Elections)", "2026-11-10", "2026-11-11"),
      timed("m1", "Team Meeting - WHS", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00"),
      timed("m2", "Team Meeting - WHS", "2026-11-12T18:00:00-05:00", "2026-11-12T20:00:00-05:00"),
    ];
    const s = await syncCalendars(env, cfg, NOW);
    expect(await row(env, "b1")).toBeNull();
    expect(await row(env, "m1")).toBeNull();
    expect(await row(env, "m2")).toMatchObject({ type_id: "meeting", status: "scheduled" });
    expect(s.blackedOut).toBe(1);
  });

  it("multi-day blackout covers every date; existing unpublished rows are deleted", async () => {
    await insertEvent(env, { gcal_event_id: "m2", type_id: "meeting", start_at: t("2026-11-27T23:00:00Z"), end_at: t("2026-11-28T01:00:00Z") });
    items = [
      allDay("b1", "No meeting (Thanksgiving)", "2026-11-26", "2026-11-29"),
      timed("m1", "Team Meeting", "2026-11-26T18:00:00-05:00", "2026-11-26T20:00:00-05:00"),
      timed("m2", "Team Meeting", "2026-11-27T18:00:00-05:00", "2026-11-27T20:00:00-05:00"),
      timed("m3", "Team Meeting", "2026-11-28T10:00:00-05:00", "2026-11-28T12:00:00-05:00"),
      timed("m4", "Team Meeting", "2026-11-29T18:00:00-05:00", "2026-11-29T20:00:00-05:00"),
    ];
    await syncCalendars(env, cfg, NOW);
    for (const g of ["m1", "m2", "m3"]) expect(await row(env, g)).toBeNull();
    expect(await row(env, "m4")).not.toBeNull();
  });

  it("published meeting is cancelled with the reason, announced once, and reinstated when the blackout is removed", async () => {
    const id = await insertEvent(env, {
      gcal_event_id: "m1",
      type_id: "meeting",
      title: "Team Meeting - WHS",
      location: null,
      start_at: t("2026-11-10T23:00:00Z"),
      end_at: t("2026-11-11T01:00:00Z"),
      published_at: 1,
    });
    items = [
      allDay("b1", "NO 3467 Meeting (Elections)", "2026-11-10", "2026-11-11"),
      timed("m1", "Team Meeting - WHS", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00"),
    ];
    await syncCalendars(env, cfg, NOW);
    await syncCalendars(env, cfg, NOW);
    expect(await row(env, "m1")).toMatchObject({ status: "cancelled", change_note: "Elections" });
    expect(announceCancellation).toHaveBeenCalledTimes(1);
    expect(announceCancellation).toHaveBeenCalledWith(env, id);

    items = [timed("m1", "Team Meeting - WHS", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00")];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.reinstated).toBe(1);
    expect(await row(env, "m1")).toMatchObject({ status: "scheduled", change_note: "Event reinstated" });
    expect(refreshEventMessage).toHaveBeenCalledTimes(1);
  });

  it("other event types on a blacked-out date are unaffected", async () => {
    items = [
      allDay("b1", "NO 3467 Meeting (Elections)", "2026-11-10", "2026-11-11"),
      timed("c1", "District event", "2026-11-10T09:00:00-05:00", "2026-11-10T17:00:00-05:00"),
    ];
    await syncCalendars(env, cfg, NOW);
    expect(await row(env, "c1")).toMatchObject({ type_id: "competition", status: "scheduled" });
  });

  it("a timed blackout entry blacks out its start date", async () => {
    items = [
      timed("b1", "No meeting", "2026-11-10T15:00:00-05:00", "2026-11-10T16:00:00-05:00"),
      timed("m1", "Team Meeting", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00"),
    ];
    await syncCalendars(env, cfg, NOW);
    expect(await row(env, "m1")).toBeNull();
    expect(await row(env, "b1")).toBeNull();
  });
});

describe("preview with blackouts", () => {
  it("annotates blackout entries and skipped events", async () => {
    const env = makeEnv();
    items = [
      allDay("b1", "NO 3467 Meeting (Elections)", "2026-11-10", "2026-11-11"),
      timed("m1", "Team Meeting - WHS", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00"),
      timed("c1", "District event", "2026-11-10T09:00:00-05:00", "2026-11-10T17:00:00-05:00"),
    ];
    const out = await previewMatches(env, cfg, 60, NOW.getTime());
    const by = Object.fromEntries(out.map((i) => [i.gcalEventId, i]));
    expect(by.b1).toMatchObject({ typeId: null, plannedPublishAt: null, note: "Blackout: NO 3467 Meeting (Elections)" });
    expect(by.m1).toMatchObject({ typeId: "meeting", plannedPublishAt: null, note: "Skipped — blackout (Elections)" });
    expect(by.c1.typeId).toBe("competition");
    expect(by.c1.note).toBeUndefined();
    expect(by.c1.plannedPublishAt).toBe(NOW.getTime()); // inside the 21d lead window -> next tick
  });
});
