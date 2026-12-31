/** Checklist, batteries and borrowed tools. Every change is saved before the TV hears about it. */
import type { DatabaseSync } from "node:sqlite";
import { matchName, nextMatch } from "../shared/event.ts";
import {
  STARTER_CHECKLIST,
  USED_SECONDS,
  parseChecklist,
  type Battery,
  type BatteryStatus,
  type ChecklistRun,
  type CrewState,
  type Loan,
  type LoanStatus,
} from "../shared/crew.ts";
import type { RobotReport } from "../shared/state.ts";
import { readBatteryHistory } from "./batteryHistory.ts";
import type { PitStore } from "./store.ts";

/** A request that can't be done, with words for the person who asked. */
export class CrewError extends Error {}

const HISTORY_SHOWN = 10;

interface UseRow {
  id: number;
  battery: string;
  resting_volts: number | null;
  min_volts: number | null;
  enabled_before: number;
  enabled_boot: number;
  energy_before: number;
  energy_boot: number;
}

export class Crew {
  /** Goes up on every change, so the TV is only sent this when it is new. */
  version = 0;
  private db: DatabaseSync;
  private store: PitStore;
  private now: () => number;
  private runId = 0;
  private match: { key: string; label: string } | null = null;

  constructor(db: DatabaseSync, store: PitStore, now: () => number = Date.now) {
    this.db = db;
    this.store = store;
    this.now = now;
    this.openRun();
    // A new next match starts a fresh checklist by itself.
    store.onChange(() => this.followMatch());
    this.followMatch();
  }

  snapshot(): CrewState {
    return { checklist: this.checklist(), run: this.run(), batteries: this.batteries(), loans: this.loans(), givenCount: this.givenCount() };
  }

  private changed(): void {
    this.version++;
    this.store.changed();
  }

  private transaction(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  // -------------------------------------------------------------- checklist

  private followMatch(): void {
    const event = this.store.event;
    const m = event && nextMatch(event, String(this.store.config.team));
    const match = m ? { key: `${event.key}:${m.id}`, label: matchName(m) } : null;
    if (match?.key === this.match?.key) return;
    this.match = match;
    this.openRun();
    this.changed();
  }

  /** The latest checklist for the current match, or a new one. */
  private openRun(): void {
    const key = this.match?.key ?? "";
    const row = this.db.prepare("SELECT id FROM checklist_runs WHERE match_key = ? ORDER BY id DESC LIMIT 1").get(key) as { id: number } | undefined;
    if (row) this.runId = row.id;
    else this.newRun();
  }

  private newRun(): void {
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO checklist_runs (match_key, label, started_at) VALUES (?, ?, ?)")
      .run(this.match?.key ?? "", this.match?.label ?? "Practice", this.now());
    this.runId = Number(lastInsertRowid);
  }

  private checklist(): string {
    const row = this.db.prepare("SELECT value FROM settings WHERE name = 'checklist'").get() as { value: string } | undefined;
    return row?.value ?? STARTER_CHECKLIST;
  }

  private run(): ChecklistRun {
    const { label } = this.db.prepare("SELECT label FROM checklist_runs WHERE id = ?").get(this.runId) as { label: string };
    const ticks = this.db.prepare("SELECT item, at FROM checklist_ticks WHERE run_id = ?").all(this.runId) as { item: string; at: number }[];
    return { id: this.runId, label, done: Object.fromEntries(ticks.map((t) => [t.item, t.at])) };
  }

  tick(run: number, item: string, done: boolean): void {
    // The match may have changed while someone was reaching for the mouse.
    if (run !== this.runId) throw new CrewError("The checklist just changed to a new match. Check it again.");
    if (!parseChecklist(this.checklist()).some((l) => !l.heading && l.text === item)) throw new CrewError("That item isn't on the list any more");
    if (done) this.db.prepare("INSERT INTO checklist_ticks (run_id, item, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(run, item, this.now());
    else this.db.prepare("DELETE FROM checklist_ticks WHERE run_id = ? AND item = ?").run(run, item);
    this.changed();
  }

  /** A blank checklist for the same match. The old one stays in the records. */
  startOver(): void {
    this.newRun();
    this.changed();
  }

  setChecklist(source: string): void {
    if (!parseChecklist(source).some((l) => !l.heading)) throw new CrewError("The list needs at least one item");
    this.db.prepare("INSERT INTO settings (name, value) VALUES ('checklist', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value").run(source.trim());
    this.changed();
  }

  // -------------------------------------------------------------- batteries

  private batteries(): Battery[] {
    const rows = this.db.prepare("SELECT name, status, since FROM batteries").all() as { name: string; status: BatteryStatus; since: number }[];
    const latest = this.db.prepare("SELECT used_for, resting_volts FROM battery_uses WHERE battery = ? ORDER BY started_at DESC, id DESC LIMIT 1");
    const real = this.db.prepare(
      "SELECT min_volts, COUNT(*) OVER () AS total FROM battery_uses WHERE battery = ? AND MAX(enabled_before + enabled_boot, enabled_history) >= ? ORDER BY started_at DESC, id DESC LIMIT 3",
    );
    return rows
      .map((b): Battery => {
        const last = latest.get(b.name) as { used_for: string | null; resting_volts: number | null } | undefined;
        const uses = real.all(b.name, USED_SECONDS) as { min_volts: number | null; total: number }[];
        return {
          ...b,
          uses: uses[0]?.total ?? 0,
          lastFor: last?.used_for ?? null,
          restingVolts: last?.resting_volts ?? null,
          recentMinVolts: uses.map((u) => u.min_volts).filter((v) => v !== null),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  private openUse(): UseRow | undefined {
    return this.db.prepare("SELECT * FROM battery_uses WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1").get() as UseRow | undefined;
  }

  private setStatus(name: string, status: BatteryStatus): void {
    this.db
      .prepare("INSERT INTO batteries (name, status, since) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET status = excluded.status, since = excluded.since")
      .run(name, status, this.now());
  }

  /** Whatever was in the robot comes out and needs charging; `name` goes in. */
  private putIn(name: string): void {
    this.transaction(() => {
      this.db.prepare("UPDATE battery_uses SET ended_at = ? WHERE ended_at IS NULL").run(this.now());
      this.db.prepare("UPDATE batteries SET status = 'empty', since = ? WHERE status = 'robot' AND name <> ?").run(this.now(), name);
      this.setStatus(name, "robot");
      this.db.prepare("INSERT INTO battery_uses (battery, used_for, started_at) VALUES (?, ?, ?)").run(name, this.match?.label ?? null, this.now());
    });
  }

  /** The battery the robot is reporting right now. */
  private liveBattery(): string | null {
    const r = this.store.snapshot().robot;
    return r && !r.fmsAttached ? r.battery.name : null;
  }

  /** Called with every robot report: notices swaps and records how the battery is doing. */
  onReport(report: RobotReport): void {
    const { name, restingVolts, minVolts, enabledSeconds, energyWattHours } = report.battery;
    if (!name || report.fmsAttached) return;
    let use = this.openUse();
    let changed = false;
    if (use?.battery !== name) {
      this.putIn(name);
      use = this.openUse()!;
      changed = true;
    }
    // The robot counts from when it was turned on, so after a restart add to what we already had.
    const enabled = enabledSeconds ?? use.enabled_boot;
    const energy = energyWattHours ?? use.energy_boot;
    const restarted = enabled < use.enabled_boot - 1;
    const next = {
      resting: use.resting_volts ?? restingVolts,
      min: minVolts === null ? use.min_volts : Math.min(minVolts, use.min_volts ?? Infinity),
      enabledBefore: use.enabled_before + (restarted ? use.enabled_boot : 0),
      energyBefore: use.energy_before + (restarted ? use.energy_boot : 0),
    };
    // Reports come twice a second; saving every small change would wear the disk for nothing.
    const worthSaving =
      restarted ||
      next.resting !== use.resting_volts ||
      Math.abs(enabled - use.enabled_boot) >= 5 ||
      (next.min !== null && (use.min_volts === null || use.min_volts - next.min >= 0.1)) ||
      // The last few seconds, once the robot is disabled.
      (report.enabled === false && enabled !== use.enabled_boot);
    if (worthSaving) {
      this.db
        .prepare("UPDATE battery_uses SET resting_volts = ?, min_volts = ?, enabled_before = ?, enabled_boot = ?, energy_before = ?, energy_boot = ? WHERE id = ?")
        .run(next.resting, next.min, next.enabledBefore, enabled, next.energyBefore, energy, use.id);
      changed = true;
    }
    if (changed) this.changed();
  }

  /**
   * Fills in what happened while the robot wasn't plugged in, from its own history file. Reading the same file
   * again changes nothing. A robot run belongs to the use it happened during; if the battery went in
   * and out without us seeing it, it becomes a use of its own.
   */
  importHistory(csv: string): void {
    const totals = new Map<number, { enabled: number; energy: number; min: number | null; resting: number | null }>();
    let changed = false;
    this.transaction(() => {
      for (const run of readBatteryHistory(csv)) {
        // A robot clock that is wrong puts runs in the future; there is no telling where they belong.
        if (run.enabledSeconds <= 0 || run.at > this.now() + 5 * 60_000) continue;
        const find = this.db.prepare(
          "SELECT id FROM battery_uses WHERE history_key = ? OR (battery = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)) ORDER BY history_key = ? DESC, id DESC LIMIT 1",
        );
        let use = find.get(run.key, run.name, run.at, run.at, run.key) as { id: number } | undefined;
        if (!use) {
          if (!this.db.prepare("SELECT 1 FROM batteries WHERE name = ?").get(run.name)) this.setStatus(run.name, "empty");
          const { lastInsertRowid } = this.db
            .prepare("INSERT INTO battery_uses (battery, used_for, started_at, ended_at, history_key) VALUES (?, ?, ?, ?, ?)")
            .run(run.name, run.match, run.at, run.at, run.key);
          use = { id: Number(lastInsertRowid) };
          changed = true;
        }
        const t = totals.get(use.id) ?? { enabled: 0, energy: 0, min: null, resting: null };
        t.enabled += run.enabledSeconds;
        t.energy += run.energyWattHours;
        if (run.minVolts !== null) t.min = Math.min(run.minVolts, t.min ?? Infinity);
        t.resting ??= run.restingVolts;
        totals.set(use.id, t);
      }
      const update = this.db.prepare(
        `UPDATE battery_uses SET enabled_history = MAX(enabled_history, ?1), energy_history = MAX(energy_history, ?2),
           min_volts = MIN(COALESCE(min_volts, ?3), COALESCE(?3, min_volts)), resting_volts = COALESCE(resting_volts, ?4)
         WHERE id = ?5 AND (enabled_history < ?1 OR energy_history < ?2 OR (?3 IS NOT NULL AND (min_volts IS NULL OR min_volts > ?3)) OR (resting_volts IS NULL AND ?4 IS NOT NULL))`,
      );
      for (const [id, t] of totals) if (update.run(t.enabled, t.energy, t.min, t.resting, id).changes) changed = true;
    });
    if (changed) this.changed();
  }

  addBattery(name: string): void {
    const clean = name.trim();
    if (!clean || clean.length > 30) throw new CrewError("Type a battery name, up to 30 letters");
    if (this.db.prepare("SELECT 1 FROM batteries WHERE name = ? COLLATE NOCASE").get(clean)) throw new CrewError(`${clean} is already on the list`);
    this.setStatus(clean, "empty");
    this.changed();
  }

  moveBattery(name: string, to: BatteryStatus): void {
    if (!this.db.prepare("SELECT 1 FROM batteries WHERE name = ?").get(name)) throw new CrewError("That battery isn't on the list any more");
    const live = this.liveBattery();
    if (live && to === "robot" && live !== name) throw new CrewError(`The robot says ${live} is in it`);
    if (live === name && to !== "robot") throw new CrewError(`The robot says ${name} is still in it`);
    if (to === "robot") {
      if (this.openUse()?.battery !== name) this.putIn(name);
    } else
      this.transaction(() => {
        this.db.prepare("UPDATE battery_uses SET ended_at = ? WHERE ended_at IS NULL AND battery = ?").run(this.now(), name);
        this.setStatus(name, to);
      });
    this.changed();
  }

  // -------------------------------------------------------------- borrowed tools

  private loans(): Loan[] {
    const pick = "SELECT id, team, item, qty, status, borrowed_at AS borrowedAt, returned_at AS returnedAt FROM loans";
    return [
      ...this.db.prepare(`${pick} WHERE status IN ('out', 'needed') ORDER BY status = 'needed' DESC, id`).all(),
      ...this.db.prepare(`${pick} WHERE status = 'returned' ORDER BY returned_at DESC, id DESC LIMIT ${HISTORY_SHOWN}`).all(),
      ...this.db.prepare(`${pick} WHERE status = 'given' ORDER BY borrowed_at DESC, id DESC LIMIT ${HISTORY_SHOWN}`).all(),
    ] as unknown as Loan[];
  }

  private givenCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM loans WHERE status = 'given'").get() as { n: number }).n;
  }

  addLoan(loan: { team: string; item: string; qty: number; given?: boolean }): void {
    this.db.prepare("INSERT INTO loans (team, item, qty, status, borrowed_at) VALUES (?, ?, ?, ?, ?)").run(loan.team, loan.item, loan.qty, loan.given ? "given" : "out", this.now());
    this.changed();
  }

  setLoan(id: number, status: LoanStatus): void {
    const { changes } = this.db
      .prepare("UPDATE loans SET status = ?, returned_at = CASE WHEN ? = 'returned' THEN COALESCE(returned_at, ?) END WHERE id = ?")
      .run(status, status, this.now(), id);
    if (!changes) throw new CrewError("That item isn't on the list any more");
    this.changed();
  }
}
