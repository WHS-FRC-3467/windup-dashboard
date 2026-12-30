import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { checkInternet } from "./internet.ts";
import { readNetwork } from "./network.ts";
import { PitStore } from "./store.ts";

const store = new PitStore(loadConfig());

/** Runs `job` forever, waiting between runs. One failure is logged and never stops the next run. */
async function every(ms: number, job: () => Promise<void>): Promise<never> {
  for (;;) {
    await job().catch((e) => console.error(e));
    await new Promise((r) => setTimeout(r, ms));
  }
}

const server = serve({ fetch: createApp(store).fetch, hostname: "127.0.0.1", port: store.config.port }, (info) =>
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

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
