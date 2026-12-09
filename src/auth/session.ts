/**
 * Session primitives shared by dashboard (Google) and check-in (Slack) sign-in.
 * Sessions live in D1; the cookie holds only a random id.
 */
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, generateCookie } from "hono/cookie";
import type { AppEnv, Env } from "../env";
import { randomId } from "../lib/crypto";
import { getConfig } from "../config/load";
import { GROUP_CACHE_KEEP_MS, resolveRole } from "./roles";

export type SessionKind = "google" | "slack";

export const COOKIE = { google: "att_dash", slack: "att_student" } as const;
/**
 * Sessions slide: each one lasts this long after it was last renewed. Using the site renews a
 * session once less than half of this is left (see `getSession`), so people who come back within
 * the period stay signed in, and only someone who stays away for the whole period signs in again.
 */
export const SESSION_TTL_MS = { google: 14 * 86_400_000, slack: 180 * 86_400_000 } as const;

function setSessionCookie(c: Context<AppEnv>, kind: SessionKind, id: string): void {
  sendSessionCookie(c, COOKIE[kind], generateCookie(COOKIE[kind], id, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS[kind] / 1000),
  }));
}

/**
 * Session cookies set (or cleared) during this request, latest per cookie name. Hono applies
 * `c.header` only to responses it builds (c.json, c.redirect, ...); a handler that returns its
 * own `new Response(...)` (CSV exports, /authorize, ...) drops them. `sessionCookies` puts them
 * back on whatever response the request ends with.
 */
const pendingCookies = new WeakMap<Context, Map<string, string>>();

function sendSessionCookie(c: Context<AppEnv>, name: string, cookie: string): void {
  c.header("Set-Cookie", cookie, { append: true });
  let m = pendingCookies.get(c);
  if (!m) pendingCookies.set(c, (m = new Map()));
  m.set(name, cookie);
}

/**
 * Outermost middleware (src/index.ts): after the route has answered, adds any session cookie set
 * during the request that the final response doesn't carry. A response built with c.json & co.
 * already has it, so it isn't sent twice.
 */
export const sessionCookies: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const pending = pendingCookies.get(c);
  if (!pending) return;
  const sent = c.res.headers.getSetCookie();
  for (const [name, cookie] of pending) {
    // c.header copies a finished (possibly immutable) response before changing it.
    if (!sent.some((h) => h.startsWith(`${name}=`))) c.header("Set-Cookie", cookie, { append: true });
  }
};

export interface SessionRow {
  id: string;
  kind: SessionKind;
  subject: string;
  name: string | null;
  created_at: number;
  expires_at: number;
}

export async function createSession(c: Context<AppEnv>, kind: SessionKind, subject: string, name: string | null): Promise<string> {
  const id = randomId();
  const now = Date.now();
  const ttl = SESSION_TTL_MS[kind];
  await c.env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(id, kind, subject, name, now, now + ttl)
    .run();
  setSessionCookie(c, kind, id);
  return id;
}

export async function getSession(c: Context<AppEnv>, kind: SessionKind): Promise<SessionRow | null> {
  const id = getCookie(c, COOKIE[kind]);
  if (!id) return null;
  const row = await c.env.DB.prepare("SELECT * FROM sessions WHERE id = ?1 AND kind = ?2").bind(id, kind).first<SessionRow>();
  const now = Date.now();
  if (!row || row.expires_at < now) return null;
  const ttl = SESSION_TTL_MS[kind];
  if (row.expires_at - now < ttl / 2) {
    // Renew: push the expiry back and resend the cookie with a fresh lifetime. Done at most about
    // once per half-period, so ordinary requests don't write to D1.
    row.expires_at = now + ttl;
    await c.env.DB.prepare("UPDATE sessions SET expires_at = ?1 WHERE id = ?2").bind(row.expires_at, id).run();
    setSessionCookie(c, kind, id);
  }
  return row;
}

export async function destroySession(c: Context<AppEnv>, kind: SessionKind): Promise<void> {
  const id = getCookie(c, COOKIE[kind]);
  if (id) await c.env.DB.prepare("DELETE FROM sessions WHERE id = ?1").bind(id).run();
  sendSessionCookie(c, COOKIE[kind], generateCookie(COOKIE[kind], "", { path: "/", maxAge: 0 }));
}

/**
 * Sign out students Slack no longer has: deactivated accounts (and bots). Student sessions last
 * 180 days and renew on use, and nothing else re-checks them, so without this someone removed
 * from the workspace would stay signed in. Called after the hourly roster refresh, which is what
 * keeps slack_users.deleted current. One statement.
 */
export async function dropSessionsOfRemovedSlackUsers(env: Env): Promise<number> {
  const r = await env.DB.prepare(
    "DELETE FROM sessions WHERE kind = 'slack' AND subject IN (SELECT user_id FROM slack_users WHERE deleted = 1 OR is_bot = 1)",
  ).run();
  return r.meta.changes ?? 0;
}

export async function purgeExpiredSessions(env: Env): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?1").bind(now),
    env.DB.prepare("DELETE FROM oauth_states WHERE expires_at < ?1").bind(now),
    env.DB.prepare("DELETE FROM group_member_cache WHERE checked_at < ?1").bind(now - GROUP_CACHE_KEEP_MS),
  ]);
}

/**
 * Dashboard auth. Role is recomputed from the current config on every request, so removing
 * someone from a list takes effect immediately (from a Google Group: within 15 minutes).
 */
function requireRole(min: "mentor" | "admin"): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const s = await getSession(c, "google");
    if (!s) return c.json({ error: "unauthenticated" }, 401);
    const role = await resolveRole(c.env, await getConfig(c.env), s.subject);
    if (!role) return c.json({ error: "forbidden", message: "Your account is not on the dashboard allowlist." }, 403);
    if (min === "admin" && role !== "admin") return c.json({ error: "forbidden", message: "Admins only." }, 403);
    c.set("user", { email: s.subject, name: s.name, role });
    await next();
  };
}

export const requireMentor = requireRole("mentor");
export const requireAdmin = requireRole("admin");

/**
 * Student API: a valid Slack session (Sign in with Slack, cookie att_student). Every student
 * endpoint must read only the signed-in student's own data via c.get("slackUser").userId.
 */
export const requireStudent: MiddlewareHandler<AppEnv> = async (c, next) => {
  const s = await getSession(c, "slack");
  if (!s) return c.json({ error: "unauthenticated" }, 401);
  c.set("slackUser", { userId: s.subject, name: s.name });
  await next();
};

export async function audit(env: Env, actor: string, action: string, detail?: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO audit_log (actor, action, detail, at) VALUES (?1, ?2, ?3, ?4)")
    .bind(actor, action, detail === undefined ? null : JSON.stringify(detail), Date.now())
    .run();
}

/** Create a one-time OAuth state value. */
export async function createOAuthState(
  env: Env,
  kind: string,
  redirect: string | null,
  nonce: string | null = null,
  subject: string | null = null,
): Promise<string> {
  const state = randomId(24);
  await env.DB.prepare("INSERT INTO oauth_states (state, kind, redirect, nonce, expires_at, subject) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(state, kind, redirect, nonce, Date.now() + 10 * 60_000, subject)
    .run();
  return state;
}

export interface OAuthState {
  kind: string;
  redirect: string | null;
  nonce: string | null;
  /** Who started the flow, for flows tied to a signed-in person ("Connect Slack"). */
  subject: string | null;
}

/** Consume (delete) an OAuth state; returns it if valid and of one of these kinds. */
export async function consumeOAuthState(env: Env, state: string, kind: string | string[]): Promise<OAuthState | null> {
  const kinds = Array.isArray(kind) ? kind : [kind];
  // One statement, so two requests can't both use the same state. A state presented with the
  // wrong kind is still used up, as before.
  const rows = await env.DB.prepare("DELETE FROM oauth_states WHERE state = ?1 RETURNING kind, redirect, nonce, expires_at, subject")
    .bind(state)
    .all<{ kind: string; redirect: string | null; nonce: string | null; expires_at: number; subject: string | null }>();
  const row = rows.results?.find((r) => kinds.includes(r.kind));
  if (!row || row.expires_at < Date.now()) return null;
  return { kind: row.kind, redirect: row.redirect, nonce: row.nonce, subject: row.subject ?? null };
}

/**
 * Only allow same-site relative redirects ("/x"), never "//host" or absolute URLs.
 * Browsers drop tabs and newlines from a URL before reading it, so "/<tab>/host" would become
 * "//host": anything with a control character or a backslash is refused, and the path must still
 * point at this site once a browser has parsed it.
 */
export function safeRedirect(path: string | null | undefined, fallback = "/"): string {
  if (!path || !path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return fallback;
  if (/[\u0000-\u001f\u007f]/.test(path)) return fallback;
  try {
    if (new URL(path, "https://site.invalid").origin !== "https://site.invalid") return fallback;
  } catch {
    return fallback;
  }
  return path;
}
