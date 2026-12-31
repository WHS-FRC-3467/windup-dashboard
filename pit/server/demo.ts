/**
 * A made-up event for trying the screens: `npm run demo`. Team numbers, scores and pits are invented.
 * `demoEvent(t)` is the whole event as it looks t milliseconds in, so any moment can be tested.
 */
import type { DatabaseSync } from "node:sqlite";
import type { SyncResponse } from "../shared/online.ts";
import type { PitReport } from "../shared/pitTest.ts";
import type { Crew } from "./crew.ts";
import type { LogReportData } from "../shared/logReport.ts";
import type { LogReports } from "./logReports.ts";
import type { PitTests } from "./pitTests.ts";
import type { RobotReport } from "../shared/state.ts";
import { BRACKET_8, type EventData, type Match, type Side } from "../shared/event.ts";

const MIN = 60_000;
const CYCLE = 8 * MIN;
/** Before the start: queue call, then on deck. Then time on the field. */
const QUEUE = 18 * MIN;
const DECK = 7 * MIN;
const PLAY = 3 * MIN;

/** Same numbers every run. */
const rand = (seed: number) => {
  const x = Math.sin(seed * 9301 + 49297) * 233280;
  return x - Math.floor(x);
};

interface Planned {
  level: Match["level"];
  number: number;
  /** Published time and when it is really played, from the start of the event. */
  scheduled: number;
  start: number;
  breakAfter: string | null;
}

const PRACTICE = 4;
const QUALS = 30;
const plan: Planned[] = [];
{
  let clock = 20 * MIN;
  let late = 0;
  const add = (level: Match["level"], number: number, breakAfter: string | null, breakLength = 0) => {
    plan.push({ level, number, scheduled: clock, start: clock + late, breakAfter });
    clock += CYCLE + breakLength;
  };
  for (let i = 1; i <= PRACTICE; i++) add("practice", i, i === PRACTICE ? "Opening ceremony" : null, i === PRACTICE ? 20 * MIN : 0);
  for (let i = 1; i <= QUALS; i++) {
    const lunch = i === 15;
    const last = i === QUALS;
    add("qual", i, lunch ? "Lunch" : last ? "Alliance selection" : null, lunch || last ? 45 * MIN : 0);
    late = lunch ? 0 : late + (i % 3 === 0 ? 2 * MIN : 0);
  }
  late = 0;
  for (const s of BRACKET_8) add("playoff", s.number, null);
  for (let i = 1; i <= 3; i++) add("final", i, null, 4 * MIN);
}
/** Alliances appear partway through the selection break. */
const SELECTED = plan.find((p) => p.level === "playoff")!.start - 25 * MIN;
const at = (level: Match["level"], number: number) => plan.find((p) => p.level === level && p.number === number)!;
export const DEMO_STARTS: Record<string, number> = {
  practice: 0,
  quals: at("qual", 1).start - 25 * MIN,
  selection: at("qual", QUALS).start + PLAY,
  playoffs: SELECTED + MIN,
  finals: at("final", 1).start - 12 * MIN,
};
export const DEMO_LENGTH = plan.at(-1)!.start + 15 * MIN;

function playoffWinners(redOf: (n: number) => number, record: (n: number, winner: Side) => void) {
  for (const s of BRACKET_8) record(s.number, rand(s.number + redOf(s.number)) > 0.45 ? "red" : "blue");
}

export function demoEvent(t: number, startedAt: number, ourTeam: string): EventData {
  const teams = [ourTeam, ...Array.from({ length: 29 }, (_, i) => String(9901 + i))];

  // Everyone plays once in every 5 matches, in a different order each round.
  const lineup = (level: string, n: number): [string[], string[]] => {
    const round = Math.floor((n - 1) / 5);
    const order = [...teams].sort((a, b) => rand(Number(a) * 7 + round * 31 + level.length) - rand(Number(b) * 7 + round * 31 + level.length));
    const six = order.slice(((n - 1) % 5) * 6, ((n - 1) % 5) * 6 + 6);
    return [six.slice(0, 3), six.slice(3)];
  };
  const score = (seed: number) => 60 + Math.floor(rand(seed) * 120);

  // Rankings from the qualification matches played so far.
  const points = new Map(teams.map((x) => [x, { rp: 0, w: 0, l: 0 }]));
  const quals = plan.filter((p) => p.level === "qual");
  const tally = (until: number) => {
    for (const v of points.values()) Object.assign(v, { rp: 0, w: 0, l: 0 });
    for (const p of quals) {
      if (p.start + PLAY > until) continue;
      const sides = lineup("qual", p.number);
      const redWon = score(p.number) >= score(p.number + 500);
      sides.forEach((side, i) =>
        side.forEach((x) => {
          const v = points.get(x)!;
          const won = (i === 0) === redWon;
          v.rp += won ? 4 : 1;
          v[won ? "w" : "l"]++;
        }),
      );
    }
    return [...points].sort(([a, x], [b, y]) => y.rp / Math.max(1, y.w + y.l) - x.rp / Math.max(1, x.w + x.l) || Number(a) - Number(b));
  };

  const final = tally(Infinity).map(([x]) => x);
  // The best eight lead, then 8 to 1 pick backwards. Our team always gets picked so there is something to watch.
  const picks = final.slice(8);
  const captains = final.slice(0, 8);
  if (!captains.includes(ourTeam)) picks.unshift(...picks.splice(picks.indexOf(ourTeam), 1));
  const alliances = captains.map((c, i) => [c, picks[i], picks[15 - i]]);

  const seat = new Map<number, { red: number; blue: number }>();
  const winners = new Map<number, Side>();
  const resolve = (source: (typeof BRACKET_8)[number]["red"]): number => {
    if ("seed" in source) return source.seed;
    const n = "winner" in source ? source.winner : source.loser;
    const side = "winner" in source ? winners.get(n)! : winners.get(n) === "red" ? "blue" : "red";
    return seat.get(n)![side];
  };
  playoffWinners(
    (n) => {
      const s = BRACKET_8[n - 1];
      seat.set(n, { red: resolve(s.red), blue: resolve(s.blue) });
      return seat.get(n)!.red;
    },
    (n, w) => winners.set(n, w),
  );
  const finalists = { red: resolve({ winner: 11 }), blue: resolve({ winner: 13 }) };
  const finalWinners: Side[] = ["red", "blue", "red"];

  const played = (p: Planned) => t >= p.start + PLAY;
  const slotKnown = (n: number) => {
    const s = BRACKET_8[n - 1];
    return [s.red, s.blue].every((x) => "seed" in x || played(at("playoff", "winner" in x ? x.winner : x.loser)));
  };

  const shown = plan.filter((p) => p.level === "practice" || p.level === "qual" || t >= SELECTED);
  const firstOpen = shown.find((p) => !played(p));
  const matches = shown.map((p, i): Match => {
    let red: string[] = [];
    let blue: string[] = [];
    let winner: Side;
    if (p.level === "playoff") {
      const s = seat.get(p.number)!;
      if (slotKnown(p.number)) [red, blue] = [alliances[s.red - 1], alliances[s.blue - 1]];
      winner = winners.get(p.number)!;
    } else if (p.level === "final") {
      if (played(at("playoff", 13))) [red, blue] = [alliances[finalists.red - 1], alliances[finalists.blue - 1]];
      winner = finalWinners[p.number - 1];
    } else {
      [red, blue] = lineup(p.level, p.number);
      winner = score(p.number) >= score(p.number + 500) ? "red" : "blue";
    }
    const until = p.start - t;
    // Queuing stops at a break, or where the teams aren't known yet, like at a real event.
    const blocked = shown.slice(0, i).some((q) => !played(q) && q.breakAfter) || red.length === 0;
    const status: Match["status"] = played(p)
      ? "done"
      : until <= 0
        ? "field"
        : blocked
          ? "scheduled"
          : until <= DECK && shown[i - 1] !== undefined && (firstOpen === p || firstOpen === shown[i - 1])
            ? "deck"
            : until <= QUEUE
              ? "queuing"
              : until <= QUEUE + 2 * CYCLE
                ? "soon"
                : "scheduled";
    const done = status === "done" && p.level !== "practice";
    const base = p.level === "qual" ? p.number : p.number + (p.level === "final" ? 900 : 800);
    const [hi, lo] = [Math.max(score(base), score(base + 500)) + 1, Math.min(score(base), score(base + 500))];
    const published = p.level === "practice" || p.level === "qual";
    return {
      id: `${{ practice: "pm", qual: "qm", playoff: "sf", final: "f" }[p.level]}${p.number}`,
      level: p.level,
      number: p.number,
      replay: false,
      red,
      blue,
      status,
      scheduledAt: published ? startedAt + p.scheduled : null,
      queueAt: startedAt + p.start - QUEUE,
      startAt: startedAt + p.start,
      redScore: done ? (winner === "red" ? hi : lo) : null,
      blueScore: done ? (winner === "blue" ? hi : lo) : null,
      winner: done ? winner : null,
      breakAfter: p.breakAfter,
    };
  });

  // Three rows of ten pits, with the event areas on the right.
  const pitTeams = [...teams].sort((a, b) => Number(a) - Number(b));
  const pits = pitTeams.map((_, i) => ({
    address: `${"ABC"[Math.floor(i / 10)]}${(i % 10) + 1}`,
    x: 20 + (i % 10) * 70,
    y: 30 + Math.floor(i / 10) * 130,
    w: 64,
    h: 64,
  }));
  const say = (minutes: number, kind: "announcement" | "parts", who: string | null, text: string) => ({
    id: `m${minutes}`, kind, team: who, text, at: startedAt + minutes * MIN,
  });
  const ranked = tally(t);
  return {
    key: "demo",
    name: "Demo event",
    asOf: startedAt + t,
    matches,
    rankings: ranked[0][1].rp === 0 ? [] : ranked.map(([x, v], i) => ({ rank: i + 1, team: x, record: `${v.w}-${v.l}-0`, rp: v.rp / Math.max(1, v.w + v.l) })),
    alliances: t >= SELECTED ? alliances : [],
    drawBracket: true,
    messages: [
      say(5, "announcement", null, "Drivers' meeting at the field in 10 minutes"),
      say(70, "parts", "9907", "Needs a 10-32 tap"),
      say(120, "parts", "9921", "Looking for a spare radio power cable"),
      say(190, "announcement", null, "Lunch is in the cafeteria"),
    ].filter((m) => m.at <= startedAt + t).reverse(),
    pits: Object.fromEntries(pitTeams.map((x, i) => [x, pits[i].address])),
    map: {
      width: 920,
      height: 390,
      pits,
      areas: [
        { label: "Practice field", x: 740, y: 30, w: 160, h: 130 },
        { label: "Inspection", x: 740, y: 180, w: 160, h: 80 },
        { label: "Pit admin", x: 740, y: 280, w: 160, h: 80 },
      ],
      labels: [],
      walls: [],
    },
  };
}

/** A made-up robot in the pit with one unplugged motor. */
export function demoRobot(): RobotReport {
  const modules = ["FrontLeft", "FrontRight", "BackLeft", "BackRight"].flatMap((m) => ["Drive", "Steer"].map((d) => `Drive/Module${m}/${d}`));
  const names = [...modules, "Drive/Gyro", "Flywheel", "Hood", "Indexer", "Intake Linear", "Intake Roller", "Tower", "left", "right"];
  return {
    codeConnected: true,
    systemConnected: true,
    enabled: false,
    fmsAttached: false,
    robotCodeRunning: true,
    battery: { volts: 12.8, name: "Battery 6", restingVolts: 12.9, minVolts: null, enabledSeconds: 0, energyWattHours: 0.4 },
    system: { cpuPercent: 22, tempC: 46, storageFreeBytes: 18.2e9, storageTotalBytes: 32e9, osVersion: "demo" },
    devices: names.map((name) => ({ name, connected: name !== "Intake Roller" })),
    buses: [{ name: "can_s0", up: true, load: 34, newErrors: 0 }],
    pitTest: null,
    alerts: [
      { level: "high", text: "Intake Roller is disconnected!" },
      { level: "medium", text: "Battery: Battery 6 already ran for 152 s and was not swapped. Ignore if it was recharged" },
    ],
  };
}

/** A healthy pit test, then one with the motor that demoRobot() shows as unplugged. */
export function addDemoPitTests(tests: PitTests): void {
  const step = (name: string, devices: string[], unit: string, value: number, amps: number, target = false) => ({
    name,
    seconds: 2,
    result: "done" as const,
    note: "",
    channels: devices.map((device) => ({
      device, unit, target: target ? value : null, tolerance: target ? 2 : null, min: target ? null : 1, connected: true as boolean, value, amps, peakAmps: amps * 2,
      reachedAfter: target ? 0.9 : null,
    })),
  });
  const wheels = ["FrontLeft", "FrontRight", "BackLeft", "BackRight"].flatMap((m) => [`Drive/Module${m}/Drive`, `Drive/Module${m}/Steer`]);
  const report = (run: number): PitReport => ({
    run,
    state: "finished",
    step: 10,
    steps: [
      step("Extend intake", ["Intake Linear"], "in", 11, 9, true),
      step("Run intake roller", ["Intake Roller"], "rot/s", 9.6, 6),
      step("Retract intake", ["Intake Linear"], "in", 0.1, 8, true),
      step("Run indexer", ["Indexer"], "rot/s", 11, 8),
      step("Run tower", ["Tower"], "rot/s", 10, 7),
      step("Raise hood", ["Hood"], "deg", 20, 5, true),
      step("Lower hood", ["Hood"], "deg", 0.3, 3, true),
      step("Spin flywheel", ["Flywheel"], "rot/s", 18, 9),
      step("Drive forward", wheels, "m/s", 0.5, 5, true),
      step("Turn in place", wheels, "m/s", 0.5, 6, true),
    ],
  });
  const robot = demoRobot();
  tests.onReport({ ...robot, devices: [], alerts: [], pitTest: report(1) });
  tests.setHealthy(tests.snapshot().last!.id!, true);
  const now = report(2);
  Object.assign(now.steps[1].channels[0], { connected: false, value: 0, amps: 0 });
  Object.assign(now.steps[4].channels[0], { value: 9.4, amps: 13 });
  tests.onReport({ ...robot, pitTest: now });
}

/** Made-up people and shifts. A call from the demo is never sent. */
export function demoOnline(now: number): SyncResponse {
  const people = ["Avery C.", "Casey N.", "Drew M.", "Jordan P.", "Morgan L.", "Riley B.", "Sam R.", "Taylor K."].map((name, i) => ({ id: `DEMO${i}`, name }));
  const start = now - 70 * MIN;
  const shift = (i: number, label: string, who: number[]) => ({ id: `s${i}${label}`, label, startAt: start + i * 120 * MIN, endAt: start + (i + 1) * 120 * MIN, people: who.map((w) => people[w]) });
  return {
    checklist: null,
    people,
    callsOn: true,
    shifts: [shift(0, "Mechanical", [0, 3]), shift(0, "Electrical", [5]), shift(1, "Mechanical", [1, 6]), shift(1, "Electrical", [7])],
  };
}

/** Made-up batteries and loans, so the Crew and Gear screens have something to show. */
export function addDemoCrew(db: DatabaseSync, crew: Crew): void {
  const now = Date.now();
  const battery = db.prepare("INSERT INTO batteries (name, status, since) VALUES (?, ?, ?)");
  const use = db.prepare(
    "INSERT INTO battery_uses (battery, used_for, started_at, ended_at, resting_volts, min_volts, enabled_before) VALUES (?, ?, ?, ?, ?, ?, 160)",
  );
  const rows: [string, string, number, number, number][] = [
    ["Battery 1", "charging", 130, 12.9, 9.1],
    ["Battery 2", "charging", 95, 12.8, 8.8],
    ["Battery 3", "charging", 40, 13, 9.4],
    ["Battery 4", "empty", 12, 12.8, 8.9],
    ["Battery 5", "charging", 150, 12.1, 7.2],
    ["Battery 6", "charging", 5, 12.9, 9],
  ];
  for (const [name, status, minutes, resting, low] of rows) {
    battery.run(name, status, now - minutes * MIN);
    use.run(name, "Practice 1", now - (minutes + 30) * MIN, now - minutes * MIN, resting, low);
  }
  crew.moveBattery("Battery 6", "robot");
  crew.addLoan({ team: "9907", item: "10-32 tap", qty: 1 });
  crew.addLoan({ team: "9921", item: "Zip ties", qty: 20 });
  crew.addLoan({ team: "9914", item: "1/8 in polycarb sheet", qty: 1, given: true });
  crew.setLoan(1, "needed");
}

/** Reports of the demo's practice matches. There are no logs behind them, so they can't be replayed. */
export function addDemoLogs(logs: LogReports, now = Date.now()): void {
  const report = (n: number, over: Partial<LogReportData>): LogReportData => {
    const wave = (t: number) => 9.2 - t / 120 + 1.6 * rand(n * 1000 + t * 2) - 1.8 * rand(n * 7 + t);
    const enabled: [number, number][] = [[0, 20], [23, 140]];
    const chart: [number, number][] = [];
    for (let t = -10; t <= 178; t += 0.5) chart.push([t, enabled.some(([a, s]) => t >= a && t < a + s) ? Number(wave(t).toFixed(2)) : t < 0 ? 12.8 : 12.1]);
    const low = chart.reduce((a, b) => (b[1] < a[1] ? b : a));
    const motor = (name: string, avgAmps: number, maxC: number) => ({ name, startC: 26, maxC, avgAmps: avgAmps + rand(n + avgAmps), maxAmps: avgAmps * 3, source: "hub" as const, count: 1 });
    return {
      v: 3,
      match: { event: "demo", level: "practice", number: n, replay: 1 },
      startedAt: null,
      logSeconds: 320,
      enabledSeconds: 160,
      whole: false,
      battery: { name: `Battery ${n}`, resting: 12.8, min: low[1], minAt: low[0], after: 12.1, avgAmps: 96, maxAmps: 190 },
      ampsMeasured: false,
      brownouts: chart.filter(([, v]) => v < 6.75).map(([t]) => [t, 0.1]),
      enabled,
      voltsChart: chart,
      motors: ["FrontLeft", "FrontRight", "BackLeft", "BackRight"].flatMap((m) => [motor(`Drive/Module${m}/Drive`, 34, 48), motor(`Drive/Module${m}/Steer`, 9, 39)]).concat(motor("Intake Roller", 11, 52), motor("Tower", 8, 41), motor("Flywheel", 4, 38)),
      check: {
        findings: [
          { level: "warn", title: "Browned out", detail: "Motors are turned off while this lasts.", at: low[0], logAt: 110 + low[0], signals: ["/SystemStats/BatteryVoltage"] },
          { level: "info", title: "Battery", detail: "12.80 V before the match.", at: null, logAt: null, signals: [] },
        ],
        passed: ["The log itself", "CAN bus", "Robot code speed"],
        notChecked: [{ check: "Emergency stop", why: "not logged: /DriverStation/EmergencyStop" }],
      },
      ...over,
    };
  };
  const hot = report(4, {});
  hot.check.findings.unshift(
    { level: "bad", title: "Back left steer encoder disconnected 3 times", detail: "2.4 s in all while enabled. It kept coming back, which is typical of a loose connector or a damaged wire.", at: 93.2, logAt: 203.2, signals: [] },
    { level: "warn", title: "Intake Roller motor got hot: 81 °C", detail: "", at: 120, logAt: 230, signals: ["/Intake Roller/Temperature"] },
  );
  hot.motors = hot.motors.map((m) => (m.name === "Intake Roller" ? { ...m, avgAmps: 24, maxC: 81 } : m));
  logs.show([hot, report(3, {}), report(2, {}), report(1, {})].map((r, i) => ({ path: `demo/practice-${4 - i}.wpilog`, bytes: 60_000_000, at: now - (30 + i * 25) * MIN, report: r, problem: null })));
}
