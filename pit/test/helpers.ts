import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../server/config.ts";
import type { Crew } from "../server/crew.ts";
import { DashboardLink } from "../server/dashboard.ts";
import type { PitDb } from "../server/db.ts";
import { EventFeed } from "../server/feeds/feed.ts";
import { ModelNotes } from "../server/modelNotes.ts";
import { LogReports } from "../server/logReports.ts";
import { PitTests } from "../server/pitTests.ts";
import type { PitStore } from "../server/store.ts";
import { pitStatus } from "../shared/status.ts";

/** No key, so nothing can reach the real dashboard. */
export const testConfig = (over: Partial<Config> = {}): Config => ({
  team: 3467, port: 3467, streamUrl: "", robotUser: "u", robotPassword: "p", dashboardUrl: "https://dashboard.invalid", dashboardKey: "", nexusKey: "", tbaKey: "", eventKey: "", ...over,
});

export function testLink(db: DatabaseSync, store: PitStore, crew: Crew, now?: () => number): DashboardLink {
  const tests = new PitTests(db, store);
  return new DashboardLink(db, store, crew, () => pitStatus(store.snapshot(), crew.snapshot(), tests.snapshot(), store.event), () => {}, now);
}

/** No keys, so nothing can reach the real services. */
export const testFeed = (store: PitStore): EventFeed => new EventFeed(store, { saveEvent: () => {} } as unknown as PitDb, { save: () => {} });

/** Looks in a folder that isn't there, unless given one. */
export const testLogs = (db: DatabaseSync, store: PitStore, folder = "/nowhere", make?: (file: string) => Promise<string>): LogReports =>
  new LogReports(db, store, folder, () => false, make);

export const testNotes = (db: DatabaseSync, store: PitStore, name: string | null = "2026 Perry"): ModelNotes =>
  new ModelNotes(db, store, () => (name ? { name, parts: 3, triangles: 100, version: 1 } : null));
