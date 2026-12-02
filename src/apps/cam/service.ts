/**
 * Client for the windup-cam Python Worker (WHS-FRC-3467/PenguinCAM, worker/), reached through
 * the service binding `CAM`. That Worker is stateless: DXF and settings in, G-code out. It has
 * no public URL, so the hostname below is only a label.
 */
import type { Env } from "../../env";
import { ApiError } from "../../api/http";
import type { WorkerError } from "./types";

const ORIGIN = "https://windup-cam.internal";

/** What is missing before Windup CAM can run, in words an admin can act on. */
export function camMissing(env: Env): string[] {
  const missing: string[] = [];
  if (!env.CAM) missing.push("the CAM service binding (CAM, the windup-cam Worker)");
  if (!env.CAM_FILES) missing.push("the file store (KV namespace CAM_FILES)");
  return missing;
}

export const camReady = (env: Env) => camMissing(env).length === 0;

export function notSetUp(env: Env): ApiError {
  return new ApiError(503, "cam_not_set_up", `Windup CAM is not set up yet: missing ${camMissing(env).join(" and ")}. See docs/CAM_PLAN.md.`);
}

function service(env: Env): Fetcher {
  if (!env.CAM) throw notSetUp(env);
  return env.CAM;
}

/**
 * POST JSON to the CAM Worker. A 400 with {ok:false} is a normal answer (a request the user
 * can fix) and is returned; anything else that is not JSON becomes a 502.
 */
export async function camCall<T extends { ok: true }>(env: Env, path: string, body: unknown): Promise<T | WorkerError> {
  let res: Response;
  try {
    res = await service(env).fetch(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    console.error("CAM service call failed", path, e);
    throw new ApiError(502, "cam_unreachable", "The CAM service did not answer. Try again in a moment.");
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* handled below */
  }
  if (!data || typeof data !== "object" || typeof (data as { ok?: unknown }).ok !== "boolean") {
    console.error("CAM service gave an unexpected answer", path, res.status);
    throw new ApiError(502, "cam_bad_answer", `The CAM service gave an unexpected answer (${res.status}).`);
  }
  if (res.status >= 500) {
    throw new ApiError(502, "cam_failed", (data as WorkerError).error || "The CAM service had a problem.");
  }
  return data as T | WorkerError;
}

/** camCall, but a {ok:false} answer becomes a 400 ApiError carrying the per-part errors. */
export async function camCallOrThrow<T extends { ok: true }>(env: Env, path: string, body: unknown): Promise<T> {
  const out = await camCall<T>(env, path, body);
  if (!out.ok) throw new ApiError(400, "cam_rejected", out.error, { partErrors: out.errors ?? [] });
  return out;
}

/** The wizard page (HTML), rendered by the CAM Worker for a config and path prefix. */
export async function camWizardPage(env: Env, body: unknown): Promise<string> {
  const res = await service(env).fetch(`${ORIGIN}/v1/wizard`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    let message = `The CAM service could not build the page (${res.status}).`;
    try {
      message = ((await res.json()) as WorkerError).error || message;
    } catch {
      /* keep the default */
    }
    throw new ApiError(res.status === 400 ? 400 : 502, "cam_wizard_failed", message);
  }
  return res.text();
}

/** A static file of the wizard (script or stylesheet) from the CAM Worker's assets. */
export async function camStatic(env: Env, file: string): Promise<Response> {
  if (!/^[A-Za-z0-9_.-]+$/.test(file)) return new Response("Not found", { status: 404 });
  const res = await service(env).fetch(`${ORIGIN}/static/${file}`);
  if (!res.ok) return new Response("Not found", { status: 404 });
  const headers = new Headers();
  headers.set("content-type", res.headers.get("content-type") ?? "application/octet-stream");
  // Short cache: the files change only when the CAM Worker is redeployed.
  headers.set("cache-control", "private, max-age=300");
  headers.set("x-content-type-options", "nosniff");
  return new Response(res.body, { status: 200, headers });
}
