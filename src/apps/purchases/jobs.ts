/**
 * Windup Purchases cron jobs (every 5-minute tick, after the shared steps):
 *   purchases-tracking  poll 17TRACK for undelivered shipments (each at most every 2 h)
 *   purchases-recheck   daily price/stock re-check of items in open carts, a few per tick
 *   purchases-photos    find vendor photos for items stored without one (recorded/imported orders), a few per tick
 *   purchases-new-requests  DM purchases.reminders.people about requests that just came in
 *   purchases-stale     daily, off by default: DM them about items waiting too long
 *   purchases-cleanup   daily: drop vendor cache rows older than a week and idle rate-limit rows
 */
import type { AppJob } from "../types";
import { jobRan, recordJob } from "../../jobs/jobRuns";
import { recheckItems } from "./ops";
import { batch, type ItemRow } from "./db";
import { findProductPhoto, VENDORS } from "./vendors/index";
import { purgeFetchGuard, purgeVendorCache } from "./vendors/fetcher";
import { announceNewRequests, remindStale } from "./reminders";
import { pollShipments } from "./tracking";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";

/**
 * Items looked at for a photo per tick, and how many of them may ask a vendor. One photo search
 * can take several lookups (link, SKU, name), each about 5 subrequests of the 5-minute cron's
 * shared 50 (#36), so one item per tick asks; same-named lines share its answer.
 */
export const PHOTOS_PER_TICK = 5;
export const PHOTO_LOOKUPS_PER_TICK = 1;

/** Look up photos for supported-vendor items that have none and haven't been tried. Writes in one D1 batch. */
export async function fillMissingPhotos(env: Env, cfg: AppConfig | undefined, now = Date.now(), limit = PHOTOS_PER_TICK, maxLookups = PHOTO_LOOKUPS_PER_TICK): Promise<number> {
  const keys = VENDORS.map((v) => v.key);
  const { results } = await env.DB.prepare(
    `SELECT * FROM purchase_items WHERE image_url IS NULL AND photo_checked_at IS NULL
       AND vendor_key IN (${keys.map((_, i) => `?${i + 2}`).join(",")})
     ORDER BY created_at DESC LIMIT ?1`,
  )
    .bind(limit, ...keys)
    .all<ItemRow>();
  let found = 0;
  let lookups = 0;
  const filled = new Set<string>();
  const missed = new Set<string>();
  const stmts: D1PreparedStatement[] = [];
  for (const i of results) {
    const nameKey = `${i.vendor_key}|${i.name.toLowerCase()}`;
    if (filled.has(nameKey)) continue; // got it with a same-named line
    const key = JSON.stringify([i.vendor_key, i.handle, i.url, i.sku, i.name.toLowerCase()]);
    let photo: Awaited<ReturnType<typeof findProductPhoto>> = null;
    if (!missed.has(key)) {
      if (lookups >= maxLookups) continue; // next tick
      lookups++;
      try {
        photo = await findProductPhoto(env, cfg, i);
      } catch {
        continue; // vendor busy or down: try again later
      }
    }
    // Same name at the same vendor (e.g. other lines of one order) gets the same photo.
    stmts.push(
      photo
        ? env.DB.prepare(
            `UPDATE purchase_items SET image_url = ?3, url = COALESCE(url, ?4), handle = COALESCE(handle, ?5), photo_checked_at = ?6
             WHERE image_url IS NULL AND vendor_key = ?1 AND (id = ?2 OR lower(name) = lower(?7))`,
          ).bind(i.vendor_key, i.id, photo.imageUrl, photo.url, photo.handle, now, i.name)
        : env.DB.prepare("UPDATE purchase_items SET photo_checked_at = ?2 WHERE id = ?1").bind(i.id, now),
    );
    if (photo) {
      found++;
      filled.add(nameKey);
    } else missed.add(key);
  }
  await batch(env, stmts);
  return found;
}

/**
 * Vendor lookups per tick for the re-check: small on purpose (polite to vendors, and each lookup
 * is about 5 subrequests of the 5-minute cron's shared 50, #36). Items of stores we can't read
 * cost nothing and are stamped as they come.
 */
export const RECHECK_PER_TICK = 2;
/** Rows looked at per tick (one query), so stores we can't read don't hold up the rest. */
const RECHECK_ROWS = 20;
const RECHECK_EVERY_MS = 20 * 3_600_000;

/**
 * Re-check price and stock of items in open carts, due ones first: those with no reading time
 * (approved over the cap of an Approve all, or skipped by a cart's Re-check stock) and those
 * approved since their last reading. Then, when the daily re-check is on, the stalest past 20 h.
 */
export async function recheckCarts(env: Env, cfg: AppConfig | undefined, now = Date.now(), maxLookups = RECHECK_PER_TICK): Promise<{ checked: number; lookups: number }> {
  const due = "(checked_at IS NULL OR checked_at < decided_at)";
  const daily = !!cfg?.purchases.stock_recheck;
  const { results } = await env.DB.prepare(
    `SELECT * FROM purchase_items WHERE status = 'in_cart' AND (${due}${daily ? " OR checked_at < ?1" : ""})
     ORDER BY ${due} DESC, COALESCE(checked_at, 0), rowid LIMIT ?2`,
  )
    .bind(now - RECHECK_EVERY_MS, RECHECK_ROWS)
    .all<ItemRow>();
  if (!results.length) return { checked: 0, lookups: 0 };
  const { skipped, lookups } = await recheckItems(env, cfg, results, maxLookups);
  return { checked: results.length - skipped.length, lookups };
}

/**
 * Vendor lookups the re-check made in this cron run (keyed by the run's summary object). The
 * photo search waits for a tick where the re-check asked no vendor, so the two never add up in
 * one invocation's subrequests (#36).
 */
const recheckLookups = new WeakMap<object, number>();

export const purchasesJobs: AppJob[] = [
  {
    name: "purchases-tracking",
    needsConfig: true,
    run: async ({ env, now }) => {
      await pollShipments(env, now.getTime());
    },
  },
  {
    name: "purchases-recheck",
    needsConfig: true,
    run: async ({ env, cfg, now, summary }) => {
      recheckLookups.set(summary, (await recheckCarts(env, cfg, now.getTime())).lookups);
    },
  },
  {
    name: "purchases-photos",
    needsConfig: true,
    run: async ({ env, cfg, now, summary }) => {
      if (recheckLookups.get(summary)) return;
      await fillMissingPhotos(env, cfg, now.getTime());
    },
  },
  {
    name: "purchases-new-requests",
    needsConfig: true,
    run: async ({ env, cfg, now }) => {
      if (cfg) await announceNewRequests(env, cfg, now.getTime());
    },
  },
  {
    name: "purchases-stale",
    needsConfig: true,
    run: async ({ env, cfg, now }) => {
      if (cfg) await remindStale(env, cfg, now.getTime());
    },
  },
  {
    name: "purchases-cleanup",
    run: async ({ env, now }) => {
      const day = now.toISOString().slice(0, 10);
      if (await jobRan(env, "purchases_cleanup", day)) return;
      await purgeVendorCache(env, now.getTime());
      await purgeFetchGuard(env, now.getTime());
      await recordJob(env, "purchases_cleanup", day, now.getTime());
    },
  },
];
