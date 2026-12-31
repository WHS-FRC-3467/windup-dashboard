/** Makes a report for every robot log on this computer, one at a time, and keeps it. Logs are only read. */
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { logReportDataSchema, type LogEntry, type LogsState } from "../shared/logReport.ts";
import type { PitStore } from "./store.ts";

/** Raise this when report.py measures something new, and every report is made again. */
const VERSION = 1;
const LOG = /^[^.].*\.(wpilogxz|wpilog(\.gz)?)$/;
const SHOWN = 120;

const robotFolder = fileURLToPath(new URL("../robot", import.meta.url));
/** Where Python keeps its program in a virtual environment, and what it is called without one. */
export const pythonNames = (windows: boolean) => (windows ? { venv: ".venv/Scripts/python.exe", plain: "python" } : { venv: ".venv/bin/python", plain: "python3" });
const python = () => {
  const names = pythonNames(process.platform === "win32");
  const venv = join(robotFolder, names.venv);
  return process.env.WINDUP_PIT_PYTHON ?? (existsSync(venv) ? venv : names.plain);
};

/** Runs report.py on a log. A separate program, so a damaged log can't stop the TV or the robot link. */
export function makeReport(file: string): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(python(), ["-m", "windup_robot.report", file], { cwd: robotFolder, timeout: 120_000, maxBuffer: 20_000_000 }, (e, out, err) =>
      e ? reject(new Error(err.trim().split("\n").at(-1) || "Couldn't read this log")) : resolve(out),
    ),
  );
}

/** The log unpacked, as it comes. Killed when nobody is reading it any more. */
export function unpack(file: string): Readable {
  const child = spawn(python(), ["-m", "windup_robot.unpack", file], { cwd: robotFolder, stdio: ["ignore", "pipe", "inherit"] });
  child.on("error", (e) => child.stdout.destroy(e));
  child.stdout.on("close", () => child.kill());
  return child.stdout;
}

interface Found {
  path: string;
  bytes: number;
  changed: number;
}

interface Row {
  path: string;
  bytes: number;
  changed: number;
  report: string | null;
  problem: string | null;
}

/** Logs in `folder` and the folders inside it, as paths from `folder`. */
export function findLogs(folder: string, depth = 4): Found[] {
  const found: Found[] = [];
  const look = (inside: string, left: number) => {
    let entries;
    try {
      entries = readdirSync(join(folder, inside), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = inside ? `${inside}/${e.name}` : e.name;
      if (e.isDirectory() && left > 0 && !e.name.startsWith(".")) look(path, left - 1);
      else if (e.isFile() && LOG.test(e.name)) {
        const s = statSync(join(folder, path), { throwIfNoEntry: false });
        if (s) found.push({ path, bytes: s.size, changed: Math.round(s.mtimeMs) });
      }
    }
  };
  look("", depth);
  return found;
}

export class LogReports {
  /** Goes up on every change, so the TV is only sent this when it is new. */
  version = 0;
  readonly folder: string;
  private db: DatabaseSync;
  private store: PitStore;
  private make: typeof makeReport;
  private canReplay: () => boolean;
  private replay = false;
  private entries: LogEntry[] = [];
  private queue: Found[] = [];
  private seen = "";

  constructor(db: DatabaseSync, store: PitStore, folder: string, canReplay: () => boolean, make = makeReport) {
    this.db = db;
    this.store = store;
    this.folder = folder;
    this.canReplay = canReplay;
    this.make = make;
  }

  snapshot(): LogsState {
    return { logs: this.entries.slice(0, SHOWN), waiting: this.queue.length, canReplay: this.replay };
  }

  all(): LogEntry[] {
    return this.entries;
  }

  /** The log's place on this computer. Only paths that were found are ever opened. */
  file(path: string): string | null {
    return this.entries.some((e) => e.path === path) ? join(this.folder, path) : null;
  }

  /** The demo's made-up reports, with no files behind them. */
  show(logs: LogEntry[]): void {
    this.entries = logs;
    this.changed();
  }

  /** Looks for new logs, then makes the report of the newest one still waiting. Returns whether there is more to do. */
  async work(): Promise<boolean> {
    this.scan();
    const next = this.queue[0];
    if (!next) return false;
    let report: string | null = null;
    let problem: string | null = null;
    try {
      report = JSON.stringify(logReportDataSchema.parse(JSON.parse(await this.make(join(this.folder, next.path)))));
    } catch (e) {
      problem = e instanceof Error && !("issues" in e) && !(e instanceof SyntaxError) ? e.message.slice(0, 200) : "The report came out wrong";
      console.error(`No report for ${next.path}: ${e instanceof Error ? e.message : e}`);
    }
    this.db
      .prepare("INSERT OR REPLACE INTO log_reports (path, bytes, changed, version, report, problem) VALUES (?, ?, ?, ?, ?, ?)")
      .run(next.path, next.bytes, next.changed, VERSION, report, problem);
    this.scan();
    return this.queue.length > 0;
  }

  private scan(): void {
    const found = findLogs(this.folder);
    this.replay = this.canReplay();
    const rows = new Map((this.db.prepare("SELECT * FROM log_reports WHERE version = ?").all(VERSION) as unknown as Row[]).map((r) => [r.path, r]));
    const upToDate = (f: Found) => {
      const r = rows.get(f.path);
      return r && r.bytes === f.bytes && r.changed === f.changed ? r : undefined;
    };
    this.queue = found.filter((f) => !upToDate(f)).sort((a, b) => b.changed - a.changed);
    // Scanned every few seconds, so nothing is rebuilt or sent unless something is different.
    const now = JSON.stringify([found, this.queue.length, this.replay]);
    if (now === this.seen) return;
    this.seen = now;
    this.entries = found
      .map((f): LogEntry => {
        const row = upToDate(f);
        const report = row?.report ? logReportDataSchema.safeParse(JSON.parse(row.report)).data ?? null : null;
        return { path: f.path, bytes: f.bytes, at: report?.startedAt ?? f.changed, report, problem: row?.problem ?? null };
      })
      .sort((a, b) => b.at - a.at);
    this.changed();
  }

  private changed(): void {
    this.version++;
    this.store.changed();
  }
}
