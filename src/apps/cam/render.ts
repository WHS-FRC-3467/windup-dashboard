/**
 * Windup CAM: pictures and numbers for reviewing a job (toolpath, material removal, and a
 * diff against the DXF). The windup-cam Worker draws them from the stored program text, so a
 * mentor on the job page and Claude through the connector look at exactly the same thing.
 *
 * Renders are cached with the job's files in KV (kind "render"), so the storage limit and
 * cleanup in ./ops.ts cover them too.
 */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError } from "../../api/http";
import { camCallOrThrow, camMode, needsService } from "./service";
import { findRender, getCamYaml, getJob, getPartDxf, jobPrograms, saveRender } from "./ops";

export const RENDER_VIEWS = ["toolpath", "removal", "diff"] as const;
export type RenderView = (typeof RENDER_VIEWS)[number];

export interface RenderOptions {
  views: RenderView[];
  /** Which file of a split job: "all" (default), "interior" or "exterior". */
  program?: "all" | "interior" | "exterior";
  /** Zoom to this box, in the program's own units. */
  region?: { minX: number; minY: number; maxX: number; maxY: number };
  /** Show the program only up to this line number. */
  step?: number;
  /** Longer image side in pixels (300 to 1600). */
  size?: number;
}

export interface RenderedImage {
  view: RenderView;
  png: Uint8Array;
}

export interface RenderResult {
  units: "inch" | "mm";
  images: RenderedImage[];
  /** The generator's review summary (lengths in the program's units). */
  summary: Record<string, unknown>;
}

interface WorkerRender {
  ok: true;
  units: "inch" | "mm";
  images: { view: RenderView; png_base64: string; width: number; height: number }[];
  summary: Record<string, unknown>;
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function shortHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Cache key for one view with these options. The job's files never change, but the team CAM
 * config does, and the checks in a render's summary (the machine envelope, for one) are made
 * against it: `config` keys the cache to the config the render was made with, so a changed
 * config is a miss, not yesterday's verdict.
 */
async function cacheKey(view: RenderView, o: RenderOptions, config: string): Promise<string> {
  const r = o.region;
  const variant = JSON.stringify([o.program ?? "all", r ? [r.minX, r.minY, r.maxX, r.maxY] : null, o.step ?? null, o.size ?? null, config]);
  return `${view}:${await shortHash(variant)}`;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Combine the summaries of separately cached views into one. */
function mergeSummaries(parts: Record<string, unknown>[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const warnings = new Set<string>();
  for (const p of parts) {
    for (const [k, v] of Object.entries(p)) if (k !== "warnings" && (out[k] === undefined || out[k] === null)) out[k] = v;
    for (const w of (p.warnings as string[] | undefined) ?? []) warnings.add(w);
  }
  out.warnings = [...warnings];
  return out;
}

/**
 * Render a stored job. Throws 410 when the job's program text was removed by cleanup, and a
 * 400 with the generator's reason when the request cannot be drawn (for example the diff
 * view when a part's DXF is no longer stored).
 */
export async function renderJob(env: Env, cfg: AppConfig, jobId: string, options: RenderOptions): Promise<RenderResult> {
  const views = [...new Set(options.views)];
  if (!views.length) throw new ApiError(400, "bad_request", "Choose at least one view.");
  const job = await getJob(env, jobId);
  const config = await shortHash(await getCamYaml(env));

  // Serve from the cache when every requested view is there.
  const cached: { view: RenderView; png: Uint8Array; summary: Record<string, unknown> }[] = [];
  for (const view of views) {
    const key = await cacheKey(view, options, config);
    const png = await findRender(env, jobId, key);
    const meta = png ? await findRender(env, jobId, `${key}:summary`) : null;
    if (!png || !meta) break;
    cached.push({ view, png, summary: JSON.parse(dec.decode(meta)) });
  }
  if (cached.length === views.length) {
    return { units: job.outputUnits, images: cached.map(({ view, png }) => ({ view, png })), summary: mergeSummaries(cached.map((c) => c.summary)) };
  }

  if (camMode(env) !== "worker") throw needsService("Drawing a job on the server");
  const request = await renderRequest(env, jobId, options);
  const out = await camCallOrThrow<WorkerRender>(env, "/v1/render", request);

  const images: RenderedImage[] = [];
  const summaryBytes = enc.encode(JSON.stringify(out.summary));
  for (const image of out.images) {
    const png = fromBase64(image.png_base64);
    images.push({ view: image.view, png });
    const key = await cacheKey(image.view, options, config);
    try {
      await saveRender(env, cfg, jobId, key, `${job.name}_${image.view}.png`, png, "image/png");
      await saveRender(env, cfg, jobId, `${key}:summary`, `${job.name}_${image.view}.json`, summaryBytes, "application/json");
    } catch (e) {
      console.error("cam: could not cache a render", e); // a cache miss next time, nothing worse
    }
  }
  return { units: out.units, images, summary: out.summary };
}

/**
 * The complete request for cam_render.render for a stored job: its program text, its parts
 * and the team config. The windup-cam service draws from it, or, in browser mode, the
 * engine in the person's browser does.
 */
export async function renderRequest(env: Env, jobId: string, options: RenderOptions): Promise<Record<string, unknown>> {
  const views = [...new Set(options.views)];
  if (!views.length) throw new ApiError(400, "bad_request", "Choose at least one view.");
  const job = await getJob(env, jobId);
  const programs = await jobPrograms(env, jobId);
  if (!programs.length) throw new ApiError(410, "file_removed", "This job's program was removed to free space. Generate the job again to render it.");
  // Parts give the outline and what the diff compares against. A part whose DXF is gone is left out.
  const parts: Record<string, unknown>[] = [];
  let missingParts = 0;
  for (const p of job.parts) {
    if (!p.hasFile) {
      missingParts++;
      continue;
    }
    const { dxf } = await getPartDxf(env, p.partId);
    parts.push({ name: p.name, dxf, place_x: p.placeX, place_y: p.placeY, rotation: p.rotation, mirror: p.mirror });
  }
  if (missingParts && views.includes("diff")) throw new ApiError(410, "file_removed", "A part of this job no longer has its DXF, so the program can't be compared with it. The toolpath and removal views still work.");

  const r = options.region;
  return {
    programs: programs.map((p) => ({ role: p.file.role, gcode: p.gcode })),
    views,
    program: options.program ?? "all",
    parts: missingParts ? [] : parts,
    config_yaml: await getCamYaml(env),
    machine_id: job.machineId ?? undefined,
    region: r ? { min_x: r.minX, min_y: r.minY, max_x: r.maxX, max_y: r.maxY } : undefined,
    step: options.step,
    size: options.size,
    warnings: job.warnings,
  };
}
