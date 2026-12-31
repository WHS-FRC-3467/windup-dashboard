/** Watches the robot's pit test, and keeps every run that ends. It only listens: the robot runs the test. */
import type { DatabaseSync } from "node:sqlite";
import { HEALTHY_KEPT, canBeHealthy, learnNormals, pitReportSchema, type PitReport, type PitRun, type PitTestState } from "../shared/pitTest.ts";
import type { RobotReport } from "../shared/state.ts";
import type { PitStore } from "./store.ts";

interface Row {
  id: number;
  at: number;
  report: string;
  problems: string;
  healthy: number;
}

function toRun(r: Row): PitRun | null {
  // A run saved by a version that wrote it differently is left alone, not shown wrong.
  const report = pitReportSchema.safeParse(JSON.parse(r.report));
  return report.success ? { id: r.id, at: r.at, report: report.data, problems: JSON.parse(r.problems), healthy: r.healthy === 1 } : null;
}

/** What the robot says is wrong with a device: its own alerts, which also cover follower motors, and its connection. */
export function deviceProblems(device: string, r: RobotReport): string[] {
  const alerts = r.alerts.filter((a) => a.level === "high" && a.text.startsWith(`${device} `)).map((a) => a.text.slice(device.length + 1).replace(/!$/, ""));
  // "Drive/ModuleFrontLeft/Steer/Encoder" belongs to "Drive/ModuleFrontLeft/Steer".
  const missing = r.devices.some((d) => !d.connected && (d.name === device || d.name.startsWith(`${device}/`)));
  return [...alerts, ...(missing && !alerts.length ? ["is disconnected"] : [])];
}

export class PitTests {
  /** Goes up on every change, so the TV is only sent this when it is new. */
  version = 0;
  private db: DatabaseSync;
  private store: PitStore;
  private now: () => number;
  private current: PitRun | null = null;
  private steps: string[] = [];
  private seen = "";

  constructor(db: DatabaseSync, store: PitStore, now: () => number = Date.now) {
    this.db = db;
    this.store = store;
    this.now = now;
  }

  snapshot(): PitTestState {
    const healthy = this.healthy();
    const last = this.db.prepare("SELECT * FROM pit_tests ORDER BY id DESC LIMIT 1").get() as unknown as Row | undefined;
    return { current: this.current, last: last ? toRun(last) : null, steps: this.steps, normals: learnNormals(healthy), healthyRuns: healthy.length };
  }

  onReport(r: RobotReport): void {
    const t = r.pitTest;
    if (!t) return;
    const before = this.seen;
    this.follow(t, r);
    this.seen = JSON.stringify([t, this.current?.problems]);
    if (this.seen !== before) this.changed();
  }

  setHealthy(id: number, healthy: boolean): boolean {
    const row = this.db.prepare("SELECT * FROM pit_tests WHERE id = ?").get(id) as unknown as Row | undefined;
    const run = row && toRun(row);
    if (!run || (healthy && !canBeHealthy(run))) return false;
    this.db.prepare("UPDATE pit_tests SET healthy = ? WHERE id = ?").run(healthy ? 1 : 0, id);
    this.changed();
    return true;
  }

  /** After rebuilding a mechanism, what used to be normal isn't any more. */
  forgetHealthy(): void {
    this.db.exec("UPDATE pit_tests SET healthy = 0");
    this.changed();
  }

  private healthy(): PitReport[] {
    const rows = this.db.prepare("SELECT * FROM pit_tests WHERE healthy = 1 ORDER BY id DESC LIMIT ?").all(HEALTHY_KEPT) as unknown as Row[];
    return rows.flatMap((r) => toRun(r)?.report ?? []);
  }

  private follow(t: PitReport, r: RobotReport): void {
    this.steps = t.steps.map((s) => s.name);
    if (t.state === "idle") {
      this.current = null;
      return;
    }
    // The robot keeps showing its last run, so most of the time this one is already saved.
    if (this.current?.report.run !== t.run) {
      this.current = null;
      if (this.db.prepare("SELECT 1 FROM pit_tests WHERE run = ?").get(t.run)) return;
      this.current = { id: null, at: this.now(), report: t, problems: {}, healthy: false };
    }
    const run = this.current!;
    const ended = t.state === "finished" || t.state === "aborted";
    // Looked at while a step runs, and once more for everything tested when the run ends.
    const testing = ended ? t.steps.filter((s) => s.result === "done") : t.steps.slice(t.step, t.step + 1);
    const problems = { ...run.problems };
    for (const { device } of testing.flatMap((s) => s.channels)) {
      const found = deviceProblems(device, r);
      if (found.length) problems[device] = [...new Set([...(problems[device] ?? []), ...found])];
    }
    this.current = { ...run, report: t, problems };
    if (!ended) return;
    // Letting go during the first step isn't a test worth keeping.
    if (t.steps.some((s) => s.result === "done" || s.result === "skipped"))
      this.db.prepare("INSERT INTO pit_tests (run, at, report, problems) VALUES (?, ?, ?, ?)").run(t.run, this.now(), JSON.stringify(t), JSON.stringify(problems));
    this.current = null;
  }

  private changed(): void {
    this.version++;
    this.store.changed();
  }
}
