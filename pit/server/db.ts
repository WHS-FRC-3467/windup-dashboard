/** Pit data kept on this computer, in one SQLite file. crew.ts reads and writes the checklist, battery and loan tables. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventSchema, type EventData } from "../shared/event.ts";
import { pitHome } from "./config.ts";

/** Each entry moves the file forward one version. Add to the end; never edit one that has shipped. */
const MIGRATIONS = [
  `CREATE TABLE event_copy (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, saved_at INTEGER NOT NULL)`,
  `CREATE TABLE settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE checklist_runs (id INTEGER PRIMARY KEY, match_key TEXT NOT NULL, label TEXT NOT NULL, started_at INTEGER NOT NULL);
   CREATE INDEX checklist_runs_match ON checklist_runs (match_key);
   CREATE TABLE checklist_ticks (
     run_id INTEGER NOT NULL REFERENCES checklist_runs (id), item TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, item));
   CREATE TABLE batteries (name TEXT PRIMARY KEY, status TEXT NOT NULL, since INTEGER NOT NULL);
   CREATE TABLE battery_uses (
     id INTEGER PRIMARY KEY, battery TEXT NOT NULL REFERENCES batteries (name), used_for TEXT,
     started_at INTEGER NOT NULL, ended_at INTEGER, resting_volts REAL, min_volts REAL,
     enabled_before REAL NOT NULL DEFAULT 0, enabled_boot REAL NOT NULL DEFAULT 0,
     energy_before REAL NOT NULL DEFAULT 0, energy_boot REAL NOT NULL DEFAULT 0);
   CREATE INDEX battery_uses_battery ON battery_uses (battery);
   CREATE TABLE loans (
     id INTEGER PRIMARY KEY, team TEXT NOT NULL, item TEXT NOT NULL, qty INTEGER NOT NULL,
     status TEXT NOT NULL, borrowed_at INTEGER NOT NULL, returned_at INTEGER)`,
  // What the robot's own battery history file says about a use, kept apart from what we saw live.
  `ALTER TABLE battery_uses ADD COLUMN enabled_history REAL NOT NULL DEFAULT 0;
   ALTER TABLE battery_uses ADD COLUMN energy_history REAL NOT NULL DEFAULT 0;
   ALTER TABLE battery_uses ADD COLUMN history_key TEXT;
   CREATE UNIQUE INDEX battery_uses_history ON battery_uses (history_key)`,
  `CREATE TABLE pit_tests (
     id INTEGER PRIMARY KEY, run INTEGER NOT NULL UNIQUE, at INTEGER NOT NULL, report TEXT NOT NULL, problems TEXT NOT NULL,
     healthy INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE log_reports (path TEXT PRIMARY KEY, bytes INTEGER NOT NULL, changed INTEGER NOT NULL, version INTEGER NOT NULL, report TEXT, problem TEXT)`,
  `CREATE TABLE part_notes (
     id INTEGER PRIMARY KEY, robot TEXT NOT NULL, part TEXT NOT NULL, text TEXT NOT NULL,
     x REAL NOT NULL, y REAL NOT NULL, z REAL NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER)`,
];

/** Yesterday's data helps on the second morning of an event. Last week's would be wrong. */
export const KEEP_EVENT_MS = 24 * 3600_000;

export class PitDb {
  readonly db: DatabaseSync;

  constructor(path?: string) {
    if (!path) mkdirSync(pitHome(), { recursive: true });
    this.db = new DatabaseSync(path ?? join(pitHome(), "pit.db"));
    // WAL with FULL: a saved change survives someone pulling the plug.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    const { user_version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    for (let v = user_version; v < MIGRATIONS.length; v++)
      this.db.exec(`BEGIN; ${MIGRATIONS[v]}; PRAGMA user_version = ${v + 1}; COMMIT;`);
  }

  saveEvent(event: EventData, now = Date.now()): void {
    this.db
      .prepare("INSERT INTO event_copy (id, data, saved_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, saved_at = excluded.saved_at")
      .run(JSON.stringify(event), now);
  }

  /** The last event data, unless it is too old or from a version of the program that saved it differently. */
  loadEvent(now = Date.now()): EventData | null {
    const row = this.db.prepare("SELECT data FROM event_copy WHERE id = 1").get() as { data: string } | undefined;
    if (!row) return null;
    const parsed = eventSchema.safeParse(JSON.parse(row.data));
    return parsed.success && now - parsed.data.asOf < KEEP_EVENT_MS ? parsed.data : null;
  }

  close(): void {
    this.db.close();
  }
}
