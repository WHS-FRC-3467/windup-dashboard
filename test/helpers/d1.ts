/**
 * In-memory D1 stand-in backed by Node's built-in `node:sqlite`, with all migrations applied.
 * Supports the subset of the D1 API this project uses: prepare/bind/first/all/run/raw, batch, exec.
 */
import { DatabaseSync } from "node:sqlite";
import { TestKV } from "./kv";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const MIGRATIONS = join(__dirname, "..", "..", "migrations");

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: unknown[] = []) {}
  bind(...params: unknown[]): Stmt {
    return new Stmt(this.db, this.sql, params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p)));
  }
  private stmt() {
    return this.db.prepare(this.sql);
  }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const row = this.stmt().get(...(this.params as any[])) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
    const rows = this.stmt().all(...(this.params as any[])) as T[];
    return { results: rows.map((r) => ({ ...(r as object) }) as T), success: true, meta: {} };
  }
  async raw<T = unknown[]>(): Promise<T[]> {
    const s = this.stmt();
    (s as any).setReturnArrays?.(true);
    return s.all(...(this.params as any[])) as T[];
  }
  async run(): Promise<{ success: true; meta: { changes: number; last_row_id: number } }> {
    const r = this.stmt().run(...(this.params as any[]));
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  /** used by batch: like D1, a statement that returns rows (SELECT, ... RETURNING) gives them in `results`. */
  _exec(): { changes: number; lastInsertRowid: number; results: Record<string, unknown>[] } {
    if (/^\s*(SELECT|WITH)\b|\bRETURNING\b/i.test(this.sql)) {
      const rows = (this.stmt().all(...(this.params as any[])) as Record<string, unknown>[]).map((r) => ({ ...r }));
      return { changes: /^\s*(SELECT|WITH)\b/i.test(this.sql) ? 0 : rows.length, lastInsertRowid: 0, results: rows };
    }
    const r = this.stmt().run(...(this.params as any[]));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid), results: [] };
  }
}

export class TestD1 {
  db: DatabaseSync;
  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("PRAGMA foreign_keys = ON;");
    for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
      this.db.exec(readFileSync(join(MIGRATIONS, f), "utf8"));
    }
  }
  prepare(sql: string): Stmt {
    return new Stmt(this.db, sql);
  }
  async batch<T = Record<string, unknown>>(stmts: Stmt[]): Promise<{ success: true; results: T[]; meta: { changes: number; last_row_id: number } }[]> {
    this.db.exec("BEGIN");
    try {
      const out = stmts.map((s) => s._exec());
      this.db.exec("COMMIT");
      return out.map((r) => ({ success: true as const, results: r.results as T[], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }));
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  async exec(sql: string) {
    this.db.exec(sql);
    return { count: 1, duration: 0 };
  }
}

/** Build a test Env. Secrets get harmless defaults; override as needed. */
export function makeEnv(overrides: Record<string, unknown> = {}): any {
  return {
    DB: new TestD1(),
    OAUTH_KV: new TestKV(),
    ASSETS: { fetch: async () => new Response("asset") },
    PUBLIC_BASE_URL: "https://ww.test",
    GITHUB_REPO: "WHS-FRC-3467/windup-dashboard",
    GITHUB_BRANCH: "main",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_SIGNING_SECRET: "test-signing-secret",
    SLACK_CLIENT_ID: "123.456",
    SLACK_CLIENT_SECRET: "slack-client-secret",
    GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "sa@test.iam.gserviceaccount.com", private_key: "" }),
    GOOGLE_OAUTH_CLIENT_ID: "google-client-id",
    GOOGLE_OAUTH_CLIENT_SECRET: "google-client-secret",
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    GITHUB_TOKEN: "ghp_test",
    ...overrides,
  };
}

/** Insert an event row with sensible defaults. Returns the row id. */
export async function insertEvent(env: any, over: Record<string, unknown> = {}): Promise<string> {
  const now = Date.now();
  const row = {
    id: `ev_${Math.random().toString(36).slice(2, 10)}`,
    calendar_id: "cal@test",
    gcal_event_id: `g_${Math.random().toString(36).slice(2, 10)}`,
    type_id: "meeting",
    title: "Team meeting",
    description: null,
    location: "Shop",
    start_at: now + 2 * 86_400_000,
    end_at: now + 2 * 86_400_000 + 2 * 3_600_000,
    all_day: 0,
    html_link: null,
    status: "scheduled",
    channel_id: null,
    message_ts: null,
    published_at: null,
    fingerprint: null,
    change_note: null,
    slip_folder_id: null,
    created_at: now,
    updated_at: now,
    ...over,
  };
  const cols = Object.keys(row);
  await env.DB.prepare(`INSERT INTO events (${cols.join(",")}) VALUES (${cols.map((_, i) => `?${i + 1}`).join(",")})`)
    .bind(...Object.values(row))
    .run();
  return row.id as string;
}
