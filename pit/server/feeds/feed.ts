/**
 * Asks Nexus and The Blue Alliance for the event, and keeps the store up to date. Meant for a cellular
 * connection: answers are compressed, The Blue Alliance only resends what changed, and everything slows
 * down when no event is near.
 */
import type { z } from "zod";
import type { FeedsState, FeedState } from "../../shared/state.ts";
import { saveConfig, type Config } from "../config.ts";
import { CrewError } from "../crew.ts";
import type { PitDb } from "../db.ts";
import type { PitStore } from "../store.ts";
import { buildEvent } from "./build.ts";
import { nexusAlliancesSchema, nexusMapSchema, nexusPitsSchema, nexusStatusSchema, readMap, type NexusStatus } from "./nexus.ts";
import {
  currentEvent, streamLink, tbaAlliancesSchema, tbaEventSchema, tbaMatchesSchema, tbaRankingsSchema, tbaTeamEventsSchema,
  type TbaEvent, type TbaEventInfo, type TbaMatch, type TbaRankings,
} from "./tba.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const TIMEOUT_MS = 10 * SEC;
/** Without Nexus for this long, its queue is too old to trust, and The Blue Alliance's schedule is used instead. */
const NEXUS_GONE_MS = 5 * MIN;

export const FEED_URLS = { nexus: "https://frc.nexus/api/v1", tba: "https://www.thebluealliance.com/api/v3" };
type Service = keyof typeof FEED_URLS;
const NAMES: Record<Service, string> = { nexus: "Nexus", tba: "The Blue Alliance" };

type Answer = { kind: "ok"; body: unknown } | { kind: "same" } | { kind: "missing" };

interface Status extends Omit<FeedState, "hasKey"> {
  /** Don't ask again before this. */
  waitUntil: number;
  failures: number;
}
const fresh = (): Status => ({ okAt: null, problem: null, note: null, waitUntil: 0, failures: 0 });

/** Everything known about the chosen event. Replaced as a whole when the event changes. */
const blank = () => ({
  info: null as TbaEventInfo | null,
  nexus: null as NexusStatus | null,
  nexusAt: 0,
  nexusAlliances: [] as string[][],
  pits: {} as Record<string, string>,
  map: null as ReturnType<typeof readMap> | null,
  tbaAt: 0,
  matches: null as TbaMatch[] | null,
  rankings: null as TbaRankings,
  alliances: [] as string[][],
});

interface Job {
  service: Service;
  path: () => string | null;
  every: () => number;
  take: (body: unknown) => void;
  missing?: () => void;
}

/** "2027-03-05" on this computer's clock, which is set to the event's time zone. */
export const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export class EventFeed {
  private store: PitStore;
  private db: PitDb;
  private save: (c: Config) => void;
  private now: () => number;
  private urls: Record<Service, string>;
  private status: Record<Service, Status> = { nexus: fresh(), tba: fresh() };
  private events: TbaEvent[] = [];
  private key = "";
  private data = blank();
  /** When each thing was last answered. The wait is worked out fresh each time, because the pace changes during an event. */
  private asked = new Map<string, number>();
  private retryAt = new Map<string, number>();
  private etags = new Map<string, string>();
  private busy = new Set<string>();
  private savedAt = 0;

  constructor(store: PitStore, db: PitDb, { save = saveConfig, now = Date.now as () => number, urls = FEED_URLS } = {}) {
    this.store = store;
    this.db = db;
    this.save = save;
    this.now = now;
    this.urls = urls;
    this.publish();
  }

  private keyFor = (s: Service) => (s === "nexus" ? this.store.config.nexusKey : this.store.config.tbaKey);

  // ------------------------------------------------------------------ settings

  /** Saves the parts that were sent, after checking new keys with their service. */
  async configure(change: { nexusKey?: string; tbaKey?: string; eventKey?: string }): Promise<string | null> {
    if (this.store.eventSource === "demo") throw new CrewError("The demo doesn't use real data");
    const next = { ...this.store.config };
    let warning: string | null = null;
    for (const [service, field, path] of [["nexus", "nexusKey", "/events"], ["tba", "tbaKey", "/status"]] as const) {
      const given = change[field]?.trim();
      if (given === undefined) continue;
      if (given && !/^[\w.~+/=-]{8,200}$/.test(given)) throw new CrewError(`That doesn't look like a key for ${NAMES[service]}`);
      if (given)
        try {
          await this.request(service, path, given);
        } catch (e) {
          if ((e as FeedError).badKey) throw new CrewError(`${NAMES[service]} didn't accept that key. Copy it again`);
          // Saved anyway: the pit may be offline, and it is checked again as soon as it isn't.
          warning = `Saved, but not checked: ${(e as Error).message}`;
        }
      next[field] = given;
      this.status[service] = fresh();
    }
    if (change.eventKey !== undefined) {
      const key = change.eventKey.trim().toLowerCase();
      if (key && !/^[a-z0-9]{4,20}$/.test(key)) throw new CrewError("Use an event code like 2027njfla");
      next.eventKey = key;
    }
    this.save(next);
    this.store.config = next;
    this.asked.clear();
    this.retryAt.clear();
    this.etags.clear();
    if (!next.tbaKey) this.events = [];
    this.choose();
    this.publish();
    return warning;
  }

  // ------------------------------------------------------------------ asking

  private jobs(): [string, Job][] {
    const near = this.near();
    const pace = (ms: number) => () => (near ? ms : Math.max(ms, 10 * MIN));
    const picking = this.picking();
    const at = (rest = "") => () => (this.key ? `/event/${this.key}${rest}` : null);
    const d = this.data;
    return [
      ["events", { service: "tba", path: () => `/team/frc${this.store.config.team}/events/${new Date(this.now()).getFullYear()}/simple`, every: () => 6 * HOUR, take: (b) => { this.events = tbaTeamEventsSchema.parse(b); this.choose(); } }],
      ["info", { service: "tba", path: at(), every: pace(30 * MIN), take: (b) => { d.info = tbaEventSchema.parse(b); } }],
      ["matches", { service: "tba", path: at("/matches/simple"), every: pace(30 * SEC), take: (b) => { d.matches = tbaMatchesSchema.parse(b); }, missing: () => { d.matches = []; } }],
      ["rankings", { service: "tba", path: at("/rankings"), every: pace(MIN), take: (b) => { d.rankings = tbaRankingsSchema.parse(b); } }],
      ["alliances", { service: "tba", path: at("/alliances"), every: pace(picking ? MIN : 10 * MIN), take: (b) => { d.alliances = tbaAlliancesSchema.parse(b); } }],
      ["nexus", { service: "nexus", path: at(), every: pace(d.nexus ? 15 * SEC : MIN), take: (b) => { d.nexus = nexusStatusSchema.parse(b); d.nexusAt = this.now(); this.status.nexus.note = null; }, missing: () => { d.nexus = null; this.status.nexus.note = "Nexus doesn't have this event yet"; } }],
      ["pits", { service: "nexus", path: at("/pits"), every: pace(10 * MIN), take: (b) => { d.pits = nexusPitsSchema.parse(b); } }],
      ["map", { service: "nexus", path: at("/map"), every: pace(30 * MIN), take: (b) => { d.map = readMap(nexusMapSchema.parse(b)); } }],
      ["nexusAlliances", { service: "nexus", path: at("/alliances"), every: pace(picking ? 30 * SEC : 10 * MIN), take: (b) => { d.nexusAlliances = nexusAlliancesSchema.parse(b); } }],
    ];
  }

  /** Runs whatever is due. Called every second or so. */
  async poll(): Promise<void> {
    if (this.store.eventSource === "demo") return;
    this.choose();
    const now = this.now();
    const ready = this.jobs().filter(([name, j]) => {
      const st = this.status[j.service];
      return this.keyFor(j.service) && !this.busy.has(name) && now >= st.waitUntil && now >= (this.retryAt.get(name) ?? (this.asked.has(name) ? this.asked.get(name)! + j.every() : 0)) && j.path();
    });
    // One request at a time while a service is failing, so a dead connection isn't hit by all of them.
    const tried = new Set<Service>();
    await Promise.all(ready.filter(([, j]) => !this.status[j.service].failures || (!tried.has(j.service) && tried.add(j.service))).map(([name, j]) => this.run(name, j)));
    if (ready.length) this.publish();
  }

  private async run(name: string, job: Job): Promise<void> {
    const st = this.status[job.service];
    const forEvent = this.key;
    const path = job.path()!;
    this.busy.add(name);
    try {
      const answer = await this.request(job.service, path, this.keyFor(job.service), this.etags.get(path));
      // The key or event was changed while this was on its way.
      if (this.status[job.service] !== st || (name !== "events" && this.key !== forEvent)) return;
      if (answer.kind === "ok") job.take(answer.body);
      else if (answer.kind === "missing") job.missing?.();
      if (name === "matches" && answer.kind !== "missing") this.data.tbaAt = this.now();
      this.asked.set(name, this.now());
      this.retryAt.delete(name);
      Object.assign(st, { okAt: this.now(), problem: null, failures: 0, waitUntil: 0 });
    } catch (e) {
      if (this.status[job.service] !== st) return;
      st.failures++;
      // Ask for all of it next time, in case what we kept is what didn't make sense.
      this.etags.delete(path);
      if (e instanceof FeedError) {
        st.problem = e.message;
        st.waitUntil = this.now() + (e.waitMs ?? Math.min(2 * MIN, 5 * SEC * 2 ** Math.min(st.failures, 5)));
      } else {
        // An answer in a shape we don't know. Only this one thing is wrong, so the rest goes on.
        console.error(`${NAMES[job.service]} ${path}:`, e);
        st.problem = `${NAMES[job.service]} sent something unexpected`;
        this.retryAt.set(name, this.now() + MIN);
      }
    } finally {
      this.busy.delete(name);
    }
  }

  private async request(service: Service, path: string, key: string, etag?: string): Promise<Answer> {
    let res: Response;
    try {
      res = await fetch(`${this.urls[service]}${path}`, {
        headers: { [service === "nexus" ? "Nexus-Api-Key" : "X-TBA-Auth-Key"]: key, accept: "application/json", "user-agent": `WindupPit (FRC ${this.store.config.team})`, ...(etag ? { "if-none-match": etag } : {}) },
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.status === 304) return { kind: "same" };
      if (res.ok) {
        const body: unknown = await res.json();
        const tag = res.headers.get("etag");
        if (tag) this.etags.set(path, tag);
        return { kind: "ok", body };
      }
    } catch {
      throw new FeedError(`Can't reach ${NAMES[service]}`);
    }
    if (res.status === 404) return { kind: "missing" };
    if (res.status === 401 || res.status === 403) throw new FeedError(`${NAMES[service]} doesn't accept the key`, { badKey: true, waitMs: 10 * MIN });
    if (res.status === 429) throw new FeedError(`${NAMES[service]} asked us to slow down`, { waitMs: Math.min(10 * MIN, Math.max(MIN, Number(res.headers.get("retry-after")) * SEC || 0)) });
    throw new FeedError(`${NAMES[service]} has a problem (${res.status})`);
  }

  // ------------------------------------------------------------------ putting it together

  private choose(): void {
    const key = this.store.config.eventKey || (currentEvent(this.events, localDay(this.now()))?.key ?? "");
    // Until our list of events arrives, keep what is already showing.
    if (key === this.key || (!key && !this.events.length && this.store.config.tbaKey)) return;
    this.key = key;
    this.data = blank();
    for (const times of [this.asked, this.retryAt]) for (const name of [...times.keys()]) if (name !== "events") times.delete(name);
    if (this.store.event && this.store.event.key !== key) this.store.setEvent(null);
  }

  private about(): TbaEvent | null {
    return this.data.info ?? this.events.find((e) => e.key === this.key) ?? null;
  }

  /** From the day before the event to the day after. An event we know no dates for counts as near. */
  private near(): boolean {
    const e = this.about();
    if (!e) return true;
    const day = 24 * HOUR;
    return localDay(this.now() + day) >= e.start_date && localDay(this.now() - day) <= e.end_date;
  }

  /** Around alliance selection and in the playoffs, alliances matter. */
  private picking(): boolean {
    const quals = this.store.event?.matches.filter((m) => m.level === "qual") ?? [];
    return quals.length > 0 && quals.filter((m) => m.status !== "done").length <= 2;
  }

  private publish(): void {
    const now = this.now();
    const d = this.data;
    const nexusOk = d.nexus !== null && d.nexus.matches.length > 0;
    const nexus = nexusOk && !(now - d.nexusAt > NEXUS_GONE_MS && d.tbaAt > d.nexusAt) ? d.nexus : null;
    if (this.key && (d.nexus || d.matches)) {
      const event = buildEvent({
        key: this.key,
        name: this.about()?.name ?? this.key,
        now,
        asOf: nexus ? d.nexusAt : d.matches?.length ? d.tbaAt : Math.max(d.nexusAt, d.tbaAt),
        nexus: nexus ?? (nexusOk ? null : d.nexus),
        nexusAlliances: d.nexusAlliances,
        pits: { ...d.map?.pits, ...d.pits },
        map: d.map?.map ?? null,
        tba: d.matches ? { matches: d.matches, rankings: d.rankings, alliances: d.alliances, playoffType: d.info?.playoff_type ?? null } : null,
      });
      this.store.eventSource = "live";
      if (JSON.stringify(event) !== JSON.stringify(this.store.event)) this.store.setEvent(event);
      // Once a minute is enough for a copy that is only used after a restart.
      if (now - this.savedAt >= MIN) {
        this.savedAt = now;
        this.db.saveEvent(event, now);
      }
    }
    this.store.foundStream = (d.info && streamLink(d.info.webcasts, localDay(now))) ?? "";
    const state = (s: Service): FeedState => ({ hasKey: this.keyFor(s) !== "", okAt: this.status[s].okAt, problem: this.status[s].problem, note: this.status[s].note });
    const feeds: FeedsState = {
      nexus: state("nexus"),
      tba: state("tba"),
      event: this.key ? { key: this.key, name: this.about()?.name ?? null, start: this.about()?.start_date ?? null } : null,
      auto: this.store.config.eventKey === "",
      choices: this.events.map((e) => ({ key: e.key, name: e.name })),
    };
    this.store.feeds = feeds;
    this.store.changed();
  }
}

class FeedError extends Error {
  badKey: boolean;
  waitMs: number | undefined;
  constructor(message: string, { badKey = false, waitMs }: { badKey?: boolean; waitMs?: number } = {}) {
    super(message);
    this.badKey = badKey;
    this.waitMs = waitMs;
  }
}
