import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { historyMatch, readBatteryHistory } from "../server/batteryHistory.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { PitTests } from "../server/pitTests.ts";
import { demoRobot } from "../server/demo.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";
import { PitStore } from "../server/store.ts";
import { deviceName } from "../shared/names.ts";
import { readyTiles, verdict, type Tile } from "../shared/ready.ts";
import type { RobotReport } from "../shared/state.ts";

const MIN = 60_000;
const T0 = Date.parse("2027-03-05T15:00:00Z");
function setup() {
  const clock = { now: T0 };
  const store = new PitStore(testConfig(), () => clock.now);
  const { db } = new PitDb(":memory:");
  const crew = new Crew(db, store, () => clock.now);
  const good: RobotReport = { ...demoRobot(), devices: [{ name: "Hood", connected: true }], alerts: [] };
  const show = (over: Partial<RobotReport> = {}) => {
    store.setReport({ ...good, ...over });
    const tiles = readyTiles(store.snapshot(), crew.snapshot());
    return { verdict: verdict(store.snapshot(), tiles), tile: (id: Tile["id"]) => tiles.find((t) => t.id === id)! };
  };
  const finish = () => {
    crew.setChecklist("One");
    crew.tick(crew.snapshot().run.id, "One", true);
  };
  return { clock, store, crew, show, finish, good, app: createApp(store, crew, new PitTests(db, store, () => clock.now), testLink(db, store, crew), testFeed(store), testLogs(db, store), testNotes(db, store), () => {}) };
}

describe("readiness", () => {
  it("is ready only when everything checks out", () => {
    const { show, finish } = setup();
    expect(show().verdict).toEqual({ tone: "warn", text: "Check: checklist" }); // checklist
    finish();
    expect(show().verdict).toEqual({ tone: "good", text: "Ready" });
  });

  it("names what's wrong", () => {
    const { show, finish, good } = setup();
    finish();
    const s = show({
      devices: [{ name: "Drive/ModuleFrontLeft/Steer", connected: false }, { name: "Hood", connected: true }],
      battery: { ...good.battery, volts: 12.1 },
    });
    expect(s.verdict).toEqual({ tone: "bad", text: "Not ready: battery, devices" });
    expect(s.tile("devices")).toMatchObject({ value: "1 missing", detail: "Front Left Steer" });
    expect(s.tile("battery")).toMatchObject({ tone: "bad", detail: "Below 12.3 V: swap it" });
    expect(show({ alerts: [{ level: "medium", text: "Hm" }] }).tile("alerts")).toMatchObject({ tone: "warn", value: "1 to check", detail: "Hm" });
    expect(show({ alerts: [{ level: "low", text: "Hm" }] }).verdict.text).toBe("Ready");
    expect(show({ buses: [{ name: "can_s0", up: true, load: 91, newErrors: 0 }] }).tile("buses")).toMatchObject({ tone: "warn", value: "Busy" });
    expect(show({ buses: [{ name: "can_s0", up: false, load: 0, newErrors: 0 }] }).tile("buses").tone).toBe("bad");
    expect(show({ system: { ...good.system, storageFreeBytes: 1e9 } }).tile("storage").tone).toBe("bad");
    expect(show({ codeConnected: false }).tile("code").tone).toBe("bad");
  });

  it("never says ready without having checked", () => {
    const { show, finish, clock, store, crew } = setup();
    finish();
    expect(show({ systemConnected: false }).verdict).toEqual({ tone: "off", text: "Not checked: alerts" });
    expect(show({ devices: [] }).verdict.text).toBe("Not checked: devices");
    expect(show({ enabled: true }).verdict.text).toBe("Not checked: battery");
    expect(show({ fmsAttached: true }).verdict.text).toBe("On the field");
    expect(show({ fmsAttached: null }).verdict.text).toBe("Waiting for the robot");
    show();
    clock.now += 10_000;
    const tiles = readyTiles(store.snapshot(), crew.snapshot());
    expect(verdict(store.snapshot(), tiles)).toEqual({ tone: "off", text: "Robot link not running" });
    expect(tiles.filter((t) => t.tone !== "off").map((t) => t.id)).toEqual(["checklist"]);
  });

  it("doesn't let log copying decide", () => {
    const { show, finish, store } = setup();
    finish();
    store.logs = { phase: "error", detail: "x", left: 0, percent: null, latest: null };
    expect(show().verdict.text).toBe("Ready");
  });

  it("makes names readable", () => {
    expect(["Drive/ModuleBackRight/Drive", "Drive/Gyro", "Intake Linear", "left"].map(deviceName)).toEqual(["Back Right Drive", "Gyro", "Intake Linear", "Left Camera"]);
  });
});

describe("battery history", () => {
  const HEAD = "Time,Event,UID,Name,Match,RestingVolts,MinVolts,EnergyWattHours,EnabledSeconds\n";
  const at = (min: number) => new Date(T0 + min * MIN).toISOString().replace(".000", "");
  const report = (s: ReturnType<typeof setup>, name: string, enabledSeconds = 0) => {
    const r = { ...s.good, battery: { ...s.good.battery, name, enabledSeconds, minVolts: enabledSeconds ? 9 : null } };
    s.store.setReport(r);
    s.crew.onReport(r);
  };
  const battery = (s: ReturnType<typeof setup>, name: string) => s.crew.snapshot().batteries.find((b) => b.name === name)!;

  it("reads runs and skips damage", () => {
    const runs = readBatteryHistory(
      `${HEAD}unknown,BOOT,A1,Battery 1,,12.90,,0.10,0.00
${at(5)},DISABLED,A1,Battery 1,NJFLA QUALIFICATION 5,12.90,9.50,8.00,15.00
${at(8)},DISABLED,A1,Battery 1,NJFLA QUALIFICATION 5,12.90,8.40,30.00,150.00
${at(9)},BOOT,A1,Batt
unknown,BOOT,B2,Battery 2,,12.80,,0.10,0.00
${at(20)},BOOT,C3,,,12.80,,0.10,0.00`,
    );
    expect(runs).toEqual([
      { key: `A1|${at(5)}`, name: "Battery 1", match: "Qual 5", at: T0 + 8 * MIN, restingVolts: 12.9, minVolts: 8.4, energyWattHours: 30, enabledSeconds: 150 },
    ]);
    expect([historyMatch("NJFLA kElimination 3"), historyMatch("NJFLA NONE 0"), historyMatch("")]).toEqual(["Playoff 3", null, null]);
  });

  it("fills in a match played before the robot was turned off", () => {
    const s = setup();
    report(s, "Battery 1");
    s.clock.now += 30 * MIN;
    report(s, "Battery 1"); // back in the pit after a restart: the robot's own counters are at zero again
    expect(battery(s, "Battery 1").uses).toBe(0);
    const csv = `${HEAD}${at(1)},BOOT,A1,Battery 1,,12.90,,0,0\n${at(12)},DISABLED,A1,Battery 1,E QUALIFICATION 5,12.90,8.40,30,150\n${at(28)},BOOT,A1,Battery 1,,12.50,,0,0\n`;
    s.crew.importHistory(csv);
    expect(battery(s, "Battery 1")).toMatchObject({ uses: 1, recentMinVolts: [8.4] });
    const v = s.crew.version;
    s.crew.importHistory(csv);
    expect(s.crew.version).toBe(v); // the same file again changes nothing
  });

  it("doesn't count a match twice when it was also seen live", () => {
    const s = setup();
    report(s, "Battery 1", 150);
    s.clock.now += 5 * MIN;
    s.crew.importHistory(`${HEAD}${at(2)},DISABLED,A1,Battery 1,E QUALIFICATION 5,12.90,8.40,30,150\n`);
    expect(battery(s, "Battery 1")).toMatchObject({ uses: 1, recentMinVolts: [8.4] });
  });

  it("adds a battery that came and went without us", () => {
    const s = setup();
    s.clock.now += 60 * MIN;
    report(s, "Battery 2");
    const line = `${at(10)},BOOT,A1,Battery 9,,12.90,,0,0\n${at(20)},DISABLED,A1,Battery 9,E QUALIFICATION 5,12.90,8.40,30,`;
    s.crew.importHistory(`${HEAD}${line}100\n`);
    s.crew.importHistory(`${HEAD}${line}100\n${at(21)},DISABLED,A1,Battery 9,E QUALIFICATION 5,12.90,8.10,40,150\n`);
    expect(battery(s, "Battery 9")).toMatchObject({ status: "empty", uses: 1, lastFor: "Qual 5", recentMinVolts: [8.1] });
    expect(battery(s, "Battery 2").status).toBe("robot");
    s.crew.importHistory(`${HEAD}${at(600)},DISABLED,Z,Battery 8,,12,8,1,100\n`); // robot clock is wrong
    expect(battery(s, "Battery 8")).toBeUndefined();
  });
});

it("keeps the robot's password out of what the TV gets", async () => {
  const { app } = setup();
  expect(await (await app.request("http://localhost/api/state")).text()).not.toContain('"p"');
  expect(await (await app.request("http://localhost/api/robot/settings")).json()).toMatchObject({ host: "10.34.67.2", user: "u", password: "p" });
});
