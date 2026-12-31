import { serve } from "@hono/node-server";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createApp } from "./app.ts";
import { loadConfig, pitHome } from "./config.ts";
import { Crew } from "./crew.ts";
import { DashboardLink, SYNC_EVERY_MS } from "./dashboard.ts";
import { PitDb } from "./db.ts";
import { LogReports } from "./logReports.ts";
import { ModelNotes, installedModel } from "./modelNotes.ts";
import { viewerInstalled } from "./replay.ts";
import { DEMO_LENGTH, DEMO_STARTS, addDemoCrew, addDemoLogs, addDemoPitTests, demoEvent, demoOnline, demoRobot } from "./demo.ts";
import { EventFeed, FEED_URLS } from "./feeds/feed.ts";
import { checkInternet } from "./internet.ts";
import { readNetwork } from "./network.ts";
import { PitTests } from "./pitTests.ts";
import { PitStore } from "./store.ts";
import { pitStatus } from "../shared/status.ts";

const store = new PitStore(loadConfig());

const { values: args } = parseArgs({
  options: { demo: { type: "boolean" }, from: { type: "string", default: "quals" }, speed: { type: "string", default: "20" } },
});
// The demo keeps everything in memory, so it can never touch real records.
const db = new PitDb(args.demo ? ":memory:" : undefined);
if (args.demo) {
  const from = DEMO_STARTS[args.from];
  const speed = Number(args.speed);
  if (from === undefined || !(speed > 0 && speed <= 600)) {
    console.error(`Use --from ${Object.keys(DEMO_STARTS).join("|")} and --speed 1 to 600`);
    process.exit(2);
  }
  const began = Date.now();
  const elapsed = () => Math.min(from + (Date.now() - began) * speed, DEMO_LENGTH);
  // The event's own clock starts at the real time and runs `speed` times as fast.
  const startedAt = began - from;
  store.eventSource = "demo";
  store.eventClock = () => startedAt + elapsed();
  store.logs = { phase: "done", detail: "Latest: DEMO Qual 4", left: 0, percent: null, latest: "DEMO Qual 4" };
  const tick = () => {
    store.setReport(demoRobot());
    store.setEvent(demoEvent(elapsed(), startedAt, String(store.config.team)));
  };
  tick();
  setInterval(tick, 1000);
  console.log(`Demo event at ${speed} times normal speed, from ${args.from}`);
} else {
  // Shown until Nexus or The Blue Alliance answers, marked with its age.
  const saved = db.loadEvent();
  if (saved) store.setEvent(saved);
}

const crew = new Crew(db.db, store);
const pitTests = new PitTests(db.db, store);
if (args.demo) {
  addDemoCrew(db.db, crew);
  addDemoPitTests(pitTests);
}
const link = new DashboardLink(db.db, store, crew, () => pitStatus(store.snapshot(), crew.snapshot(), pitTests.snapshot(), store.event));
if (args.demo) link.show(demoOnline(Date.now()));

const logs = new LogReports(db.db, store, join(pitHome(), "robot-logs"), viewerInstalled);
if (args.demo) addDemoLogs(logs);
const notes = new ModelNotes(db.db, store, installedModel);

/** scripts/fake-feeds.ts stands in for both services, so this can be tried without keys. */
const fake = process.env.WINDUP_FAKE_FEEDS;
const feed = new EventFeed(store, db, { urls: fake ? { nexus: `${fake}/nexus`, tba: `${fake}/tba` } : FEED_URLS });

/** Runs `job` forever, waiting between runs. One failure is logged and never stops the next run. */
async function every(ms: number, job: () => Promise<void>): Promise<never> {
  for (;;) {
    await job().catch((e) => console.error(e));
    await new Promise((r) => setTimeout(r, ms));
  }
}

const server = serve({ fetch: createApp(store, crew, pitTests, link, feed, logs, notes).fetch, hostname: "127.0.0.1", port: store.config.port }, (info) =>
  console.log(`Windup Pit is at http://localhost:${info.port}`),
);
server.on("error", (e: NodeJS.ErrnoException) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${store.config.port} is in use. Is Windup Pit already running?` : e);
  process.exit(1);
});

void every(10_000, async () => {
  store.internet = await checkInternet(store.internet);
  store.changed();
});
void every(10_000, async () => {
  store.network = await readNetwork(store.snapshot().robotHost);
  store.changed();
});
if (!args.demo)
  void every(5000, async () => {
    while (await logs.work());
  });
// `npm run viewer` can put in a new model while this runs.
void every(10_000, async () => notes.look());
if (!args.demo) void every(1000, () => feed.poll());
if (!args.demo) void every(SYNC_EVERY_MS, () => link.sync());

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
