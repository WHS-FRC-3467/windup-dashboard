import { describe, it, expect } from "vitest";
import { parseConfigYaml, type EventType } from "../src/config/schema";
import {
  latestWeeklyRun,
  nextWeeklyRunAfter,
  weeklyHorizonEnd,
  weeklyRunKey,
  weeklyRunTimeFromKey,
  leadTimePublishAt,
  plannedPublishAt,
  effectivePublishAt,
} from "../src/jobs/plan";
import { testConfig } from "./helpers/config";

const NY = "America/New_York";
const t = (iso: string) => Date.parse(iso);
const cfg = testConfig();
const meeting = cfg.event_types.find((x) => x.id === "meeting")!;
const comp = cfg.event_types.find((x) => x.id === "competition")!;
const sunday = { day: "sunday" as const, at: "18:00", horizon: "7d" };

function weekly(over: string): EventType {
  const r = parseConfigYaml(`calendars: [a]\naccess: { admins: [a@b.org] }\nevent_types:\n  - id: w\n    match: { title_contains: [x] }\n    channel: C1\n    publish: { mode: weekly, day: sunday, at: "18:00", ${over} }\n`);
  if (!r.ok) throw new Error(r.errors.join());
  return r.config.event_types[0];
}

describe("weekly run times (Sunday 18:00 America/New_York)", () => {
  it("finds the most recent run", () => {
    // Wed Nov 4 2026 noon EST -> Sun Nov 1 18:00 EST (after fall-back) = 23:00Z
    expect(latestWeeklyRun(t("2026-11-04T17:00:00Z"), sunday, NY)).toBe(t("2026-11-01T23:00:00Z"));
    // exactly at run time counts
    expect(latestWeeklyRun(t("2026-11-01T23:00:00Z"), sunday, NY)).toBe(t("2026-11-01T23:00:00Z"));
    // Sun Nov 1 17:59 EST -> previous Sun Oct 25 18:00 EDT = 22:00Z
    expect(latestWeeklyRun(t("2026-11-01T22:59:00Z"), sunday, NY)).toBe(t("2026-10-25T22:00:00Z"));
    // Spring forward: Mon Mar 9 2026 -> Sun Mar 8 18:00 EDT = 22:00Z
    expect(latestWeeklyRun(t("2026-03-09T12:00:00Z"), sunday, NY)).toBe(t("2026-03-08T22:00:00Z"));
  });

  it("next run after", () => {
    expect(nextWeeklyRunAfter(t("2026-10-30T12:00:00Z"), sunday, NY)).toBe(t("2026-11-01T23:00:00Z"));
    expect(nextWeeklyRunAfter(t("2026-11-01T23:00:00Z"), sunday, NY)).toBe(t("2026-11-08T23:00:00Z"));
  });

  it("horizon uses local calendar days across DST", () => {
    // Oct 25 18:00 EDT + 7d = Nov 1 18:00 EST (169 real hours)
    expect(weeklyHorizonEnd(t("2026-10-25T22:00:00Z"), sunday, NY)).toBe(t("2026-11-01T23:00:00Z"));
  });

  it("run keys round-trip", () => {
    const r = t("2026-11-01T23:00:00Z");
    expect(weeklyRunKey(r, NY)).toBe("2026-11-01");
    expect(weeklyRunTimeFromKey("2026-11-01", "18:00", NY)).toBe(r);
  });

  it("works in other timezones", () => {
    const r = latestWeeklyRun(t("2026-11-04T12:00:00Z"), { day: "monday", at: "07:30" }, "Europe/London");
    expect(r).toBe(t("2026-11-02T07:30:00Z"));
    const la = latestWeeklyRun(t("2026-11-04T12:00:00Z"), { day: "wednesday", at: "06:00" }, "America/Los_Angeles");
    expect(la).toBe(t("2026-10-28T13:00:00Z")); // Nov 4 06:00 PST = 14:00Z is still in the future
  });
});

describe("plannedPublishAt", () => {
  it("weekly: the run whose horizon covers the event", () => {
    // Tue Nov 10 18:00 EST -> Sun Nov 8 18:00 EST
    expect(plannedPublishAt(meeting, t("2026-11-10T23:00:00Z"), NY)).toBe(t("2026-11-08T23:00:00Z"));
    // Event exactly at run time belongs to that run
    expect(plannedPublishAt(meeting, t("2026-11-08T23:00:00Z"), NY)).toBe(t("2026-11-08T23:00:00Z"));
    // Sun 17:00 is before the run -> previous week's run
    expect(plannedPublishAt(meeting, t("2026-11-08T22:00:00Z"), NY)).toBe(t("2026-11-01T23:00:00Z"));
    // Sun Nov 1 17:30 EST (after fall-back): covered by Oct 25 run (horizon ends Nov 1 18:00 local)
    expect(plannedPublishAt(meeting, t("2026-11-01T22:30:00Z"), NY)).toBe(t("2026-10-25T22:00:00Z"));
  });

  it("weekly: long horizon picks the earliest covering run; short horizon may never cover", () => {
    expect(plannedPublishAt(weekly('horizon: 14d'), t("2026-11-10T23:00:00Z"), NY)).toBe(t("2026-11-01T23:00:00Z"));
    expect(plannedPublishAt(weekly('horizon: 3d'), t("2026-11-13T23:00:00Z"), NY)).toBeNull(); // Friday
    expect(plannedPublishAt(weekly('horizon: 3d'), t("2026-11-10T23:00:00Z"), NY)).toBe(t("2026-11-08T23:00:00Z"));
  });

  it("lead_time: 21d before, at 09:00 local", () => {
    // Sat Nov 28 10:00 EST -> Sat Nov 7 09:00 EST
    expect(plannedPublishAt(comp, t("2026-11-28T15:00:00Z"), NY)).toBe(t("2026-11-07T14:00:00Z"));
    // Event in EDT, publish date in EST: Fri Mar 20 10:00 EDT -> Fri Feb 27 09:00 EST
    expect(plannedPublishAt(comp, t("2026-03-20T14:00:00Z"), NY)).toBe(t("2026-02-27T14:00:00Z"));
    // Event 08:00 still uses the date of start - lead (09:00 that day is after start-lead; fine)
    expect(leadTimePublishAt(t("2026-11-28T13:00:00Z"), { lead: "21d", at: "09:00" }, NY)).toBe(t("2026-11-07T14:00:00Z"));
    // Hours lead crossing midnight: event Tue 01:00, lead 2h -> Mon 23:00 -> Mon at 09:00
    expect(leadTimePublishAt(t("2026-11-10T06:00:00Z"), { lead: "2h", at: "09:00" }, NY)).toBe(t("2026-11-09T14:00:00Z"));
  });

  it("lead_time: all-day events (local midnight)", () => {
    // All-day Sat Mar 28 2026 = 2026-03-28T04:00Z (EDT) -> Sat Mar 7 09:00 EST
    expect(plannedPublishAt(comp, t("2026-03-28T04:00:00Z"), NY)).toBe(t("2026-03-07T14:00:00Z"));
  });
});

describe("effectivePublishAt", () => {
  const now = t("2026-11-04T17:00:00Z");
  it("never for started events", () => {
    expect(effectivePublishAt(comp, now - 1, NY, now)).toBeNull();
  });
  it("future plan returned as is", () => {
    expect(effectivePublishAt(comp, t("2026-11-28T15:00:00Z"), NY, now)).toBe(t("2026-11-07T14:00:00Z"));
  });
  it("overdue lead_time / late additions -> next tick", () => {
    expect(effectivePublishAt(comp, t("2026-11-20T15:00:00Z"), NY, now)).toBe(now);
    expect(effectivePublishAt(meeting, t("2026-11-05T23:00:00Z"), NY, now)).toBe(now);
    expect(effectivePublishAt(weekly("publish_late_additions: false"), t("2026-11-05T23:00:00Z"), NY, now)).toBe(now); // current week's run
  });
});
