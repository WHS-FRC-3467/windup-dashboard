/**
 * Windup CAM, browser mode: the generator runs in the signed-in person's own browser
 * (Pyodide), not on a server. Used when there is no windup-cam Worker, for example on
 * Cloudflare's free plan. See docs/CAM_PLAN.md, "Browser mode".
 *
 * The dashboard's part in it:
 *   - serve the engine bundle (built in WHS-FRC-3467/PenguinCAM, browser/) from KV, to staff;
 *   - serve a small page that starts the engine and then shows the wizard;
 *   - hand the browser a complete generate request, and store what it computed.
 *
 * What the browser sends back is checked for shape and size, and the job is marked
 * engine = "browser". The server cannot confirm that a program is what the generator makes
 * from the stored DXF; that is the trade for needing no server CPU.
 */
import { z } from "zod";
import type { Env } from "../../env";
import { ApiError } from "../../api/http";
import type { WorkerGenerate } from "./types";

const BUNDLE_PREFIX = "bundle/";
/**
 * Largest program accepted from a browser. Checking and storing one costs the server about
 * 2 ms of CPU per MB, and Cloudflare's free plan allows 10 ms a request, so two programs of
 * this size still fit. A real plate is 10 to 50 KB.
 */
const MAX_GCODE_BYTES = 2 * 1024 * 1024;

export interface EngineManifest {
  version: string;
  files: string[];
  worker: string;
}

const CONTENT_TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
  zip: "application/zip",
  whl: "application/zip",
};

/** The published engine bundle's manifest, or null when none has been uploaded. */
export async function engineManifest(env: Env): Promise<EngineManifest | null> {
  if (!env.CAM_FILES) return null;
  const m = (await env.CAM_FILES.get(`${BUNDLE_PREFIX}manifest.json`, "json")) as Partial<EngineManifest> | null;
  if (!m || typeof m.version !== "string" || !/^[a-z0-9]{6,40}$/i.test(m.version) || !Array.isArray(m.files) || typeof m.worker !== "string") return null;
  return { version: m.version, files: m.files.filter((f): f is string => typeof f === "string"), worker: m.worker };
}

/** Path the bundle is served under. The version segment only defeats stale caches. */
export const engineBase = (version: string) => `/cam/x/engine/${version}`;

/** One file of the engine bundle. Staff only (the route checks); long-cached per version. */
export async function engineFile(env: Env, version: string, file: string): Promise<Response> {
  if (!env.CAM_FILES || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/.test(file)) return new Response("Not found", { status: 404 });
  // Streamed, so a 10 MB file passes through without being copied into the Worker's memory.
  const body = await env.CAM_FILES.get(`${BUNDLE_PREFIX}${file}`, "stream");
  if (!body) return new Response("Not found", { status: 404 });
  const ext = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  const isManifest = file === "manifest.json";
  const manifest = isManifest ? null : await engineManifest(env);
  return new Response(body, {
    headers: {
      "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
      // A file under its own version never changes; anything else is checked every time.
      "cache-control": !isManifest && manifest?.version === version ? "private, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

/**
 * The page that starts the engine and then becomes the wizard. `boot` is everything the
 * script needs; it is embedded as JSON (never as script text).
 */
export function bootPage(boot: Record<string, unknown>): string {
  // Safe inside a <script> element: no "<", and no raw line separators.
  const json = JSON.stringify(boot)
    .replace(/</g, "\\u003c")
    .split(String.fromCharCode(0x2028))
    .join("\\u2028")
    .split(String.fromCharCode(0x2029))
    .join("\\u2029");
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Windup CAM</title>
<style>
  body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: #0d1117; color: #e6edf3; }
  #cam-boot-status { max-width: 520px; margin: 18vh auto 0; padding: 0 20px; text-align: center; }
  #cam-boot-status h1 { font-size: 20px; margin: 0 0 8px; }
  #cam-boot-status p { margin: 6px 0; color: #9da7b3; }
  #cam-boot-status .err { color: #ff7b72; }
  #cam-boot-status button { margin-top: 12px; padding: 8px 14px; border-radius: 6px; border: 0; background: #ffc000; color: #111; font-weight: 700; cursor: pointer; }
</style>
</head>
<body>
<div id="cam-boot-status" role="status" aria-live="polite">
  <h1>Starting Windup CAM</h1>
  <p id="cam-boot-step">Loading the CAM engine. It runs on this computer; the first time takes a little longer.</p>
</div>
<script type="application/json" id="cam-boot">${json}</script>
<script src="/cam-boot.js"></script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// What the browser computed
// ---------------------------------------------------------------------------

/** Printable ASCII, tabs and line breaks only (the comment rules are checked by programProblem). */
const GCODE_TEXT = /^[\t\n\r\x20-\x7e]*$/;

const Program = z.object({
  role: z.enum(["single", "interior", "exterior"]),
  filename: z.string().min(1).max(200),
  gcode: z
    .string()
    .min(20)
    .refine((g) => g.length <= MAX_GCODE_BYTES, "The program is over 2 MB.")
    .refine((g) => GCODE_TEXT.test(g), "The program has characters a G-code file cannot contain.")
    .refine((g) => /(^|\n)M30\b/.test(g), "The program has no end (M30)."),
  cycle_time: z.string().max(40).nullable().optional(),
  cycle_time_seconds: z.number().finite().nonnegative().nullable().optional(),
  total_lines: z.number().int().nonnegative().nullable().optional(),
});

const Num = z.number().finite();

/** The generator's answer to a generate request, as cam_core.generate returns it. */
export const GenerateResultZ = z.object({
  ok: z.literal(true),
  mode: z.enum(["2d", "2.5d", "tube"]),
  split: z.boolean(),
  programs: z.array(Program).min(1).max(2),
  output_units: z.enum(["inch", "mm"]),
  warnings: z.array(z.string().max(2000)).max(200),
  cycle_time: z.string().max(40).nullable().optional(),
  cycle_time_seconds: Num.nonnegative().nullable().optional(),
  stock: z.object({ width: Num, height: Num }).nullable().optional(),
  parts: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        name: z.string().max(200),
        place_x: Num,
        place_y: Num,
        rotation: Num,
        bbox: z.object({ minX: Num, minY: Num, maxX: Num, maxY: Num }),
        num_holes: z.number().int().nonnegative(),
        num_pockets: z.number().int().nonnegative(),
      }),
    )
    .max(40)
    .nullable()
    .optional(),
  settings: z.object({
    machine_id: z.string().max(80),
    machine_name: z.string().max(200),
    material: z.string().max(80),
    thickness: Num.positive(),
    tool_diameter: Num.positive(),
    tab_spacing: Num.positive(),
    tabs: z.boolean().optional(),
    cutouts: z.enum(["auto", "clear", "contour"]).optional(),
    spindle_speed: Num.nonnegative(),
    feed_rate: Num.nonnegative(),
    plunge_rate: Num.nonnegative(),
    material_top: Num,
    cut_depth: Num,
  }),
});

/** A line's code: what is left without its `;` comment and its parenthesis comments. */
const codeOf = (line: string) => line.split(";", 1)[0].replace(/\([^()]*\)/g, " ");

/**
 * Why a program is not one the generator could have written, or null. These are the generator's
 * own guarantees (PenguinCAM gcode_hygiene.py and its units tests), checked again here because
 * the program arrives from a browser: no nested, unclosed or stray parenthesis and no square
 * bracket inside a comment (a controller ends the comment early and runs the rest as motion),
 * the units word that the result claims and never the other one, and M30 as the last word.
 */
export function programProblem(gcode: string, units: "inch" | "mm"): string | null {
  const want = units === "mm" ? "G21" : "G20";
  const other = units === "mm" ? "G20" : "G21";
  let sawUnits = false;
  let lastCode = "";
  const lines = gcode.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const beforeSemi = line.split(";", 1)[0];
    let depth = 0;
    for (const ch of beforeSemi) {
      if (ch === "(") {
        if (++depth > 1) return `line ${n + 1} has a comment inside a comment`;
      } else if (ch === ")") {
        if (--depth < 0) return `line ${n + 1} has a ")" with no "("`;
      } else if (depth > 0 && (ch === "[" || ch === "]")) return `line ${n + 1} has a square bracket inside a comment`;
    }
    if (depth > 0) return `line ${n + 1} has a comment that is not closed`;
    const code = codeOf(line).trim();
    if (!code) continue;
    lastCode = code;
    if (new RegExp(`\\b${other}\\b`, "i").test(code)) return `line ${n + 1} sets ${other}, but the program is said to be in ${units === "mm" ? "millimeters" : "inches"}`;
    if (new RegExp(`\\b${want}\\b`, "i").test(code)) sawUnits = true;
  }
  if (!sawUnits) return `it never sets its units (${want})`;
  if (!/^M30\b/i.test(lastCode)) return "it does not end with M30";
  return null;
}

/** Check a browser-computed generate result against the request it answers. */
export function checkBrowserResult(
  raw: unknown,
  request: { mode: string; split: boolean; parts: unknown[]; output_units?: unknown },
): WorkerGenerate {
  // Refuse an oversized program before anything scans its text.
  const programs = (raw as { programs?: unknown } | null)?.programs;
  if (Array.isArray(programs) && programs.some((p) => typeof p?.gcode === "string" && p.gcode.length > MAX_GCODE_BYTES)) {
    throw new ApiError(400, "bad_result", "The program from the browser was not accepted: it is over 2 MB.");
  }
  const r = GenerateResultZ.safeParse(raw);
  if (!r.success) {
    const why = r.error.issues.map((i) => `${i.path.join(".") || "(result)"}: ${i.message}`).slice(0, 4).join("; ");
    throw new ApiError(400, "bad_result", `The program from the browser was not accepted: ${why}`);
  }
  const out = r.data;
  if (out.mode !== request.mode) throw new ApiError(400, "bad_result", "The program from the browser does not match the job that was asked for (mode).");
  const roles = out.programs.map((p) => p.role).join(",");
  const allowed = request.split ? ["interior,exterior", "interior", "exterior"] : ["single"];
  if (!allowed.includes(roles)) throw new ApiError(400, "bad_result", "The program from the browser does not match the job that was asked for (files).");
  if (out.split !== request.split) throw new ApiError(400, "bad_result", "The program from the browser does not match the job that was asked for (files).");
  // What the job page will show as fact must be what was asked for.
  if ((request.output_units === "inch" || request.output_units === "mm") && out.output_units !== request.output_units) {
    throw new ApiError(400, "bad_result", "The program from the browser does not match the job that was asked for (units).");
  }
  for (const p of out.programs) {
    const why = programProblem(p.gcode, out.output_units);
    if (why) throw new ApiError(400, "bad_result", `The program from the browser was not accepted: ${why}.`);
  }
  if (out.parts && out.parts.length > request.parts.length) throw new ApiError(400, "bad_result", "The program from the browser lists more parts than the job has.");
  return {
    ok: true,
    mode: out.mode,
    split: out.split,
    programs: out.programs.map((p) => ({ role: p.role, filename: p.filename, gcode: p.gcode, cycle_time: p.cycle_time ?? null, cycle_time_seconds: p.cycle_time_seconds ?? null, total_lines: p.total_lines ?? null })),
    output_units: out.output_units,
    warnings: out.warnings,
    cycle_time: out.cycle_time ?? null,
    cycle_time_seconds: out.cycle_time_seconds ?? null,
    stock: out.stock ?? null,
    parts: out.parts ?? null,
    settings: out.settings,
  };
}

/** A config summary computed in the browser (cam_core.describe_config). Only its shape is checked. */
export const DescribeResultZ = z
  .object({
    ok: z.literal(true),
    api_version: z.number().int(),
    warnings: z.array(z.string().max(2000)).max(100),
    using_defaults: z.boolean(),
    team_number: z.number().int(),
    team_name: z.string().max(200),
    default_machine: z.string().max(80),
    machines: z.record(z.string().max(80), z.object({ name: z.string().max(200), output_units: z.enum(["inch", "mm"]), materials: z.array(z.object({ id: z.string().max(80), name: z.string().max(200) }).passthrough()).max(60) }).passthrough()),
  })
  .passthrough();
