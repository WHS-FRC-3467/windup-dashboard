/**
 * Season spending (docs/PURCHASES_PLAN.md §5): spent = placed orders' actual totals (shipping and
 * tax included) + paid reimbursements; committed = items in carts + approved, unpaid
 * reimbursements; pending = items awaiting approval + submitted reimbursements.
 * An order's actual total is split over its items in proportion to their estimated cost; a
 * request with two tags counts toward both tags. Financial accounts are separate from tags: an
 * order or paid reimbursement has at most one, so "by account" adds up to the money spent.
 * Orders under Needs review (`needs_review = 1`) still count as spent; the part of Spent they make
 * up is also reported on its own (awaitingReview*), with the same per-order amount.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import type { AccountSpendingDto, SpendingDto, SpendingRow } from "./types";
import { orderDtos, reimbursementDtos, rowsIn, seasonFor, type ItemRow, type OrderRow, type ReimbursementRow } from "./db";

const UNTAGGED = "Untagged";
const NO_ACCOUNT = "No account";

/**
 * The By account row an order or reimbursement lands on: an account in Settings, matched without
 * case so an old spelling still lands on the current one; "none" when no account is set.
 */
export function accountKeyOf(cfg: AppConfig, account: string | null | undefined): { key: string; label: string } {
  const name = account?.trim() || null;
  if (!name) return { key: "none", label: NO_ACCOUNT };
  const label = cfg.purchases.accounts.find((a) => a.toLowerCase() === name.toLowerCase()) ?? name;
  return { key: `account:${label.toLowerCase()}`, label };
}

/** Actual total of a placed order. */
export function orderActual(o: Pick<OrderRow, "total_cents" | "subtotal_cents" | "shipping_cents" | "tax_cents">, estimate: number): number {
  if (o.total_cents !== null) return o.total_cents;
  return (o.subtotal_cents ?? estimate) + (o.shipping_cents ?? 0) + (o.tax_cents ?? 0);
}

/** Split `total` over weights (largest-remainder, so the parts add up exactly). */
export function allocate(total: number, weights: number[]): number[] {
  if (!weights.length) return [];
  const sum = weights.reduce((a, b) => a + b, 0);
  const w = sum > 0 ? weights : weights.map(() => 1);
  const s = sum > 0 ? sum : weights.length;
  const raw = w.map((x) => (total * x) / s);
  const out = raw.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k].i]++;
  return out;
}

type Bucket = "spentCents" | "committedCents" | "pendingCents";

class Rows {
  private m = new Map<string, SpendingRow>();
  add(key: string, label: string, bucket: Bucket, cents: number) {
    if (!cents) return;
    const r = this.m.get(key) ?? { key, label, spentCents: 0, committedCents: 0, pendingCents: 0 };
    r[bucket] += cents;
    this.m.set(key, r);
  }
  list(): SpendingRow[] {
    return [...this.m.values()].sort((a, b) => b.spentCents + b.committedCents + b.pendingCents - (a.spentCents + a.committedCents + a.pendingCents));
  }
}

export async function spendingFor(env: Env, cfg: AppConfig, now = Date.now()): Promise<SpendingDto & { lines: SpendLine[] }> {
  const season = seasonFor(cfg, now);
  const tz = cfg.timezone;

  const { results: orders } = await env.DB.prepare("SELECT * FROM purchase_orders WHERE status IN ('ordered', 'received') AND placed_at >= ?1 AND placed_at < ?2")
    .bind(season.from, season.to)
    .all<OrderRow>();
  const { results: items } = await env.DB.prepare(
    `SELECT i.* FROM purchase_items i
     LEFT JOIN purchase_orders o ON o.id = i.order_id
     WHERE i.status IN ('pending', 'in_cart')
        OR (i.status IN ('ordered', 'received') AND o.status IN ('ordered', 'received') AND o.placed_at >= ?1 AND o.placed_at < ?2)`,
  )
    .bind(season.from, season.to)
    .all<ItemRow>();
  const { results: tagRows } = await env.DB.prepare(
    "SELECT x.request_id AS owner, t.name FROM purchase_request_tags x JOIN purchase_tags t ON t.id = x.tag_id",
  ).all<{ owner: string; name: string }>();
  const { results: reimbs } = await env.DB.prepare(
    // A paid reimbursement counts in the season it was paid in (#42): money bought before the season
    // started and paid back during it left the account this season.
    "SELECT * FROM purchase_reimbursements WHERE status IN ('submitted', 'approved') OR (status = 'paid' AND COALESCE(paid_on, purchased_on) >= ?1 AND COALESCE(paid_on, purchased_on) < ?2)",
  )
    .bind(DateTime.fromMillis(season.from, { zone: tz }).toISODate(), DateTime.fromMillis(season.to, { zone: tz }).toISODate())
    .all<ReimbursementRow>();
  const { results: reimbTags } = await env.DB.prepare(
    "SELECT x.reimbursement_id AS owner, t.name FROM purchase_reimbursement_tags x JOIN purchase_tags t ON t.id = x.tag_id",
  ).all<{ owner: string; name: string }>();

  const tagsOf = new Map<string, string[]>();
  for (const r of tagRows) tagsOf.set(r.owner, [...(tagsOf.get(r.owner) ?? []), r.name]);
  const rTagsOf = new Map<string, string[]>();
  for (const r of reimbTags) rTagsOf.set(r.owner, [...(rTagsOf.get(r.owner) ?? []), r.name]);

  const byTag = new Rows();
  const byVendor = new Rows();
  const byAccount = new Rows();
  /** Accounts in Settings, by lowercase name: an old spelling in a row still lands on the current one. */
  const accountOf = (account: string | null | undefined) => accountKeyOf(cfg, account);
  const spentFrom = (account: string | null | undefined, cents: number) => {
    const a = accountOf(account);
    byAccount.add(a.key, a.label, "spentCents", cents);
  };
  /** Spent orders still under Needs review: a part of Spent, per account key too. */
  let reviewCents = 0;
  let reviewOrders = 0;
  const reviewByAccount = new Map<string, number>();
  const byMonth = new Map<string, number>();
  const lines: SpendLine[] = [];
  let spent = 0;
  let committed = 0;
  let pending = 0;

  const credit = (tags: string[], vendorKey: string, vendorLabel: string, bucket: Bucket, cents: number) => {
    for (const t of tags.length ? tags : [UNTAGGED]) byTag.add(`tag:${t.toLowerCase()}`, t, bucket, cents);
    byVendor.add(vendorKey, vendorLabel, bucket, cents);
  };

  // Placed orders: actual totals, split over their items.
  const itemsByOrder = new Map<string, ItemRow[]>();
  for (const i of items) if (i.order_id && (i.status === "ordered" || i.status === "received")) itemsByOrder.set(i.order_id, [...(itemsByOrder.get(i.order_id) ?? []), i]);
  for (const o of orders) {
    const its = itemsByOrder.get(o.id) ?? [];
    const est = its.reduce((n, i) => n + i.unit_price_cents * i.qty, 0);
    const actual = orderActual(o, est);
    spent += actual;
    spentFrom(o.account, actual);
    const awaiting = !!o.needs_review;
    if (awaiting) {
      reviewCents += actual;
      reviewOrders++;
      const key = accountOf(o.account).key;
      reviewByAccount.set(key, (reviewByAccount.get(key) ?? 0) + actual);
    }
    const lineStatus = (status: string) => (awaiting ? `${status} (awaiting review)` : status);
    const month = DateTime.fromMillis(o.placed_at!, { zone: tz }).toFormat("yyyy-LL");
    byMonth.set(month, (byMonth.get(month) ?? 0) + actual);
    if (!its.length) {
      // No ordered or received items to split over: the page counts the whole total (Untagged),
      // so the CSV gets one line for the order itself and adds up to the same amount.
      credit([], o.vendor_key, o.vendor_name, "spentCents", actual);
      lines.push({ kind: "order", ref: o.id, date: o.placed_at!, vendor: o.vendor_name, orderNo: o.vendor_order_no, sku: null, name: "Order total (no ordered items)", qty: 0, cents: actual, tags: [], account: o.account ?? null, status: lineStatus(o.status) });
      continue;
    }
    const parts = allocate(actual, its.map((i) => i.unit_price_cents * i.qty));
    its.forEach((i, k) => {
      const tags = tagsOf.get(i.request_id) ?? [];
      credit(tags, o.vendor_key, o.vendor_name, "spentCents", parts[k]);
      lines.push({ kind: "order", ref: o.id, date: o.placed_at!, vendor: o.vendor_name, orderNo: o.vendor_order_no, sku: i.sku, name: i.name, qty: i.qty, cents: parts[k], tags, account: o.account ?? null, status: lineStatus(i.status) });
    });
  }

  // Carts and pending requests: estimates.
  for (const i of items) {
    if (i.status !== "pending" && i.status !== "in_cart") continue;
    const cents = i.unit_price_cents * i.qty;
    const bucket: Bucket = i.status === "in_cart" ? "committedCents" : "pendingCents";
    if (bucket === "committedCents") committed += cents;
    else pending += cents;
    credit(tagsOf.get(i.request_id) ?? [], i.vendor_key, i.vendor_name, bucket, cents);
  }

  // Reimbursements.
  for (const r of reimbs) {
    const bucket: Bucket = r.status === "paid" ? "spentCents" : r.status === "approved" ? "committedCents" : "pendingCents";
    if (bucket === "spentCents") {
      spent += r.amount_cents;
      spentFrom(r.account, r.amount_cents);
      const paidOn = r.paid_on ?? r.purchased_on;
      const month = paidOn.slice(0, 7);
      byMonth.set(month, (byMonth.get(month) ?? 0) + r.amount_cents);
      lines.push({ kind: "reimbursement", ref: r.id, date: Date.parse(`${paidOn}T12:00:00Z`), vendor: r.store, orderNo: r.paid_ref, sku: null, name: r.description, qty: 1, cents: r.amount_cents, tags: rTagsOf.get(r.id) ?? [], account: r.account ?? null, status: r.status });
    } else if (bucket === "committedCents") committed += r.amount_cents;
    else pending += r.amount_cents;
    credit(rTagsOf.get(r.id) ?? [], `reimb:${r.store.toLowerCase()}`, `${r.store} (reimbursed)`, bucket, r.amount_cents);
  }

  const budget = Math.round(cfg.purchases.budget.season_total * 100);
  return {
    seasonLabel: season.label,
    seasonFrom: season.from,
    seasonTo: season.to,
    budgetCents: budget,
    spentCents: spent,
    committedCents: committed,
    pendingCents: pending,
    remainingCents: budget - spent - committed,
    awaitingReviewCents: reviewCents,
    awaitingReviewOrders: reviewOrders,
    byTag: byTag.list(),
    byVendor: byVendor.list(),
    byAccount: accountRows(cfg, byAccount.list()).map((r) => ({ ...r, awaitingReviewCents: reviewByAccount.get(r.key) ?? 0 })),
    byMonth: [...byMonth].sort(([a], [b]) => a.localeCompare(b)).map(([month, spentCents]) => ({ month, spentCents })),
    lines: lines.sort((a, b) => a.date - b.date),
  };
}

/** Settings order first (every account, even at $0), then accounts no longer in Settings, then "No account". */
function accountRows(cfg: AppConfig, rows: SpendingRow[]): SpendingRow[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const out: SpendingRow[] = [];
  for (const a of cfg.purchases.accounts) {
    const key = `account:${a.toLowerCase()}`;
    if (out.some((r) => r.key === key)) continue;
    out.push(byKey.get(key) ?? { key, label: a, spentCents: 0, committedCents: 0, pendingCents: 0 });
    byKey.delete(key);
  }
  const none = byKey.get("none");
  byKey.delete("none");
  return [...out, ...byKey.values(), ...(none ? [none] : [])];
}

export interface SpendLine {
  kind: "order" | "reimbursement";
  /** The order's or reimbursement's id. */
  ref: string;
  date: number;
  vendor: string;
  orderNo: string | null;
  sku: string | null;
  name: string;
  qty: number;
  cents: number;
  tags: string[];
  /** Financial account that paid; null = not set. */
  account: string | null;
  /** Item (or order) status; " (awaiting review)" is added while the order is under Needs review. */
  status: string;
}

/**
 * What makes up one By account row (GET /spending/accounts/:key): this season's placed orders and
 * paid reimbursements on that account, each with the amount it adds to the row, newest first.
 * Built from the same lines as the row itself, so the amounts always add up to its Spent.
 */
export async function accountSpending(env: Env, cfg: AppConfig, key: string, now = Date.now()): Promise<AccountSpendingDto | null> {
  const s = await spendingFor(env, cfg, now);
  const row = s.byAccount.find((r) => r.key === key);
  if (!row) return null;
  const orderCents = new Map<string, number>();
  const reimbCents = new Map<string, number>();
  for (const l of s.lines) {
    if (accountKeyOf(cfg, l.account).key !== key) continue;
    const m = l.kind === "order" ? orderCents : reimbCents;
    m.set(l.ref, (m.get(l.ref) ?? 0) + l.cents);
  }
  const orders = (await rowsIn<OrderRow>(env, (ph) => `SELECT * FROM purchase_orders WHERE id IN (${ph})`, [...orderCents.keys()])).sort((a, b) => (b.placed_at ?? 0) - (a.placed_at ?? 0));
  const reimbs = (await rowsIn<ReimbursementRow>(env, (ph) => `SELECT * FROM purchase_reimbursements WHERE id IN (${ph})`, [...reimbCents.keys()])).sort((a, b) =>
    (b.paid_on ?? b.purchased_on).localeCompare(a.paid_on ?? a.purchased_on),
  );
  return {
    ...row,
    orders: (await orderDtos(env, orders)).map((o) => ({ ...o, spentCents: orderCents.get(o.id) ?? 0 })),
    reimbursements: (await reimbursementDtos(env, reimbs)).map((r) => ({ ...r, spentCents: reimbCents.get(r.id) ?? 0 })),
  };
}
