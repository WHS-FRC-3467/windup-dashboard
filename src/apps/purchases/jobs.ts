/**
 * Windup Purchases cron jobs (every 5-minute tick, after the shared steps):
 *   purchases-tracking  poll 17TRACK for undelivered shipments (each at most every 2 h)
 *   purchases-recheck   daily price/stock re-check of items in open carts, a few per tick
 *   purchases-cleanup   daily: drop vendor cache rows older than a week
 */
import type { AppJob } from "../types";
import { jobRan, recordJob } from "../../jobs/jobRuns";
import { applyRecheck } from "./ops";
import { recheck } from "./vendors/index";
import { purgeVendorCache } from "./vendors/fetcher";
import { pollShipments } from "./tracking";
import type { ItemRow } from "./db";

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
    name: "purchases-cleanup",
    run: async ({ env, now }) => {
      const day = now.toISOString().slice(0, 10);
      if (await jobRan(env, "purchases_cleanup", day)) return;
      await purgeVendorCache(env, now.getTime());
      await recordJob(env, "purchases_cleanup", day, now.getTime());
    },
  },
];
