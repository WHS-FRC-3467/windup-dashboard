/**
 * The only way Purchases talks to vendor websites (docs/PURCHASES_PLAN.md §2 "Staying a polite
 * client"): an honest user agent, a per-host token bucket and daily cap, and a per-host circuit
 * breaker that backs off on 429/403/5xx, timeouts and bot-check pages. Plus a small D1 cache
 * so repeat lookups don't reach the vendor at all.
 */
import type { Env } from "../../../env";
import type { AppConfig } from "../../../config/schema";

export const USER_AGENT = "WindupDashboard/1.0 (FRC Team 3467; +https://github.com/WHS-FRC-3467/windup-dashboard)";
const BREAKER_BASE_MS = 15 * 60_000;
const BREAKER_MAX_MS = 6 * 3_600_000;

/** The vendor can't be asked right now (limit reached or backing off). Callers fall back to cache. */
export class VendorBusy extends Error {
  constructor(
    public host: string,
    public reason: "breaker" | "rate" | "daily",
    public until: number | null,
  ) {
    super(`${host} ${reason === "breaker" ? "is not answering" : "has had enough requests from us"} right now`);
  }
}

/** The vendor answered, but not with what we asked for. Trips the breaker for 429/403/5xx/challenges. */
export class VendorError extends Error {
  constructor(
    public host: string,
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

interface GuardRow {
  host: string;
  tokens: number;
  refilled_at: number;
  day: string;
  day_count: number;
  breaker_until: number;
  breaker_level: number;
}

function limits(cfg: AppConfig | undefined) {
  return { perMinute: cfg?.purchases.vendor_limits.per_minute ?? 20, perDay: cfg?.purchases.vendor_limits.per_day ?? 500 };
}

async function guardRow(env: Env, host: string, now: number, perMinute: number): Promise<GuardRow> {
  const row = await env.DB.prepare("SELECT * FROM purchase_fetch_guard WHERE host = ?1").bind(host).first<GuardRow>();
  if (row) return row;
  const fresh: GuardRow = { host, tokens: perMinute, refilled_at: now, day: new Date(now).toISOString().slice(0, 10), day_count: 0, breaker_until: 0, breaker_level: 0 };
  await env.DB.prepare("INSERT OR IGNORE INTO purchase_fetch_guard (host, tokens, refilled_at, day, day_count) VALUES (?1, ?2, ?3, ?4, 0)")
    .bind(host, fresh.tokens, now, fresh.day)
    .run();
  return fresh;
}

/** Whether a host is currently backing off (for the vendor list's `available`). */
export async function hostAvailable(env: Env, host: string, now = Date.now()): Promise<boolean> {
  const row = await env.DB.prepare("SELECT breaker_until FROM purchase_fetch_guard WHERE host = ?1").bind(host).first<{ breaker_until: number }>();
  return !row || row.breaker_until <= now;
}

/** Take one request from the host's budget, or throw VendorBusy. Returns the host's breaker level. */
export async function takeToken(env: Env, cfg: AppConfig | undefined, host: string, now = Date.now()): Promise<number> {
  const { perMinute, perDay } = limits(cfg);
  const g = await guardRow(env, host, now, perMinute);
  if (g.breaker_until > now) throw new VendorBusy(host, "breaker", g.breaker_until);
  const day = new Date(now).toISOString().slice(0, 10);
  const dayCount = g.day === day ? g.day_count : 0;
  if (dayCount >= perDay) throw new VendorBusy(host, "daily", null);
  const tokens = Math.min(perMinute, g.tokens + ((now - g.refilled_at) / 60_000) * perMinute);
  if (tokens < 1) throw new VendorBusy(host, "rate", now + Math.ceil(((1 - tokens) / perMinute) * 60_000));
  await env.DB.prepare("UPDATE purchase_fetch_guard SET tokens = ?2, refilled_at = ?3, day = ?4, day_count = ?5 WHERE host = ?1")
    .bind(host, tokens - 1, now, day, dayCount + 1)
    .run();
  return g.breaker_level;
}

function retryAfterMs(res: Response | null, now: number): number {
  const h = res?.headers.get("retry-after");
  if (!h) return 0;
  if (/^\d+$/.test(h)) return Number(h) * 1000;
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}

/** Open the host's breaker: 15 min, doubling per consecutive trip, at most 6 h; honours Retry-After. */
export async function tripBreaker(env: Env, host: string, why: string, res: Response | null = null, now = Date.now()): Promise<number> {
  const g = await env.DB.prepare("SELECT breaker_level FROM purchase_fetch_guard WHERE host = ?1").bind(host).first<{ breaker_level: number }>();
  const level = (g?.breaker_level ?? 0) + 1;
  const wait = Math.min(BREAKER_MAX_MS, Math.max(BREAKER_BASE_MS * 2 ** (level - 1), retryAfterMs(res, now)));
  const until = now + wait;
  await env.DB.prepare(
    `INSERT INTO purchase_fetch_guard (host, tokens, refilled_at, day, day_count, breaker_until, breaker_level, last_error, last_error_at)
     VALUES (?1, 0, ?2, ?3, 0, ?4, ?5, ?6, ?2)
     ON CONFLICT (host) DO UPDATE SET breaker_until = ?4, breaker_level = ?5, last_error = ?6, last_error_at = ?2`,
  )
    .bind(host, now, new Date(now).toISOString().slice(0, 10), until, level, why.slice(0, 300))
    .run();
  console.warn(`purchases: backing off ${host} for ${Math.round(wait / 60_000)} min (${why})`);
  return until;
}

async function resetBreaker(env: Env, host: string): Promise<void> {
  await env.DB.prepare("UPDATE purchase_fetch_guard SET breaker_level = 0 WHERE host = ?1 AND breaker_level > 0").bind(host).run();
}

/** A bot-check or challenge page instead of the data we asked for. */
export function looksLikeChallenge(contentType: string, body: string, expect: "json" | "html"): boolean {
  if (expect === "json" && !/json/i.test(contentType) && /<html|<!doctype/i.test(body.slice(0, 500))) return true;
  return /captcha|cf-challenge|challenge-platform|Attention Required|are you a robot|px-captcha/i.test(body.slice(0, 20_000));
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** A timeout after waiting at least this long counts against the vendor (trips the breaker). */
const PATIENT_TIMEOUT_MS = 5_000;

export interface VendorFetchOptions {
  method?: "GET" | "POST";
  body?: string;
  headers?: Record<string, string>;
  expect: "json" | "html";
  timeoutMs?: number;
  /** Don't count against the budget (never used for vendor traffic; tests only). */
  now?: number;
}

/**
 * Fetch from a vendor through the guard. Returns the response text. Throws VendorBusy when the
 * budget/breaker says no, VendorError for bad answers (and trips the breaker when it should).
 */
export async function vendorFetch(env: Env, cfg: AppConfig | undefined, url: string, opts: VendorFetchOptions): Promise<{ status: number; text: string; contentType: string }> {
  const host = new URL(url).hostname.toLowerCase();
  const now = opts.now ?? Date.now();
  const breakerLevel = await takeToken(env, cfg, host, now);
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? "GET",
      body: opts.body,
      redirect: "manual",
      headers: { "User-Agent": USER_AGENT, Accept: opts.expect === "json" ? "application/json" : "text/html", ...opts.headers },
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = (e as Error)?.name === "TimeoutError";
    const why = timedOut ? "timeout" : `network error: ${(e as Error)?.message ?? e}`;
    // A caller that can only wait a moment (the Slack modal has 3 seconds to answer) gives up on
    // a store that is merely slow. That is not a sign the store wants us to stop, so it doesn't
    // lock everyone out of the vendor; a timeout after a patient wait (5 seconds or more) still does.
    if (!timedOut || (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) >= PATIENT_TIMEOUT_MS) await tripBreaker(env, host, why, null, now);
    throw new VendorError(host, 0, why);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (res.status === 429 || res.status === 403 || res.status >= 500) {
    await tripBreaker(env, host, `HTTP ${res.status}`, res, now);
    throw new VendorError(host, res.status, `HTTP ${res.status}`);
  }
  const text = res.status >= 300 && res.status < 400 ? "" : await res.text();
  if (res.status >= 200 && res.status < 300 && looksLikeChallenge(contentType, text, opts.expect)) {
    await tripBreaker(env, host, "bot check page", res, now);
    throw new VendorError(host, res.status, "bot check page");
  }
  // Only when there is a level to reset: saves a D1 call per fetch (#36).
  if (res.status < 400 && breakerLevel > 0) await resetBreaker(env, host);
  // Redirects: callers that care read Location via the header-less status (we don't follow them).
  if (res.status >= 300 && res.status < 400) return { status: res.status, text: res.headers.get("location") ?? "", contentType };
  return { status: res.status, text, contentType };
}

// ---------------------------------------------------------------------------
// Cache (D1 purchase_vendor_cache)
// ---------------------------------------------------------------------------

export const CACHE_TTL_MS = 60 * 60_000;

export async function readCache(env: Env, vendorKey: string, key: string): Promise<{ body: string; fetchedAt: number } | null> {
  const r = await env.DB.prepare("SELECT body, fetched_at FROM purchase_vendor_cache WHERE vendor_key = ?1 AND cache_key = ?2")
    .bind(vendorKey, key)
    .first<{ body: string; fetched_at: number }>();
  return r ? { body: r.body, fetchedAt: r.fetched_at } : null;
}

export async function writeCache(env: Env, vendorKey: string, key: string, body: string, now = Date.now()): Promise<void> {
  await env.DB.prepare("INSERT OR REPLACE INTO purchase_vendor_cache (vendor_key, cache_key, body, fetched_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(vendorKey, key, body, now)
    .run();
}

export interface Cached<T> {
  value: T;
  fetchedAt: number;
  stale: boolean;
}

/**
 * Cache-first read: a fresh cache entry (younger than ttl) is returned without asking the vendor;
 * otherwise ask, and if the vendor can't be asked or fails, fall back to the stale entry.
 * `load` returns the value to cache (JSON-serializable) or null for "not found" (not cached).
 */
export async function cached<T>(
  env: Env,
  vendorKey: string,
  key: string,
  load: () => Promise<T | null>,
  opts: { ttlMs?: number; now?: number } = {},
): Promise<Cached<T> | null> {
  const now = opts.now ?? Date.now();
  const hit = await readCache(env, vendorKey, key);
  if (hit && now - hit.fetchedAt < (opts.ttlMs ?? CACHE_TTL_MS)) return { value: JSON.parse(hit.body) as T, fetchedAt: hit.fetchedAt, stale: false };
  try {
    const value = await load();
    if (value === null) return null;
    await writeCache(env, vendorKey, key, JSON.stringify(value), now);
    return { value, fetchedAt: now, stale: false };
  } catch (e) {
    if (hit) return { value: JSON.parse(hit.body) as T, fetchedAt: hit.fetchedAt, stale: true };
    throw e;
  }
}

/** Remove old cache rows (daily job). */
export async function purgeVendorCache(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM purchase_vendor_cache WHERE fetched_at < ?1").bind(now - 7 * 86_400_000).run();
}

/** How long an unused host's rate-limit row is kept. */
export const GUARD_KEEP_MS = 30 * 86_400_000;

/**
 * Remove old purchase_fetch_guard rows (daily job, #42). A host asked in the last 30 days keeps
 * its row (today's count for the daily cap, its tokens, its breaker level), and so does one we
 * are still backing off from. An older row counts nothing for today, its tokens would be full
 * again, and a missing row reads as "available" and is recreated on the next request.
 */
export async function purgeFetchGuard(env: Env, now = Date.now()): Promise<void> {
  await env.DB.prepare("DELETE FROM purchase_fetch_guard WHERE refilled_at < ?1 AND breaker_until <= ?2").bind(now - GUARD_KEEP_MS, now).run();
}
