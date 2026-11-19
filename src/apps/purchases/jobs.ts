/**
 * Windup Purchases cron jobs (every 5-minute tick, after the shared steps):
 *   purchases-tracking  poll 17TRACK for undelivered shipments (each at most every 2 h)
 *   purchases-recheck   daily price/stock re-check of items in open carts, a few per tick
 *   purchases-photos    find vendor photos for items stored without one (recorded/imported orders), a few per tick
 *   purchases-cleanup   daily: drop vendor cache rows older than a week
 */
import type { AppJob } from "../types";
import { jobRan, recordJob } from "../../jobs/jobRuns";
import { applyRecheck } from "./ops";
import { findProductPhoto, recheck, VENDORS } from "./vendors/index";
import { purgeVendorCache } from "./vendors/fetcher";
import { pollShipments } from "./tracking";
import type { ItemRow } from "./db";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";

/** Items given a photo per tick: small on purpose (polite to vendors; the cache dedupes repeats). */
export const PHOTOS_PER_TICK = 5;

/** Look up photos for supported-vendor items that have none and haven't been tried. */
export async function fillMissingPhotos(env: Env, cfg: AppConfig | undefined, now = Date.now(), limit = PHOTOS_PER_TICK): Promise<number> {
  const keys = VENDORS.map((v) => v.key);
  const { results } = await env.DB.prepare(
    `SELECT * FROM purchase_items WHERE image_url IS NULL AND photo_checked_at IS NULL
       AND vendor_key IN (${keys.map((_, i) => `?${i + 2}`).join(",")})
     ORDER BY created_at DESC LIMIT ?1`,
  )
    .bind(limit, ...keys)
    .all<ItemRow>();
  let found = 0;
  const filled = new Set<string>();
  for (const i of results) {
    if (filled.has(`${i.vendor_key}|${i.name.toLowerCase()}`)) continue; // got it with a same-named line
    let photo: Awaited<ReturnType<typeof findProductPhoto>> = null;
    try {
      photo = await findProductPhoto(env, cfg, i);
    } catch {
      photo = null; // vendor busy or down: try again later
      continue;
    }
    // Same name at the same vendor (e.g. other lines of one order) gets the same photo.
    const stmt = photo
      ? env.DB.prepare(
          `UPDATE purchase_items SET image_url = ?3, url = COALESCE(url, ?4), handle = COALESCE(handle, ?5), photo_checked_at = ?6
           WHERE image_url IS NULL AND vendor_key = ?1 AND (id = ?2 OR lower(name) = lower(?7))`,
        ).bind(i.vendor_key, i.id, photo.imageUrl, photo.url, photo.handle, now, i.name)
      : env.DB.prepare("UPDATE purchase_items SET photo_checked_at = ?2 WHERE id = ?1").bind(i.id, now);
    await stmt.run();
    if (photo) {
      found++;
      filled.add(`${i.vendor_key}|${i.name.toLowerCase()}`);
    }
  }
  return found;
}

/** Items re-checked per tick: small and slow on purpose (polite to vendors). */
export const RECHECK_PER_TICK = 6;
const RECHECK_EVERY_MS = 20 * 3_600_000;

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
    run: async ({ env, cfg, now }) => {
      if (!cfg?.purchases.stock_recheck) return;
      const { results } = await env.DB.prepare(
        `SELECT * FROM purchase_items WHERE status = 'in_cart' AND (checked_at IS NULL OR checked_at < ?1)
         ORDER BY COALESCE(checked_at, 0) LIMIT ?2`,
      )
        .bind(now.getTime() - RECHECK_EVERY_MS, RECHECK_PER_TICK)
        .all<ItemRow>();
      for (const i of results) await applyRecheck(env, i.id, await recheck(env, cfg, i));
    },
  },
  {
    name: "purchases-photos",
    needsConfig: true,
    run: async ({ env, cfg, now }) => {
      await fillMissingPhotos(env, cfg, now.getTime());
    },
  },
  {
    name: "purchases-cleanup",
    run: async ({ env, now }) => {
      const day = now.toISOString().slice(0, 10);
      if (await jobRan(env, "purchases_cleanup", day)) return;
      await purgeVendorCache(env, now.getTime());
      await recordJob(env, "purchases_cleanup", day, now.getTime());
    },
  },
];
