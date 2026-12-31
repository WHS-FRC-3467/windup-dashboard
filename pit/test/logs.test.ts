import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { pythonNames } from "../server/logReports.ts";
import { PitTests } from "../server/pitTests.ts";
import { createApp } from "../server/app.ts";
import { PitStore } from "../server/store.ts";
import { deviceName } from "../shared/names.ts";
import { logName, logTone, problems, usualAmps, type LogFinding, type LogReportData } from "../shared/logReport.ts";
import { firstLayout, layoutKey, replayName } from "../shared/replay.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";

const report = (over: Partial<LogReportData> = {}): LogReportData => ({
  v: 3,
  match: { event: "njfla", level: "qual", number: 12, replay: 1 },
  startedAt: 1_804_000_000_000,
  logSeconds: 300,
  enabledSeconds: 160,
  whole: true,
  battery: { name: "Battery 7", resting: 12.7, min: 8, minAt: 50, after: 12.1, avgAmps: 90, maxAmps: 150 },
  ampsMeasured: false,
  brownouts: [],
  enabled: [[0, 20], [23, 140]],
  voltsChart: [[0, 9], [0.5, 8]],
  motors: [{ name: "Tower", startC: 25, maxC: 40, avgAmps: 8, maxAmps: 20, source: "hub", count: 1 }],
  check: { findings: [], passed: ["Brownouts"], notChecked: [] },
  ...over,
});
const entry = (r: LogReportData | null) => ({ path: "a.wpilog", bytes: 1, at: 1, report: r, problem: null });
const finding = (level: LogFinding["level"]): LogFinding => ({ level, title: level, detail: "", at: null, logAt: null, signals: [] });

test("a match is as bad as the worst thing logcheck found, and unchecked is never a pass", () => {
  const checked = (...levels: LogFinding["level"][]) => report({ check: { findings: levels.map(finding), passed: ["Brownouts"], notChecked: [] } });
  expect(logTone(entry(checked()))).toBe("good");
  expect(logTone(entry(checked("info")))).toBe("good");
  expect(logTone(entry(checked("warn", "info")))).toBe("warn");
  expect(logTone(entry(checked("bad", "warn")))).toBe("bad");
  expect(problems(checked("bad", "warn", "info")).map((f) => f.level)).toEqual(["bad", "warn"]);
  expect(logTone(entry(report({ check: { findings: [], passed: [], notChecked: [{ check: "Everything", why: "it stopped" }] } })))).toBe("off");
  expect(logTone(entry(report({ enabledSeconds: 0 })))).toBe("off");
});

test("what a motor usually draws needs a few earlier matches, measured the same way", () => {
  const motor = (avgAmps: number, source: "hub" | "motor" = "hub") => ({ name: "Tower", startC: 25, maxC: 40, avgAmps, maxAmps: null, source, count: 1 });
  const before = [8, 8, 9].map((a) => report({ motors: [motor(a)] }));
  expect(usualAmps(before.slice(1), motor(8))).toBeNull();
  expect(usualAmps(before, motor(8))).toBe(8);
  expect(usualAmps(before, motor(8, "motor"))).toBeNull();
});

test("names", () => {
  expect(deviceName("Drive/Module2/TurnEncoder")).toBe("Back Left Turn Encoder");
  expect(deviceName("Drive/ModuleFrontLeft/Steer")).toBe("Front Left Steer");
  expect(deviceName("front_right")).toBe("Front Right Camera");
  expect(deviceName("Left")).toBe("Left Camera");
  const log = (path: string, r: LogReportData | null) => logName({ path, bytes: 1, at: 1, report: r, problem: null });
  expect(log("x", report({ match: { event: "njfla", level: "qual", number: 23, replay: 2 } }))).toBe("Qual 23 replay 1");
  expect(log("njfla/akit_27-03-05_14-02-11_njfla_e4.wpilogxz", null)).toBe("Playoff 4");
  expect(log("x", report({ match: null, enabledSeconds: 0 }))).toBe("Never enabled");
  expect(replayName("a/b.wpilogxz")).toBe("a/b.wpilog");
  expect(replayName("a/b.wpilog.gz")).toBe("a/b.wpilog");
});

test("the viewer's first layout is saved under the name its version looks for", () => {
  const v = { lite: "27.0.0-alpha-6", robot: "2026 Perry", robotFolder: null, field2d: "FRC:2026 Field", field3d: null };
  expect(layoutKey(v)).toBe("AdvantageScopeLite/27.0.0-alpha-6/state");
  expect(JSON.stringify(firstLayout(v))).toContain("2026 Perry");
});

const folders: string[] = [];
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));

function setup(make: (file: string) => Promise<string>) {
  const folder = mkdtempSync(join(tmpdir(), "windup-logs-"));
  folders.push(folder);
  mkdirSync(join(folder, "robot-logs/njfla"), { recursive: true });
  writeFileSync(join(folder, "secret.json"), "secret");
  const { db } = new PitDb(":memory:");
  const store = new PitStore(testConfig());
  const crew = new Crew(db, store);
  const logs = testLogs(db, store, join(folder, "robot-logs"), make);
  const app = createApp(store, crew, new PitTests(db, store), testLink(db, store, crew), testFeed(store), logs, testNotes(db, store), () => {});
  return { folder: join(folder, "robot-logs"), db, store, logs, app, add: (name: string, data = "log") => writeFileSync(join(folder, "robot-logs/njfla", name), data) };
}

test("each log gets one report, kept through a restart, and damaged ones say why", async () => {
  const made: string[] = [];
  const s = setup(async (f) => {
    made.push(basename(f));
    if (f.includes("bad")) throw new Error("This isn't a robot log");
    if (f.includes("odd")) return "{}";
    return JSON.stringify(report());
  });
  s.add("good.wpilogxz");
  s.add("bad.wpilog");
  s.add("odd.wpilog");
  s.add("half.wpilogxz.part");
  while (await s.logs.work());
  expect(made.sort()).toEqual(["bad.wpilog", "good.wpilogxz", "odd.wpilog"]);
  const state = s.logs.snapshot();
  expect(state.waiting).toBe(0);
  const problem = (n: string) => state.logs.find((l) => l.path === `njfla/${n}`)!.problem;
  expect([problem("good.wpilogxz"), problem("bad.wpilog"), problem("odd.wpilog")]).toEqual([null, "This isn't a robot log", "The report came out wrong"]);

  const again = testLogs(s.db, s.store, s.folder, async () => {
    throw new Error("made twice");
  });
  expect(await again.work()).toBe(false);
  expect(again.snapshot().logs).toEqual(state.logs);
  // Nothing new is sent to the TV while nothing changes.
  const version = again.version;
  await again.work();
  expect(again.version).toBe(version);
  // A log that was still being written gets a new report when it grows.
  s.add("good.wpilogxz", "a longer log");
  await again.work();
  expect(again.snapshot().logs.find((l) => l.path === "njfla/good.wpilogxz")!.problem).toBe("made twice");
});

test("finds Python where each system keeps it", () => {
  expect(pythonNames(true)).toEqual({ venv: ".venv/Scripts/python.exe", plain: "python" });
  expect(pythonNames(false)).toEqual({ venv: ".venv/bin/python", plain: "python3" });
});

test("replays only open logs that were found", async () => {
  const s = setup(async () => JSON.stringify(report()));
  s.add("a b.wpilog", "0123456789");
  while (await s.logs.work());
  const get = async (path: string) => s.app.request(`http://localhost/replay/${path}`);
  const list = (await (await get("robot-logs/index.json")).json()) as { logs: { path: string; file: string; size: number }[] };
  expect(list.logs).toMatchObject([{ path: "njfla/a b.wpilog", file: "njfla/a b.wpilog", size: 10 }]);
  expect(await (await get("robot-logs/njfla/a%20b.wpilog")).text()).toBe("0123456789");
  for (const path of ["robot-logs/..%2Fsecret.json", "robot-logs/njfla/..%2F..%2Fsecret.json", "robot-logs/njfla/other.wpilog", "robot-logs/%zz"])
    expect(await (await get(path)).text()).not.toContain("secret");
  expect(await (await get("site.config.json")).json()).toMatchObject({ teamNumber: 3467, logSources: [{ url: "../replay/robot-logs/" }] });
});
