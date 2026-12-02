/**
 * Windup CAM: Onshape. Each staff member connects their own Onshape account once (OAuth);
 * the dashboard keeps their tokens, encrypted, and passes a fresh access token to the
 * windup-cam Worker for each import. That Worker runs PenguinCAM's Onshape client and stores
 * nothing. See docs/CAM_PLAN.md.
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
import { camCall } from "./service";
import { getCamYaml, savePart, type Who } from "./ops";
import type { PartDto, WorkerError, WorkerOutline } from "./types";

const AUTHORIZE_URL = "https://oauth.onshape.com/oauth/authorize";
const TOKEN_URL = "https://oauth.onshape.com/oauth/token";
/** Read-only access to the person's documents. Nothing is ever written to Onshape. */
const SCOPE = "OAuth2Read";
/** Refresh this long before the access token expires. */
const REFRESH_SKEW_MS = 5 * 60_000;

/** Onshape import runs PenguinCAM's Onshape client in the windup-cam service, so it needs that service too. */
export const onshapeConfigured = (env: Env) => !!(env.CAM && env.ONSHAPE_CLIENT_ID && env.ONSHAPE_CLIENT_SECRET);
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

/** The parts in the Part Studio a link points at. */
export async function onshapeParts(env: Env, who: Who, link: string): Promise<{ link: string; parts: { bodyId: string; name: string; flatFaces: number }[] }> {
  const url = cleanOnshapeLink(link);
  const out = await onshapeCall<WorkerOnshapeParts>(env, who, "/v1/onshape/parts", { url });
  return { link: url, parts: out.parts.map((p) => ({ bodyId: p.body_id, name: p.name, flatFaces: p.planar_faces })) };
}

/**
 * Import one part from Onshape (its largest flat face) and store it as a CAM part.
 * `thickness` is the stock thickness read from the model, in inches, when it could be found.
 */
export async function importOnshapePart(env: Env, cfg: AppConfig, who: Who, link: string, bodyId?: string, source: "onshape" | "claude" = "onshape"): Promise<{ part: PartDto; thickness: number | null }> {
  const url = cleanOnshapeLink(link);
  if (bodyId !== undefined && !/^[A-Za-z0-9+/_-]{1,40}$/.test(bodyId)) throw new ApiError(400, "bad_request", "That is not an Onshape part id.");
  const out = await onshapeCall<WorkerOnshapeImport>(env, who, "/v1/onshape/import", { url, body_id: bodyId, config_yaml: await getCamYaml(env) });
  const part = await savePart(env, cfg, who, {
    name: out.name,
    dxf: out.dxf,
    source: "onshape",
    sourceRef: url,
    facts: { width: out.width, height: out.height, numHoles: out.num_holes, numPockets: out.num_pockets },
  });
  await audit(env, who.email, "cam.onshape_import", { part: part.id, name: part.name, via: source });
  return { part, thickness: typeof out.thickness === "number" && Number.isFinite(out.thickness) ? out.thickness : null };
}

// ---------------------------------------------------------------------------
// The panel shown inside Onshape
// ---------------------------------------------------------------------------

const HEX24 = /^[0-9a-f]{24}$/i;

/**
 * The small page Onshape shows in its right-hand panel (an "element right panel" extension
 * whose URL is `<base>/cam/x/onshape/panel?documentId={$documentId}&workspaceId={$workspaceId}
 * &versionId={$versionId}&elementId={$elementId}`). It only offers a link that opens Windup
 * CAM in a new tab with this tab's address: the dashboard's session cookie is not sent inside
 * Onshape's frame, so nothing can be done in the panel itself.
 */
export function panelHtml(env: Env, q: Record<string, string | undefined>): string {
  const did = q.documentId ?? "";
  const eid = q.elementId ?? "";
  // Onshape leaves a placeholder ("{$workspaceId}") unfilled when the tab is open on a version.
  const wvm = HEX24.test(q.workspaceId ?? "") ? `w/${q.workspaceId}` : HEX24.test(q.versionId ?? "") ? `v/${q.versionId}` : HEX24.test(q.microversionId ?? "") ? `m/${q.microversionId}` : "";
  const ok = HEX24.test(did) && HEX24.test(eid) && wvm;
  const target = ok ? `${env.PUBLIC_BASE_URL}/cam/new?onshape=${encodeURIComponent(`https://cad.onshape.com/documents/${did}/${wvm}/e/${eid}`)}` : `${env.PUBLIC_BASE_URL}/cam/new`;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Windup CAM</title>
<style>
  body { font: 14px/1.45 system-ui, sans-serif; margin: 16px; color: #1b1f24; }
  @media (prefers-color-scheme: dark) { body { background: #111418; color: #e8eaed; } }
  h1 { font-size: 16px; margin: 0 0 8px; }
  a.btn { display: inline-block; margin-top: 8px; padding: 9px 14px; border-radius: 6px; background: #ffc000; color: #111; font-weight: 700; text-decoration: none; }
  p.small { font-size: 12px; opacity: 0.75; }
</style></head>
<body>
<h1>Windup CAM</h1>
<p>${ok ? "Make G-code for the CNC router from a part in this Part Studio." : "Open a Part Studio tab to send a part to Windup CAM."}</p>
<a class="btn" href="${esc(target)}" target="_blank" rel="noopener">Open in Windup CAM</a>
<p class="small">Opens the team dashboard in a new tab. You'll be asked to sign in there if you aren't already.</p>
</body></html>`;
}
