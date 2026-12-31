import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { demoRobot } from "../server/demo.ts";
import { PitTests, deviceProblems } from "../server/pitTests.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";
import { PitStore } from "../server/store.ts";
import { gradeRun, pitReportSchema, shownRun, type PitReport } from "../shared/pitTest.ts";
import { readyTiles, verdict } from "../shared/ready.ts";
import { robotReportSchema, type RobotReport } from "../shared/state.ts";

/** Written by the real robot class, PitTest.java in W8-Library, not by hand. */
const fromRobot = JSON.parse(readFileSync(new URL("./fixtures/pit-test-reports.json", import.meta.url), "utf8")) as Record<string, unknown>;

type Over = Partial<PitReport["steps"][number]["channels"][number]>;
const channel = (device: string, over: Over = {}) => ({
  device, unit: "rot/s", target: null, tolerance: null, min: 1, connected: true, value: 10, amps: 8, peakAmps: 16, reachedAfter: null, ...over,
});
const report = (run: number, channels: Record<string, Over> = {}, over: Partial<PitReport> = {}): PitReport => ({
  run,
  state: "finished",
  step: 2,
  steps: [
    { name: "Extend", seconds: 2, result: "done", note: "", channels: [channel("Intake Linear", { unit: "in", target: 11, tolerance: 1, min: null, value: 10.8, reachedAfter: 1, ...channels["Intake Linear"] })] },
    { name: "Roller", seconds: 2, result: "done", note: "", channels: [channel("Roller", channels.Roller)] },
  ],
  ...over,
});

function setup() {
  const clock = { now: 1_000_000 };
  const { db } = new PitDb(":memory:");
  const store = new PitStore(testConfig(), () => clock.now);
  const crew = new Crew(db, store, () => clock.now);
  const tests = new PitTests(db, store, () => clock.now);
  const good: RobotReport = { ...demoRobot(), devices: [{ name: "Roller", connected: true }], alerts: [] };
  const see = (pitTest: PitReport | null, over: Partial<RobotReport> = {}) => {
    const r = { ...good, ...over, pitTest };
    store.setReport(r);
    tests.onReport(r);
    return tests.snapshot();
  };
  /** Runs a test after teaching it what healthy looks like. */
  const compared = (channels: Record<string, Over>) => {
    const { last } = see(report(1));
    tests.setHealthy(last!.id!, true);
    const s = see(report(2, channels));
    return gradeRun(s.last!, s.normals);
  };
  return { clock, db, store, crew, tests, good, see, compared, app: createApp(store, crew, tests, testLink(db, store, crew), testFeed(store), testLogs(db, store), testNotes(db, store), () => {}) };
}

describe("what the robot sends", () => {
  it("is understood", () => {
    for (const r of Object.values(fromRobot)) expect(pitReportSchema.parse(r)).toEqual(r);
  });

  it("is graded, with a skipped step failing", () => {
    const { see } = setup();
    const s = see(pitReportSchema.parse(fromRobot.finished));
    const grade = gradeRun(s.last!, {});
    expect(grade).toMatchObject({ tone: "bad", text: "Failed", detail: "Run tower" });
    expect(grade.steps.map((x) => [x.tone, x.detail])).toEqual([
      ["good", "11 in · 12 A"],
      ["good", "9.0 rot/s · 6.5 A"],
      ["bad", 'Skipped: Not "safe"'],
    ]);
  });

  it("can't take the rest of the robot's data down with it", () => {
    const parsed = robotReportSchema.parse({ ...setup().good, pitTest: { run: "x" } });
    expect(parsed.pitTest).toBeNull();
    expect(parsed.battery.name).toBe("Battery 6");
  });
});

describe("grading", () => {
  const first = (channels: Record<string, Over>) => gradeRun({ id: 1, at: 0, report: report(1, channels), problems: {}, healthy: false }, {});

  it("catches the obvious without a healthy run", () => {
    expect(first({})).toMatchObject({ tone: "good", text: "Passed", detail: "Basic checks only: no healthy run saved" });
    expect(first({ "Intake Linear": { value: 6.2 } }).steps[0].findings).toEqual([{ device: "Intake Linear", tone: "bad", text: "ended at 6.2 in, not 11" }]);
    expect(first({ Roller: { value: 0.2 } }).steps[1].findings[0].text).toBe("didn't turn");
    expect(first({ Roller: { value: -9 } }).steps[1].findings[0].text).toBe("turned backwards");
    expect(first({ Roller: { connected: false } }).steps[1].findings[0].text).toBe("lost its connection");
    expect(first({ Roller: { value: null } }).steps[1].findings[0].text).toBe("gave no reading");
  });

  it("compares with a healthy run", () => {
    const text = (channels: Record<string, Over>) => {
      const g = setup().compared(channels);
      return [g.tone, g.steps.flatMap((s) => s.findings.map((f) => f.text)).join()];
    };
    expect(text({})).toEqual(["good", ""]);
    expect(text({ Roller: { amps: 11, value: 9 } })).toEqual(["good", ""]); // ordinary variation
    expect(text({ Roller: { amps: 14 } })).toEqual(["warn", "drew 14 A, normally 8.0 A: look for something rubbing"]);
    expect(text({ Roller: { amps: 30 } })[0]).toBe("bad");
    expect(text({ Roller: { amps: 2 } })).toEqual(["warn", "drew only 2.0 A, normally 8.0 A: check the belt, chain and gears"]);
    expect(text({ Roller: { value: 7 } })).toEqual(["warn", "turned at 7.0 rot/s, normally 10"]);
    expect(text({ Roller: { value: 4 } })[0]).toBe("bad");
    expect(text({ Roller: { peakAmps: 50 } })[0]).toBe("warn");
    expect(text({ "Intake Linear": { reachedAfter: 1.9 } })).toEqual(["warn", "took 1.9 s, normally 1.0 s"]);
  });
});

describe("following a run", () => {
  const running = (step: number, state: PitReport["state"] = "running") => {
    const r = report(7, {}, { state, step });
    r.steps.forEach((s, i) => (s.result = i < step ? "done" : i === step ? "running" : "waiting"));
    return r;
  };

  it("blames an unplugged motor on the step that uses it", () => {
    const { see } = setup();
    see(running(0));
    // A follower isn't in the device list. Only an alert says it's gone, and here only for a moment.
    see(running(1), { alerts: [{ level: "high", text: "Roller follower 0 is disconnected!" }] });
    const s = see(report(7));
    expect(s.current).toBeNull();
    const steps = gradeRun(s.last!, s.normals).steps;
    expect(steps.map((x) => x.tone)).toEqual(["good", "bad"]);
    expect(steps[1].findings[0].text).toBe("follower 0 is disconnected");
  });

  it("matches problems to the right device", () => {
    const { good } = setup();
    const r = { ...good, devices: [{ name: "Drive/ModuleFrontLeft/Steer/Encoder", connected: false }], alerts: [{ level: "high" as const, text: "Hood is disconnected!" }] };
    expect(deviceProblems("Drive/ModuleFrontLeft/Steer", r)).toEqual(["is disconnected"]);
    expect(deviceProblems("Drive/ModuleFrontLeft/Drive", r)).toEqual([]);
    expect(deviceProblems("Hood", r)).toEqual(["is disconnected"]);
    expect(deviceProblems("Hoo", r)).toEqual([]);
  });

  it("saves each run once, and only runs that got somewhere", () => {
    const { see, db } = setup();
    const count = () => (db.prepare("SELECT count(*) n FROM pit_tests").get() as { n: number }).n;
    see(running(0));
    see(running(0, "aborted"));
    expect(count()).toBe(0);
    see(report(8));
    see(report(8));
    expect(count()).toBe(1);
    const s = see({ ...running(1, "aborted"), run: 9 });
    expect(count()).toBe(2);
    expect(gradeRun(s.last!, {})).toMatchObject({ tone: "warn", text: "Stopped early" });
  });

  it("doesn't show an unfinished run as current once the robot is unplugged", () => {
    const { see } = setup();
    see(report(1));
    const s = see(running(1));
    expect(shownRun(s, true)!.report.run).toBe(7);
    expect(shownRun(s, false)!.report.run).toBe(1);
    expect(see(pitReportSchema.parse(fromRobot.idle)).current).toBeNull(); // the robot restarted
  });

  it("only learns from complete runs without failures, and can start over", async () => {
    const { see, tests, app } = setup();
    const call = (method: string, path: string, body: unknown) =>
      app.request(`http://localhost/api/pit-test${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const mark = async (id: number) => (await call("PUT", "/healthy", { id, healthy: true })).status;
    expect(await mark(see(report(1, { Roller: { value: 0 } })).last!.id!)).toBe(409);
    expect(await mark(see(running(1, "aborted")).last!.id!)).toBe(409);
    for (const [run, amps] of [[11, 100], [12, 6], [13, 8], [14, 10]]) expect(await mark(see(report(run, { Roller: { amps } })).last!.id!)).toBe(200);
    const s = tests.snapshot();
    expect(s.healthyRuns).toBe(3);
    expect(s.normals["Roller|2|Roller|rot/s|"].amps).toBe(8); // the oldest was pushed out
    expect((await call("POST", "/forget", {})).status).toBe(200);
    expect(tests.snapshot().normals).toEqual({});
  });

  it("holds back Ready after a failure, but not when no test was run", () => {
    const { see, store, crew } = setup();
    crew.setChecklist("One");
    crew.tick(crew.snapshot().run.id, "One", true);
    const text = (s: ReturnType<typeof see>) => verdict(store.snapshot(), readyTiles(store.snapshot(), crew.snapshot(), s)).text;
    expect(text(see(null))).toBe("Ready");
    expect(text(see(report(1, { Roller: { value: 0 } })))).toBe("Not ready: pit test");
    expect(text(see(report(2)))).toBe("Ready");
  });
});
