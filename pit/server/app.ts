import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { newNoteSchema } from "../shared/model.ts";
import { logReportSchema, robotReportSchema } from "../shared/state.ts";
import { embedUrl } from "../shared/stream.ts";
import { pitHome, saveConfig, type Config } from "./config.ts";
import type { Crew } from "./crew.ts";
import { change, crewApi } from "./crewApi.ts";
import type { DashboardLink } from "./dashboard.ts";
import type { EventFeed } from "./feeds/feed.ts";
import type { LogReports } from "./logReports.ts";
import type { ModelNotes } from "./modelNotes.ts";
import type { PitTests } from "./pitTests.ts";
import { replayRoutes } from "./replay.ts";
import type { PitStore } from "./store.ts";

const dist = relative(process.cwd(), fileURLToPath(new URL("../web/dist", import.meta.url))) || ".";
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function createApp(store: PitStore, crew: Crew, pitTests: PitTests, link: DashboardLink, feed: EventFeed, logs: LogReports, notes: ModelNotes, save: (c: Config) => void = saveConfig) {
  const app = new Hono();

  // The server only listens on this computer. Checking the host as well stops a web page open in
  // the same browser from reaching it under another name, and requiring JSON stops plain form posts.
  app.use(async (c, next) => {
    if (!LOCAL.has(new URL(c.req.url).hostname)) return c.text("Open this on the pit computer as localhost", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && !c.req.header("content-type")?.startsWith("application/json"))
      return c.json({ error: "Send JSON" }, 415);
    await next();
  });

  app.get("/api/state", (c) => c.json(store.snapshot()));

  app.get("/api/event", (c) => c.json(store.event));

  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      let sentVersion = -1;
      let sentCrew = -1;
      let sentTest = -1;
      let sentOnline = -1;
      let sentLogs = -1;
      let sentNotes = -1;
      let wake = () => {};
      const off = store.onChange(() => wake());
      stream.onAbort(() => {
        off();
        wake();
      });
      while (!stream.aborted) {
        // Sent on every change and at least once a second, so expired robot data clears on its own.
        const next = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (sentVersion !== store.eventVersion) {
          sentVersion = store.eventVersion;
          await stream.writeSSE({ event: "event", data: JSON.stringify(store.event) });
        }
        if (sentCrew !== crew.version) {
          sentCrew = crew.version;
          await stream.writeSSE({ event: "crew", data: JSON.stringify(crew.snapshot()) });
        }
        if (sentTest !== pitTests.version) {
          sentTest = pitTests.version;
          await stream.writeSSE({ event: "pitTest", data: JSON.stringify(pitTests.snapshot()) });
        }
        if (sentOnline !== link.version) {
          sentOnline = link.version;
          await stream.writeSSE({ event: "online", data: JSON.stringify(link.snapshot()) });
        }
        if (sentLogs !== logs.version) {
          sentLogs = logs.version;
          await stream.writeSSE({ event: "logs", data: JSON.stringify(logs.snapshot()) });
        }
        if (sentNotes !== notes.version) {
          sentNotes = notes.version;
          await stream.writeSSE({ event: "model", data: JSON.stringify(notes.snapshot()) });
        }
        await stream.writeSSE({ event: "state", data: JSON.stringify(store.snapshot()) });
        await next;
      }
    }),
  );

  app.post("/api/robot", async (c) => {
    // The demo has its own made-up robot.
    if (store.eventSource === "demo") return c.json({ ok: true });
    const parsed = robotReportSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
    store.setReport(parsed.data);
    crew.onReport(parsed.data);
    pitTests.onReport(parsed.data);
    return c.json({ ok: true });
  });

  // For the robot link only: how to reach the robot, and where to put its logs.
  app.get("/api/robot/settings", (c) =>
    c.json({
      host: store.snapshot().robotHost,
      user: store.config.robotUser,
      password: store.config.robotPassword,
      logFolder: join(pitHome(), "robot-logs"),
    }),
  );

  app.post("/api/robot/logs", async (c) => {
    const parsed = logReportSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: z.prettifyError(parsed.error) }, 400);
    if (store.eventSource !== "demo") store.logs = parsed.data;
    store.changed();
    return c.json({ ok: true });
  });

  app.post("/api/robot/battery-history", async (c) => {
    const parsed = z.object({ csv: z.string().max(5_000_000) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send the history file" }, 400);
    if (store.eventSource !== "demo") crew.importHistory(parsed.data.csv);
    return c.json({ ok: true });
  });

  app.get("/api/pit-test", (c) => c.json(pitTests.snapshot()));

  app.put("/api/pit-test/healthy", async (c) => {
    const parsed = z.object({ id: z.number().int(), healthy: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send the run and whether it was healthy" }, 400);
    if (!pitTests.setHealthy(parsed.data.id, parsed.data.healthy)) return c.json({ error: "Only a complete run with no failures can be saved as healthy" }, 409);
    return c.json({ ok: true });
  });

  app.post("/api/pit-test/forget", (c) => {
    pitTests.forgetHealthy();
    return c.json({ ok: true });
  });

  app.put("/api/stream", async (c) => {
    const parsed = z.object({ url: z.string().max(500) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "Send a link" }, 400);
    const url = parsed.data.url.trim();
    if (url && !embedUrl(url)) return c.json({ error: "Use a YouTube video or Twitch channel link" }, 400);
    const config = { ...store.config, streamUrl: url };
    save(config);
    store.config = config;
    store.changed();
    return c.json({ ok: true });
  });

  app.put("/api/feeds", async (c) => {
    let warning: string | null = null;
    const key = z.string().max(200).optional();
    const res = await change(c, z.object({ nexusKey: key, tbaKey: key, eventKey: key }), async (b) => {
      warning = await feed.configure(b);
    });
    return res.ok ? c.json({ ok: true, warning }) : res;
  });

  app.get("/api/online", (c) => c.json(link.snapshot()));
  app.put("/api/online/key", (c) => change(c, z.object({ key: z.string().max(200) }), (b) => link.setKey(b.key)));
  app.post("/api/online/call", (c) => change(c, z.object({ userId: z.string().min(1).max(30) }), (b) => link.call(b.userId)));

  app.get("/api/logs", (c) => c.json(logs.snapshot()));
  app.get("/api/model", (c) => c.json(notes.snapshot()));
  app.post("/api/model/notes", (c) => change(c, newNoteSchema, (b) => notes.add(b)));
  app.put("/api/model/notes", (c) =>
    change(c, z.object({ id: z.number().int(), text: newNoteSchema.shape.text.optional(), done: z.boolean().optional() }), (b) => notes.edit(b.id, b)),
  );
  app.route("/replay", replayRoutes(logs, () => store.config.team));

  app.route("/api/crew", crewApi(crew, () => link.snapshot().checklistOnline));

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
  app.use("*", serveStatic({ root: dist }));
  app.get("*", (c) => c.text("The TV screens aren't built yet. Run npm run build in the pit folder.", 404));
  return app;
}
