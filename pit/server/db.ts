/** Pit data kept on this computer, in one SQLite file. Phase 2 adds the checklist and batteries here. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { eventSchema, type EventData } from "../shared/event.ts";
import { pitHome } from "./config.ts";

/** Each entry moves the file forward one version. Add to the end; never edit one that has shipped. */
const MIGRATIONS = [`CREATE TABLE event_copy (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, saved_at INTEGER NOT NULL)`];

/** Yesterday's data helps on the second morning of an event. Last week's would be wrong. */
export const KEEP_EVENT_MS = 24 * 3600_000;

export class PitDb {
  private db: DatabaseSync;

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
