/**
 * DMs to the people who approve and order parts (purchases.reminders.people):
 *   - new requests: one DM listing the requests that came in since the last 5-minute run;
 *   - stale items (off by default): a digest of items that have waited in Approvals or in a cart
 *     for more than `stale_days` days without a change.
 *
 * Both run from the cron (./jobs.ts), not from the request that adds the parts. So every way of
 * making a request is covered (dashboard, Slack, Claude connector), several requests in a row make
 * one DM, and nobody's request pays for it. Like all of Purchases' DMs they go through `dmQueue`,
 * so nothing is sent or recorded while purchases.send_messages is off.
 *
 * What was sent is kept in `job_runs`, recorded before the DM is queued: a failure can lose a
 * reminder but never repeats one every five minutes.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { staffSlackIds } from "../../auth/staffSlack";
import { jobRan, recordJob, recordJobs } from "../../jobs/jobRuns";
import { esc } from "../../slack/blocks";
import { ownsRow } from "./db";
import { dmQueue, type PurchaseDm } from "./notify";

const DAY_MS = 86_400_000;
/** job_runs jobs: requests already announced (key: request id); days the stale check ran, and days it sent. */
const NEW_JOB = "purchases_new_request";
const STALE_CHECK_JOB = "purchases_stale_check";
const STALE_SENT_JOB = "purchases_stale_sent";

/** Requests older than this are never announced as new, so switching messages on doesn't replay old ones. */
export const NEW_REQUEST_WINDOW_MS = DAY_MS;
/** The stale digest goes out on the first run at or after this hour, in cfg.timezone. */
export const STALE_HOUR = 9;
/** Lines listed per section of a DM; the rest are counted. */
const MAX_LINES = 10;
/** Rows read per run, so one run's work stays small. */
const MAX_REQUESTS = 50;
const MAX_ITEMS = 200;

const days = (ms: number) => Math.floor(ms / DAY_MS);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const listed = (lines: string[]) => (lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `…and ${lines.length - MAX_LINES} more`] : lines);
const pageLink = (env: Env, page: string, label: string) => `<${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/purchases/${page}|${label}>`;

/** Reminder recipients that have a Slack account, as [email, Slack id]. One D1 query. */
async function recipients(env: Env, cfg: AppConfig): Promise<[string, string][]> {
  const { people } = cfg.purchases.reminders;
  const found = [...(await staffSlackIds(env, people))];
  if (!found.length) console.warn(`purchases: none of the ${people.length} reminder recipients has a Slack account linked`);
  return found;
}

interface NewRequestRow {
  id: string;
  requester_kind: "slack" | "google";
  requester_id: string;
  requester_name: string | null;
  title: string | null;
  priority: string;
  needed_by: string | null;
  items: number;
  first_item: string;
}

function newRequestsText(env: Env, rows: NewRequestRow[]): string {
  const lines = rows.map((r) => {
    const what = r.title ? `${esc(r.title)} (${plural(r.items, "item")})` : r.items === 1 ? esc(r.first_item) : `${esc(r.first_item)} and ${r.items - 1} more`;
    const from = r.requester_name ? ` from ${esc(r.requester_name)}` : "";
    return `• ${what}${from}${r.needed_by ? `, needed by ${r.needed_by}` : ""}${r.priority === "urgent" ? " *(urgent)*" : ""}`;
  });
  const head = rows.length === 1 ? "🛒 *New part request* waiting for approval:" : `🛒 *${rows.length} new part requests* waiting for approval:`;
  return `${head}\n${listed(lines).join("\n")}\n${pageLink(env, "approvals", "Open Approvals")}`;
}

/**
 * Tell the reminder recipients about requests that came in and still wait for approval, once each.
 * Nobody hears about a request they made themselves. One query per run when there is nothing new.
 */
export async function announceNewRequests(env: Env, cfg: AppConfig, now = Date.now()): Promise<number> {
  const p = cfg.purchases;
  if (!p.send_messages || !p.reminders.new_requests || !p.reminders.people.length) return 0;
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.requester_kind, r.requester_id, r.requester_name, r.title, r.priority, r.needed_by,
            COUNT(*) AS items, (SELECT name FROM purchase_items WHERE request_id = r.id AND status = 'pending' ORDER BY rowid LIMIT 1) AS first_item
     FROM purchase_requests r JOIN purchase_items i ON i.request_id = r.id AND i.status = 'pending'
     WHERE r.created_at > ?1 AND r.source != 'past_order'
       AND NOT EXISTS (SELECT 1 FROM job_runs j WHERE j.job = ?2 AND j.run_key = r.id)
     GROUP BY r.id ORDER BY r.created_at LIMIT ?3`,
  )
    .bind(now - NEW_REQUEST_WINDOW_MS, NEW_JOB, MAX_REQUESTS)
    .all<NewRequestRow>();
  if (!results.length) return 0;
  const to = await recipients(env, cfg);
  if (!to.length) return 0; // not recorded: announced if an account is linked within the window
  await recordJobs(
    env,
    NEW_JOB,
    results.map((r) => r.id),
    now,
  );
  const dms: PurchaseDm[] = [];
  for (const [email, slackId] of to) {
    const rows = results.filter((r) => !ownsRow({ kind: "google", id: email, name: null, role: "mentor", slackId }, r.requester_kind, r.requester_id));
    if (rows.length) dms.push({ userId: slackId, text: newRequestsText(env, rows) });
  }
  return dmQueue(env, dms);
}

interface StaleRow {
  name: string;
  qty: number;
  status: "pending" | "in_cart";
  vendor_name: string;
  updated_at: number;
  requester_name: string | null;
}

function staleText(env: Env, rows: StaleRow[], staleDays: number, now: number): string {
  const pending = rows.filter((r) => r.status === "pending");
  const carts = new Map<string, StaleRow[]>();
  for (const r of rows) if (r.status === "in_cart") carts.set(r.vendor_name, [...(carts.get(r.vendor_name) ?? []), r]);
  const parts = [`⏰ *Purchases waiting more than ${plural(staleDays, "day")} without an update*`];
  if (pending.length) {
    const lines = pending.map((r) => `• ${r.qty} × ${esc(r.name)}${r.requester_name ? ` for ${esc(r.requester_name)}` : ""}, ${plural(days(now - r.updated_at), "day")}`);
    parts.push(`*To approve*\n${listed(lines).join("\n")}\n${pageLink(env, "approvals", "Open Approvals")}`);
  }
  if (carts.size) {
    // Rows come oldest first, so each cart's first row is its oldest.
    const lines = [...carts].map(
      ([vendor, its]) => `• ${esc(vendor)} cart: ${plural(its.length, "item")}, ${its.length === 1 ? "" : "oldest "}${plural(days(now - its[0].updated_at), "day")}`,
    );
    parts.push(`*To order*\n${listed(lines).join("\n")}\n${pageLink(env, "carts", "Open Carts")}`);
  }
  return parts.join("\n\n");
}

/**
 * Once a day, send a digest of the items waiting too long. It goes out when an item has become
 * stale since the last digest, or when the last digest is `stale_days` days old and items still
 * wait, so the same list is not repeated daily. An item's clock restarts when it changes
 * (approved, quantity edited, moved back); price re-checks don't count.
 */
export async function remindStale(env: Env, cfg: AppConfig, now = Date.now()): Promise<number> {
  const p = cfg.purchases;
  if (!p.send_messages || !p.reminders.stale || !p.reminders.people.length) return 0;
  const local = DateTime.fromMillis(now, { zone: cfg.timezone });
  if (local.hour < STALE_HOUR) return 0;
  const today = local.toISODate()!;
  if (await jobRan(env, STALE_CHECK_JOB, today)) return 0;
  await recordJob(env, STALE_CHECK_JOB, today, now);

  const waitMs = p.reminders.stale_days * DAY_MS;
  const [itemsRes, lastRes] = await env.DB.batch<any>([
    env.DB.prepare(
      `SELECT i.name, i.qty, i.status, i.vendor_name, i.updated_at, r.requester_name
       FROM purchase_items i JOIN purchase_requests r ON r.id = i.request_id
       WHERE i.status IN ('pending', 'in_cart') AND i.updated_at < ?1 ORDER BY i.updated_at LIMIT ?2`,
    ).bind(now - waitMs, MAX_ITEMS),
    env.DB.prepare("SELECT MAX(ran_at) AS at FROM job_runs WHERE job = ?1").bind(STALE_SENT_JOB),
  ]);
  const rows = itemsRes.results as StaleRow[];
  if (!rows.length) return 0;
  const last = (lastRes.results[0]?.at as number | null) ?? null;
  // Half a day of slack: the daily run is not at exactly the same minute every day.
  const due = last === null || now - last >= waitMs - DAY_MS / 2 || rows.some((r) => r.updated_at + waitMs >= last);
  if (!due) return 0;
  const to = await recipients(env, cfg);
  if (!to.length) return 0;
  await recordJob(env, STALE_SENT_JOB, today, now);
  const text = staleText(env, rows, p.reminders.stale_days, now);
  return dmQueue(
    env,
    to.map(([, userId]) => ({ userId, text })),
  );
}
