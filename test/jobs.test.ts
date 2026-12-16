import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));
vi.mock("../src/slack/publish", () => ({
  publishEvent: vi.fn(),
  refreshEventMessage: vi.fn(async () => {}),
  announceCancellation: vi.fn(async () => {}),
}));
vi.mock("../src/slack/jobs", () => ({
  runRsvpReminders: vi.fn(async () => {}),
  refreshRoster: vi.fn(async () => {}),
}));
vi.mock("../src/slips/index", () => ({
  runSlipReminders: vi.fn(async () => {}),
}));

import { publishEvent, refreshEventMessage, announceCancellation } from "../src/slack/publish";
import { runRsvpReminders, refreshRoster } from "../src/slack/jobs";
import { runSlipReminders } from "../src/slips/index";
import { syncCalendars, MAX_CANCEL_PER_TICK } from "../src/jobs/sync";
import { SlackApiError } from "../src/slack/api";
import { publishDueEvents } from "../src/jobs/publish";
import { runScheduledJobs, refreshLockedPosts } from "../src/jobs/index";
import { previewMatches } from "../src/jobs/preview";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { eventFingerprint } from "../src/lib/fingerprint";
import { makeEnv, insertEvent } from "./helpers/d1";
import { testConfig, seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

const t = (iso: string) => Date.parse(iso);
const NOW = new Date("2026-11-04T17:00:00Z"); // Wed Nov 4 2026, 12:00 EST

type G = Record<string, unknown>;
let calendarItems: G[] = [];
let calendarStatus = 200;

function gEvent(id: string, summary: string, start: string, end: string, extra: G = {}): G {
  return { id, status: "confirmed", summary, start: { dateTime: start }, end: { dateTime: end }, htmlLink: `https://cal/${id}`, ...extra };
}

async function row(env: any, gcalId: string): Promise<any> {
  return env.DB.prepare("SELECT * FROM events WHERE gcal_event_id = ?1").bind(gcalId).first();
}

beforeEach(() => {
  vi.clearAllMocks();
  calendarItems = [];
  calendarStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      calendarStatus === 200 ? new Response(JSON.stringify({ items: calendarItems }), { status: 200 }) : new Response("boom", { status: calendarStatus }),
    ),
  );
  // Default publishEvent: mark as published like the real one would.
  vi.mocked(publishEvent).mockImplementation(async (env: any, id: string) => {
    const r = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    await env.DB.prepare("UPDATE events SET published_at = ?2, channel_id = 'C', message_ts = '1.1', fingerprint = ?3 WHERE id = ?1")
      .bind(id, Date.now(), eventFingerprint(r))
      .run();
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("calendar sync", () => {
  const cfg = testConfig();
  let env: any;
  beforeEach(() => {
    env = makeEnv();
  });

  it("inserts matching events and ignores others", async () => {
    calendarItems = [
      gEvent("m1", "Team meeting", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00", { location: "Shop" }),
      gEvent("x1", "Lunch", "2026-11-10T12:00:00-05:00", "2026-11-10T13:00:00-05:00"),
      { id: "c1", status: "confirmed", summary: "District event", start: { date: "2026-11-28" }, end: { date: "2026-11-30" } },
    ];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.inserted).toBe(2);
    const m = await row(env, "m1");
    expect(m).toMatchObject({ type_id: "meeting", title: "Team meeting", location: "Shop", start_at: t("2026-11-10T23:00:00Z"), status: "scheduled", all_day: 0, published_at: null });
    expect(m.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await row(env, "x1")).toBeNull();
    expect(await row(env, "c1")).toMatchObject({ type_id: "competition", all_day: 1, start_at: t("2026-11-28T05:00:00Z") });
    // idempotent
    const s2 = await syncCalendars(env, cfg, NOW);
    expect(s2.inserted).toBe(0);
    expect(s2.updated).toBe(0);
  });

  it("time change on a published event stores a change note and refreshes the post once", async () => {
    const orig = { title: "Team meeting", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), location: "Shop", description: null, all_day: 0 };
    const id = await insertEvent(env, { ...orig, gcal_event_id: "m1", calendar_id: "cal@test", published_at: 1, fingerprint: eventFingerprint(orig) });
    calendarItems = [gEvent("m1", "Team meeting", "2026-11-10T19:00:00-05:00", "2026-11-10T21:00:00-05:00", { location: "Shop" })];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.changed).toBe(1);
    const r = await row(env, "m1");
    expect(r.start_at).toBe(t("2026-11-11T00:00:00Z"));
    expect(r.change_note).toBe("Time changed (was Tue, Nov 10 · 6:00 – 8:00 PM)");
    expect(refreshEventMessage).toHaveBeenCalledTimes(1);
    expect(refreshEventMessage).toHaveBeenCalledWith(env, id);
    // Same data next tick (fingerprint not updated by the mock): no further refresh.
    await syncCalendars(env, cfg, NOW);
    expect(refreshEventMessage).toHaveBeenCalledTimes(1);
  });

  it("a published event that moves forgets its lock re-render, so the new lock time is shown too", async () => {
    const id = await insertEvent(env, { gcal_event_id: "m1", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    await env.DB.prepare("INSERT INTO job_runs (job, run_key, ran_at) VALUES ('lock', ?1, 1)").bind(id).run();
    calendarItems = [gEvent("m1", "Team Meeting", "2026-11-17T23:00:00Z", "2026-11-18T01:00:00Z")];
    await syncCalendars(env, cfg, NOW);
    expect((await row(env, "m1")).start_at).toBe(t("2026-11-17T23:00:00Z"));
    expect(await env.DB.prepare("SELECT 1 FROM job_runs WHERE job = 'lock' AND run_key = ?1").bind(id).first()).toBeNull();
  });

  it("location change note", async () => {
    const orig = { title: "Team meeting", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), location: "Shop", description: null, all_day: 0 };
    await insertEvent(env, { ...orig, gcal_event_id: "m1", published_at: 1, fingerprint: eventFingerprint(orig) });
    calendarItems = [gEvent("m1", "Team meeting", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00", { location: "Room 101" })];
    await syncCalendars(env, cfg, NOW);
    expect((await row(env, "m1")).change_note).toBe("Location changed (was Shop)");
  });

  it("cancelled published event -> status cancelled, announced once", async () => {
    const id = await insertEvent(env, { gcal_event_id: "m1", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    calendarItems = [{ id: "m1", status: "cancelled" }];
    await syncCalendars(env, cfg, NOW);
    await syncCalendars(env, cfg, NOW);
    expect((await row(env, "m1")).status).toBe("cancelled");
    expect(announceCancellation).toHaveBeenCalledTimes(1);
    expect(announceCancellation).toHaveBeenCalledWith(env, id);
  });

  it("an event that has started is never cancelled or deleted by the calendar", async () => {
    // Yesterday's published meeting and an unpublished one, both deleted from the calendar afterwards.
    await insertEvent(env, { gcal_event_id: "past1", start_at: t("2026-11-03T23:00:00Z"), end_at: t("2026-11-04T01:00:00Z"), published_at: 1 });
    await insertEvent(env, { gcal_event_id: "past2", start_at: t("2026-11-04T15:00:00Z"), end_at: t("2026-11-04T19:00:00Z") });
    calendarItems = [
      { id: "past1", status: "cancelled" },
      { id: "past2", status: "cancelled" },
    ];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s).toMatchObject({ cancelled: 0, deleted: 0 });
    expect((await row(env, "past1")).status).toBe("scheduled");
    expect(await row(env, "past2")).not.toBeNull();
    expect(announceCancellation).not.toHaveBeenCalled();
  });

  it("a cancellation whose announcement fails is tried again on the next tick", async () => {
    await insertEvent(env, { gcal_event_id: "m1", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    calendarItems = [{ id: "m1", status: "cancelled" }];
    vi.mocked(announceCancellation).mockRejectedValueOnce(new Error("too many subrequests"));
    const s1 = await syncCalendars(env, cfg, NOW);
    expect(s1.cancelled).toBe(0);
    expect((await row(env, "m1")).status).toBe("scheduled");
    const s2 = await syncCalendars(env, cfg, NOW);
    expect(s2.cancelled).toBe(1);
    expect((await row(env, "m1")).status).toBe("cancelled");
    expect(announceCancellation).toHaveBeenCalledTimes(2);
  });

  it("cancels at most MAX_CANCEL_PER_TICK published events a tick and the rest on the next", async () => {
    const n = MAX_CANCEL_PER_TICK + 2;
    for (let i = 0; i < n; i++) {
      await insertEvent(env, { gcal_event_id: `c${i}`, start_at: t("2026-11-10T23:00:00Z") + i * 86_400_000, end_at: t("2026-11-11T01:00:00Z") + i * 86_400_000, published_at: 1 });
    }
    calendarItems = Array.from({ length: n }, (_, i) => ({ id: `c${i}`, status: "cancelled" }));
    expect((await syncCalendars(env, cfg, NOW)).cancelled).toBe(MAX_CANCEL_PER_TICK);
    expect((await syncCalendars(env, cfg, NOW)).cancelled).toBe(2);
    expect(announceCancellation).toHaveBeenCalledTimes(n);
    expect((await syncCalendars(env, cfg, NOW)).cancelled).toBe(0);
  });

  it("cancelled unpublished event row is deleted", async () => {
    await insertEvent(env, { gcal_event_id: "m1", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z") });
    calendarItems = [{ id: "m1", status: "cancelled" }];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.deleted).toBe(1);
    expect(await row(env, "m1")).toBeNull();
    expect(announceCancellation).not.toHaveBeenCalled();
  });

  it("disappearing events: published future -> cancelled; unpublished -> deleted; past / out-of-window untouched", async () => {
    await insertEvent(env, { gcal_event_id: "pub", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    await insertEvent(env, { gcal_event_id: "unpub", start_at: t("2026-11-12T23:00:00Z"), end_at: t("2026-11-13T01:00:00Z") });
    await insertEvent(env, { gcal_event_id: "past", start_at: t("2026-11-03T23:00:00Z"), end_at: t("2026-11-04T01:00:00Z"), published_at: 1 });
    await insertEvent(env, { gcal_event_id: "far", start_at: t("2027-03-01T23:00:00Z"), end_at: t("2027-03-02T01:00:00Z"), published_at: 1 });
    await insertEvent(env, { gcal_event_id: "other", calendar_id: "other@cal", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    calendarItems = [];
    await syncCalendars(env, cfg, NOW);
    await syncCalendars(env, cfg, NOW);
    expect((await row(env, "pub")).status).toBe("cancelled");
    expect(await row(env, "unpub")).toBeNull();
    expect((await row(env, "past")).status).toBe("scheduled");
    expect((await row(env, "far")).status).toBe("scheduled");
    expect((await row(env, "other")).status).toBe("scheduled");
    expect(announceCancellation).toHaveBeenCalledTimes(1);
  });

  it("a failed listing does not cancel anything", async () => {
    await insertEvent(env, { gcal_event_id: "pub", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1 });
    calendarStatus = 500;
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.calendarErrors).toBe(1);
    expect((await row(env, "pub")).status).toBe("scheduled");
  });

  it("re-matching: unpublished re-typed or deleted; published keeps its type", async () => {
    await insertEvent(env, { gcal_event_id: "a", type_id: "meeting", title: "Team meeting", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z") });
    await insertEvent(env, { gcal_event_id: "b", type_id: "meeting", title: "Team meeting", start_at: t("2026-11-11T23:00:00Z"), end_at: t("2026-11-12T01:00:00Z") });
    await insertEvent(env, { gcal_event_id: "c", type_id: "meeting", title: "Team meeting", start_at: t("2026-11-12T23:00:00Z"), end_at: t("2026-11-13T01:00:00Z"), published_at: 1, location: null });
    calendarItems = [
      gEvent("a", "District kickoff", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00"),
      gEvent("b", "Pizza night", "2026-11-11T18:00:00-05:00", "2026-11-11T20:00:00-05:00"),
      gEvent("c", "District kickoff", "2026-11-12T18:00:00-05:00", "2026-11-12T20:00:00-05:00"),
    ];
    await syncCalendars(env, cfg, NOW);
    expect((await row(env, "a")).type_id).toBe("competition");
    expect(await row(env, "b")).toBeNull();
    const c = await row(env, "c");
    expect(c.type_id).toBe("meeting");
    expect(c.title).toBe("District kickoff");
    expect(c.change_note).toBe("Details updated");
  });

  it("reinstates a cancelled published event that comes back", async () => {
    await insertEvent(env, { gcal_event_id: "m1", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), published_at: 1, status: "cancelled", title: "Team meeting", location: "Shop" });
    calendarItems = [gEvent("m1", "Team meeting", "2026-11-10T18:00:00-05:00", "2026-11-10T20:00:00-05:00", { location: "Shop" })];
    const s = await syncCalendars(env, cfg, NOW);
    expect(s.reinstated).toBe(1);
    expect((await row(env, "m1")).status).toBe("scheduled");
    expect(refreshEventMessage).toHaveBeenCalledTimes(1);
  });
});

describe("publish step", () => {
  let env: any;
  const cfg = testConfig();
  const at = (iso: string) => new Date(iso);
  async function meetingAt(gid: string, startIso: string) {
    const s = t(startIso);
    return insertEvent(env, { gcal_event_id: gid, type_id: "meeting", start_at: s, end_at: s + 7_200_000 });
  }
  const published = async () =>
    (await env.DB.prepare("SELECT gcal_event_id FROM events WHERE published_at IS NOT NULL ORDER BY start_at").all()).results.map((r: any) => r.gcal_event_id);

  beforeEach(() => {
    env = makeEnv();
  });

  it("weekly: publishes only in-horizon events, only once, at/after the run time", async () => {
    await meetingAt("started", "2026-11-08T20:00:00Z"); // Sun Nov 8 15:00 EST (before run)
    await meetingAt("tue", "2026-11-10T23:00:00Z"); // Tue Nov 10 18:00
    await meetingAt("sun1700", "2026-11-15T22:00:00Z"); // Sun Nov 15 17:00 (< next run)
    await meetingAt("sun1800", "2026-11-15T23:00:00Z"); // Sun Nov 15 18:00 (next run's window)
    await meetingAt("tue2", "2026-11-17T23:00:00Z");

    // Sun Nov 8 17:55 EST: before the run.
    let s = await publishDueEvents(env, cfg, at("2026-11-08T22:55:00Z"));
    expect(await published()).toEqual([]);
    // Sun Nov 8 18:05 EST: the run.
    s = await publishDueEvents(env, cfg, at("2026-11-08T23:05:00Z"));
    expect(s.published).toBe(2);
    expect(await published()).toEqual(["tue", "sun1700"]);
    const runs = (await env.DB.prepare("SELECT run_key FROM job_runs WHERE job = 'weekly:meeting' ORDER BY run_key").all()).results.map((r: any) => r.run_key);
    expect(runs).toContain("2026-11-08");
    // Next tick: nothing new.
    vi.mocked(publishEvent).mockClear();
    await publishDueEvents(env, cfg, at("2026-11-08T23:10:00Z"));
    expect(publishEvent).not.toHaveBeenCalled();
    // Next week's run picks up the rest; "sun1800" starts at the run moment so it is never posted.
    await publishDueEvents(env, cfg, at("2026-11-15T23:00:00Z"));
    expect(await published()).toEqual(["tue", "sun1700", "tue2"]);
  });

  it("weekly: late additions are posted on the next tick (and not when disabled)", async () => {
    await publishDueEvents(env, cfg, at("2026-11-08T23:05:00Z")); // run with nothing to post
    await meetingAt("thu", "2026-11-12T23:00:00Z");
    await meetingAt("next", "2026-11-17T23:00:00Z"); // outside last run's horizon
    await publishDueEvents(env, cfg, at("2026-11-09T15:00:00Z"));
    expect(await published()).toEqual(["thu"]);

    const r = parseConfigYaml(TEST_CONFIG_YAML.replace('horizon: 7d }', "horizon: 7d, publish_late_additions: false }"));
    if (!r.ok) throw new Error(r.errors.join());
    const env2 = makeEnv();
    env = env2;
    await publishDueEvents(env2, r.config, at("2026-11-08T23:05:00Z"));
    await meetingAt("thu", "2026-11-12T23:00:00Z");
    await publishDueEvents(env2, r.config, at("2026-11-09T15:00:00Z"));
    expect(await published()).toEqual([]);
  });

  it("weekly: one failure doesn't block others; run is retried until all succeed", async () => {
    const bad = await meetingAt("bad", "2026-11-10T23:00:00Z");
    await meetingAt("good", "2026-11-11T23:00:00Z");
    const ok = vi.mocked(publishEvent).getMockImplementation()!;
    vi.mocked(publishEvent).mockImplementation(async (e: any, id: string) => {
      if (id === bad) throw new Error("slack down");
      return ok(e, id);
    });
    const s = await publishDueEvents(env, cfg, at("2026-11-08T23:05:00Z"));
    expect(s).toMatchObject({ published: 1, failed: 1 });
    expect(await published()).toEqual(["good"]);
    expect(await env.DB.prepare("SELECT 1 FROM job_runs WHERE job='weekly:meeting' AND run_key='2026-11-08'").first()).toBeNull();
    vi.mocked(publishEvent).mockImplementation(ok);
    await publishDueEvents(env, cfg, at("2026-11-08T23:10:00Z"));
    expect(await published()).toEqual(["bad", "good"]);
    expect(await env.DB.prepare("SELECT 1 AS x FROM job_runs WHERE job='weekly:meeting' AND run_key='2026-11-08'").first()).not.toBeNull();
  });

  it("a type whose channel is gone fails once a tick and does not hold back other types", async () => {
    const r = parseConfigYaml(TEST_CONFIG_YAML);
    if (!r.ok) throw new Error(r.errors.join());
    const other = r.config.event_types.find((x) => x.id !== "meeting" && x.publish.mode === "lead_time")!;
    for (let i = 0; i < 5; i++) await meetingAt(`m${i}`, `2026-11-1${i}T23:00:00Z`);
    const soon = t("2026-11-12T14:00:00Z");
    const good = await insertEvent(env, { gcal_event_id: "other", type_id: other.id, start_at: soon, end_at: soon + 7_200_000 });
    const ok = vi.mocked(publishEvent).getMockImplementation()!;
    vi.mocked(publishEvent).mockImplementation(async (e: any, id: string) => {
      if (id !== good) throw new SlackApiError("chat.postMessage", "is_archived", {});
      return ok(e, id);
    });
    const s = await publishDueEvents(env, r.config, at("2026-11-08T23:05:00Z"));
    expect(s).toMatchObject({ published: 1, failed: 1 });
    expect(await published()).toEqual(["other"]);
  });

  it("weekly: a run missed by more than a day still posts events that haven't started", async () => {
    await meetingAt("mon", "2026-11-09T23:00:00Z");
    await meetingAt("thu", "2026-11-12T23:00:00Z");
    // Wed Nov 11 noon: run of Nov 8 never happened.
    await publishDueEvents(env, cfg, at("2026-11-11T17:00:00Z"));
    expect(await published()).toEqual(["thu"]);
  });

  it("lead_time: publishes at (start - 21d) 09:00 local, catches up late-created events, never started ones", async () => {
    const comp = (gid: string, iso: string) => insertEvent(env, { gcal_event_id: gid, type_id: "competition", title: "District", start_at: t(iso), end_at: t(iso) + 8 * 3_600_000 });
    await comp("nov28", "2026-11-28T15:00:00Z"); // publish Sat Nov 7 09:00 EST = 14:00Z
    await comp("soon", "2026-11-20T15:00:00Z"); // already inside the lead window
    await comp("gone", "2026-11-04T15:00:00Z"); // already started

    await publishDueEvents(env, cfg, at("2026-11-04T17:00:00Z"));
    expect(await published()).toEqual(["soon"]);
    await publishDueEvents(env, cfg, at("2026-11-07T13:55:00Z"));
    expect(await published()).toEqual(["soon"]);
    await publishDueEvents(env, cfg, at("2026-11-07T14:00:00Z"));
    expect(await published()).toEqual(["soon", "nov28"]);
  });

  it("never publishes cancelled events", async () => {
    await insertEvent(env, { gcal_event_id: "x", type_id: "meeting", start_at: t("2026-11-10T23:00:00Z"), end_at: t("2026-11-11T01:00:00Z"), status: "cancelled" });
    await publishDueEvents(env, cfg, at("2026-11-08T23:05:00Z"));
    expect(publishEvent).not.toHaveBeenCalled();
  });
});

describe("runScheduledJobs", () => {
  let env: any;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });

  it("runs sync -> publish -> reminders, roster hourly (bootstrap when empty), purge daily", async () => {
    calendarItems = [gEvent("m1", "Team meeting", "2026-11-05T18:00:00-05:00", "2026-11-05T20:00:00-05:00")];
    // Wed Nov 4 noon: last Sunday's run (Nov 1) is >1 day old -> catch-up publishes Thursday's meeting.
    const s = await runScheduledJobs(env, NOW);
    expect(s).toBeTruthy();
    expect(s!.errors).toEqual([]);
    expect(s!.sync?.inserted).toBe(1);
    expect(s!.publish?.published).toBe(1);
    expect(runRsvpReminders).toHaveBeenCalledTimes(1);
    expect(runSlipReminders).toHaveBeenCalledTimes(1);
    expect(refreshRoster).toHaveBeenCalledTimes(1);
    expect(s!.sessionsPurged).toBe(true);

    // Same hour: no roster/purge again.
    const s2 = await runScheduledJobs(env, new Date(NOW.getTime() + 5 * 60_000));
    expect(refreshRoster).toHaveBeenCalledTimes(1);
    expect(s2!.sessionsPurged).toBe(false);
    // Next hour: roster again.
    await runScheduledJobs(env, new Date(NOW.getTime() + 60 * 60_000));
    expect(refreshRoster).toHaveBeenCalledTimes(2);
  });

  it("lists 90 days ahead, but a far-off competition waits for its lead time to be posted", async () => {
    const urls: string[] = [];
    vi.mocked(fetch).mockImplementation(async (u: any) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ items: calendarItems }), { status: 200 });
    });
    // Nov 4 + 80 days: a February competition, past the old 60-day window.
    calendarItems = [{ id: "c80", status: "confirmed", summary: "District event", start: { date: "2027-01-23" }, end: { date: "2027-01-25" } }];
    const s = await runScheduledJobs(env, NOW);
    const listed = urls.find((u) => u.includes("timeMax="))!;
    expect(Date.parse(new URL(listed).searchParams.get("timeMax")!)).toBe(NOW.getTime() + 90 * 86_400_000);
    expect(s!.sync?.inserted).toBe(1);
    expect(s!.publish?.published).toBe(0);
    expect((await row(env, "c80")).published_at).toBeNull();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it("bootstraps the roster before publishing when usergroup_members is empty", async () => {
    const order: string[] = [];
    vi.mocked(refreshRoster).mockImplementation(async () => {
      order.push("roster");
    });
    vi.mocked(publishEvent).mockImplementation(async () => {
      order.push("publish");
    });
    calendarItems = [gEvent("m1", "Team meeting", "2026-11-05T18:00:00-05:00", "2026-11-05T20:00:00-05:00")];
    await runScheduledJobs(env, NOW);
    expect(order).toEqual(["roster", "publish"]);
  });

  it("never throws even when every step throws", async () => {
    vi.mocked(runRsvpReminders).mockRejectedValue(new Error("x"));
    vi.mocked(runSlipReminders).mockRejectedValue(new Error("x"));
    vi.mocked(refreshRoster).mockRejectedValue(new Error("x"));
    vi.mocked(publishEvent).mockRejectedValue(new Error("x"));
    calendarStatus = 500;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await runScheduledJobs(env, NOW);
    expect(s!.errors).toEqual(expect.arrayContaining(["rsvp-reminders", "slip-reminders", "roster", "roster-bootstrap"]));

    const broken = makeEnv({ DB: { prepare: () => { throw new Error("db gone"); }, batch: async () => { throw new Error("db gone"); } } });
    await expect(runScheduledJobs(broken, NOW)).resolves.toBeTruthy();
    spy.mockRestore();
  });
});

describe("response lock re-render", () => {
  it("refreshes each published event once when its lock passes", async () => {
    const env = makeEnv();
    const cfg = testConfig();
    const now = NOW.getTime();
    const locked = await insertEvent(env, { type_id: "competition", start_at: t("2026-11-06T15:00:00Z"), end_at: t("2026-11-06T23:00:00Z"), published_at: 1 }); // lock 3d before = Nov 3
    await insertEvent(env, { type_id: "competition", start_at: t("2026-11-20T15:00:00Z"), end_at: t("2026-11-20T23:00:00Z"), published_at: 1 }); // lock not yet
    await insertEvent(env, { type_id: "competition", start_at: t("2026-11-06T15:00:00Z"), end_at: t("2026-11-06T23:00:00Z") }); // unpublished
    await insertEvent(env, { type_id: "competition", start_at: t("2026-11-06T15:00:00Z"), end_at: t("2026-11-06T23:00:00Z"), published_at: 1, status: "cancelled" });
    await insertEvent(env, { type_id: "meeting", start_at: now - 2 * 86_400_000, end_at: now - 2 * 86_400_000 + 7_200_000, published_at: 1 }); // too old
    const started = await insertEvent(env, { type_id: "meeting", start_at: now - 3_600_000, end_at: now + 3_600_000, published_at: 1 }); // lock 0m = start
    expect(await refreshLockedPosts(env, cfg, now)).toBe(2);
    expect(await refreshLockedPosts(env, cfg, now + 300_000)).toBe(0);
    expect(vi.mocked(refreshEventMessage).mock.calls.map((c) => c[1]).sort()).toEqual([locked, started].sort());
  });
});

describe("previewMatches", () => {
  it("lists upcoming events with type, planned publish time and published flag", async () => {
    const env = makeEnv();
    const cfg: AppConfig = testConfig();
    await insertEvent(env, { gcal_event_id: "m1", published_at: 123, start_at: t("2026-11-05T23:00:00Z"), end_at: t("2026-11-06T01:00:00Z") });
    calendarItems = [
      gEvent("c1", "District event", "2026-11-28T10:00:00-05:00", "2026-11-28T18:00:00-05:00"),
      gEvent("m1", "Team meeting", "2026-11-05T18:00:00-05:00", "2026-11-05T20:00:00-05:00"),
      gEvent("x", "Lunch", "2026-11-06T12:00:00-05:00", "2026-11-06T13:00:00-05:00"),
      { id: "gone", status: "cancelled" },
    ];
    const items = await previewMatches(env, cfg, 60, NOW.getTime());
    expect(items.map((i) => [i.gcalEventId, i.typeId, i.plannedPublishAt, i.alreadyPublished])).toEqual([
      ["m1", "meeting", 123, true],
      ["x", null, null, false],
      ["c1", "competition", t("2026-11-07T14:00:00Z"), false],
    ]);
  });
});
