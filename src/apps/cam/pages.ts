/**
 * The Windup CAM wizard, served under /cam/x (the dashboard SPA owns the rest of /cam).
 *
 * The wizard page and its scripts come from the windup-cam Worker; this file signs the user
 * in (mentors and admins only), and answers the calls the wizard makes in the shapes it
 * expects (PenguinCAM's own routes: /part-outline, /process-job, /process, /download,
 * /drive). Each generation is stored as a job, so it shows up in the job history.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { AppEnv } from "../../env";
import { ApiError, jsonErrorHandler, sameOriginOnly } from "../../api/http";
import { consumeOAuthState, createOAuthState, getSession, safeRedirect } from "../../auth/session";
import { resolveRole } from "../../auth/roles";
import { getConfig } from "../../config/load";
import { camMode, camStatic, camWizardPage, notSetUp } from "./service";
import { displayName, driveEnabled, getCamYaml, getPart, MAX_DXF_BYTES, outlineOf, prepareJob, runJob, saveToDrive, storeBrowserJob } from "./ops";
import { bootPage, engineBase, engineFile, engineManifest } from "./browser";
import { fileResponse, JobZ, jobZip, who } from "./api";
import type { JobInput, JobResult } from "./types";
import { authorizeUrl, connectWithCode, onshapeConfigured, panelHtml } from "./onshape";
import { base64urlEncode } from "../../lib/crypto";

type C = Context<AppEnv>;

export const camPages = new Hono<AppEnv>();
camPages.onError(jsonErrorHandler);
camPages.use("*", sameOriginOnly);

/**
 * The page Onshape shows in its right-hand panel. No sign-in: the dashboard's session cookie
 * is not sent inside Onshape's frame. The page holds a link to /cam/new and a small script that
 * adds the face selected in Onshape to that link; it reads nothing from the dashboard.
 */
camPages.get("/onshape/panel", (c) => {
  const nonce = base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  return new Response(panelHtml(c.env, c.req.query(), nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; frame-ancestors https://cad.onshape.com https://*.onshape.com`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
});

/** Staff only. A page load without a session goes to sign-in; anything else gets JSON. */
const staff: MiddlewareHandler<AppEnv> = async (c, next) => {
  const isPage = c.req.method === "GET" && /\/(wizard|onshape\/connect|onshape\/callback)$/.test(c.req.path);
  const s = await getSession(c, "google");
  if (!s) return isPage ? c.redirect(`/auth/google/login?redirect=${encodeURIComponent("/cam/new")}`) : c.json({ error: "unauthenticated", message: "Sign in again." }, 401);
  const role = await resolveRole(c.env, await getConfig(c.env), s.subject);
  if (!role) return isPage ? c.text("Your account is not on the dashboard access list.", 403) : c.json({ error: "forbidden", message: "Your account is not on the dashboard allowlist." }, 403);
  c.set("user", { email: s.subject, name: s.name, role });
  await next();
};
camPages.use("*", staff);

const ZIP_PREFIX = "zip-";

/** The wizard page. ?part=<id> (repeatable) opens it with stored parts already loaded. */
camPages.get("/wizard", async (c) => {
  const cfg = await getConfig(c.env);
  const preload: { name: string; url: string }[] = [];
  for (const id of (c.req.queries("part") ?? []).slice(0, 20)) {
    try {
      const part = await getPart(c.env, id);
      if (part.hasFile) preload.push({ name: part.name, url: `/api/cam/parts/${encodeURIComponent(part.id)}/dxf` });
    } catch {
      /* an unknown id is skipped */
    }
  }
  const wizard = {
    config_yaml: await getCamYaml(c.env),
    api_base: "/cam/x",
    static_base: "/cam/x/static",
    brand: "Windup CAM",
    theme: "dark",
    user_name: displayName(who(c)),
    drive_enabled: driveEnabled(cfg),
    preload_parts: preload,
  };
  let html: string;
  if (camMode(c.env) === "worker") {
    html = await camWizardPage(c.env, wizard);
  } else {
    // Browser mode: a small page that starts the engine in this browser, asks it for the
    // same wizard page, and answers the wizard's generate calls with it (/cam-boot.js).
    const manifest = await engineManifest(c.env);
    if (!manifest) throw camMode(c.env) === "none" ? notSetUp(c.env) : new ApiError(503, "cam_not_set_up", "Windup CAM is not set up yet: the CAM engine bundle has not been uploaded. See docs/CAM_PLAN.md.");
    const base = engineBase(manifest.version);
    html = bootPage({ engineBase: base, worker: manifest.worker, version: manifest.version, wizard: { ...wizard, static_base: base } });
  }
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Shown inside the dashboard's own /cam page, never on another site.
      "content-security-policy": "frame-ancestors 'self'",
      "x-frame-options": "SAMEORIGIN",
      "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin",
    },
  });
});

camPages.get("/static/:file", async (c) => camStatic(c.env, c.req.param("file")));

/** The in-browser engine bundle (browser mode). The version segment only defeats stale caches. */
camPages.get("/engine/:version/:file", async (c) => engineFile(c.env, c.req.param("version"), c.req.param("file")));

// ---------------------------------------------------------------------------
// Onshape: connect an account (OAuth)
// ---------------------------------------------------------------------------

/** Where to return to after connecting: a page of this app only. */
const backTo = (path: string | null | undefined) => {
  const p = safeRedirect(path, "/cam/new");
  return p.startsWith("/cam") ? p : "/cam/new";
};
const withFlag = (path: string, flag: string) => `${path}${path.includes("?") ? "&" : "?"}onshape_result=${flag}`;

/** Start connecting: send the person to Onshape to approve read access to their documents. */
camPages.get("/onshape/connect", async (c) => {
  const back = backTo(c.req.query("redirect"));
  if (!onshapeConfigured(c.env)) return c.redirect(withFlag(back, "not_set_up"));
  // The state is tied to the person who started, so someone else's browser can't finish it.
  const state = await createOAuthState(c.env, "cam-onshape", back, who(c).email);
  return c.redirect(authorizeUrl(c.env, state));
});

camPages.get("/onshape/callback", async (c) => {
  const saved = await consumeOAuthState(c.env, c.req.query("state") ?? "", "cam-onshape");
  const back = backTo(saved?.redirect);
  const code = c.req.query("code");
  if (!saved || saved.nonce !== who(c).email) return c.redirect(withFlag(back, "expired"));
  if (c.req.query("error") || !code) return c.redirect(withFlag(back, "declined"));
  try {
    await connectWithCode(c.env, who(c), code);
  } catch (e) {
    console.error("Onshape connect failed", e instanceof ApiError ? e.message : e);
    return c.redirect(withFlag(back, "failed"));
  }
  return c.redirect(withFlag(back, "connected"));
});

// ---------------------------------------------------------------------------
// The wizard's own calls
// ---------------------------------------------------------------------------

async function form(c: C): Promise<FormData> {
  try {
    return await c.req.raw.formData();
  } catch {
    throw new ApiError(400, "bad_request", "Send the request as multipart form data.");
  }
}

async function dxfText(f: File | string | null, label: string): Promise<{ name: string; dxf: string }> {
  if (!f || typeof f === "string") throw new ApiError(400, "bad_request", `${label}: no file was attached.`);
  if (!/\.dxf$/i.test(f.name)) throw new ApiError(400, "bad_request", `${f.name} is not a DXF file.`);
  if (f.size > MAX_DXF_BYTES) throw new ApiError(400, "bad_request", `${f.name} is over 8 MB.`);
  return { name: f.name.replace(/\.dxf$/i, ""), dxf: await f.text() };
}

/** The wizard reads errors as {error, details} or {success:false, part_errors}. */
function wizardError(c: C, e: unknown): Response {
  if (e instanceof ApiError) {
    const partErrors = (e.extra.partErrors as { part_index: number | null; name: string | null; error: string }[] | undefined) ?? [];
    if (e.code === "cam_rejected") return c.json({ success: false, error: e.message, details: partErrors.map((p) => p.error).join("\n") || e.message, part_errors: partErrors.length ? partErrors : [{ part_index: null, name: null, error: e.message }] }, 400);
    return c.json({ success: false, error: e.message, details: e.message, part_errors: [{ part_index: null, name: null, error: e.message }] }, e.status);
  }
  throw e;
}

/** A stored job in the response shape the wizard's showResult() reads. */
function wizardResult(r: JobResult) {
  const programs = r.programs.map((p) => ({ role: p.role, name: p.filename, filename: p.fileId, gcode: p.gcode, cycle_time: p.cycleTime, cycle_time_seconds: p.cycleTimeSeconds }));
  const many = programs.length > 1;
  return {
    success: true,
    job_id: r.job.id,
    // One download for a split pair (a zip); otherwise the program itself.
    filename: many ? `${ZIP_PREFIX}${r.job.id}` : programs[0].filename,
    gcode: programs.map((p) => p.gcode).join("\n"),
    ...(many ? { programs, split: true } : {}),
    output_units: r.outputUnits,
    cycle_time: r.cycleTime,
    cycle_time_seconds: r.cycleTimeSeconds,
    stock: r.stock ?? undefined,
    parts: r.parts ?? undefined,
    warnings: r.warnings,
    console: "",
  };
}

camPages.post("/part-outline", async (c) => {
  try {
    const { name, dxf } = await dxfText((await form(c)).get("file"), "Part");
    const o = await outlineOf(c.env, dxf, name);
    return c.json({ success: true, name: o.name, width: o.width, height: o.height, outline: o.outline, holes: o.holes, inner: o.inner });
  } catch (e) {
    if (e instanceof ApiError) return c.json({ error: e.message }, e.status);
    throw e;
  }
});

/** The wizard's "inside cutouts" choice; anything else is the default. */
function cutoutMode(v: unknown): JobInput["cutouts"] {
  return v === "clear" || v === "contour" || v === "auto" ? v : undefined;
}

/** The job request in a /process-job form: 2D parts on a sheet. */
async function jobFormInput(c: C): Promise<JobInput> {
    const fd = await form(c);
    let job: any;
    try {
      job = JSON.parse(String(fd.get("job") ?? ""));
    } catch {
      throw new ApiError(400, "bad_request", "Missing or invalid job specification.");
    }
    const specs: any[] = Array.isArray(job?.parts) ? job.parts : [];
    if (!specs.length) throw new ApiError(400, "bad_request", "The job has no parts.");
    const parts: JobInput["parts"] = [];
    for (const [i, spec] of specs.entries()) {
      const { name, dxf } = await dxfText(fd.get(`file_${spec?.file_index ?? i}`), `Part ${i + 1}`);
      parts.push({ name: String(spec?.name || name), dxf, placeX: Number(spec?.place_x ?? 0), placeY: Number(spec?.place_y ?? 0), rotation: Number(spec?.rotation ?? 0), mirror: !!spec?.mirror });
    }
    const input: JobInput = {
      name: typeof job.name === "string" ? job.name : undefined,
      mode: "2d",
      machineId: job.machine_id || undefined,
      material: job.material || undefined,
      thickness: job.thickness,
      toolDiameter: job.tool_diameter,
      tabSpacing: job.tab_spacing,
      tabs: typeof job.tabs === "boolean" ? job.tabs : undefined,
      cutouts: cutoutMode(job.cutouts),
      outputUnits: job.output_units || "machine",
      split: !!job.split,
      skim: job.split && job.skim?.enabled ? { enabled: true, depth: job.skim.depth, position: job.skim.position } : undefined,
      timestamp: String(fd.get("timestamp") ?? "") || undefined,
      parts,
    };
    return input;
}

/** 2D jobs: one or more parts on a sheet, as one program or an interior/exterior pair. */
camPages.post("/process-job", async (c) => {
  try {
    return c.json(wizardResult(await runJob(c.env, await getConfig(c.env), who(c), await jobFormInput(c), "web")));
  } catch (e) {
    return wizardError(c, e);
  }
});

/** The job request in a /process form: a tube (one or two faces) or a 2.5D part. */
async function processFormInput(c: C): Promise<JobInput> {
    const fd = await form(c);
    const text = (k: string) => (typeof fd.get(k) === "string" ? String(fd.get(k)) : "");
    const first = await dxfText(fd.get("file"), "Part");
    const isTube = text("material").toLowerCase() === "aluminum_tube";
    const rotation = Number(text("rotation") || 0);
    const parts: JobInput["parts"] = [{ name: text("suggested_filename") || first.name, dxf: first.dxf, rotation }];
    const face2 = fd.get("file_face2");
    if (isTube && face2 && typeof face2 !== "string" && face2.name) {
      const second = await dxfText(face2, "Second face");
      parts.push({ name: second.name, dxf: second.dxf, rotation });
    }
    const input: JobInput = {
      name: text("suggested_filename") || first.name,
      mode: isTube ? "tube" : "2.5d",
      machineId: text("machine_id") || undefined,
      material: isTube ? "aluminum" : text("material") || undefined,
      thickness: text("thickness") ? Number(text("thickness")) : undefined,
      toolDiameter: text("tool_diameter") ? Number(text("tool_diameter")) : undefined,
      tabSpacing: text("tab_spacing") ? Number(text("tab_spacing")) : undefined,
      tabs: isTube || !text("tabs") ? undefined : text("tabs") === "1",
      cutouts: cutoutMode(text("cutouts")),
      outputUnits: (text("output_units") as JobInput["outputUnits"]) || "machine",
      tube: isTube ? { height: text("tube_height") ? Number(text("tube_height")) : undefined, squareEnd: text("square_end") === "1", cutToLength: text("cut_to_length") === "1" } : undefined,
      timestamp: text("timestamp") || undefined,
      parts,
    };
    return input;
}

/** Single-file jobs: tubes (one or two faces) and 2.5D parts. */
camPages.post("/process", async (c) => {
  try {
    return c.json(wizardResult(await runJob(c.env, await getConfig(c.env), who(c), await processFormInput(c), "web")));
  } catch (e) {
    return wizardError(c, e);
  }
});

// Browser mode. The wizard still posts the same forms; /cam-boot.js sends them here to be
// turned into a complete generate request, runs it in the engine, and posts the result back.

/** A wizard form (as for /process-job or /process) turned into a complete generate request. */
camPages.post("/prepare/:kind", async (c) => {
  try {
    const input = c.req.param("kind") === "process" ? await processFormInput(c) : await jobFormInput(c);
    const prepared = await prepareJob(c.env, await getConfig(c.env), who(c), input, "web");
    return c.json({ success: true, input, request: prepared.request });
  } catch (e) {
    return wizardError(c, e);
  }
});

/** Store what the browser computed for a prepared job; answers in the wizard's shape. */
camPages.post("/store-job", async (c) => {
  try {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      throw new ApiError(400, "bad_request", "The request body must be JSON.");
    }
    const input = JobZ.safeParse(body?.input);
    if (!input.success) throw new ApiError(400, "bad_request", "The job that came back with the program is not valid.");
    return c.json(wizardResult(await storeBrowserJob(c.env, await getConfig(c.env), who(c), input.data, body?.result, body?.engineVersion)));
  } catch (e) {
    return wizardError(c, e);
  }
});

/** Download a program by its file id, or a job's programs as a zip ("zip-<job id>"). */
camPages.get("/download/:token", async (c) => {
  const token = c.req.param("token");
  return token.startsWith(ZIP_PREFIX) ? jobZip(c, token.slice(ZIP_PREFIX.length)) : fileResponse(c, token);
});

/** Drive uses the dashboard's service account, so there is no per-user Google sign-in step. */
camPages.get("/drive/status", async (c) => c.json({ enabled: driveEnabled(await getConfig(c.env)), authenticated: true }));

camPages.post("/drive/upload/:token", async (c) => {
  try {
    const saved = await saveToDrive(c.env, await getConfig(c.env), who(c), c.req.param("token"));
    return c.json({ success: true, message: `Saved ${saved.filename} to Google Drive.` });
  } catch (e) {
    if (e instanceof ApiError) return c.json({ success: false, message: e.message }, e.status);
    console.error("cam drive upload failed", e);
    return c.json({ success: false, message: "Could not save to Google Drive. Check that the service account can write to the CAM folder." }, 502);
  }
});

/** The machine is sent with every job, so there is nothing to remember here. */
camPages.post("/set-machine", (c) => c.json({ ok: true }));
