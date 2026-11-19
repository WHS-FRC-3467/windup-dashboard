import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "https://www.googleapis.com/auth/calendar.readonly", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));
vi.mock("../src/slack/jobs", () => ({
  runRsvpReminders: vi.fn(async () => {}),
  refreshRoster: vi.fn(async () => {}),
}));

let configFails = false;
vi.mock("../src/config/load", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/load")>();
  return { ...actual, getConfig: vi.fn((env: any) => (configFails ? Promise.reject(new Error("no config")) : actual.getConfig(env))) };
});

import { APPS, CORE_JOB_NAMES, checkRegistry, slackActionHandler, slackViewHandler } from "../src/apps/index";
import type { HubApp } from "../src/apps/types";
import { runScheduledJobs } from "../src/jobs/index";
import { ACTION_ATTEND, ACTION_DECLINE } from "../src/slack/blocks";
import { SLIP_MODAL_CALLBACK, SLIP_UPLOAD_ACTION } from "../src/slips/ids";
import { makeEnv } from "./helpers/d1";
import { seedConfig } from "./helpers/config";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })));
});

describe("app registry", () => {
  it("registers Windup Attendance with its original Slack ids", () => {
    expect(APPS.map((a) => a.id)).toContain("attendance");
    for (const id of [ACTION_ATTEND, ACTION_DECLINE, SLIP_UPLOAD_ACTION]) expect(slackActionHandler(id)).toBeTypeOf("function");
    expect(slackViewHandler(SLIP_MODAL_CALLBACK)).toBeTypeOf("function");
    expect(slackActionHandler("nope")).toBeUndefined();
  });

  it("keeps the attendance job order", () => {
    const att = APPS.find((a) => a.id === "attendance")!;
    expect(att.jobs!.map((j) => j.name)).toEqual(["publish", "response-locks", "rsvp-reminders", "slip-reminders"]);
  });

  it("rejects duplicate app ids, Slack ids and job names", () => {
    const a: HubApp = { id: "a", name: "A", slack: { actions: { "a:x": async () => {} } }, jobs: [{ name: "a-job", run: async () => {} }] };
    expect(() => checkRegistry([a, { id: "a", name: "A2" }])).toThrow(/app id/);
    expect(() => checkRegistry([a, { id: "b", name: "B", slack: { actions: { "a:x": async () => {} } } }])).toThrow(/action_id/);
    expect(() => checkRegistry([a, { id: "b", name: "B", slack: { views: { v: async () => {} } } }, { id: "c", name: "C", slack: { views: { v: async () => {} } } }])).toThrow(/callback_id/);
    expect(() => checkRegistry([a, { id: "b", name: "B", jobs: [{ name: "a-job", run: async () => {} }] }])).toThrow(/job name/);
    expect(() => checkRegistry([{ id: "b", name: "B", jobs: [{ name: CORE_JOB_NAMES[1], run: async () => {} }] }])).toThrow(/job name/);
    const opts = async () => ({ options: [] });
    expect(() => checkRegistry([{ id: "b", name: "B", slack: { commands: { "/x": async () => {} } } }, { id: "c", name: "C", slack: { commands: { "/x": async () => {} } } }])).toThrow(/Slack command/);
    expect(() => checkRegistry([{ id: "b", name: "B", slack: { shortcuts: { s: async () => {} } } }, { id: "c", name: "C", slack: { shortcuts: { s: async () => {} } } }])).toThrow(/shortcut/);
    expect(() => checkRegistry([{ id: "b", name: "B", slack: { options: { o: opts } } }, { id: "c", name: "C", slack: { options: { o: opts } } }])).toThrow(/options/);
  });
});

describe("cron runner with apps", () => {
  it("runs each app's jobs in order, isolating failures", async () => {
    const env = makeEnv();
    await seedConfig(env);
    const order: string[] = [];
    const apps: HubApp[] = [
      { id: "one", name: "One", jobs: [{ name: "one-a", run: async () => void order.push("one-a") }, { name: "one-b", run: async () => { throw new Error("x"); } }] },
      { id: "two", name: "Two", jobs: [{ name: "two-a", needsConfig: true, run: async ({ cfg }) => void order.push(`two-a:${!!cfg}`) }] },
    ];
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await runScheduledJobs(env, new Date("2026-11-04T17:00:00Z"), apps);
    spy.mockRestore();
    expect(order).toEqual(["one-a", "two-a:true"]);
    expect(s.errors).toEqual(["one-b"]);
    expect(s.sessionsPurged).toBe(true);
  });

  it("skips needsConfig jobs when the config can't be loaded", async () => {
    const env = makeEnv();
    configFails = true;
    const ran: string[] = [];
    const apps: HubApp[] = [
      { id: "x", name: "X", jobs: [{ name: "needs", needsConfig: true, run: async () => void ran.push("needs") }, { name: "free", run: async () => void ran.push("free") }] },
    ];
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await runScheduledJobs(env, new Date("2026-11-04T17:00:00Z"), apps);
    spy.mockRestore();
    configFails = false;
    expect(ran).toEqual(["free"]);
    expect(s.errors).toContain("config");
  });
});
