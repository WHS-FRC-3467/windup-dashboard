/**
 * Windup CAM dashboard API, mounted by the hub at /api/cam. Staff only: every route needs a
 * mentor or admin (Google sign-in). Mentors may load parts, generate jobs and save to Drive;
 * changing the team CAM config is admin-only. DTOs: ./types.ts. Rules: ./ops.ts.
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../env";
import { ApiError, jsonBody, jsonErrorHandler, queryParams, sameOriginOnly, TimeParam } from "../../api/http";
import { requireAdmin, requireMentor } from "../../auth/session";
import { getConfig } from "../../config/load";
import { camMissing } from "./service";
import {
  camMeta,
  describeConfig,
  getFile,
  getJob,
  getPart,
  getPartDxf,
  getSettings,
  jobPrograms,
  listJobs,
  listParts,
  outlineOf,
  jobInputOf,
  prepareJob,
  regenerateJob,
  runJob,
  storeBrowserJob,
  safeFileName,
  saveSettings,
  savePart,
  saveToDrive,
  type Who,
} from "./ops";
import { zipStore } from "./zip";
import { disconnect, importOnshapePart, onshapeParts, onshapeStatus } from "./onshape";
import { renderJob, renderRequest, RENDER_VIEWS } from "./render";
import { DescribeResultZ } from "./browser";
import type { WorkerDescribe } from "./types";

type C = Context<AppEnv>;

export const camApi = new Hono<AppEnv>();
camApi.onError(jsonErrorHandler);
camApi.use("*", sameOriginOnly);
camApi.use("*", requireMentor);
camApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

export const who = (c: C): Who => {
  const u = c.get("user")!;
  return { email: u.email, name: u.name, role: u.role };
};

const Len = z.union([z.number().finite(), z.string().trim().min(1).max(40)]);
const Skim = z.object({ enabled: z.boolean(), depth: Len.optional(), position: z.enum(["first", "last"]).optional() });

/** A job request. Lengths are inches as numbers, or text with a unit ("6mm"). */
export const JobZ = z.object({
  name: z.string().trim().max(120).optional(),
  mode: z.enum(["2d", "2.5d", "tube"]).optional(),
  machineId: z.string().trim().max(60).optional(),
  material: z.string().trim().max(60).optional(),
  thickness: Len.optional(),
  toolDiameter: Len.optional(),
  tabSpacing: Len.optional(),
  tabs: z.boolean().optional(),
  cutouts: z.enum(["auto", "clear", "contour"]).optional(),
  outputUnits: z.enum(["machine", "inch", "mm"]).optional(),
  split: z.boolean().optional(),
  skim: Skim.optional(),
  tube: z.object({ height: Len.optional(), squareEnd: z.boolean().optional(), cutToLength: z.boolean().optional() }).optional(),
  timestamp: z.string().trim().max(19).optional(),
  parts: z
    .array(
      z.object({
        partId: z.string().trim().max(40).optional(),
        name: z.string().trim().max(120).optional(),
        dxf: z.string().optional(),
        placeX: z.number().finite().optional(),
        placeY: z.number().finite().optional(),
        rotation: z.number().finite().optional(),
        mirror: z.boolean().optional(),
      }),
    )
    .min(1)
    .max(40),
});

const attachment = (name: string) => `attachment; filename="${name.replace(/["\\\r\n]/g, "")}"`;

camApi.get("/meta", async (c) => c.json(await camMeta(c.env, await getConfig(c.env), who(c), camMissing(c.env))));

// --- team CAM config -------------------------------------------------------

camApi.get("/settings", async (c) => c.json(await getSettings(c.env)));

/** Check a config without saving it (what machines and materials the generator sees). */
camApi.post("/settings/check", requireAdmin, async (c) => {
  const { yaml } = await jsonBody(c, z.object({ yaml: z.string() }));
  return c.json(await describeConfig(c.env, yaml));
});

/**
 * Save the config. `summary` is only for browser mode, where the admin's browser has run the
 * generator's check and sends what it read; with the windup-cam service it is ignored and
 * the service checks the file itself.
 */
camApi.put("/settings", requireAdmin, async (c) => {
  const { yaml, summary } = await jsonBody(c, z.object({ yaml: z.string(), summary: DescribeResultZ.optional() }));
  return c.json(await saveSettings(c.env, who(c), yaml, summary as WorkerDescribe | undefined));
});

camApi.get("/machines", async (c) => c.json(await describeConfig(c.env)));

// --- parts -----------------------------------------------------------------

camApi.get("/parts", async (c) => c.json(await listParts(c.env)));

camApi.post("/parts/outline", async (c) => {
  const b = await jsonBody(c, z.object({ dxf: z.string().min(1), name: z.string().trim().max(120).optional() }));
  return c.json(await outlineOf(c.env, b.dxf, b.name ?? "part"));
});

camApi.post("/parts", async (c) => {
  const b = await jsonBody(c, z.object({ dxf: z.string().min(1), name: z.string().trim().min(1).max(120) }));
  const part = await savePart(c.env, await getConfig(c.env), who(c), { name: b.name, dxf: b.dxf, source: "upload" });
  return c.json(part, 201);
});

camApi.get("/parts/:id", async (c) => c.json(await getPart(c.env, c.req.param("id"))));

camApi.get("/parts/:id/dxf", async (c) => {
  const { part, dxf } = await getPartDxf(c.env, c.req.param("id"));
  return new Response(dxf, { headers: { "content-type": "application/dxf", "content-disposition": attachment(`${safeFileName(part.name)}.dxf`), "x-content-type-options": "nosniff" } });
});

// --- Onshape ---------------------------------------------------------------

camApi.get("/onshape/status", async (c) => c.json(await onshapeStatus(c.env, who(c))));

camApi.post("/onshape/disconnect", async (c) => {
  await disconnect(c.env, who(c));
  return c.json({ ok: true });
});

const OnshapeLink = z.string().trim().min(10).max(500);

/** The parts in the Part Studio a link points at. */
camApi.post("/onshape/parts", async (c) => {
  const b = await jsonBody(c, z.object({ link: OnshapeLink }));
  return c.json(await onshapeParts(c.env, who(c), b.link));
});

/** Import one part (the face picked in Onshape, or its largest flat face) and store it. */
camApi.post("/onshape/import", async (c) => {
  const b = await jsonBody(c, z.object({ link: OnshapeLink, bodyId: z.string().trim().min(1).max(40).optional(), faceId: z.string().trim().min(1).max(40).optional() }));
  return c.json(await importOnshapePart(c.env, await getConfig(c.env), who(c), b.link, b.bodyId, "onshape", b.faceId), 201);
});

// --- jobs ------------------------------------------------------------------

camApi.get("/jobs", async (c) => {
  const q = queryParams(c, z.object({ before: TimeParam, limit: z.coerce.number().int().min(1).max(100).optional() }));
  return c.json(await listJobs(c.env, { before: q.before, limit: q.limit }));
});

camApi.post("/jobs", async (c) => {
  const input = await jsonBody(c, JobZ);
  return c.json(await runJob(c.env, await getConfig(c.env), who(c), input, "web"), 201);
});

// Browser mode: the server prepares the complete request for the generator, the person's
// browser runs it, and the result comes back to be stored (./browser.ts).

/** The complete generate request for a new job. Nothing is generated or stored. */
camApi.post("/jobs/prepare", async (c) => {
  const input = await jsonBody(c, JobZ);
  const prepared = await prepareJob(c.env, await getConfig(c.env), who(c), input, "web");
  return c.json({ input, request: prepared.request });
});

/** Store a job whose program this person's browser computed. Refused unless in browser mode. */
camApi.post("/jobs/store", async (c) => {
  const b = await jsonBody(c, z.object({ input: JobZ, result: z.unknown().optional(), engineVersion: z.string().max(40).optional() }));
  return c.json(await storeBrowserJob(c.env, await getConfig(c.env), who(c), b.input, b.result, b.engineVersion), 201);
});

camApi.get("/jobs/:id", async (c) => c.json(await getJob(c.env, c.req.param("id"))));

/** The complete generate request that makes a stored job again (for browser mode). */
camApi.post("/jobs/:id/prepare", async (c) => {
  const input = await jobInputOf(c.env, c.req.param("id"));
  const prepared = await prepareJob(c.env, await getConfig(c.env), who(c), input, "web");
  // Stored parts are named by id, so the browser can send this same input back with its result.
  return c.json({ input, request: prepared.request });
});

/** The complete render request for a stored job (for browser mode). */
camApi.get("/jobs/:id/render-request", async (c) => {
  const q = queryParams(c, z.object({ views: z.string().default("toolpath"), program: z.enum(["all", "interior", "exterior"]).default("all") }));
  const views = q.views.split(",").filter((v): v is (typeof RENDER_VIEWS)[number] => (RENDER_VIEWS as readonly string[]).includes(v));
  return c.json({ request: await renderRequest(c.env, c.req.param("id"), { views, program: q.program }) });
});

camApi.post("/jobs/:id/regenerate", async (c) => c.json(await regenerateJob(c.env, await getConfig(c.env), who(c), c.req.param("id")), 201));

const RenderQuery = z.object({
  view: z.enum(RENDER_VIEWS).default("toolpath"),
  program: z.enum(["all", "interior", "exterior"]).default("all"),
});

/** One review picture of a job (PNG): toolpath, removal or diff. */
camApi.get("/jobs/:id/render", async (c) => {
  const q = queryParams(c, RenderQuery);
  const out = await renderJob(c.env, await getConfig(c.env), c.req.param("id"), { views: [q.view], program: q.program });
  return new Response(out.images[0].png, { headers: { "content-type": "image/png", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } });
});

/** The review numbers of a job: operations, depths, feeds, tabs, over-cut and uncut edges, warnings. */
camApi.get("/jobs/:id/review", async (c) => {
  const out = await renderJob(c.env, await getConfig(c.env), c.req.param("id"), { views: ["diff"] });
  return c.json({ units: out.units, summary: out.summary });
});

/** Every stored program of a job as one zip (a split export's pair). */
camApi.get("/jobs/:id/zip", async (c) => jobZip(c, c.req.param("id")));

export async function jobZip(c: C, jobId: string): Promise<Response> {
  const job = await getJob(c.env, jobId);
  const programs = await jobPrograms(c.env, jobId);
  if (!programs.length) throw new ApiError(410, "file_removed", "This job's files were removed to free space. Generate the job again to get them back.");
  const enc = new TextEncoder();
  const zip = zipStore(programs.map((p) => ({ name: p.file.filename, data: enc.encode(p.gcode) })));
  return new Response(zip, { headers: { "content-type": "application/zip", "content-disposition": attachment(`${safeFileName(job.name, "job")}_programs.zip`), "cache-control": "no-store" } });
}

// --- files -----------------------------------------------------------------

/** Download a stored file. ?inline=1 shows it in the browser (G-code as text, renders as images). */
camApi.get("/files/:id", async (c) => fileResponse(c, c.req.param("id"), c.req.query("inline") === "1"));

export async function fileResponse(c: C, fileId: string, inline = false): Promise<Response> {
  const { file, contentType, bytes } = await getFile(c.env, fileId);
  const headers: Record<string, string> = { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" };
  if (!inline) headers["content-disposition"] = attachment(file.filename);
  return new Response(bytes, { headers });
}

camApi.post("/files/:id/drive", async (c) => {
  const saved = await saveToDrive(c.env, await getConfig(c.env), who(c), c.req.param("id"));
  return c.json({ ok: true, filename: saved.filename });
});
