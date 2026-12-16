import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import { listCalendarEvents, normalizeEvent, lookaheadMs } from "../src/google/calendar";
import { googleFetch } from "../src/google/auth";
import { parseConfigYaml } from "../src/config/schema";
import { testConfig } from "./helpers/config";
import { makeEnv } from "./helpers/d1";

const TZ = "America/New_York";
afterEach(() => vi.unstubAllGlobals());

describe("normalizeEvent", () => {
  it("parses timed events", () => {
    const e = normalizeEvent(
      { id: "a", status: "confirmed", summary: "Meeting", location: "Shop", htmlLink: "L", start: { dateTime: "2026-11-10T18:00:00-05:00" }, end: { dateTime: "2026-11-10T20:00:00-05:00" } },
      "cal",
      TZ,
    );
    expect(e).toEqual({
      calendarId: "cal",
      id: "a",
      status: "confirmed",
      title: "Meeting",
      description: null,
      location: "Shop",
      start: Date.parse("2026-11-10T23:00:00Z"),
      end: Date.parse("2026-11-11T01:00:00Z"),
      allDay: false,
      htmlLink: "L",
    });
  });

  it("reads all-day dates at local midnight in the config timezone (across DST)", () => {
    const e = normalizeEvent({ id: "b", summary: "District", start: { date: "2026-03-07" }, end: { date: "2026-03-09" } }, "cal", TZ);
    expect(e.allDay).toBe(true);
    expect(e.start).toBe(Date.parse("2026-03-07T05:00:00Z")); // EST
    expect(e.end).toBe(Date.parse("2026-03-09T04:00:00Z")); // EDT after Mar 8 switch
    const c = normalizeEvent({ id: "b", summary: "X", start: { date: "2026-03-07" }, end: { date: "2026-03-08" } }, "cal", "America/Los_Angeles");
    expect(c.start).toBe(Date.parse("2026-03-07T08:00:00Z"));
  });

  it("handles cancelled instances with only originalStartTime", () => {
    const e = normalizeEvent({ id: "c", status: "cancelled", originalStartTime: { dateTime: "2026-11-10T18:00:00-05:00" } }, "cal", TZ);
    expect(e.status).toBe("cancelled");
    expect(e.start).toBe(Date.parse("2026-11-10T23:00:00Z"));
    expect(e.title).toBe("(untitled)");
  });
});

describe("lookaheadMs", () => {
  it("is at least 90 days and covers the longest lead / horizon", () => {
    expect(lookaheadMs(testConfig())).toBe(90 * 86_400_000);
    const r = parseConfigYaml(`calendars: [a]\naccess: { admins: [a@b.org] }\nevent_types:\n  - id: big\n    match: { title_contains: [x] }\n    channel: C1\n    publish: { mode: lead_time, lead: 120d, at: "09:00" }\n  - id: w\n    match: { title_contains: [y] }\n    channel: C1\n    publish: { mode: weekly, day: monday, at: "09:00", horizon: 14d }\n`);
    if (!r.ok) throw new Error(r.errors.join());
    expect(lookaheadMs(r.config)).toBe(120 * 86_400_000);
  });
});

describe("listCalendarEvents", () => {
  it("requests with the right params and follows pagination", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        const u = new URL(url);
        const page2 = u.searchParams.get("pageToken") === "p2";
        const body = page2
          ? { items: [{ id: "2", summary: "Two", start: { date: "2026-11-12" }, end: { date: "2026-11-13" } }] }
          : { items: [{ id: "1", summary: "One", start: { dateTime: "2026-11-10T18:00:00-05:00" }, end: { dateTime: "2026-11-10T20:00:00-05:00" } }], nextPageToken: "p2" };
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const out = await listCalendarEvents(makeEnv(), "team@group.calendar.google.com", Date.parse("2026-11-01T00:00:00Z"), Date.parse("2027-01-01T00:00:00Z"), TZ);
    expect(out.map((e) => e.id)).toEqual(["1", "2"]);
    expect(urls).toHaveLength(2);
    const u = new URL(urls[0]);
    expect(u.pathname).toBe("/calendar/v3/calendars/team%40group.calendar.google.com/events");
    expect(u.searchParams.get("singleEvents")).toBe("true");
    expect(u.searchParams.get("showDeleted")).toBe("true");
    expect(u.searchParams.get("maxResults")).toBe("250");
    expect(u.searchParams.get("timeMin")).toBe("2026-11-01T00:00:00.000Z");
    expect(u.searchParams.get("timeMax")).toBe("2027-01-01T00:00:00.000Z");
    expect(vi.mocked(googleFetch).mock.calls[0][1]).toEqual(["https://www.googleapis.com/auth/calendar.readonly"]);
  });

  it("throws on HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 404 })));
    await expect(listCalendarEvents(makeEnv(), "x", 0, 1)).rejects.toThrow(/404/);
  });
});
