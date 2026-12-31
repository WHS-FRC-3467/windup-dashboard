import type { DatabaseSync } from "node:sqlite";
import type { Config } from "../server/config.ts";
import type { Crew } from "../server/crew.ts";
import { DashboardLink } from "../server/dashboard.ts";
import { PitTests } from "../server/pitTests.ts";
import type { PitStore } from "../server/store.ts";
import { pitStatus } from "../shared/status.ts";

/** No key, so nothing can reach the real dashboard. */
export const testConfig = (over: Partial<Config> = {}): Config => ({
  team: 3467, port: 3467, streamUrl: "", robotUser: "u", robotPassword: "p", dashboardUrl: "https://dashboard.invalid", dashboardKey: "", ...over,
});

export function testLink(db: DatabaseSync, store: PitStore, crew: Crew, now?: () => number): DashboardLink {
  const tests = new PitTests(db, store);
  return new DashboardLink(db, store, crew, () => pitStatus(store.snapshot(), crew.snapshot(), tests.snapshot(), store.event), () => {}, now);
}
