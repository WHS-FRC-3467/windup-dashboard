/**
 * Windup CAM: Onshape. Each staff member connects their own Onshape account once (OAuth);
 * the dashboard keeps their tokens, encrypted. In service mode a fresh access token goes to the
 * windup-cam Worker for each import, which runs PenguinCAM's Onshape client and stores nothing;
 * in browser mode this Worker makes the same two Onshape requests itself. Either way a part can
 * come from a face picked in the panel inside Onshape. See docs/CAM_PLAN.md.
 *
 * Needs the secrets ONSHAPE_CLIENT_ID and ONSHAPE_CLIENT_SECRET (an OAuth application made in
 * the Onshape developer portal, redirect URL `<PUBLIC_BASE_URL>/cam/x/onshape/callback`,
 * permission "read your documents"). Without them the Onshape features are hidden.
 */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError } from "../../api/http";
import { audit } from "../../auth/session";
import { base64urlDecode, base64urlEncode } from "../../lib/crypto";
import { camCall, camMode } from "./service";
import { getCamYaml, MAX_DXF_BYTES, savePart, type PartFacts, type Who } from "./ops";
import type { PartDto, WorkerError, WorkerOutline } from "./types";

const AUTHORIZE_URL = "https://oauth.onshape.com/oauth/authorize";
const TOKEN_URL = "https://oauth.onshape.com/oauth/token";
/** Read-only access to the person's documents. Nothing is ever written to Onshape. */
const SCOPE = "OAuth2Read";
/** Refresh this long before the access token expires. */
const REFRESH_SKEW_MS = 5 * 60_000;

/**
 * Onshape import works in both CAM modes (service: windup-cam asks Onshape; browser: this
 * Worker does), so it needs the Onshape OAuth application and a working CAM app.
 */
export const onshapeConfigured = (env: Env) => camMode(env) !== "none" && !!(env.ONSHAPE_CLIENT_ID && env.ONSHAPE_CLIENT_SECRET);
export const redirectUri = (env: Env) => `${env.PUBLIC_BASE_URL}/cam/x/onshape/callback`;

function needConfigured(env: Env): void {
  if (!onshapeConfigured(env)) throw new ApiError(503, "onshape_not_set_up", "Onshape import is not set up yet (the Onshape OAuth application's client id and secret are missing).");
}

export const reconnect = (message = "Connect your Onshape account to import parts.") => new ApiError(401, "onshape_reconnect", message);

// ---------------------------------------------------------------------------
// Token encryption
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

async function tokenKey(env: Env): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("windup-cam"), info: enc.encode("onshape-tokens-v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(env), enc.encode(text)));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv);
  out.set(cipher, iv.length);
  return base64urlEncode(out);
}

export async function unseal(env: Env, sealed: string): Promise<string> {
  const bytes = base64urlDecode(sealed);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await tokenKey(env), bytes.slice(12));
  return dec.decode(plain);
}

// ---------------------------------------------------------------------------
// OAuth
// ---------------------------------------------------------------------------

export function authorizeUrl(env: Env, state: string): string {
  needConfigured(env);
  const q = new URLSearchParams({ response_type: "code", client_id: env.ONSHAPE_CLIENT_ID!, redirect_uri: redirectUri(env), scope: SCOPE, state });
  return `${AUTHORIZE_URL}?${q}`;
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

async function tokenRequest(env: Env, form: Record<string, string>): Promise<TokenAnswer | null> {
  const basic = btoa(`${env.ONSHAPE_CLIENT_ID}:${env.ONSHAPE_CLIENT_SECRET}`);
  let res: Response;
  try {
    res = await fetch(TOKEN_URL, { method: "POST", headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams(form).toString() });
  } catch (e) {
    console.error("Onshape token request failed", e);
    throw new ApiError(502, "onshape_unreachable", "Could not reach Onshape. Try again in a moment.");
  }
  if (!res.ok) {
    // The body can name the reason; it never contains a token.
    console.error(`Onshape token request refused (${res.status})`, (await res.text()).slice(0, 200));
    return null;
  }
  const data = (await res.json()) as TokenAnswer;
  return data.access_token ? data : null;
}

async function store(env: Env, email: string, t: TokenAnswer, keepRefresh: string | null, firstConnect: boolean): Promise<void> {
  const now = Date.now();
  const refresh = t.refresh_token ?? keepRefresh;
  const expires = now + Math.max(60, t.expires_in ?? 3600) * 1000;
  await env.DB.prepare(
    `INSERT INTO cam_onshape_tokens (email, access_enc, refresh_enc, expires_at, connected_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
     ON CONFLICT(email) DO UPDATE SET access_enc = ?2, refresh_enc = ?3, expires_at = ?4, updated_at = ?5${firstConnect ? ", connected_at = ?5" : ""}`,
  )
    .bind(email, await seal(env, t.access_token!), refresh ? await seal(env, refresh) : null, expires, now)
    .run();
}

/** Finish the OAuth flow: trade the code for tokens and keep them for this person. */
export async function connectWithCode(env: Env, who: Who, code: string): Promise<void> {
  needConfigured(env);
  const t = await tokenRequest(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri(env) });
  if (!t) throw new ApiError(400, "onshape_refused", "Onshape did not accept the sign-in. Try connecting again.");
  await store(env, who.email, t, null, true);
  await audit(env, who.email, "cam.onshape_connect");
}

export async function disconnect(env: Env, who: Who): Promise<void> {
  await env.DB.prepare("DELETE FROM cam_onshape_tokens WHERE email = ?1").bind(who.email).run();
  await audit(env, who.email, "cam.onshape_disconnect");
}

export async function onshapeStatus(env: Env, who: Who): Promise<{ configured: boolean; connected: boolean; connectedAt: number | null }> {
  const row = onshapeConfigured(env) ? await env.DB.prepare("SELECT connected_at FROM cam_onshape_tokens WHERE email = ?1").bind(who.email).first<{ connected_at: number }>() : null;
  return { configured: onshapeConfigured(env), connected: !!row, connectedAt: row?.connected_at ?? null };
}

async function forget(env: Env, email: string): Promise<void> {
  await env.DB.prepare("DELETE FROM cam_onshape_tokens WHERE email = ?1").bind(email).run();
}

/**
 * A working access token for this person, refreshed when it is about to expire. Throws
 * `onshape_reconnect` (401) when they have not connected, or Onshape no longer accepts the
 * stored tokens (the dead tokens are then removed so the page offers Connect again).
 */
export async function accessTokenFor(env: Env, who: Who): Promise<string> {
  needConfigured(env);
  const row = await env.DB.prepare("SELECT access_enc, refresh_enc, expires_at FROM cam_onshape_tokens WHERE email = ?1").bind(who.email).first<{ access_enc: string; refresh_enc: string | null; expires_at: number }>();
  if (!row) throw reconnect();
  try {
    if (row.expires_at - REFRESH_SKEW_MS > Date.now()) return await unseal(env, row.access_enc);
    if (!row.refresh_enc) throw new Error("no refresh token");
    const refresh = await unseal(env, row.refresh_enc);
    const t = await tokenRequest(env, { grant_type: "refresh_token", refresh_token: refresh });
    if (!t) throw new Error("refresh refused");
    await store(env, who.email, t, refresh, false);
    return t.access_token!;
  } catch (e) {
    if (e instanceof ApiError) throw e; // Onshape unreachable: keep the tokens, try again later
    await forget(env, who.email);
    throw reconnect("Your Onshape connection has expired. Connect it again.");
  }
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------
//
// Service mode: windup-cam runs PenguinCAM's own Onshape client (cam_onshape.py).
// Browser mode: there is no server-side generator, so this Worker asks Onshape itself. That is
// two requests (the Part Studio's body details, then the face exported as a DXF), the same ones
// PenguinCAM makes; Onshape draws the DXF, so the Worker only waits and passes text on. The
// outline is worked out later by the browser engine when the wizard loads the part.

/** Onshape's ids for bodies and faces ("JHD", "JFC"). Also the shape of a face picked in the panel. */
export const ONSHAPE_ENTITY_ID = /^[A-Za-z0-9+/_-]{1,40}$/;
const M_TO_IN = 39.3701;
const ONSHAPE_API = "https://cad.onshape.com/api/v13";

interface WorkerOnshapeError extends WorkerError {
  code?: string;
}

interface WorkerOnshapeParts {
  ok: true;
  context: Record<string, string>;
  parts: { body_id: string; name: string; faces: number; planar_faces: number }[];
}

interface WorkerOnshapeImport extends WorkerOutline {
  dxf: string;
  thickness: number | null;
  body_id: string;
  face_id: string;
  context: Record<string, string>;
}

/** Only Part Studio links on cad.onshape.com; the query string and fragment are dropped. */
export function cleanOnshapeLink(link: string): string {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new ApiError(400, "bad_link", "That is not a link. Copy the address of the Part Studio tab from Onshape.");
  }
  if (u.protocol !== "https:" || u.hostname !== "cad.onshape.com") throw new ApiError(400, "bad_link", "That is not an Onshape link. Copy the address of the Part Studio tab from cad.onshape.com.");
  const m = /^\/documents\/(?:d\/)?([0-9a-f]{24})\/([wvm])\/([0-9a-f]{24})\/e\/([0-9a-f]{24})/i.exec(u.pathname);
  if (!m) throw new ApiError(400, "bad_link", "That Onshape link does not point at a tab in a document. Open the Part Studio and copy the address again.");
  return `https://cad.onshape.com/documents/${m[1]}/${m[2]}/${m[3]}/e/${m[4]}`;
}

function checkIds(bodyId?: string, faceId?: string): void {
  if (bodyId !== undefined && !ONSHAPE_ENTITY_ID.test(bodyId)) throw new ApiError(400, "bad_request", "That is not an Onshape part id.");
  if (faceId !== undefined && !ONSHAPE_ENTITY_ID.test(faceId)) throw new ApiError(400, "bad_request", "That is not an Onshape face id.");
}

/** Through windup-cam (service mode). */
async function onshapeCall<T extends { ok: true }>(env: Env, who: Who, path: string, body: Record<string, unknown>): Promise<T> {
  const access_token = await accessTokenFor(env, who);
  const out = (await camCall<T>(env, path, { ...body, access_token })) as T | WorkerOnshapeError;
  if (!out.ok) {
    if (out.code === "onshape_auth") {
      await forget(env, who.email);
      throw reconnect("Onshape no longer accepts your connection. Connect it again.");
    }
    throw new ApiError(400, out.code ?? "onshape_error", out.error);
  }
  return out;
}

// --- Straight to Onshape (browser mode) ------------------------------------

interface Vec {
  x?: number;
  y?: number;
  z?: number;
}
export interface BodyDetails {
  bodies?: { id?: string; properties?: { name?: string }; faces?: { id?: string; area?: number; surface?: { type?: string; normal?: Vec; origin?: Vec } }[] }[];
}

/** `d/<did>/<w|v|m>/<id>/e/<eid>` for a cleaned link. */
const linkPath = (url: string) => url.replace("https://cad.onshape.com/documents/", "d/");

/** One request to Onshape's API as this person. A refused token drops the connection. */
async function onshapeApi(env: Env, who: Who, token: string, method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${ONSHAPE_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: method === "GET" ? "application/json" : "*/*", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    console.error("Onshape API request failed", e);
    throw new ApiError(502, "onshape_unreachable", "Could not reach Onshape. Try again in a moment.");
  }
  if (res.status === 401) {
    await forget(env, who.email);
    throw reconnect("Onshape no longer accepts your connection. Connect it again.");
  }
  if (res.status === 403 || res.status === 404) throw new ApiError(400, "onshape_no_access", "Onshape would not open that tab with your account. Check that you can open the document and that the tab is a Part Studio.");
  if (!res.ok) {
    console.error(`Onshape API ${method} answered ${res.status}`, (await res.text()).slice(0, 200));
    throw new ApiError(502, "onshape_error", `Onshape had a problem (${res.status}). Try again in a moment.`);
  }
  return res;
}

async function bodyDetails(env: Env, who: Who, token: string, url: string): Promise<NonNullable<BodyDetails["bodies"]>> {
  const res = await onshapeApi(env, who, token, "GET", `/partstudios/${linkPath(url)}/bodydetails`);
  let data: BodyDetails;
  try {
    data = (await res.json()) as BodyDetails;
  } catch {
    throw new ApiError(502, "onshape_error", "Onshape gave an unexpected answer.");
  }
  const bodies = (data.bodies ?? []).filter((b) => typeof b.id === "string" && b.id);
  if (!bodies.length) throw new ApiError(400, "no_parts", "Onshape returned no parts for that tab. It must be a Part Studio you can open, with at least one solid part.");
  return bodies;
}

const isPlane = (f: { surface?: { type?: string } }) => (f.surface?.type ?? "").toUpperCase() === "PLANE";
const partName = (b: { properties?: { name?: string } }) => b.properties?.name || "Onshape part";

/** The parts in a Part Studio, from its body details (as cam_onshape.list_parts). */
export function partsFromDetails(bodies: NonNullable<BodyDetails["bodies"]>): { bodyId: string; name: string; flatFaces: number }[] {
  return bodies.filter((b) => b.id).map((b) => ({ bodyId: b.id!, name: b.properties?.name || "Unnamed part", flatFaces: (b.faces ?? []).filter(isPlane).length }));
}

export interface PickedFace {
  faceId: string;
  bodyId: string;
  name: string;
  normal: Vec;
  origin: Vec | null;
}

/**
 * Which face to export (as cam_onshape.import_part): the face the person picked, or else the
 * largest flat face of the chosen part. With no part chosen the Part Studio must have one.
 */
export function pickFace(bodies: NonNullable<BodyDetails["bodies"]>, want: { bodyId?: string; faceId?: string }): PickedFace {
  if (want.faceId) {
    for (const b of bodies) {
      const f = (b.faces ?? []).find((x) => x.id === want.faceId);
      if (!f) continue;
      if (!isPlane(f) || !f.surface?.normal) throw new ApiError(400, "no_face", "That face is not flat. Pick the flat top (or bottom) face of a plate.");
      return { faceId: want.faceId, bodyId: b.id!, name: partName(b), normal: f.surface.normal, origin: f.surface.origin ?? null };
    }
    throw new ApiError(400, "no_face", "That face is not in the Part Studio any more. Pick it again.");
  }
  let pool = bodies;
  if (want.bodyId) {
    pool = bodies.filter((b) => b.id === want.bodyId);
    if (!pool.length) throw new ApiError(400, "no_face", "That part is not in the Part Studio any more.");
  } else if (bodies.length > 1) {
    const names = bodies.slice(0, 12).map((b) => b.properties?.name || b.id).join(", ");
    throw new ApiError(400, "choose_part", `That Part Studio has ${bodies.length} parts (${names}). Choose which one to import.`);
  }
  let best: PickedFace | null = null;
  let bestArea = -1;
  for (const b of pool) {
    for (const f of b.faces ?? []) {
      if (!f.id || !isPlane(f)) continue;
      const area = f.area ?? 0;
      if (area > bestArea) {
        bestArea = area;
        best = { faceId: f.id, bodyId: b.id!, name: partName(b), normal: f.surface?.normal ?? { z: 1 }, origin: f.surface?.origin ?? null };
      }
    }
  }
  if (!best) throw new ApiError(400, "no_face", "Could not find a flat face on that part to export. Windup CAM imports flat plates.");
  return best;
}

/**
 * The view that looks straight at a face, as Onshape's export wants it: a row-major 4x4 matrix
 * whose rows are right, up and the normal (PenguinCAM's _calculate_view_matrix).
 */
export function viewMatrix(normal: Vec): string {
  const TOP = "1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1";
  let nx = normal.x ?? 0;
  let ny = normal.y ?? 0;
  let nz = normal.z ?? 1;
  const mag = Math.hypot(nx, ny, nz);
  if (mag < 1e-6) return TOP;
  [nx, ny, nz] = [nx / mag, ny / mag, nz / mag];
  const [ux, uy, uz] = Math.abs(nz) < 0.9 ? [0, 0, 1] : [0, 1, 0];
  let [rx, ry, rz] = [uy * nz - uz * ny, uz * nx - ux * nz, ux * ny - uy * nx];
  const rmag = Math.hypot(rx, ry, rz);
  if (rmag < 1e-6) return TOP;
  [rx, ry, rz] = [rx / rmag, ry / rmag, rz / rmag];
  const [ax, ay, az] = [ny * rz - nz * ry, nz * rx - nx * rz, nx * ry - ny * rx];
  return [rx, ry, rz, 0, ax, ay, az, 0, nx, ny, nz, 0, 0, 0, 0, 1].map((v) => String(v)).join(",");
}

/**
 * The part's thickness along the face's normal, in inches: the distance between its farthest
 * flat faces parallel to the picked one (PenguinCAM's detect_stock_thickness). Null when the
 * part has only one such depth.
 */
export function thicknessInches(bodies: NonNullable<BodyDetails["bodies"]>, picked: PickedFace): number | null {
  if (!picked.origin) return null;
  const n = picked.normal;
  const [rx, ry, rz] = [n.x ?? 0, n.y ?? 0, n.z ?? 1];
  const rmag = Math.hypot(rx, ry, rz);
  if (rmag < 1e-9) return null;
  const o = picked.origin;
  const depths: number[] = [];
  for (const f of bodies.find((b) => b.id === picked.bodyId)?.faces ?? []) {
    if (!isPlane(f) || !f.surface?.normal) continue;
    const fn = f.surface.normal;
    const fmag = Math.hypot(fn.x ?? 0, fn.y ?? 0, fn.z ?? 1);
    if (fmag < 1e-9) continue;
    const dot = ((fn.x ?? 0) * rx + (fn.y ?? 0) * ry + (fn.z ?? 1) * rz) / (fmag * rmag);
    if (Math.abs(dot) <= 0.9) continue;
    const fo = f.surface.origin ?? {};
    const d = (((fo.x ?? 0) - (o.x ?? 0)) * rx + ((fo.y ?? 0) - (o.y ?? 0)) * ry + ((fo.z ?? 0) - (o.z ?? 0)) * rz) / rmag;
    depths.push(d * M_TO_IN);
  }
  if (depths.length < 2) return null;
  const t = Math.max(...depths) - Math.min(...depths);
  return t > 0.01 ? t : null;
}

/** The face as a DXF, drawn by Onshape (the export its own web page uses; flattened, in inches). */
async function exportFaceDxf(env: Env, who: Who, token: string, url: string, face: PickedFace): Promise<string> {
  const res = await onshapeApi(env, who, token, "POST", `/documents/${linkPath(url)}/exportinternal`, {
    format: "DXF",
    view: viewMatrix(face.normal),
    version: "2013",
    units: "inch",
    flatten: "true",
    includeBendCenterlines: "true",
    includeSketches: "true",
    splinesAsPolylines: "true",
    triggerAutoDownload: "true",
    storeInDocument: "false",
    // For a Part Studio, Onshape's "partIds" takes the face id.
    partIds: face.faceId,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_DXF_BYTES) throw new ApiError(400, "no_dxf", "The DXF from Onshape is over 8 MB.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    // An old-style 8-bit file: keep each byte as its Latin-1 character (DXF syntax is ASCII).
    text = "";
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  if (!/^\s*0\s*[\r\n]+\s*SECTION/.test(text)) throw new ApiError(400, "no_dxf", "Onshape returned no DXF for that face.");
  return text;
}

// --- Both modes ------------------------------------------------------------

/** The parts in the Part Studio a link points at. */
export async function onshapeParts(env: Env, who: Who, link: string): Promise<{ link: string; parts: { bodyId: string; name: string; flatFaces: number }[] }> {
  const url = cleanOnshapeLink(link);
  if (camMode(env) === "worker") {
    const out = await onshapeCall<WorkerOnshapeParts>(env, who, "/v1/onshape/parts", { url });
    return { link: url, parts: out.parts.map((p) => ({ bodyId: p.body_id, name: p.name, flatFaces: p.planar_faces })) };
  }
  needConfigured(env);
  const token = await accessTokenFor(env, who);
  return { link: url, parts: partsFromDetails(await bodyDetails(env, who, token, url)) };
}

/**
 * The material assigned to a part in Onshape ("6061 Alloy", "Birch Plywood"), by the Part Studio's
 * parts list. Best effort: null when the part has none or Onshape would not say. Read access only.
 */
async function partMaterial(env: Env, who: Who, token: string, url: string, bodyId: string): Promise<string | null> {
  try {
    const res = await onshapeApi(env, who, token, "GET", `/parts/${linkPath(url)}`);
    const parts = (await res.json()) as { partId?: string; material?: { displayName?: string; id?: string } | null }[];
    const mine = Array.isArray(parts) ? parts.find((p) => p.partId === bodyId) : undefined;
    const name = mine?.material?.displayName?.trim();
    return name ? name.slice(0, 120) : null;
  } catch (e) {
    // A material that can't be read must never stop the import (but a dropped connection still shows).
    if (e instanceof ApiError && e.code === "onshape_reconnect") throw e;
    return null;
  }
}

/**
 * Import one part from Onshape and store it as a CAM part: the face the person picked
 * (`faceId`, from the panel inside Onshape), or else the largest flat face of the part.
 * `thickness` is the stock thickness read from the model, in inches, and `material` the part's
 * material name in Onshape, each when it could be found (the material only in browser mode).
 */
export async function importOnshapePart(env: Env, cfg: AppConfig, who: Who, link: string, bodyId?: string, source: "onshape" | "claude" = "onshape", faceId?: string): Promise<{ part: PartDto; thickness: number | null; material: string | null }> {
  const url = cleanOnshapeLink(link);
  checkIds(bodyId, faceId);
  let name: string, dxf: string, thickness: number | null;
  let material: string | null = null;
  let facts: PartFacts;
  if (camMode(env) === "worker") {
    const out = await onshapeCall<WorkerOnshapeImport>(env, who, "/v1/onshape/import", { url, body_id: bodyId, face_id: faceId, config_yaml: await getCamYaml(env) });
    ({ name, dxf, thickness } = out);
    facts = { width: out.width, height: out.height, numHoles: out.num_holes, numPockets: out.num_pockets };
  } else {
    needConfigured(env);
    const token = await accessTokenFor(env, who);
    const bodies = await bodyDetails(env, who, token, url);
    const face = pickFace(bodies, { bodyId, faceId });
    material = await partMaterial(env, who, token, url, face.bodyId);
    dxf = await exportFaceDxf(env, who, token, url, face);
    name = face.name;
    thickness = thicknessInches(bodies, face);
    // The size and features are worked out by the browser engine when the wizard opens the part.
    facts = { width: null, height: null, numHoles: null, numPockets: null };
  }
  const part = await savePart(env, cfg, who, { name, dxf, source: "onshape", sourceRef: url, facts });
  await audit(env, who.email, "cam.onshape_import", { part: part.id, name: part.name, via: source, face: faceId ? "picked" : "largest" });
  return { part, thickness: typeof thickness === "number" && Number.isFinite(thickness) ? thickness : null, material };
}

// ---------------------------------------------------------------------------
// The panel shown inside Onshape
// ---------------------------------------------------------------------------

/** Faces the panel sends at once (one part each). */
export const MAX_PICKED_FACES = 10;
const HEX24 = /^[0-9a-f]{24}$/i;
/** The Onshape page the panel sits in; it adds `server` to the panel's address. */
const ONSHAPE_SERVER = /^https:\/\/[a-z0-9-]+\.onshape\.com$/;

/**
 * The page Onshape shows in its right-hand panel (an "element right panel" extension whose URL
 * is `<base>/cam/x/onshape/panel?documentId={$documentId}&workspaceId={$workspaceId}
 * &versionId={$versionId}&elementId={$elementId}`).
 *
 * It tells Onshape it is ready (`applicationInit`), and Onshape then sends it a `SELECTION`
 * message whenever the person selects something. When that is one or more flat faces, the button becomes
 * "Send this face to Windup CAM" and opens `/cam/new?onshape=<tab>&face=<id>[&face=<id>...]` in a new
 * tab, which imports each face as a part. With no face picked it opens the tab's address, where the
 * person picks a part. Nothing is done in the panel itself: the dashboard's session cookie is
 * not sent inside Onshape's frame. `nonce` is the CSP nonce of the page's one script.
 */
export function panelHtml(env: Env, q: Record<string, string | undefined>, nonce = ""): string {
  const did = q.documentId ?? "";
  const eid = q.elementId ?? "";
  // Onshape leaves a placeholder ("{$workspaceId}") unfilled when the tab is open on a version.
  const kind = HEX24.test(q.workspaceId ?? "") ? "w" : HEX24.test(q.versionId ?? "") ? "v" : HEX24.test(q.microversionId ?? "") ? "m" : "";
  const wvmId = kind === "w" ? q.workspaceId! : kind === "v" ? q.versionId! : kind === "m" ? q.microversionId! : "";
  const ok = HEX24.test(did) && HEX24.test(eid) && !!kind;
  const tab = ok ? `https://cad.onshape.com/documents/${did}/${kind}/${wvmId}/e/${eid}` : "";
  const target = ok ? `${env.PUBLIC_BASE_URL}/cam/new?onshape=${encodeURIComponent(tab)}` : `${env.PUBLIC_BASE_URL}/cam/new`;
  const server = ONSHAPE_SERVER.test(q.server ?? "") ? q.server! : "https://cad.onshape.com";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  // Everything the script needs, checked above. "<" is escaped so the JSON can't end the script.
  const boot = JSON.stringify(ok ? { ok, server, documentId: did, workspaceId: wvmId, elementId: eid, target, faceIdPattern: ONSHAPE_ENTITY_ID.source, maxFaces: MAX_PICKED_FACES } : { ok }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Windup CAM</title>
<style>
  body { font: 14px/1.45 system-ui, sans-serif; margin: 16px; color: #1b1f24; }
  @media (prefers-color-scheme: dark) { body { background: #111418; color: #e8eaed; } }
  h1 { font-size: 16px; margin: 0 0 8px; }
  a.btn { display: inline-block; margin-top: 8px; padding: 9px 14px; border-radius: 6px; background: #ffc000; color: #111; font-weight: 700; text-decoration: none; }
  #pick { padding: 8px 10px; border-radius: 6px; background: rgba(127, 127, 127, 0.14); }
  #pick.ready { background: rgba(255, 192, 0, 0.18); }
  p.small { font-size: 12px; opacity: 0.75; }
</style></head>
<body>
<h1>Windup CAM</h1>
<p>${ok ? "Make G-code for the CNC router from a flat part in this Part Studio." : "Open a Part Studio tab to send a part to Windup CAM."}</p>
${ok ? '<p id="pick" role="status">Select the flat face to cut (usually the top of the plate).</p>' : ""}
<a id="go" class="btn" href="${esc(target)}" target="_blank" rel="noopener">Open in Windup CAM</a>
<p class="small">Opens the team dashboard in a new tab. You'll be asked to sign in there if you aren't already. Nothing is changed in Onshape.</p>
${ok ? '<details class="small"><summary>Debug: last message from Onshape</summary><pre id="dbg" style="white-space:pre-wrap;word-break:break-all">(none yet)</pre></details>' : ""}
<script type="application/json" id="boot">${boot}</script>
<script nonce="${esc(nonce)}">
(function () {
  var cfg = JSON.parse(document.getElementById("boot").textContent);
  if (!cfg.ok || window.parent === window) return;
  var idOk = new RegExp(cfg.faceIdPattern);
  var go = document.getElementById("go");
  var pick = document.getElementById("pick");
  function send(name) {
    window.parent.postMessage({ documentId: cfg.documentId, workspaceId: cfg.workspaceId, elementId: cfg.elementId, messageName: name }, cfg.server);
  }
  function show(ids, text) {
    pick.textContent = text;
    pick.className = ids.length ? "ready" : "";
    go.textContent = !ids.length ? "Open in Windup CAM" : ids.length === 1 ? "Send this face to Windup CAM" : "Send these " + ids.length + " faces to Windup CAM";
    go.href = cfg.target + ids.map(function (id) { return "&face=" + encodeURIComponent(id); }).join("");
  }
  var dbg = document.getElementById("dbg");
  function note(text) { if (dbg) dbg.textContent = text; }
  window.addEventListener("message", function (e) {
    var fromOnshape = !(e.origin !== cfg.server || e.source !== window.parent);
    var m = e.data;
    var name = m && typeof m === "object" ? m.messageName : null;
    if (name || !fromOnshape) {
      var raw = ""; try { raw = JSON.stringify(m); } catch (x) { raw = String(m); }
      note((fromOnshape ? "" : "IGNORED (origin " + e.origin + (e.source === window.parent ? "" : ", not the parent frame") + ") ") + (raw || "").slice(0, 600));
    }
    if (!fromOnshape) return;
    if (!m || m.messageName !== "SELECTION") return;
    // Onshape sends the whole current selection, as a list like the one requestSelectionHighlight takes.
    var list = Array.isArray(m.selections) ? m.selections : m.selectionId ? [m] : [];
    var faces = list.filter(function (s) {
      return s && typeof s.selectionId === "string" && idOk.test(s.selectionId) && String(s.entityType || s.selectionType || "").toUpperCase() === "FACE";
    });
    // One flat face per part: select the top of each plate to add several parts at once.
    var flat = faces.filter(function (f) { return !f.geometryType || f.geometryType === "PLANE"; });
    var skipped = faces.length - flat.length;
    if (!faces.length) show([], "Select the flat face to cut (usually the top of the plate). Select one face on each part to add several.");
    else if (!flat.length) show([], faces.length === 1 ? "That face is not flat. Select the flat top of the plate." : "Those faces are not flat. Select the flat top of each plate.");
    else if (flat.length > cfg.maxFaces) show([], "Select at most " + cfg.maxFaces + " faces at a time.");
    else show(flat.map(function (f) { return f.selectionId; }), (flat.length === 1 ? "Face selected. Send it to Windup CAM, or select more faces to add more parts." : flat.length + " faces selected, one part each.") + (skipped ? " " + skipped + " that is not flat will be skipped." : ""));
  });
  send("applicationInit");
})();
</script>
</body></html>`;
}
