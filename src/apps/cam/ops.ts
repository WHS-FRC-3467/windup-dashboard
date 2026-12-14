/**
 * Windup CAM operations: parts, jobs, file bodies, cleanup, Drive, settings. The dashboard API
 * (./api.ts), the wizard routes (./pages.ts) and the Claude connector tools (./mcp.ts) all
 * call these, so every rule lives here once.
 *
 * Bodies (DXF, G-code, renders) are in KV `CAM_FILES` under "part/<id>" and "file/<id>"; D1
 * holds the records and each body's size. Cleanup is by total size, not age (enforceLimit).
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError } from "../../api/http";
import { audit } from "../../auth/session";
import { randomId } from "../../lib/crypto";
import { uploadToDrive } from "../../google/drive";
import { camCall, camCallOrThrow, camMode, needsService, notSetUp } from "./service";
import { checkBrowserResult, engineBase, engineManifest } from "./browser";
import type {
  CamMeta,
  CamSettingsDto,
  JobDto,
  JobFileDto,
  JobInput,
  JobPartDto,
  JobResult,
  JobSource,
  PartDto,
  PartSource,
  WorkerDescribe,
  WorkerGenerate,
  WorkerOutline,
} from "./types";

/** The signed-in staff member an operation runs as. */
export interface Who {
  email: string;
  name: string | null;
  role: "admin" | "mentor";
}

export const MAX_DXF_BYTES = 8 * 1024 * 1024;
export const MAX_JOB_PARTS = 40;
const MAX_CONFIG_BYTES = 256 * 1024;

const newId = (prefix: string) => `${prefix}_${randomId(9)}`;
/** The name shown for a person. Never their email: names go into G-code headers and to Claude. */
export const displayName = (w: { name: string | null }) => (w.name && w.name.trim()) || "a mentor";

function kv(env: Env): KVNamespace {
  if (!env.CAM_FILES) throw notSetUp(env);
  return env.CAM_FILES;
}

async function sha256Bytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A file name that is safe on disk and in a Content-Disposition header. */
export function safeFileName(name: string, fallback = "part"): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\- ]+|[.\- ]+$/g, "")
    .slice(0, 120);
  return cleaned || fallback;
}

// ---------------------------------------------------------------------------
// Rows -> DTOs
// ---------------------------------------------------------------------------

interface PartRow {
  id: string;
  name: string;
  source: PartSource;
  source_ref: string | null;
  sha256: string;
  bytes: number;
  width: number | null;
  height: number | null;
  num_holes: number | null;
  num_pockets: number | null;
  created_by: string;
  created_by_name: string | null;
  created_at: number;
  body_removed_at: number | null;
}

interface JobRow {
  id: string;
  name: string;
  mode: JobDto["mode"];
  machine_id: string | null;
  machine_name: string | null;
  material: string | null;
  output_units: JobDto["outputUnits"];
  split: number;
  skim: number;
  settings: string;
  warnings: string;
  cycle_time_seconds: number | null;
  stock_width: number | null;
  stock_height: number | null;
  source: JobSource;
  engine?: "worker" | "browser";
  created_by: string;
  created_by_name: string | null;
  created_at: number;
}

interface FileRow {
  id: string;
  job_id: string;
  kind: "gcode" | "render";
  role: string;
  filename: string;
  content_type: string;
  bytes: number;
  total_lines: number | null;
  created_at: number;
  removed_at: number | null;
  drive_file_id: string | null;
}

const partDto = (r: PartRow): PartDto => ({
  id: r.id,
  name: r.name,
  source: r.source,
  sourceRef: r.source_ref,
  bytes: r.bytes,
  width: r.width,
  height: r.height,
  numHoles: r.num_holes,
  numPockets: r.num_pockets,
  createdByName: displayName({ name: r.created_by_name }),
  createdAt: r.created_at,
  hasFile: r.body_removed_at === null,
});

const fileDto = (r: FileRow): JobFileDto => ({
  id: r.id,
  kind: r.kind,
  role: r.role,
  filename: r.filename,
  bytes: r.bytes,
  totalLines: r.total_lines,
  hasFile: r.removed_at === null,
  savedToDrive: !!r.drive_file_id,
});

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

async function jobDtos(env: Env, rows: JobRow[]): Promise<JobDto[]> {
  if (!rows.length) return [];
  const marks = rows.map((_, i) => `?${i + 1}`).join(",");
  const ids = rows.map((r) => r.id);
  const parts = await env.DB.prepare(
    `SELECT jp.job_id, jp.idx, jp.part_id, jp.name, jp.place_x, jp.place_y, jp.rotation, jp.mirror, p.body_removed_at
       FROM cam_job_parts jp JOIN cam_parts p ON p.id = jp.part_id WHERE jp.job_id IN (${marks}) ORDER BY jp.job_id, jp.idx`,
  )
    .bind(...ids)
    .all<{ job_id: string; part_id: string; name: string; place_x: number; place_y: number; rotation: number; mirror: number; body_removed_at: number | null }>();
  const files = await env.DB.prepare(`SELECT * FROM cam_files WHERE job_id IN (${marks}) ORDER BY created_at, rowid`)
    .bind(...ids)
    .all<FileRow>();
  return rows.map((r) => {
    const jp: JobPartDto[] = parts.results
      .filter((p) => p.job_id === r.id)
      .map((p) => ({ partId: p.part_id, name: p.name, placeX: p.place_x, placeY: p.place_y, rotation: p.rotation, mirror: !!p.mirror, hasFile: p.body_removed_at === null }));
    return {
      id: r.id,
      name: r.name,
      mode: r.mode,
      machineId: r.machine_id,
      machineName: r.machine_name,
      material: r.material,
      outputUnits: r.output_units,
      split: !!r.split,
      skim: !!r.skim,
      warnings: parseJson<string[]>(r.warnings, []),
      cycleTimeSeconds: r.cycle_time_seconds,
      stock: r.stock_width !== null && r.stock_height !== null ? { width: r.stock_width, height: r.stock_height } : null,
      source: r.source,
      engine: r.engine === "browser" ? "browser" : "worker",
      createdByName: displayName({ name: r.created_by_name }),
      createdAt: r.created_at,
      settings: parseJson<Record<string, unknown>>(r.settings, {}),
      parts: jp,
      files: files.results.filter((f) => f.job_id === r.id).map(fileDto),
      canRegenerate: jp.length > 0 && jp.every((p) => p.hasFile),
    };
  });
}

// ---------------------------------------------------------------------------
// Storage and cleanup
// ---------------------------------------------------------------------------

export async function storageUsage(env: Env): Promise<{ usedBytes: number; files: number; parts: number }> {
  const f = await env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS b, COUNT(*) AS n FROM cam_files WHERE removed_at IS NULL").first<{ b: number; n: number }>();
  const p = await env.DB.prepare("SELECT COALESCE(SUM(bytes), 0) AS b, COUNT(*) AS n FROM cam_parts WHERE body_removed_at IS NULL").first<{ b: number; n: number }>();
  return { usedBytes: (f?.b ?? 0) + (p?.b ?? 0), files: f?.n ?? 0, parts: p?.n ?? 0 };
}

/**
 * Keep stored bodies under cam.storage_limit_mb: delete the oldest bodies until the total
 * fits. Cached renders go first (they can be drawn again, a program can't), then G-code; part
 * DXFs only when no job file is left to delete, so a job whose program was removed can still be
 * generated again. Records are kept and marked. `keepJobId` protects the job that was just saved.
 * At most MAX_CLEANUP_PER_CALL bodies go per call (two subrequests each, of the 50 a request may
 * make); the next save carries on. Returns how many bodies were removed.
 */
export const MAX_CLEANUP_PER_CALL = 10;

export async function enforceLimit(env: Env, cfg: AppConfig, keepJobId?: string): Promise<number> {
  const limit = cfg.cam.storage_limit_mb * 1024 * 1024;
  let { usedBytes } = await storageUsage(env);
  if (usedBytes <= limit) return 0;
  const store = kv(env);
  let removed = 0;
  const now = Date.now();

  const files = await env.DB.prepare("SELECT id, job_id, bytes FROM cam_files WHERE removed_at IS NULL ORDER BY (kind = 'render') DESC, created_at, rowid").all<{ id: string; job_id: string; bytes: number }>();
  for (const f of files.results) {
    if (usedBytes <= limit || removed >= MAX_CLEANUP_PER_CALL) break;
    if (f.job_id === keepJobId) continue;
    await store.delete(`file/${f.id}`);
    await env.DB.prepare("UPDATE cam_files SET removed_at = ?2 WHERE id = ?1").bind(f.id, now).run();
    usedBytes -= f.bytes;
    removed++;
  }
  if (usedBytes > limit && removed < MAX_CLEANUP_PER_CALL) {
    const parts = await env.DB.prepare(
      `SELECT p.id, p.bytes FROM cam_parts p WHERE p.body_removed_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM cam_job_parts jp WHERE jp.part_id = p.id AND jp.job_id = ?1)
        ORDER BY p.created_at, p.rowid`,
    )
      .bind(keepJobId ?? "")
      .all<{ id: string; bytes: number }>();
    for (const p of parts.results) {
      if (usedBytes <= limit || removed >= MAX_CLEANUP_PER_CALL) break;
      await store.delete(`part/${p.id}`);
      await env.DB.prepare("UPDATE cam_parts SET body_removed_at = ?2 WHERE id = ?1").bind(p.id, now).run();
      usedBytes -= p.bytes;
      removed++;
    }
  }
  if (removed) console.log(`cam: storage cleanup removed ${removed} bodies`);
  return removed;
}

// ---------------------------------------------------------------------------
// Team CAM config
// ---------------------------------------------------------------------------

export async function getCamYaml(env: Env): Promise<string> {
  const row = await env.DB.prepare("SELECT config_yaml FROM cam_settings WHERE id = 1").first<{ config_yaml: string }>();
  return row?.config_yaml ?? "";
}

/** The summary stored with the saved config (what the generator read when it was saved). */
async function storedSummary(env: Env): Promise<WorkerDescribe | null> {
  const row = await env.DB.prepare("SELECT summary FROM cam_settings WHERE id = 1").first<{ summary: string | null }>();
  return row?.summary ? parseJson<WorkerDescribe | null>(row.summary, null) : null;
}

/**
 * The team config as the generator reads it (machines, materials, export defaults). With the
 * windup-cam service it is asked afresh. In browser mode there is no generator here, so the
 * summary stored at the last save is returned, and a `yaml` that is not the saved one cannot
 * be checked.
 */
export async function describeConfig(env: Env, yaml?: string): Promise<WorkerDescribe> {
  if (camMode(env) === "worker") return camCallOrThrow<WorkerDescribe>(env, "/v1/config/describe", { config_yaml: yaml ?? (await getCamYaml(env)) });
  if (yaml !== undefined) throw needsService("Checking a config on the server");
  const summary = await storedSummary(env);
  if (!summary) throw new ApiError(409, "no_config", "No machine config has been saved yet. Save one under Windup CAM, Machine config.");
  return summary;
}

export async function getSettings(env: Env): Promise<CamSettingsDto> {
  const row = await env.DB.prepare("SELECT config_yaml, updated_by, updated_at FROM cam_settings WHERE id = 1").first<{ config_yaml: string; updated_by: string; updated_at: number }>();
  let summary: WorkerDescribe | null = null;
  let error: string | null = null;
  if (camMode(env) === "worker") {
    try {
      summary = await describeConfig(env, row?.config_yaml ?? "");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  } else {
    summary = await storedSummary(env);
  }
  // updated_by is an email; show the part before the @ only.
  return { yaml: row?.config_yaml ?? "", updatedByName: row ? row.updated_by.split("@")[0] : null, updatedAt: row?.updated_at ?? null, summary, error };
}

/**
 * Save the team CAM config. Admins only (checked by callers). With the windup-cam service the
 * generator must accept the file first. In browser mode the admin's browser has run the same
 * check and sends its summary (`browserSummary`); the server stores both and cannot repeat it.
 */
export async function saveSettings(env: Env, who: Who, yaml: string, browserSummary?: WorkerDescribe): Promise<CamSettingsDto> {
  if (enc.encode(yaml).length > MAX_CONFIG_BYTES) throw new ApiError(400, "bad_request", "That config is over 256 KB.");
  const mode = camMode(env);
  let summary: WorkerDescribe;
  if (mode === "worker") {
    summary = await describeConfig(env, yaml); // throws a 400 with the generator's reason
  } else if (mode === "browser") {
    if (!browserSummary) throw new ApiError(400, "needs_check", "Check the config first. This dashboard runs the generator in the browser, so the check happens on the Machine config page before saving.");
    summary = browserSummary;
  } else {
    throw notSetUp(env);
  }
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO cam_settings (id, config_yaml, updated_by, updated_at, summary) VALUES (1, ?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET config_yaml = ?1, updated_by = ?2, updated_at = ?3, summary = ?4",
  )
    .bind(yaml, who.email, now, JSON.stringify(summary))
    .run();
  await audit(env, who.email, "cam.settings", { bytes: yaml.length, machines: Object.keys(summary.machines), team: summary.team_number, checkedBy: mode });
  return { yaml, updatedByName: who.email.split("@")[0], updatedAt: now, summary, error: null };
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

export async function listParts(env: Env, limit = 100): Promise<PartDto[]> {
  const rows = await env.DB.prepare("SELECT * FROM cam_parts ORDER BY created_at DESC, rowid DESC LIMIT ?1").bind(Math.min(Math.max(limit, 1), 200)).all<PartRow>();
  return rows.results.map(partDto);
}

async function partRow(env: Env, id: string): Promise<PartRow | null> {
  return env.DB.prepare("SELECT * FROM cam_parts WHERE id = ?1").bind(id).first<PartRow>();
}

export async function getPart(env: Env, id: string): Promise<PartDto> {
  const row = await partRow(env, id);
  if (!row) throw new ApiError(404, "not_found", "Part not found.");
  return partDto(row);
}

/** The DXF text of a stored part. 410 if cleanup removed it. */
export async function getPartDxf(env: Env, id: string): Promise<{ part: PartDto; dxf: string }> {
  const row = await partRow(env, id);
  if (!row) throw new ApiError(404, "not_found", "Part not found.");
  const body = row.body_removed_at === null ? await kv(env).get(`part/${id}`, "arrayBuffer") : null;
  if (!body) throw new ApiError(410, "file_removed", "This part's DXF was removed to free space. Add the part again.");
  return { part: partDto(row), dxf: dec.decode(body) };
}

/** Outline, size and hole/pocket counts of a DXF, from the generator. Nothing is stored. */
export async function outlineOf(env: Env, dxf: string, name: string): Promise<WorkerOutline> {
  if (camMode(env) !== "worker") throw needsService("Reading a DXF on the server");
  return camCallOrThrow<WorkerOutline>(env, "/v1/part/outline", { dxf, name, config_yaml: await getCamYaml(env) });
}

export interface PartFacts {
  width: number | null;
  height: number | null;
  numHoles: number | null;
  numPockets: number | null;
}

/**
 * Store a DXF as a part. The same drawing (by SHA-256) is stored once: a second save returns
 * the existing part, restoring its body if cleanup had removed it. `facts` are the size and
 * feature counts when the caller already has them; otherwise the generator is asked, which
 * also rejects a DXF that does not parse.
 */
export async function savePart(env: Env, cfg: AppConfig, who: Who, input: { name: string; dxf: string; source: PartSource; sourceRef?: string | null; facts?: PartFacts }): Promise<PartDto> {
  const bytes = enc.encode(input.dxf);
  if (!bytes.length) throw new ApiError(400, "bad_request", "The DXF is empty.");
  if (bytes.length > MAX_DXF_BYTES) throw new ApiError(400, "bad_request", "That DXF is over 8 MB.");
  const name = safeFileName(input.name.replace(/\.dxf$/i, ""));
  const sha = await sha256Bytes(bytes);
  const existing = await env.DB.prepare("SELECT * FROM cam_parts WHERE sha256 = ?1").bind(sha).first<PartRow>();
  if (existing) {
    if (existing.body_removed_at !== null) {
      await kv(env).put(`part/${existing.id}`, bytes);
      await env.DB.prepare("UPDATE cam_parts SET body_removed_at = NULL WHERE id = ?1").bind(existing.id).run();
      existing.body_removed_at = null;
      await enforceLimit(env, cfg);
    }
    return partDto(existing);
  }
  let facts = input.facts;
  if (!facts) {
    const o = await outlineOf(env, input.dxf, name);
    facts = { width: o.width, height: o.height, numHoles: o.num_holes, numPockets: o.num_pockets };
  }
  const row: PartRow = {
    id: newId("cp"),
    name,
    source: input.source,
    source_ref: input.sourceRef ?? null,
    sha256: sha,
    bytes: bytes.length,
    width: facts.width,
    height: facts.height,
    num_holes: facts.numHoles,
    num_pockets: facts.numPockets,
    created_by: who.email,
    created_by_name: who.name,
    created_at: Date.now(),
    body_removed_at: null,
  };
  await kv(env).put(`part/${row.id}`, bytes);
  await insertPartStmt(env, row).run();
  await enforceLimit(env, cfg);
  return partDto(row);
}

function insertPartStmt(env: Env, row: PartRow): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO cam_parts (id, name, source, source_ref, sha256, bytes, width, height, num_holes, num_pockets, created_by, created_by_name, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
  ).bind(row.id, row.name, row.source, row.source_ref, row.sha256, row.bytes, row.width, row.height, row.num_holes, row.num_pockets, row.created_by, row.created_by_name, row.created_at);
}

/**
 * savePart for every new part of a job, in a constant number of D1 round trips (#36): one read
 * of the drawings already stored, one batch of inserts and restores, and one storage cleanup at
 * the end. Same rules as savePart: a drawing (by SHA-256) is stored once, also when it appears
 * twice in the job, and a stored one whose body cleanup removed gets it back. Each new or
 * restored body is still one KV put (every part has its own key). Returns the part ids in order.
 */
async function savePartsForJob(env: Env, cfg: AppConfig, who: Who, inputs: { name: string; dxf: string; source: PartSource; facts: PartFacts }[]): Promise<string[]> {
  if (!inputs.length) return [];
  const prepared = [];
  for (const input of inputs) {
    const bytes = enc.encode(input.dxf);
    if (!bytes.length) throw new ApiError(400, "bad_request", "The DXF is empty.");
    if (bytes.length > MAX_DXF_BYTES) throw new ApiError(400, "bad_request", "That DXF is over 8 MB.");
    prepared.push({ input, bytes, name: safeFileName(input.name.replace(/\.dxf$/i, "")), sha: await sha256Bytes(bytes) });
  }
  const shas = [...new Set(prepared.map((p) => p.sha))];
  const { results } = await env.DB.prepare(`SELECT * FROM cam_parts WHERE sha256 IN (${shas.map((_, i) => `?${i + 1}`).join(",")})`)
    .bind(...shas)
    .all<PartRow>();
  const bySha = new Map(results.map((r) => [r.sha256, r]));
  const store = kv(env);
  const stmts: D1PreparedStatement[] = [];
  let changed = false;
  const ids: string[] = [];
  for (const p of prepared) {
    const existing = bySha.get(p.sha);
    if (existing) {
      if (existing.body_removed_at !== null) {
        await store.put(`part/${existing.id}`, p.bytes);
        stmts.push(env.DB.prepare("UPDATE cam_parts SET body_removed_at = NULL WHERE id = ?1").bind(existing.id));
        existing.body_removed_at = null;
        changed = true;
      }
      ids.push(existing.id);
      continue;
    }
    const row: PartRow = {
      id: newId("cp"),
      name: p.name,
      source: p.input.source,
      source_ref: null,
      sha256: p.sha,
      bytes: p.bytes.length,
      width: p.input.facts.width,
      height: p.input.facts.height,
      num_holes: p.input.facts.numHoles,
      num_pockets: p.input.facts.numPockets,
      created_by: who.email,
      created_by_name: who.name,
      created_at: Date.now(),
      body_removed_at: null,
    };
    await store.put(`part/${row.id}`, p.bytes);
    stmts.push(insertPartStmt(env, row));
    bySha.set(p.sha, row);
    changed = true;
    ids.push(row.id);
  }
  if (stmts.length) await env.DB.batch(stmts);
  if (changed) await enforceLimit(env, cfg);
  return ids;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export async function listJobs(env: Env, opts: { limit?: number; before?: number } = {}): Promise<JobDto[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const rows = await env.DB.prepare("SELECT * FROM cam_jobs WHERE created_at < ?1 ORDER BY created_at DESC, rowid DESC LIMIT ?2")
    .bind(opts.before ?? Number.MAX_SAFE_INTEGER, limit)
    .all<JobRow>();
  return jobDtos(env, rows.results);
}

export async function getJob(env: Env, id: string): Promise<JobDto> {
  const row = await env.DB.prepare("SELECT * FROM cam_jobs WHERE id = ?1").bind(id).first<JobRow>();
  if (!row) throw new ApiError(404, "not_found", "Job not found.");
  return (await jobDtos(env, [row]))[0];
}

async function fileRow(env: Env, id: string): Promise<FileRow> {
  const row = await env.DB.prepare("SELECT * FROM cam_files WHERE id = ?1").bind(id).first<FileRow>();
  if (!row) throw new ApiError(404, "not_found", "File not found.");
  return row;
}

/** A stored file's bytes. 410 if cleanup removed it. */
export async function getFile(env: Env, id: string): Promise<{ file: JobFileDto; jobId: string; contentType: string; bytes: Uint8Array }> {
  const row = await fileRow(env, id);
  const body = row.removed_at === null ? await kv(env).get(`file/${id}`, "arrayBuffer") : null;
  if (!body) throw new ApiError(410, "file_removed", "This file was removed to free space. Generate the job again to get it back.");
  return { file: fileDto(row), jobId: row.job_id, contentType: row.content_type, bytes: new Uint8Array(body) };
}

/** The G-code programs of a job that still have their text, in run order. */
export async function jobPrograms(env: Env, jobId: string): Promise<{ file: JobFileDto; gcode: string }[]> {
  const rows = await env.DB.prepare("SELECT * FROM cam_files WHERE job_id = ?1 AND kind = 'gcode' ORDER BY created_at, rowid").bind(jobId).all<FileRow>();
  const out: { file: JobFileDto; gcode: string }[] = [];
  for (const r of rows.results) {
    if (r.removed_at !== null) continue;
    const body = await kv(env).get(`file/${r.id}`, "arrayBuffer");
    if (body) out.push({ file: fileDto(r), gcode: dec.decode(body) });
  }
  return out;
}

/** Store a rendered image for a job (cached by `role`, its cache key), replacing an older one. */
export async function saveRender(env: Env, cfg: AppConfig, jobId: string, role: string, filename: string, png: Uint8Array, contentType = "image/png"): Promise<JobFileDto> {
  const old = await env.DB.prepare("SELECT id FROM cam_files WHERE job_id = ?1 AND kind = 'render' AND role = ?2").bind(jobId, role).all<{ id: string }>();
  for (const o of old.results) {
    await kv(env).delete(`file/${o.id}`);
    await env.DB.prepare("DELETE FROM cam_files WHERE id = ?1").bind(o.id).run();
  }
  const id = newId("cf");
  await kv(env).put(`file/${id}`, png);
  await env.DB.prepare("INSERT INTO cam_files (id, job_id, kind, role, filename, content_type, bytes, created_at) VALUES (?1, ?2, 'render', ?3, ?4, ?5, ?6, ?7)")
    .bind(id, jobId, role, safeFileName(filename, "render"), contentType, png.length, Date.now())
    .run();
  await enforceLimit(env, cfg, jobId);
  return fileDto(await fileRow(env, id));
}

/** A cached render for a job, if it is still stored. */
export async function findRender(env: Env, jobId: string, role: string): Promise<Uint8Array | null> {
  const row = await env.DB.prepare("SELECT id FROM cam_files WHERE job_id = ?1 AND kind = 'render' AND role = ?2 AND removed_at IS NULL").bind(jobId, role).first<{ id: string }>();
  if (!row) return null;
  const body = await kv(env).get(`file/${row.id}`, "arrayBuffer");
  return body ? new Uint8Array(body) : null;
}

/** Split "outputUnits" and friends into the Worker's request fields. */
function workerRequest<E extends Record<string, unknown>>(input: JobInput, parts: { name: string; dxf: string; place_x: number; place_y: number; rotation: number; mirror: boolean }[], extra: E) {
  return {
    mode: input.mode ?? "2d",
    machine_id: input.machineId || undefined,
    material: input.material ?? "plywood",
    thickness: input.thickness,
    tool_diameter: input.toolDiameter,
    tab_spacing: input.tabSpacing,
    tabs: input.mode === "tube" ? undefined : input.tabs,
    cutouts: input.cutouts,
    output_units: input.outputUnits ?? "machine",
    split: !!input.split,
    skim: input.split && input.skim?.enabled ? { enabled: true, depth: input.skim.depth, position: input.skim.position ?? "first" } : undefined,
    tube: input.tube ? { height: input.tube.height, square_end: !!input.tube.squareEnd, cut_to_length: !!input.tube.cutToLength } : undefined,
    name: input.name,
    parts,
    ...extra,
  };
}

interface ResolvedPart {
  name: string;
  dxf: string;
  partId: string | null;
  place_x: number;
  place_y: number;
  rotation: number;
  mirror: boolean;
}

/** A job ready to generate: its parts as DXF text and the complete request for the generator. */
export interface PreparedJob {
  name: string;
  resolved: ResolvedPart[];
  /** The request for cam_core.generate (config, parts, settings, who and when). */
  request: Record<string, unknown> & { mode: string; split: boolean; skim?: unknown; parts: unknown[] };
}

/**
 * Turn a job request into the complete request for the generator: stored parts are read
 * back as DXF text, and the team config, the maker's name and the time are filled in.
 * Nothing is generated or stored.
 */
export async function prepareJob(env: Env, cfg: AppConfig, who: Who, input: JobInput, source: JobSource): Promise<PreparedJob> {
  if (camMode(env) === "none") throw notSetUp(env);
  if (!Array.isArray(input.parts) || !input.parts.length) throw new ApiError(400, "bad_request", "The job has no parts.");
  if (input.parts.length > MAX_JOB_PARTS) throw new ApiError(400, "bad_request", `A job can hold at most ${MAX_JOB_PARTS} parts.`);

  // Resolve every part to DXF text: stored parts from KV, new ones from the request.
  const resolved: { name: string; dxf: string; partId: string | null; place_x: number; place_y: number; rotation: number; mirror: boolean }[] = [];
  for (const [i, p] of input.parts.entries()) {
    const place = { place_x: Number(p.placeX ?? 0), place_y: Number(p.placeY ?? 0), rotation: Number(p.rotation ?? 0), mirror: !!p.mirror };
    if (![place.place_x, place.place_y, place.rotation].every(Number.isFinite)) throw new ApiError(400, "bad_request", `Part ${i + 1}: placement must be numbers.`);
    if (p.partId) {
      const { part, dxf } = await getPartDxf(env, p.partId);
      resolved.push({ name: p.name?.trim() || part.name, dxf, partId: part.id, ...place });
    } else if (typeof p.dxf === "string" && p.dxf.trim()) {
      if (enc.encode(p.dxf).length > MAX_DXF_BYTES) throw new ApiError(400, "bad_request", `Part ${i + 1}: that DXF is over 8 MB.`);
      resolved.push({ name: safeFileName((p.name ?? `part ${i + 1}`).replace(/\.dxf$/i, "")), dxf: p.dxf, partId: null, ...place });
    } else {
      throw new ApiError(400, "bad_request", `Part ${i + 1}: give a stored part id or DXF text.`);
    }
  }

  const timestamp = input.timestamp && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(input.timestamp) ? input.timestamp : DateTime.now().setZone(cfg.timezone).toFormat("yyyy-LL-dd HH:mm:ss");
  const person = displayName(who);
  const name = safeFileName(input.name?.trim() || (resolved.length === 1 ? resolved[0].name : "job"), "job");
  const request = workerRequest(
    { ...input, name },
    resolved.map(({ partId: _partId, ...p }) => p),
    {
      config_yaml: await getCamYaml(env),
      timestamp,
      user_name: person,
      header_note: source === "claude" ? `Generated via Claude connector by ${person}, check the preview before running` : undefined,
    },
  );
  return { name, resolved, request };
}

/**
 * Generate a job with the windup-cam service and store it: the parts (by content), the job
 * record and its program(s). Throws a 400 ApiError (code cam_rejected, extra.partErrors)
 * when the generator refuses the request; nothing is stored then.
 */
export async function runJob(env: Env, cfg: AppConfig, who: Who, input: JobInput, source: JobSource): Promise<JobResult> {
  if (camMode(env) === "none") throw notSetUp(env);
  if (camMode(env) !== "worker") throw needsService("Generating on the server");
  const prepared = await prepareJob(env, cfg, who, input, source);
  const out = await camCall<WorkerGenerate>(env, "/v1/generate", prepared.request);
  if (!out.ok) throw new ApiError(400, "cam_rejected", out.error, { partErrors: out.errors ?? [] });
  return persistJob(env, cfg, who, source, "worker", prepared, out);
}

/**
 * Browser mode: store a job whose program the signed-in person's browser computed from the
 * request prepareJob gave it. The result is checked for shape, size and that it answers this
 * request; it is never accepted while the windup-cam service is available.
 */
/**
 * `engineVersion`: the version of the engine bundle the browser generated with, as the page it
 * loaded told it. It must be the bundle published now: a tab left open across an engine update
 * still runs the old generator (a fix in the new one would be missing from its programs), so
 * its result is refused and the person reloads. The version is kept with the job.
 */
export async function storeBrowserJob(env: Env, cfg: AppConfig, who: Who, input: JobInput, result: unknown, engineVersion?: unknown): Promise<JobResult> {
  if (camMode(env) === "none") throw notSetUp(env);
  if (camMode(env) !== "browser") throw new ApiError(409, "not_browser_mode", "This dashboard generates on the server; programs computed in a browser are not accepted.");
  const manifest = await engineManifest(env);
  if (!manifest) throw notSetUp(env);
  if (typeof engineVersion !== "string" || engineVersion !== manifest.version) {
    throw new ApiError(409, "engine_changed", "Windup CAM was updated after this page was opened, so this program was made by an old version and was not saved. Reload the page and generate again.");
  }
  const prepared = await prepareJob(env, cfg, who, input, "web");
  const out = checkBrowserResult(result, prepared.request);
  return persistJob(env, cfg, who, "web", "browser", prepared, out, manifest.version);
}

async function persistJob(
  env: Env,
  cfg: AppConfig,
  who: Who,
  source: JobSource,
  engine: "worker" | "browser",
  prepared: PreparedJob,
  out: WorkerGenerate,
  engineVersion?: string,
): Promise<JobResult> {
  const { name, resolved } = prepared;
  const request = prepared.request;

  // Store the new parts (all at once, #36). Sizes and feature counts come from the generator's answer when it gave them.
  const fresh: { index: number; name: string; dxf: string; source: PartSource; facts: PartFacts }[] = [];
  for (const [i, p] of resolved.entries()) {
    if (p.partId) continue;
    const info = out.parts?.find((x) => x.index === i);
    const facts = info
      ? { width: info.bbox.maxX - info.bbox.minX, height: info.bbox.maxY - info.bbox.minY, numHoles: info.num_holes, numPockets: info.num_pockets }
      : { width: null, height: null, numHoles: null, numPockets: null };
    fresh.push({ index: i, name: p.name, dxf: p.dxf, source: source === "claude" ? "claude" : "upload", facts });
  }
  const freshIds = await savePartsForJob(env, cfg, who, fresh);
  const partIds: string[] = resolved.map((p) => p.partId ?? "");
  fresh.forEach((f, k) => (partIds[f.index] = freshIds[k]));

  const jobId = newId("cj");
  const now = Date.now();
  const { config_yaml: _yaml, parts: _parts, user_name: _user, header_note: _note, ...stored } = request;
  const settings = { ...stored, resolved: out.settings, ...(engineVersion ? { engine_version: engineVersion } : {}) };
  const stmts: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO cam_jobs (id, name, mode, machine_id, machine_name, material, output_units, split, skim, settings, warnings, cycle_time_seconds, stock_width, stock_height, source, created_by, created_by_name, created_at, engine)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)`,
    ).bind(
      jobId,
      name,
      out.mode,
      out.settings.machine_id,
      out.settings.machine_name,
      out.settings.material,
      out.output_units,
      out.split ? 1 : 0,
      request.skim ? 1 : 0,
      JSON.stringify(settings),
      JSON.stringify(out.warnings),
      out.cycle_time_seconds,
      out.stock?.width ?? null,
      out.stock?.height ?? null,
      source,
      who.email,
      who.name,
      now,
      engine,
    ),
  ];
  resolved.forEach((p, i) => {
    stmts.push(
      env.DB.prepare("INSERT INTO cam_job_parts (job_id, idx, part_id, name, place_x, place_y, rotation, mirror) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)").bind(jobId, i, partIds[i], p.name, p.place_x, p.place_y, p.rotation, p.mirror ? 1 : 0),
    );
  });
  const programs: JobResult["programs"] = [];
  for (const [i, p] of out.programs.entries()) {
    const fileId = newId("cf");
    const bytes = enc.encode(p.gcode);
    await kv(env).put(`file/${fileId}`, bytes);
    stmts.push(
      env.DB.prepare("INSERT INTO cam_files (id, job_id, kind, role, filename, content_type, bytes, total_lines, created_at) VALUES (?1, ?2, 'gcode', ?3, ?4, 'text/plain; charset=utf-8', ?5, ?6, ?7)").bind(
        fileId,
        jobId,
        p.role,
        safeFileName(p.filename, "program.nc"),
        bytes.length,
        p.total_lines,
        now + i, // keeps run order when sorted by created_at
      ),
    );
    programs.push({ fileId, role: p.role, filename: safeFileName(p.filename, "program.nc"), gcode: p.gcode, cycleTime: p.cycle_time, cycleTimeSeconds: p.cycle_time_seconds });
  }
  await env.DB.batch(stmts);
  await audit(env, who.email, "cam.job", { job: jobId, name, source, engine, mode: out.mode, machine: out.settings.machine_id, units: out.output_units, split: out.split, parts: resolved.length });
  await enforceLimit(env, cfg, jobId);

  return {
    job: await getJob(env, jobId),
    programs,
    outputUnits: out.output_units,
    warnings: out.warnings,
    cycleTime: out.cycle_time,
    cycleTimeSeconds: out.cycle_time_seconds,
    stock: out.stock,
    parts: out.parts,
  };
}

/** The job request that makes a stored job again, from its parts and settings. */
export async function jobInputOf(env: Env, jobId: string): Promise<JobInput> {
  const job = await getJob(env, jobId);
  if (!job.canRegenerate) throw new ApiError(409, "parts_removed", "A part of this job no longer has its DXF, so it can't be generated again. Add the part again and make a new job.");
  const s = job.settings as Record<string, any>;
  const input: JobInput = {
    name: job.name,
    mode: job.mode,
    machineId: s.machine_id ?? job.machineId ?? undefined,
    material: s.material ?? job.material ?? undefined,
    thickness: s.thickness,
    toolDiameter: s.tool_diameter,
    tabSpacing: s.tab_spacing,
    tabs: typeof s.tabs === "boolean" ? s.tabs : undefined,
    cutouts: s.cutouts ?? undefined,
    outputUnits: s.output_units ?? "machine",
    split: !!s.split,
    skim: s.skim ? { enabled: true, depth: s.skim.depth, position: s.skim.position } : undefined,
    tube: s.tube ? { height: s.tube.height, squareEnd: !!s.tube.square_end, cutToLength: !!s.tube.cut_to_length } : undefined,
    parts: job.parts.map((p) => ({ partId: p.partId, name: p.name, placeX: p.placeX, placeY: p.placeY, rotation: p.rotation, mirror: p.mirror })),
  };
  return input;
}

/** Generate a stored job again with the windup-cam service (a new job; the old one is kept). */
export async function regenerateJob(env: Env, cfg: AppConfig, who: Who, jobId: string, source: JobSource = "web"): Promise<JobResult> {
  return runJob(env, cfg, who, await jobInputOf(env, jobId), source);
}

// ---------------------------------------------------------------------------
// Google Drive
// ---------------------------------------------------------------------------

export const driveEnabled = (cfg: AppConfig) => !!cfg.cam.drive_folder_id.trim();

/**
 * Save a job's program to the configured Shared Drive folder, with the dashboard's service
 * account. Copies in Drive are never touched by cleanup.
 */
export async function saveToDrive(env: Env, cfg: AppConfig, who: Who, fileId: string): Promise<{ filename: string; driveFileId: string }> {
  if (!driveEnabled(cfg)) throw new ApiError(409, "drive_off", "Saving to Drive is off until an admin sets the CAM Drive folder in Settings.");
  const { file, bytes } = await getFile(env, fileId);
  if (file.kind !== "gcode") throw new ApiError(400, "bad_request", "Only G-code programs are saved to Drive.");
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const driveFileId = await uploadToDrive(env, cfg.cam.drive_folder_id.trim(), file.filename, "text/plain", buffer);
  await env.DB.prepare("UPDATE cam_files SET drive_file_id = ?2, drive_saved_at = ?3 WHERE id = ?1").bind(fileId, driveFileId, Date.now()).run();
  await audit(env, who.email, "cam.drive_save", { file: fileId, name: file.filename });
  return { filename: file.filename, driveFileId };
}

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

export async function camMeta(env: Env, cfg: AppConfig, who: Who, missing: string[]): Promise<CamMeta> {
  const usage = await storageUsage(env);
  const row = await env.DB.prepare("SELECT 1 AS x FROM cam_settings WHERE id = 1").first();
  const mode = camMode(env);
  const manifest = mode === "browser" ? await engineManifest(env) : null;
  if (mode === "browser" && !manifest) missing = [...missing, "the CAM engine bundle (build and upload it from the PenguinCAM repo: browser/README.md)"];
  return {
    ready: missing.length === 0,
    mode,
    engine: manifest ? { version: manifest.version, base: engineBase(manifest.version), worker: manifest.worker } : null,
    onshape: mode !== "none" && !!(env.ONSHAPE_CLIENT_ID && env.ONSHAPE_CLIENT_SECRET),
    missing: who.role === "admin" ? missing : [],
    isAdmin: who.role === "admin",
    driveEnabled: driveEnabled(cfg),
    storage: { ...usage, limitBytes: cfg.cam.storage_limit_mb * 1024 * 1024 },
    hasConfig: !!row,
  };
}
