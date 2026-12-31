import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { PitTests } from "../server/pitTests.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";
import { PitStore } from "../server/store.ts";
import { FULL_CHARGE_MS, durationText, parseChecklist, progress, suggestBattery, weakReason, type Battery } from "../shared/crew.ts";
import type { EventData, Match } from "../shared/event.ts";
import type { RobotReport } from "../shared/state.ts";

const MIN = 60_000;
function setup(path = ":memory:") {
  const clock = { now: 1_000_000 };
  const db = new PitDb(path);
  const store = new PitStore(testConfig(), () => clock.now);
  const crew = new Crew(db.db, store, () => clock.now);
  const app = createApp(store, crew, new PitTests(db.db, store), testLink(db.db, store, crew), testFeed(store), testLogs(db.db, store), testNotes(db.db, store), () => {});
  const call = async (method: string, path: string, body: unknown) => {
    const res = await app.request(`http://localhost/api/crew${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as { error?: string }) };
  };
  const report = (name: string | null, over: Partial<RobotReport["battery"]> = {}, top: Partial<RobotReport> = {}) => {
    const r: RobotReport = {
      codeConnected: true, systemConnected: true, enabled: false, fmsAttached: false, robotCodeRunning: true,
      battery: { volts: 12.6, name, restingVolts: 12.9, minVolts: null, enabledSeconds: 0, energyWattHours: 0, ...over },
      system: { cpuPercent: null, tempC: null, storageFreeBytes: null, storageTotalBytes: null, osVersion: null },
      devices: [], buses: [], alerts: [], pitTest: null, ...top,
    };
    store.setReport(r);
    crew.onReport(r);
  };
  const battery = (name: string) => crew.snapshot().batteries.find((b) => b.name === name)!;
  return { clock, db, store, crew, call, report, battery };
}
const event = (...done: number[]): EventData => ({
  key: "e", name: "E", asOf: 0, rankings: [], alliances: [], drawBracket: true, messages: [], pits: {}, map: null,
  matches: [5, 9].map((number): Match => ({
    id: `qm${number}`, level: "qual", number, replay: false, red: ["3467"], blue: ["1"], status: done.includes(number) ? "done" : "scheduled",
    scheduledAt: null, queueAt: null, startAt: null, redScore: null, blueScore: null, winner: null, breakAfter: null,
  })),
});

describe("checklist", () => {
  it("starts fresh for each match and keeps the old one", () => {
    const { crew, store, db } = setup();
    expect(crew.snapshot().run.label).toBe("Practice");
    store.setEvent(event());
    const first = crew.snapshot().run;
    expect(first.label).toBe("Qual 5");
    crew.tick(first.id, "Right code deployed", true);
    store.setEvent(event());
    expect(crew.snapshot().run.done).toHaveProperty("Right code deployed");
    store.setEvent(event(5));
    expect(crew.snapshot().run).toMatchObject({ label: "Qual 9", done: {} });
    // A late tick for the old match must not land on the new one.
    expect(() => crew.tick(first.id, "Right code deployed", true)).toThrow("changed to a new match");
    expect(db.db.prepare("SELECT COUNT(*) AS n FROM checklist_ticks WHERE run_id = ?").get(first.id)).toEqual({ n: 1 });
  });

  it("can be ticked, unticked and started over", () => {
    const { crew } = setup();
    const { run, checklist } = crew.snapshot();
    crew.tick(run.id, "Radio and Ethernet seated", true);
    expect(progress(checklist, crew.snapshot().run)).toEqual({ done: 1, total: 10 });
    crew.tick(run.id, "Radio and Ethernet seated", false);
    expect(progress(checklist, crew.snapshot().run).done).toBe(0);
    crew.startOver();
    expect(crew.snapshot().run.id).not.toBe(run.id);
  });

  it("can be edited", async () => {
    const { crew, call } = setup();
    expect(parseChecklist(" A:\n\nOne\nOne\n two ")).toEqual([
      { text: "A", heading: true }, { text: "One", heading: false }, { text: "two", heading: false },
    ]);
    expect((await call("PUT", "/checklist", { source: "Only a heading:" })).error).toContain("at least one item");
    expect((await call("PUT", "/checklist", { source: "One\nTwo" })).status).toBe(200);
    expect(progress(crew.snapshot().checklist, crew.snapshot().run).total).toBe(2);
    expect((await call("POST", "/tick", { run: crew.snapshot().run.id, item: "Gone", done: true })).status).toBe(409);
  });
});

describe("batteries", () => {
  it("notices a swap by itself", () => {
    const { crew, store, report, battery, clock } = setup();
    store.setEvent(event());
    report("Battery 1");
    expect(battery("Battery 1")).toMatchObject({ status: "robot", lastFor: "Qual 5", restingVolts: 12.9 });
    clock.now += MIN;
    report("Battery 2");
    expect(battery("Battery 1")).toMatchObject({ status: "empty", since: clock.now });
    expect(battery("Battery 2").status).toBe("robot");
    report(null); // tag not read this time
    expect(battery("Battery 2").status).toBe("robot");
    const v = crew.version;
    report("Battery 2");
    expect(crew.version).toBe(v); // nothing new, nothing saved
  });

  it("adds up use across robot restarts and keeps the lowest voltage", () => {
    const { report, battery, db } = setup();
    report("Battery 1", { enabledSeconds: 40, minVolts: 9, energyWattHours: 10 });
    expect(battery("Battery 1").uses).toBe(0); // under a minute is only a test
    report("Battery 1", { enabledSeconds: 0, minVolts: null, energyWattHours: 0, restingVolts: 12.2 });
    report("Battery 1", { enabledSeconds: 25, minVolts: 9.8, energyWattHours: 5 });
    expect(battery("Battery 1")).toMatchObject({ uses: 1, recentMinVolts: [9], restingVolts: 12.9 });
    expect(db.db.prepare("SELECT enabled_before + enabled_boot AS s, energy_before + energy_boot AS e FROM battery_uses").get()).toEqual({ s: 65, e: 15 });
  });

  it("counts the same battery again after it has been charged", () => {
    const { crew, store, report, battery } = setup();
    report("Battery 1", { enabledSeconds: 150, minVolts: 9 });
    expect(() => crew.moveBattery("Battery 1", "charging")).toThrow("still in it");
    store.setReport({ ...store.snapshot().robot!, codeConnected: false, systemConnected: false });
    crew.moveBattery("Battery 1", "charging");
    report("Battery 1", { enabledSeconds: 0 });
    report("Battery 1", { enabledSeconds: 150, minVolts: 8 });
    expect(battery("Battery 1")).toMatchObject({ uses: 2, recentMinVolts: [8, 9] });
  });

  it("ignores the robot on the field", () => {
    const { report, crew } = setup();
    report("Battery 1", {}, { fmsAttached: true });
    expect(crew.snapshot().batteries).toEqual([]);
  });

  it("works by hand without the tag reader", async () => {
    const { call, battery, report } = setup();
    expect((await call("POST", "/batteries", { name: " Battery 3 " })).status).toBe(200);
    expect((await call("POST", "/batteries", { name: "battery 3" })).error).toContain("already");
    await call("PUT", "/batteries", { name: "Battery 3", status: "robot" });
    expect(battery("Battery 3").status).toBe("robot");
    report("Battery 4");
    expect((await call("PUT", "/batteries", { name: "Battery 3", status: "robot" })).error).toBe("The robot says Battery 4 is in it");
    expect((await call("PUT", "/batteries", { name: "Battery 3", status: "retired" })).status).toBe(200);
  });

  const b = (name: string, minutes: number, over: Partial<Battery> = {}): Battery => ({
    name, status: "charging", since: -minutes * MIN, uses: 3, lastFor: null, restingVolts: 12.8, recentMinVolts: [9], ...over,
  });
  it("suggests a good battery", () => {
    const pick = (...list: Battery[]) => suggestBattery(list, 0)?.name;
    expect(pick(b("A", 30), b("B", 90))).toBe("B");
    expect(pick(b("A", 90), b("B", 300, { restingVolts: 12 }))).toBe("A"); // weak loses to charged for less time
    expect(pick(b("Weak", 90, { recentMinVolts: [7, 7.2] }))).toBe("Weak"); // but beats nothing
    expect(pick(b("A", 130), b("B", 400, { recentMinVolts: [8.5] }))).toBe("A"); // both full: held up better
    expect(pick(b("Battery 10", 130), b("Battery 9", 130))).toBe("Battery 9");
    expect(pick(b("A", 90, { status: "empty" }))).toBeUndefined();
    expect(FULL_CHARGE_MS).toBe(120 * MIN);
    expect(weakReason(b("New", 1, { restingVolts: null, recentMinVolts: [] }))).toBeNull();
  });
});

describe("borrowed tools", () => {
  it("tracks a loan from out to needed to returned, and back", async () => {
    const { crew, call, clock } = setup();
    await call("POST", "/loans", { team: " 9907 ", item: "Tap", qty: 1 });
    await call("POST", "/loans", { team: "9921", item: "Zip ties", qty: 20 });
    const [tap, ties] = crew.snapshot().loans;
    expect(tap).toMatchObject({ team: "9907", item: "Tap", qty: 1, status: "out", borrowedAt: clock.now, returnedAt: null });
    await call("PUT", "/loans", { id: ties.id, status: "needed" });
    expect(crew.snapshot().loans.map((l) => l.item)).toEqual(["Zip ties", "Tap"]);
    clock.now += MIN;
    await call("PUT", "/loans", { id: ties.id, status: "returned" });
    expect(crew.snapshot().loans.at(-1)).toMatchObject({ item: "Zip ties", status: "returned", returnedAt: clock.now });
    await call("PUT", "/loans", { id: ties.id, status: "out" });
    expect(crew.snapshot().loans.at(-1)).toMatchObject({ status: "out", returnedAt: null });
  });
  it("keeps gifts apart from loans, and can change its mind", async () => {
    const { crew, call } = setup();
    await call("POST", "/loans", { team: "254", item: "Polycarb", qty: 1, given: true });
    await call("POST", "/loans", { team: "9907", item: "Bolts", qty: 8 });
    const find = (item: string) => crew.snapshot().loans.find((l) => l.item === item)!;
    expect(find("Polycarb")).toMatchObject({ status: "given", returnedAt: null });
    expect(find("Bolts").status).toBe("out");
    await call("PUT", "/loans", { id: find("Bolts").id, status: "given" });
    expect(crew.snapshot().givenCount).toBe(2);
    await call("PUT", "/loans", { id: find("Bolts").id, status: "out" });
    expect(crew.snapshot().givenCount).toBe(1);
    expect(find("Bolts").status).toBe("out");
  });
  it.each([
    [{ team: "", item: "Tap", qty: 1 }, "Type the team that borrowed it"],
    [{ team: "1", item: "  ", qty: 1 }, "Type what they borrowed"],
    [{ team: "1", item: "Tap", qty: 0 }, "Quantity must be at least 1"],
    [{ team: "1", item: "Tap", qty: 1.5 }, "Quantity must be a whole number"],
    [{ team: "1", item: "Tap", qty: NaN }, "Quantity must be a whole number"],
  ])("explains a mistake: %o", async (loan, message) => {
    expect(await setup().call("POST", "/loans", loan)).toEqual({ status: 400, error: message });
  });
});

it("keeps everything after a restart, and opens a phase 1 file", () => {
  const file = join(mkdtempSync(join(tmpdir(), "pit-")), "pit.db");
  const old = new PitDb(file);
  for (const t of ["settings", "checklist_ticks", "checklist_runs", "battery_uses", "batteries", "loans", "pit_tests", "log_reports", "part_notes"]) old.db.exec(`DROP TABLE ${t}`);
  old.db.exec("PRAGMA user_version = 1");
  old.close();
  const a = setup(file);
  a.report("Battery 1", { enabledSeconds: 90, minVolts: 9 });
  a.crew.addLoan({ team: "1", item: "Tap", qty: 2 });
  a.crew.tick(a.crew.snapshot().run.id, "Right code deployed", true);
  const before = a.crew.snapshot();
  a.db.close();
  const b = setup(file);
  expect(b.crew.snapshot()).toEqual(before);
  b.db.close();
});

it("formats durations", () => {
  expect([durationText(-5), durationText(59 * MIN), durationText(130 * MIN)]).toEqual(["0 min", "59 min", "2 h 10 min"]);
});
