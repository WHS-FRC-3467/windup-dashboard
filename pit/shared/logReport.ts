/**
 * Match reports. robot/windup_robot/report.py measures a log; the rules for what is worth a look are here.
 * The limits are our own starting points, set from the 58 logs of 2026. They are not a standard.
 */
import { z } from "zod";
import { deviceName, list, type TileTone } from "./names.ts";

const num = z.number().nullable();
/** [seconds from the start of the match, how many seconds it lasted] */
const times = z.array(z.tuple([z.number(), z.number()]));
const count = z.number().int().nonnegative();

/** What report.py prints. Times are in seconds from when the robot was first enabled. */
export const logReportDataSchema = z.object({
  v: z.literal(1),
  /** null if it wasn't enabled on a field. */
  match: z.object({ event: z.string(), level: z.enum(["practice", "qual", "playoff"]), number: z.number().int(), replay: z.number().int() }).nullable(),
  /** null if the robot's clock wasn't set. */
  startedAt: num,
  logSeconds: z.number(),
  /** How long robot code had been running when the robot was first enabled. */
  bootSeconds: num,
  /** 0 if it never was. */
  enabledSeconds: z.number(),
  endsEnabled: z.boolean(),
  /** false if the log stops partway, which is normal when the robot is switched off. */
  whole: z.boolean(),
  code: z.object({ project: z.string().nullable(), branch: z.string().nullable(), sha: z.string().nullable(), built: z.string().nullable(), dirty: z.string().nullable() }),
  battery: z.object({ name: z.string().nullable(), resting: num, min: num, minAt: num, after: num, avgAmps: num, maxAmps: num }),
  /** false if the amps are robot code's own estimate. */
  ampsMeasured: z.boolean(),
  brownouts: times,
  enabled: times,
  /** [seconds, lowest volts] every half second. */
  voltsChart: z.array(z.tuple([z.number(), z.number()])),
  /** [mechanism, watt hours], as robot code estimates them. */
  energy: z.array(z.tuple([z.string(), z.number()])),
  devices: z.array(z.object({ name: z.string(), times, count, seconds: z.number() })),
  links: z.object({ radio: times, driverStation: times }),
  motors: z.array(z.object({ name: z.string(), startC: num, maxC: num, avgAmps: num, maxAmps: num })),
  buses: z.array(z.object({ name: z.string(), avgLoad: num, maxLoad: num, newErrors: count, offs: count })),
  loops: z.object({ avgMs: num, maxMs: num, slow: count }).nullable(),
  alerts: z.array(z.object({ level: z.enum(["error", "warning"]), text: z.string(), at: z.number(), count })),
});
export type LogReportData = z.infer<typeof logReportDataSchema>;

/** One log on this computer. */
export interface LogEntry {
  /** Where it is inside the robot-logs folder. */
  path: string;
  bytes: number;
  /** When the match began, or when the file was written. */
  at: number;
  /** null until it is made. */
  report: LogReportData | null;
  /** Why there is no report. */
  problem: string | null;
}

export interface LogsState {
  /** Newest first. */
  logs: LogEntry[];
  /** Logs still waiting for their report. */
  waiting: number;
  /** Whether the log viewer is installed. */
  canReplay: boolean;
}

const LEVEL = { practice: "Practice", qual: "Qual", playoff: "Playoff" } as const;
const NAMED = /_([a-z0-9]+)_([pqe])(\d+)\.wpilog/;

/** "Qual 12", or something to tell a pit log by. */
export function logName(log: LogEntry): string {
  const m = log.report?.match;
  if (m) return `${LEVEL[m.level]} ${m.number}${m.replay > 1 ? ` replay ${m.replay - 1}` : ""}`;
  if (log.report) return log.report.enabledSeconds > 0 ? "Pit" : "Never enabled";
  const n = NAMED.exec(log.path);
  return n ? `${{ p: "Practice", q: "Qual", e: "Playoff" }[n[2] as "p" | "q" | "e"]} ${n[3]}` : "Log";
}

/** The event a log belongs to, like "NJFLA", or "". */
export const logEvent = (log: LogEntry) => (log.report?.match?.event || NAMED.exec(log.path)?.[1] || "").toUpperCase();

/** 2:24 */
export const matchClock = (seconds: number) => `${Math.floor(Math.max(0, seconds) / 60)}:${String(Math.floor(Math.max(0, seconds) % 60)).padStart(2, "0")}`;

export interface LogFinding {
  tone: "bad" | "warn";
  title: string;
  detail: string;
  /** Where to look in the match, if it happened at one moment. */
  at: number | null;
}

const total = (t: [number, number][]) => t.reduce((sum, [, s]) => sum + s, 0);
const seconds = (s: number) => `${s < 10 ? s.toFixed(1) : s.toFixed(0)} s`;
const often = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const CAMERA = /camera$/i;

/** Devices that went missing at the same instant share a cable, so they are one problem. */
interface Drop {
  at: number;
  names: string[];
  seconds: number;
  count: number;
}

export function groupDrops(devices: LogReportData["devices"]): Drop[] {
  const groups: { at: number; seconds: number; names: Set<string> }[] = [];
  const all = devices.flatMap((d) => d.times.map(([at, s]) => ({ at, s, name: deviceName(d.name) }))).sort((a, b) => a.at - b.at);
  for (const d of all) {
    const last = groups.at(-1);
    if (last && d.at - last.at <= 0.3 && !last.names.has(d.name)) {
      last.names.add(d.name);
      last.seconds = Math.max(last.seconds, d.s);
    } else groups.push({ at: d.at, seconds: d.s, names: new Set([d.name]) });
  }
  // The same devices dropping again is the same problem, not another.
  const byNames = new Map<string, Drop>();
  for (const g of groups) {
    const names = [...g.names].sort();
    const same = byNames.get(names.join());
    if (same) {
      same.count++;
      same.seconds += g.seconds;
    } else byNames.set(names.join(), { at: g.at, names, seconds: g.seconds, count: 1 });
  }
  return [...byNames.values()].sort((a, b) => b.names.length - a.names.length || b.seconds - a.seconds);
}

/** How many earlier matches "usually" needs, and how many it looks back at. */
const USUAL_NEEDS = 3;
const USUAL_FROM = 10;

const pastMatches = (earlier: LogReportData[]) => earlier.filter((e) => e.match && e.enabledSeconds > 60).slice(0, USUAL_FROM);

/** What a motor averaged in the matches before, or null if there are too few to say. */
export function usualAmps(earlier: LogReportData[], motor: string): number | null {
  const before = pastMatches(earlier).flatMap((e) => e.motors.find((m) => m.name === motor)?.avgAmps ?? []);
  return before.length < USUAL_NEEDS ? null : median(before);
}

/** Problems worth a look, worst first. `earlier` is the reports before this one, newest first. */
export function findings(r: LogReportData, earlier: LogReportData[] = []): LogFinding[] {
  if (r.enabledSeconds <= 0) return [];
  const out: LogFinding[] = [];
  const add = (tone: LogFinding["tone"], title: string, detail: string, at: number | null = null) => out.push({ tone, title, detail, at });
  const past = pastMatches(earlier);

  if (r.endsEnabled && r.match) add("bad", "The log stops while the robot is enabled", "It lost power or robot code crashed. Check the battery leads and main breaker.");
  if (r.match && r.bootSeconds !== null && r.bootSeconds < 5)
    add("bad", "Robot code started during the match", "The robot lost power or restarted. Check the battery leads and main breaker.", 0);

  for (const d of groupDrops(r.devices)) {
    if (d.names.length >= 3 && d.names.every((n) => CAMERA.test(n)))
      add("bad", `All ${d.names.length} cameras dropped out together ${often(d.count)}`, `${seconds(d.seconds)} in all. Check the network switch and its power.`, d.at);
    else if (d.names.length >= 3)
      add("bad", `${d.names.length} devices dropped out together ${often(d.count)}`, `${list(d.names, 4)}, ${seconds(d.seconds)} in all. Check the CAN wiring and power they share.`, d.at);
    else
      add(
        d.seconds >= 1 || d.count >= 3 ? "bad" : "warn",
        `${d.names.join(" and ")} dropped out ${often(d.count)}`,
        `${seconds(d.seconds)} in all. Check ${CAMERA.test(d.names[0]) ? "its cable and power" : "its CAN and power wires"}.`,
        d.at,
      );
  }

  if (r.brownouts.length) {
    const s = total(r.brownouts);
    const n = r.brownouts.length;
    const usual = past.length >= USUAL_NEEDS ? Math.round(median(past.map((e) => e.brownouts.length))) : null;
    const low = r.battery.min === null ? "" : `, down to ${r.battery.min.toFixed(1)} V`;
    // A robot that always browns out would otherwise show every match in red, and hide the worse ones.
    const tone = (s < 1 && n < 10) || (usual !== null && n <= usual * 1.3) ? "warn" : "bad";
    add(tone, `Browned out ${often(n)}`, `${seconds(s)} in all${low}. ${usual === null ? "Motors lose power while it lasts." : `Usually ${usual}.`}`, r.battery.minAt);
  }
  if (r.battery.resting !== null && r.battery.resting < 12.3)
    add("warn", `Started at ${r.battery.resting.toFixed(1)} V`, "A charged battery rests at 12.6 V or more.", null);

  for (const [name, lost, where] of [
    ["Driver Station", r.links.driverStation, "Check the radio, its power and the Driver Station laptop."],
    ["radio", r.links.radio, "Check the radio's power and network cable."],
  ] as const) {
    const s = total(lost);
    if (s >= 0.5) add(s >= 2 ? "bad" : "warn", `Lost the ${name} ${often(lost.length)}`, `${seconds(s)} in all. ${where}`, lost[0][0]);
  }

  for (const b of r.buses) {
    const bus = b.name === "CAN" ? "The CAN bus" : `CAN bus ${b.name.replace("can_", "")}`;
    if (b.offs) add("bad", `${bus} shut itself off ${often(b.offs)}`, "Look for a short or a loose CAN wire.");
    else if (b.newErrors >= 20) add("warn", `${bus} had ${b.newErrors} errors`, "Look for a loose CAN wire or a missing terminator.");
    if (b.avgLoad !== null && b.avgLoad >= 90) add("warn", `${bus} was ${Math.round(b.avgLoad)}% full`, "Slow down status signals that aren't used.");
  }

  for (const m of r.motors) {
    const name = deviceName(m.name);
    if (m.maxC !== null && m.maxC >= 75) add(m.maxC >= 90 ? "bad" : "warn", `${name} reached ${Math.round(m.maxC)} °C`, "Let it cool, and look for something rubbing.");
    const usual = usualAmps(earlier, m.name);
    if (m.avgAmps === null || usual === null) continue;
    const now = `Averaged ${m.avgAmps.toFixed(0)} A, usually ${usual.toFixed(0)} A.`;
    if (m.avgAmps > usual * 1.6 && m.avgAmps > usual + 5) add("warn", `${name} worked harder than usual`, `${now} Look for something rubbing.`);
    else if (r.enabledSeconds > 120 && usual >= 5 && m.avgAmps < usual * 0.3) add("warn", `${name} hardly worked`, `${now} Check its belt, chain and wiring.`);
  }
  return out.sort((a, b) => Number(a.tone === "warn") - Number(b.tone === "warn"));
}

export const logTone = (log: LogEntry, found: LogFinding[]): TileTone => (!log.report || log.report.enabledSeconds <= 0 ? "off" : (found[0]?.tone ?? "good"));

/** The reports of matches before `log`, newest first, for comparing. */
export const earlierReports = (logs: LogEntry[], log: LogEntry) =>
  logs.filter((l) => l.at < log.at).flatMap((l) => l.report ?? []);
