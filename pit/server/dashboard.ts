/**
 * The link to Windup Dashboard. This computer always asks; nothing on the internet can reach it. Everything in
 * the pit works without it, using the last copy of the shifts and names.
 */
import type { DatabaseSync } from "node:sqlite";
import { syncResponseSchema, type PitStatus, type SyncResponse } from "../shared/online.ts";
import type { OnlineState } from "../shared/state.ts";
import { saveConfig, type Config } from "./config.ts";
import { CrewError, type Crew } from "./crew.ts";
import type { PitStore } from "./store.ts";

export const SYNC_EVERY_MS = 30_000;
const TIMEOUT_MS = 10_000;
/** Node's codes for "never got connected". */
const NOT_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);
const EMPTY: SyncResponse = { checklist: null, shifts: [], people: [], callsOn: false };

/** What to tell people when the dashboard can't be reached or says no. */
class LinkError extends Error {
  /** The request may have got through, but the answer didn't come back. */
  unsure: boolean;
  constructor(message: string, unsure = false) {
    super(message);
    this.unsure = unsure;
  }
}

export class DashboardLink {
  /** Goes up on every change, so the TV is only sent this when it is new. */
  version = 0;
  private db: DatabaseSync;
  private store: PitStore;
  private crew: Crew;
  private status: () => PitStatus;
  private save: (c: Config) => void;
  private now: () => number;
  private copy: SyncResponse;
  private syncedAt: number | null = null;
  private problem: string | null = null;

  constructor(db: DatabaseSync, store: PitStore, crew: Crew, status: () => PitStatus, save = saveConfig, now: () => number = Date.now) {
    this.db = db;
    this.store = store;
    this.crew = crew;
    this.status = status;
    this.save = save;
    this.now = now;
    const row = db.prepare("SELECT value FROM settings WHERE name = 'online'").get() as { value: string } | undefined;
    const saved = row ? (JSON.parse(row.value) as { at: number; copy: unknown }) : null;
    const copy = syncResponseSchema.safeParse(saved?.copy);
    this.copy = copy.success ? copy.data : EMPTY;
    if (copy.success) this.syncedAt = saved!.at;
  }

  private get key(): string {
    return this.store.config.dashboardKey;
  }

  snapshot(): OnlineState {
    const connected = this.key !== "" || this.store.eventSource === "demo";
    const { shifts, people, callsOn, checklist } = connected ? this.copy : EMPTY;
    return { connected, syncedAt: this.syncedAt, problem: this.problem, shifts, people, callsOn, checklistOnline: checklist !== null };
  }

  /** Sends the pit's summary and takes the latest shifts, names and checklist. Never throws. */
  async sync(): Promise<void> {
    const key = this.key;
    if (!key) return;
    try {
      const answer = await this.ask(key, "sync", { status: this.status() });
      // Someone may have changed the key while this was on its way.
      if (key === this.key) this.take(answer);
    } catch (e) {
      if (key === this.key) this.fail(e instanceof LinkError ? e.message : `Something went wrong: ${(e as Error).message}`);
    }
  }

  /** Saves a key after checking that the dashboard accepts it. An empty key disconnects. */
  async setKey(key: string): Promise<void> {
    if (this.store.eventSource === "demo") throw new CrewError("The demo doesn't connect to anything");
    const clean = key.trim();
    let answer: SyncResponse | null = null;
    if (clean) {
      if (!/^wpit_[\w-]{20,100}$/.test(clean)) throw new CrewError("That isn't a dashboard key. It starts with wpit_");
      answer = await this.ask(clean, "sync", { status: this.status() }).catch((e) => {
        throw new CrewError(e instanceof LinkError ? e.message : "The dashboard's answer didn't make sense");
      });
    }
    const config = { ...this.store.config, dashboardKey: clean };
    this.save(config);
    this.store.config = config;
    if (answer) this.take(answer);
    else {
      this.db.exec("DELETE FROM settings WHERE name = 'online'");
      this.copy = EMPTY;
      this.syncedAt = null;
      this.problem = null;
      this.changed();
    }
  }

  /** Asks the dashboard to post in Slack. Never tried twice: a second message would ping them again. */
  async call(userId: string): Promise<void> {
    const who = this.copy.people.find((p) => p.id === userId);
    if (!who) throw new CrewError("That person isn't on the pit roster any more");
    if (this.store.eventSource === "demo") throw new CrewError("This is a demo, so nothing was sent");
    if (!this.key || !this.copy.callsOn) throw new CrewError("Calls are off. An admin can turn them on in Windup Dashboard");
    try {
      await this.request(this.key, "call", { userId });
    } catch (e) {
      if (!(e instanceof LinkError)) throw e;
      throw new CrewError(e.unsure ? `No answer, so ${who.name} may not have been called. Check Slack` : `Not sent. ${e.message}`);
    }
  }

  /** Made-up data for the demo. */
  show(copy: SyncResponse): void {
    this.copy = copy;
    this.syncedAt = this.now();
    this.changed();
  }

  private async ask(key: string, path: string, body: unknown): Promise<SyncResponse> {
    return syncResponseSchema.parse(await this.request(key, path, body));
  }

  private async request(key: string, path: "sync" | "call" | string, body: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.store.config.dashboardUrl.replace(/\/+$/, "")}/api/pit/device/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        // The key must only ever go to the dashboard itself.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if ((e as Error).name === "TimeoutError") throw new LinkError("The dashboard is taking too long to answer", true);
      // Without a connection nothing was sent. A connection that broke partway may have got through.
      const code = ((e as Error).cause as { code?: string } | undefined)?.code ?? "";
      throw new LinkError("Can't reach the dashboard. Check the internet", !NOT_SENT.has(code));
    }
    const answer = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
    if (res.ok && answer) return answer;
    if (res.status === 404 && answer?.error !== "unknown_person") throw new LinkError("Windup Pit is switched off in Windup Dashboard");
    if (res.status >= 500 && answer?.error !== "slack_failed") throw new LinkError("The dashboard had a problem", true);
    throw new LinkError(answer?.message ?? `The dashboard said no (${res.status})`);
  }

  private take(answer: SyncResponse): void {
    const same = JSON.stringify(answer) === JSON.stringify(this.copy);
    this.copy = answer;
    this.syncedAt = this.now();
    this.db
      .prepare("INSERT INTO settings (name, value) VALUES ('online', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({ at: this.syncedAt, copy: answer }));
    if (answer.checklist !== null && answer.checklist !== this.crew.snapshot().checklist) this.crew.setChecklist(answer.checklist);
    if (!same || this.problem !== null || this.version === 0) {
      this.problem = null;
      this.changed();
    }
  }

  private fail(problem: string): void {
    if (problem === this.problem) return;
    this.problem = problem;
    this.changed();
  }

  private changed(): void {
    this.version++;
    this.store.changed();
  }
}
