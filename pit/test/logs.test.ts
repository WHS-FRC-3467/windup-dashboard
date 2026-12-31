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
import { findings, groupDrops, logName, type LogReportData } from "../shared/logReport.ts";
import { firstLayout, layoutKey, replayName } from "../shared/replay.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";

const report = (over: Partial<LogReportData> = {}): LogReportData => ({
  v: 1,
  match: { event: "njfla", level: "qual", number: 12, replay: 1 },
  startedAt: 1_804_000_000_000,
  logSeconds: 300,
  bootSeconds: 90,
  enabledSeconds: 160,
  endsEnabled: false,
  whole: true,
  code: { project: null, branch: null, sha: null, built: null, dirty: null },
  battery: { name: "Battery 7", resting: 12.7, min: 8, minAt: 50, after: 12.1, avgAmps: 90, maxAmps: 150 },
  ampsMeasured: false,
  brownouts: [],
  enabled: [[0, 20], [23, 140]],
  voltsChart: [[0, 9], [0.5, 8]],
  energy: [],
  devices: [],
  links: { radio: [], driverStation: [] },
  motors: [{ name: "Tower", startC: 25, maxC: 40, avgAmps: 8, maxAmps: 20 }],
  buses: [],
  loops: null,
  alerts: [],
  ...over,
});
const titles = (r: LogReportData, earlier: LogReportData[] = []) => findings(r, earlier).map((f) => `${f.tone}: ${f.title}`);
const drop = (name: string, ...at: number[]) => ({ name, times: at.map((t): [number, number] => [t, 0.4]), count: at.length, seconds: at.length * 0.4 });

test("a clean match has nothing to look at", () => {
  expect(findings(report())).toEqual([]);
});

test("devices that drop at the same instant are one problem, and repeats are counted", () => {
  const devices = [drop("Drive/Module0/Drive", 144.5, 148.4), drop("Drive/Module0/Turn", 144.55, 148.4), drop("Drive/Module2/Drive", 144.6, 148.45), drop("Drive/Gyro", 31)];
  expect(groupDrops(devices).map((d) => [d.names.length, d.count])).toEqual([[3, 2], [1, 1]]);
  expect(titles(report({ devices }))).toEqual(["bad: 3 devices dropped out together twice", "warn: Gyro dropped out once"]);
});

test("cameras that drop together point at the network", () => {
  const [f] = findings(report({ devices: ["left", "right", "front_left"].map((c) => drop(c, 14)) }));
  expect(f.title).toBe("All 3 cameras dropped out together once");
  expect(f.detail).toContain("network switch");
});

test("brownouts are red unless the robot always has that many", () => {
  const browned = (n: number) => report({ brownouts: Array.from({ length: n }, (_, i) => [i, 0.05]) });
  expect(titles(browned(80))).toEqual(["bad: Browned out 80 times"]);
  const usual = [browned(75), browned(80), browned(90)];
  expect(titles(browned(80), usual)).toEqual(["warn: Browned out 80 times"]);
  expect(titles(browned(160), usual)).toEqual(["bad: Browned out 160 times"]);
});

test("motors are compared with earlier matches, once there are enough", () => {
  const tower = (avgAmps: number, maxC = 40) => report({ motors: [{ name: "Tower", startC: 25, maxC, avgAmps, maxAmps: null }] });
  expect(titles(tower(20), [tower(8), tower(8)])).toEqual([]);
  expect(titles(tower(20), [tower(8), tower(8), tower(9)])).toEqual(["warn: Tower worked harder than usual"]);
  expect(titles(tower(1.8), [tower(8), tower(8), tower(9)])).toEqual(["warn: Tower hardly worked"]);
  expect(titles(tower(8, 95))).toEqual(["bad: Tower reached 95 °C"]);
});

test("losing power during a match comes first", () => {
  expect(titles(report({ endsEnabled: true, brownouts: [[1, 2]] }))[0]).toBe("bad: The log stops while the robot is enabled");
  expect(titles(report({ bootSeconds: 1 }))[0]).toBe("bad: Robot code started during the match");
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
