/**
 * Match reports, made by robot/windup_robot/report.py. What went wrong comes from logcheck (robot/logcheck), and so do its limits.
 */
import { z } from "zod";
import type { TileTone } from "./names.ts";

const num = z.number().nullable();
/** [seconds from the start of the match, how many seconds it lasted] */
const times = z.array(z.tuple([z.number(), z.number()]));

/** What report.py prints. Times are in seconds from when the robot was first enabled. */
export const logReportDataSchema = z.object({
  v: z.literal(3),
  /** null if it wasn't enabled on a field. */
  match: z.object({ event: z.string(), level: z.enum(["practice", "qual", "playoff"]), number: z.number().int(), replay: z.number().int() }).nullable(),
  /** null if the robot's clock wasn't set. */
  startedAt: num,
  logSeconds: z.number(),
  /** 0 if it never was. */
  enabledSeconds: z.number(),
  /** false if the log stops partway, which is normal when the robot is switched off. */
  whole: z.boolean(),
  battery: z.object({ name: z.string().nullable(), resting: num, min: num, minAt: num, after: num, avgAmps: num, maxAmps: num }),
  /** false if the amps are robot code's own estimate. */
  ampsMeasured: z.boolean(),
  brownouts: times,
  enabled: times,
  /** [seconds, lowest volts] every half second. */
  voltsChart: z.array(z.tuple([z.number(), z.number()])),
  motors: z.array(
    z.object({
      name: z.string(),
      startC: num,
      maxC: num,
      avgAmps: num,
      maxAmps: num,
      /** "hub": measured by the power hub. "battery": what the motor said it took. "motor": the current inside it, which is higher than what it took. */
      source: z.enum(["hub", "battery", "motor"]),
      /** Motors in this mechanism, when the hub measured it. */
      count: z.number().int().positive(),
    }),
  ),
  check: z.object({
    /** Worst first. "info" is good to know, not a problem. */
    findings: z.array(
      z.object({
        level: z.enum(["bad", "warn", "info"]),
        title: z.string(),
        detail: z.string(),
        /** The moment to look at, from the start of the match. null if it isn't about one moment. */
        at: num,
        /** The same moment in the log's own time, as the log viewer shows it. */
        logAt: num,
        signals: z.array(z.string()),
      }),
    ),
    passed: z.array(z.string()),
    /** The log lacked what these needed, so they could still be wrong. */
    notChecked: z.array(z.object({ check: z.string(), why: z.string() })),
  }),
});
export type LogReportData = z.infer<typeof logReportDataSchema>;
export type LogFinding = LogReportData["check"]["findings"][number];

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

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
/** How many earlier matches "usually" needs, and how many it looks back at. */
const USUAL_NEEDS = 3;
const USUAL_FROM = 10;

const pastMatches = (earlier: LogReportData[]) => earlier.filter((e) => e.match && e.enabledSeconds > 60).slice(0, USUAL_FROM);

/** What a motor averaged in the matches before, or null if there are too few to say. Only compares the same kind of current. */
export function usualAmps(earlier: LogReportData[], motor: LogReportData["motors"][number]): number | null {
  const before = pastMatches(earlier).flatMap((e) => e.motors.find((m) => m.name === motor.name && m.source === motor.source)?.avgAmps ?? []);
  return before.length < USUAL_NEEDS ? null : median(before);
}

/** What to fix or look at, worst first. */
export const problems = (r: LogReportData): LogFinding[] => r.check.findings.filter((f) => f.level !== "info");

export function logTone(log: LogEntry): TileTone {
  const r = log.report;
  if (!r || r.enabledSeconds <= 0) return "off";
  const worst = problems(r)[0]?.level;
  if (worst === "bad" || worst === "warn") return worst;
  // Nothing checked is not the same as nothing wrong.
  return r.check.passed.length ? "good" : "off";
}

/** The reports of matches before `log`, newest first, for comparing. */
export const earlierReports = (logs: LogEntry[], log: LogEntry) =>
  logs.filter((l) => l.at < log.at).flatMap((l) => l.report ?? []);
