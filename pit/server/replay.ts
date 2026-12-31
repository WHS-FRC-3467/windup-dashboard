/**
 * The team's log viewer (WHS-FRC-3467/log-viewer, which is AdvantageScope Lite with a log list), served from this
 * computer so it works without internet. `npm run viewer` puts it in the settings folder.
 */
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { replayName, type ViewerInfo } from "../shared/replay.ts";
import { pitHome } from "./config.ts";
import { unpack, type LogReports } from "./logReports.ts";

export const viewerFolder = () => join(pitHome(), "viewer");
export const viewerInstalled = () => existsSync(join(viewerFolder(), "viewer/index.html"));

/** Written by `npm run viewer`. */
export function viewerInfo(): ViewerInfo | null {
  try {
    return infoSchema.parse(JSON.parse(readFileSync(join(viewerFolder(), "version.json"), "utf8")));
  } catch {
    return null;
  }
}

const text = z.string().max(200).nullable();
const infoSchema = z.object({ lite: z.string().max(100), robot: text, field2d: text, field3d: text, robotFolder: text });

export function replayRoutes(logs: LogReports, team: () => number): Hono {
  const app = new Hono();

  // The viewer reads this for where to find logs. Here that is only this computer.
  app.get("/site.config.json", (c) => c.json({ title: "Windup Pit logs", teamNumber: team(), logSources: [{ url: "../replay/robot-logs/" }] }));
  app.get("/version.json", (c) => c.json(viewerInfo()));

  app.get("/robot-logs/index.json", (c) =>
    c.json({
      logs: logs.all().map((l) => ({
        path: replayName(l.path),
        file: l.path,
        encoding: l.path.endsWith(".gz") ? "gzip" : null,
        size: l.bytes,
        compressedSize: l.bytes,
        date: new Date(l.at).toISOString(),
      })),
    }),
  );

  app.get("/robot-logs/*", (c) => {
    const path = decodeURIComponent(c.req.path.slice(c.req.path.indexOf("/robot-logs/") + "/robot-logs/".length));
    const file = logs.file(path);
    // The viewer can't open these packed, so they are unpacked on the way.
    if (file?.endsWith(".wpilogxz")) return c.body(Readable.toWeb(unpack(file)) as ReadableStream, 200, { "Content-Type": "application/octet-stream" });
    const size = file && statSync(file, { throwIfNoEntry: false })?.size;
    if (!file || size === undefined || size === null) return c.text("No such log", 404);
    return c.body(Readable.toWeb(createReadStream(file)) as ReadableStream, 200, { "Content-Type": "application/octet-stream", "Content-Length": String(size) });
  });

  app.use(
    "*",
    serveStatic({ root: relative(process.cwd(), viewerFolder()) || ".", rewriteRequestPath: (p) => p.replace(/^\/replay/, "") }),
  );
  app.get("*", (c) => c.text("The log viewer isn't installed. Run npm run viewer in the pit folder.", 404));
  return app;
}
