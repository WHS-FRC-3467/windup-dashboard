/** Notes pinned to parts of the robot's 3D model. */
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { modelInfoSchema, type ModelInfo, type ModelState, type NewNote, type Note } from "../shared/model.ts";
import { CrewError } from "./crew.ts";
import { viewerFolder } from "./replay.ts";
import type { PitStore } from "./store.ts";

const DONE_SHOWN = 10;

/** `npm run viewer` makes it, next to the log viewer that it comes from. */
export function installedModel(): ModelInfo | null {
  try {
    return modelInfoSchema.parse(JSON.parse(readFileSync(join(viewerFolder(), "model/model.json"), "utf8")));
  } catch {
    return null;
  }
}

interface Row {
  id: number;
  part: string;
  text: string;
  x: number;
  y: number;
  z: number;
  created_at: number;
  done_at: number | null;
}

const toNote = (r: Row): Note => ({ id: r.id, part: r.part, text: r.text, at: [r.x, r.y, r.z], createdAt: r.created_at, doneAt: r.done_at });

export class ModelNotes {
  /** Goes up on every change, so the TV is only sent this when it is new. */
  version = 0;
  private db: DatabaseSync;
  private store: PitStore;
  private find: () => ModelInfo | null;
  private now: () => number;
  private model: ModelInfo | null;

  constructor(db: DatabaseSync, store: PitStore, find: () => ModelInfo | null, now: () => number = Date.now) {
    this.db = db;
    this.store = store;
    this.find = find;
    this.now = now;
    this.model = find();
  }

  look(): void {
    const model = this.find();
    if (JSON.stringify(model) === JSON.stringify(this.model)) return;
    this.model = model;
    this.changed();
  }

  snapshot(): ModelState {
    if (!this.model) return { model: null, notes: [] };
    const get = (sql: string, ...more: number[]) => (this.db.prepare(sql).all(this.model!.name, ...more) as unknown as Row[]).map(toNote);
    return {
      model: this.model,
      notes: [
        ...get("SELECT * FROM part_notes WHERE robot = ? AND done_at IS NULL ORDER BY id"),
        ...get("SELECT * FROM part_notes WHERE robot = ? AND done_at IS NOT NULL ORDER BY done_at DESC, id DESC LIMIT ?", DONE_SHOWN),
      ],
    };
  }

  add(n: NewNote): void {
    if (!this.model) throw new CrewError("There is no 3D model to pin it to");
    this.db
      .prepare("INSERT INTO part_notes (robot, part, text, x, y, z, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(this.model.name, n.part, n.text, ...n.at, this.now());
    this.changed();
  }

  edit(id: number, to: { text?: string; done?: boolean }): void {
    if (!this.db.prepare("SELECT 1 FROM part_notes WHERE id = ?").get(id)) throw new CrewError("That note is gone");
    if (to.text !== undefined) this.db.prepare("UPDATE part_notes SET text = ? WHERE id = ?").run(to.text, id);
    if (to.done !== undefined) this.db.prepare("UPDATE part_notes SET done_at = ? WHERE id = ?").run(to.done ? this.now() : null, id);
    this.changed();
  }

  private changed(): void {
    this.version++;
    this.store.changed();
  }
}
