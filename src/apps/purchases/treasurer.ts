/**
 * Windup Purchases, Treasurer tab (docs/PURCHASES_PLAN.md §12).
 *
 * - Budget categories: the Treasurer's monthly report sorts every expense into a fixed category
 *   (purchases.budget_categories). Each tag maps to one (purchase_tags.budget_category, else a
 *   built-in default for the starter tags); an order or reimbursement can have its own category,
 *   which wins over its tags. An item whose tags map to several categories goes under the one
 *   listed first in Settings.
 * - Month-end report: a month's placed orders and paid reimbursements, by account and category,
 *   with the same amounts as the Spending page (an order's actual total split over its items).
 * - Booster requests: spending Boosters money needs the President and the Treasurer to approve a
 *   written request, and a Board vote when it is outside the budget (bylaws). Approvals are
 *   recorded here; Boosters money spent without an approved request is flagged, not blocked.
 * - WHS purchase orders: requests made through the school, with their status.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError, notFound } from "../../api/http";
import { isoDate } from "../../lib/time";
import { actorLabel, getOrderRow, getReimbursementRow, logPurchase, newId, rowsIn, seasonFor, type Actor, type ItemRow, type OrderRow, type ReimbursementRow } from "./db";
import { resolveAccount } from "./ops";
import { allocate, accountKeyOf, orderActual } from "./spending";
import {
  SCHOOL_PO_OPEN,
  SCHOOL_PO_STATUSES,
  UNCATEGORIZED,
  type BoosterGap,
  type BoosterOffice,
  type BoosterRequestDto,
  type BoosterRequestInput,
  type BoostersDto,
  type BoosterStatus,
  type CategoriesDto,
  type MonthEndDto,
  type MonthEndLine,
  type SchoolPoDto,
  type SchoolPoInput,
  type SchoolPoStatus,
} from "./types";

const MAX_CENTS = 100_000_000;
const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, n) : null;
};
const isDate = (s: string | null | undefined): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && DateTime.fromISO(s).isValid;
function checkCents(n: unknown, what: string, min = 0): number {
  if (typeof n !== "number" || !Number.isInteger(n) || n < min || n > MAX_CENTS) throw new ApiError(400, "bad_request", `${what} must be a whole number of cents between ${min ? "1 cent" : "0"} and $1,000,000.`);
  return n;
}

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------

/**
 * Where the starter tags go when no admin has picked a category (lowercase tag name). Used only
 * when that category is in Settings. Tags not listed here start Uncategorized.
 */
export const DEFAULT_TAG_CATEGORIES: Readonly<Record<string, string>> = {
  drivetrain: "Parts (Robot)",
  mechanisms: "Parts (Robot)",
  electrical: "Parts (Robot)",
  pneumatics: "Parts (Robot)",
  tools: "Tools: Tools",
  "raw stock": "Materials: Shop",
  "shop supplies": "Materials: Shop",
};

/** The category in Settings spelled like `name` (any case), or null. */
export function canonCategory(cfg: AppConfig, name: string | null | undefined): string | null {
  const n = name?.replace(/\s+/g, " ").trim().toLowerCase();
  if (!n) return null;
  return cfg.purchases.budget_categories.find((c) => c.toLowerCase() === n) ?? null;
}

/**
 * A category picked by an admin: one in Settings (any case), or `keep` (what the row already has,
 * which may have since been removed from Settings). Empty → null. Anything else is a 400.
 */
export function resolveCategory(cfg: AppConfig, value: string | null | undefined, keep?: string | null): string | null {
  const name = value?.replace(/\s+/g, " ").trim();
  if (!name) return null;
  const hit = canonCategory(cfg, name);
  if (hit) return hit;
  if (keep && keep.toLowerCase() === name.toLowerCase()) return keep;
  throw new ApiError(400, "bad_request", `"${name.slice(0, 60)}" isn't one of the budget categories in Settings.`);
}

/**
 * The category a tag's spending goes under. Stored value: a category, or "" for "none on purpose"
 * (so a starter tag's default can be turned off). NULL: the default for its name.
 */
export function tagCategory(cfg: AppConfig, t: { name: string; budget_category?: string | null }): { category: string | null; isDefault: boolean } {
  const stored = t.budget_category;
  if (stored === "") return { category: null, isDefault: false };
  if (stored) return { category: canonCategory(cfg, stored) ?? stored, isDefault: false };
  const def = canonCategory(cfg, DEFAULT_TAG_CATEGORIES[t.name.toLowerCase()]);
  return { category: def, isDefault: !!def };
}

/** Of several categories, the one listed first in Settings (others after, by name). Null if none. */
export function firstCategory(cfg: AppConfig, cats: Array<string | null>): string | null {
  const have = [...new Set(cats.filter((c): c is string => !!c))];
  if (!have.length) return null;
  const rank = (c: string) => {
    const i = cfg.purchases.budget_categories.findIndex((x) => x.toLowerCase() === c.toLowerCase());
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return have.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
}

/** "Tools: Safety Gear" → ["Tools", "Safety Gear"]; "Parts (Robot)" → ["Parts (Robot)", ""]. */
export function splitCategory(c: string): [string, string] {
  const i = c.indexOf(":");
  return i < 0 ? [c, ""] : [c.slice(0, i).trim(), c.slice(i + 1).trim()];
}

interface TagCatRow {
  id: number;
  name: string;
  hidden: number;
  budget_category: string | null;
}

export async function categoriesDto(env: Env, cfg: AppConfig): Promise<CategoriesDto> {
  const { results } = await env.DB.prepare("SELECT id, name, hidden, budget_category FROM purchase_tags ORDER BY name COLLATE NOCASE").all<TagCatRow>();
  return {
    categories: cfg.purchases.budget_categories,
    tags: results.map((t) => ({ id: t.id, name: t.name, hidden: !!t.hidden, ...tagCategory(cfg, t), custom: t.budget_category !== null })),
  };
}

/** Set a tag's category (admin). null = back to the default; UNCATEGORIZED = none, even if a default exists. */
export async function setTagCategory(env: Env, cfg: AppConfig, actor: Actor, tagId: number, category: string | null): Promise<void> {
  const t = await env.DB.prepare("SELECT id, name, hidden, budget_category FROM purchase_tags WHERE id = ?1").bind(tagId).first<TagCatRow>();
  if (!t) throw notFound("Tag not found.");
  const value = category === null ? null : category.trim().toLowerCase() === UNCATEGORIZED.toLowerCase() ? "" : resolveCategory(cfg, category, t.budget_category);
  await env.DB.prepare("UPDATE purchase_tags SET budget_category = ?2 WHERE id = ?1").bind(tagId, value).run();
  await logPurchase(env, actorLabel(actor), "tag", String(tagId), "category", { category: value });
}

/** Set one order's or reimbursement's own category (admin); null = from its tags. */
export async function setRowCategory(env: Env, cfg: AppConfig, actor: Actor, kind: "order" | "reimbursement", id: string, category: string | null): Promise<void> {
  const row = kind === "order" ? await getOrderRow(env, id) : await getReimbursementRow(env, id);
  if (!row) throw notFound(kind === "order" ? "Order not found." : "Reimbursement not found.");
  const keep = (row as { budget_category?: string | null }).budget_category ?? null;
  const value = resolveCategory(cfg, category, keep);
  const table = kind === "order" ? "purchase_orders" : "purchase_reimbursements";
  await env.DB.prepare(`UPDATE ${table} SET budget_category = ?2, updated_at = ?3 WHERE id = ?1`).bind(id, value, Date.now()).run();
  await logPurchase(env, actorLabel(actor), kind, id, "category", { category: value });
}

/** Category of each request and reimbursement from its tags (one query each). */
async function tagCategoryMaps(env: Env, cfg: AppConfig): Promise<{ byRequest: Map<string, string | null>; byReimb: Map<string, string | null> }> {
  const [req, reimb] = await env.DB.batch([
    env.DB.prepare("SELECT x.request_id AS owner, t.name, t.budget_category FROM purchase_request_tags x JOIN purchase_tags t ON t.id = x.tag_id"),
    env.DB.prepare("SELECT x.reimbursement_id AS owner, t.name, t.budget_category FROM purchase_reimbursement_tags x JOIN purchase_tags t ON t.id = x.tag_id"),
  ]);
  const build = (rows: Array<{ owner: string; name: string; budget_category: string | null }>) => {
    const cats = new Map<string, Array<string | null>>();
    for (const r of rows) cats.set(r.owner, [...(cats.get(r.owner) ?? []), tagCategory(cfg, r).category]);
    return new Map([...cats].map(([k, v]) => [k, firstCategory(cfg, v)]));
  };
  return {
    byRequest: build((req.results ?? []) as Array<{ owner: string; name: string; budget_category: string | null }>),
    byReimb: build((reimb.results ?? []) as Array<{ owner: string; name: string; budget_category: string | null }>),
  };
}

// ---------------------------------------------------------------------------
// Boosters
// ---------------------------------------------------------------------------

interface BoosterRow {
  id: string;
  title: string;
  description: string | null;
  amount_cents: number;
  budget_category: string | null;
  outside_budget: number;
  president_by: string | null;
  president_id: string | null;
  president_at: number | null;
  treasurer_by: string | null;
  treasurer_id: string | null;
  treasurer_at: number | null;
  board_vote: "approved" | "denied" | null;
  board_vote_on: string | null;
  board_note: string | null;
  denied_by: string | null;
  denied_at: number | null;
  denied_note: string | null;
  order_id: string | null;
  reimbursement_id: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

/** Whether `account` is paid with Booster money (purchases.boosters.accounts, any case). */
export function isBoosterAccount(cfg: AppConfig, account: string | null | undefined): boolean {
  const a = account?.trim().toLowerCase();
  return !!a && cfg.purchases.boosters.accounts.some((x) => x.toLowerCase() === a);
}

export function boosterStatus(r: Pick<BoosterRow, "denied_at" | "board_vote" | "president_by" | "treasurer_by" | "outside_budget">): { status: BoosterStatus; missing: string[] } {
  if (r.denied_at || r.board_vote === "denied") return { status: "denied", missing: [] };
  const missing: string[] = [];
  if (!r.president_by) missing.push("President");
  if (!r.treasurer_by) missing.push("Treasurer");
  if (r.outside_budget && r.board_vote !== "approved") missing.push("Board vote");
  const status: BoosterStatus = !missing.length ? "approved" : missing.length === 1 && missing[0] === "Board vote" ? "needs_board" : "waiting";
  return { status, missing };
}

/** The emails that may sign for an office; empty = any admin records it. */
const signers = (cfg: AppConfig, office: BoosterOffice) => (office === "president" ? cfg.purchases.boosters.presidents : cfg.purchases.boosters.treasurers);

export function canSignOffice(cfg: AppConfig, actor: Actor, office: BoosterOffice): boolean {
  const list = signers(cfg, office);
  if (!list.length) return actor.role === "admin";
  return actor.kind === "google" && list.some((e) => e.toLowerCase() === actor.id.toLowerCase());
}

async function getBoosterRow(env: Env, id: string): Promise<BoosterRow | null> {
  return env.DB.prepare("SELECT * FROM purchase_booster_requests WHERE id = ?1").bind(id).first<BoosterRow>();
}

/** Estimated cents of orders' items still on them (carts have no total yet). */
async function orderEstimates(env: Env, ids: string[]): Promise<Map<string, number>> {
  const rows = await rowsIn<{ order_id: string; est: number }>(
    env,
    (ph) => `SELECT order_id, SUM(unit_price_cents * qty) AS est FROM purchase_items WHERE order_id IN (${ph}) AND status IN ('in_cart', 'ordered', 'received') GROUP BY order_id`,
    ids,
  );
  return new Map(rows.map((r) => [r.order_id, r.est ?? 0]));
}

async function boosterDtos(env: Env, rows: BoosterRow[]): Promise<BoosterRequestDto[]> {
  const orderIds = rows.map((r) => r.order_id).filter((x): x is string => !!x);
  const reimbIds = rows.map((r) => r.reimbursement_id).filter((x): x is string => !!x);
  const orders = new Map((await rowsIn<OrderRow>(env, (ph) => `SELECT * FROM purchase_orders WHERE id IN (${ph})`, orderIds)).map((o) => [o.id, o]));
  const reimbs = new Map((await rowsIn<ReimbursementRow>(env, (ph) => `SELECT * FROM purchase_reimbursements WHERE id IN (${ph})`, reimbIds)).map((r) => [r.id, r]));
  const est = orderIds.length ? await orderEstimates(env, orderIds) : new Map<string, number>();
  return rows.map((r) => {
    const o = r.order_id ? orders.get(r.order_id) : undefined;
    const m = r.reimbursement_id ? reimbs.get(r.reimbursement_id) : undefined;
    const orderCents = o ? (o.status === "cart" ? (est.get(o.id) ?? 0) : orderActual(o, est.get(o.id) ?? 0)) : 0;
    const spent = Math.max(orderCents, m?.amount_cents ?? 0);
    return {
      id: r.id,
      title: r.title,
      description: r.description,
      amountCents: r.amount_cents,
      category: r.budget_category,
      outsideBudget: !!r.outside_budget,
      ...boosterStatus(r),
      president: r.president_by ? { by: r.president_by, at: r.president_at ?? 0 } : null,
      treasurer: r.treasurer_by ? { by: r.treasurer_by, at: r.treasurer_at ?? 0 } : null,
      board: r.board_vote ? { vote: r.board_vote, on: r.board_vote_on, note: r.board_note } : null,
      denied: r.denied_at ? { by: r.denied_by ?? "", at: r.denied_at, note: r.denied_note } : null,
      order: o ? { id: o.id, vendorName: o.vendor_name, vendorOrderNo: o.vendor_order_no, status: o.status, totalCents: o.status === "cart" ? orderCents : orderActual(o, est.get(o.id) ?? 0) } : null,
      reimbursement: m ? { id: m.id, store: m.store, submitterName: m.submitter_name, status: m.status, amountCents: m.amount_cents } : null,
      overApproved: spent > r.amount_cents,
      createdBy: r.created_by,
      createdAt: r.created_at,
    };
  });
}

export async function getBoosterDto(env: Env, id: string): Promise<BoosterRequestDto> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  return (await boosterDtos(env, [r]))[0];
}

/** Ids of orders and reimbursements covered by an approved Booster request. */
async function approvedCoverage(env: Env): Promise<{ orders: Set<string>; reimbs: Set<string>; byOrder: Map<string, string>; byReimb: Map<string, string> }> {
  const { results } = await env.DB.prepare("SELECT * FROM purchase_booster_requests WHERE order_id IS NOT NULL OR reimbursement_id IS NOT NULL").all<BoosterRow>();
  const out = { orders: new Set<string>(), reimbs: new Set<string>(), byOrder: new Map<string, string>(), byReimb: new Map<string, string>() };
  for (const r of results) {
    const ok = boosterStatus(r).status === "approved";
    if (r.order_id) {
      out.byOrder.set(r.order_id, r.id);
      if (ok) out.orders.add(r.order_id);
    }
    if (r.reimbursement_id) {
      out.byReimb.set(r.reimbursement_id, r.id);
      if (ok) out.reimbs.add(r.reimbursement_id);
    }
  }
  return out;
}

export async function boostersDto(env: Env, cfg: AppConfig, actor: Actor, now = Date.now()): Promise<BoostersDto> {
  const { results } = await env.DB.prepare("SELECT * FROM purchase_booster_requests ORDER BY created_at DESC LIMIT 300").all<BoosterRow>();
  const requests = await boosterDtos(env, results);
  // Waiting first, then the rest, newest first within each.
  const rank: Record<BoosterStatus, number> = { waiting: 0, needs_board: 1, approved: 2, denied: 3 };
  requests.sort((a, b) => rank[a.status] - rank[b.status] || b.createdAt - a.createdAt);
  return {
    accounts: cfg.purchases.boosters.accounts,
    canSign: { president: canSignOffice(cfg, actor, "president"), treasurer: canSignOffice(cfg, actor, "treasurer") },
    openOffices: { president: !cfg.purchases.boosters.presidents.length, treasurer: !cfg.purchases.boosters.treasurers.length },
    requests,
    gaps: await boosterGaps(env, cfg, now),
  };
}

/** This season's Boosters spending (placed orders, paid reimbursements) with no approved request. */
export async function boosterGaps(env: Env, cfg: AppConfig, now = Date.now()): Promise<BoosterGap[]> {
  const accounts = cfg.purchases.boosters.accounts.map((a) => a.toLowerCase());
  if (!accounts.length) return [];
  const season = seasonFor(cfg, now);
  const tz = cfg.timezone;
  const acc = JSON.stringify(accounts);
  const [o, r] = await env.DB.batch([
    env.DB.prepare(
      "SELECT * FROM purchase_orders WHERE status IN ('ordered', 'received') AND placed_at >= ?1 AND placed_at < ?2 AND lower(account) IN (SELECT value FROM json_each(?3)) ORDER BY placed_at DESC LIMIT 200",
    ).bind(season.from, season.to, acc),
    env.DB.prepare(
      "SELECT * FROM purchase_reimbursements WHERE status = 'paid' AND COALESCE(paid_on, purchased_on) >= ?1 AND COALESCE(paid_on, purchased_on) < ?2 AND lower(account) IN (SELECT value FROM json_each(?3)) ORDER BY paid_on DESC LIMIT 200",
    ).bind(isoDate(tz, season.from), isoDate(tz, season.to), acc),
  ]);
  const orders = (o.results ?? []) as OrderRow[];
  const reimbs = (r.results ?? []) as ReimbursementRow[];
  const cover = await approvedCoverage(env);
  const est = orders.length ? await orderEstimates(env, orders.map((x) => x.id)) : new Map<string, number>();
  const gaps: BoosterGap[] = [];
  for (const x of orders) {
    if (cover.orders.has(x.id)) continue;
    gaps.push({ kind: "order", id: x.id, date: isoDate(tz, x.placed_at!), payee: x.vendor_name, account: x.account ?? "", cents: orderActual(x, est.get(x.id) ?? 0), requestId: cover.byOrder.get(x.id) ?? null });
  }
  for (const x of reimbs) {
    if (cover.reimbs.has(x.id)) continue;
    gaps.push({ kind: "reimbursement", id: x.id, date: x.paid_on ?? x.purchased_on, payee: `${x.store} (${x.submitter_name ?? "reimbursement"})`, account: x.account ?? "", cents: x.amount_cents, requestId: cover.byReimb.get(x.id) ?? null });
  }
  return gaps.sort((a, b) => b.date.localeCompare(a.date));
}

function boosterInput(cfg: AppConfig, input: Partial<BoosterRequestInput>, keepCategory: string | null, partial: boolean) {
  const out: { title?: string; description?: string | null; amount?: number; category?: string | null; outside?: number } = {};
  if (input.title !== undefined || !partial) {
    const t = clip(input.title, 120);
    if (!t) throw new ApiError(400, "bad_request", "Give the request a title.");
    out.title = t;
  }
  if (input.description !== undefined) out.description = clip(input.description, 2000);
  if (input.amountCents !== undefined || !partial) out.amount = checkCents(input.amountCents, "Amount", 1);
  if (input.category !== undefined) out.category = resolveCategory(cfg, input.category, keepCategory);
  if (input.outsideBudget !== undefined) out.outside = input.outsideBudget ? 1 : 0;
  return out;
}

export async function createBoosterRequest(env: Env, cfg: AppConfig, actor: Actor, input: BoosterRequestInput): Promise<string> {
  const v = boosterInput(cfg, input, null, false);
  const id = newId("bst");
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO purchase_booster_requests (id, title, description, amount_cents, budget_category, outside_budget, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)`,
  )
    .bind(id, v.title, v.description ?? null, v.amount, v.category ?? null, v.outside ?? 0, actorLabel(actor), now)
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, "created", { amount: v.amount, outside: !!v.outside });
  return id;
}

/** Edit a request (admin). A new amount, title or out-of-budget flag clears every approval: they were given for the old one. */
export async function editBoosterRequest(env: Env, cfg: AppConfig, actor: Actor, id: string, input: Partial<BoosterRequestInput>): Promise<{ clearedApprovals: boolean }> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  const v = boosterInput(cfg, input, r.budget_category, true);
  const changed =
    (v.amount !== undefined && v.amount !== r.amount_cents) || (v.title !== undefined && v.title !== r.title) || (v.outside !== undefined && v.outside !== r.outside_budget);
  const hadApprovals = !!(r.president_by || r.treasurer_by || r.board_vote);
  const clear = changed && hadApprovals;
  await env.DB.prepare(
    `UPDATE purchase_booster_requests SET title = COALESCE(?2, title), description = CASE WHEN ?3 THEN ?4 ELSE description END, amount_cents = COALESCE(?5, amount_cents),
       budget_category = CASE WHEN ?6 THEN ?7 ELSE budget_category END, outside_budget = COALESCE(?8, outside_budget), updated_at = ?9
       ${clear ? ", president_by = NULL, president_id = NULL, president_at = NULL, treasurer_by = NULL, treasurer_id = NULL, treasurer_at = NULL, board_vote = NULL, board_vote_on = NULL, board_note = NULL" : ""}
     WHERE id = ?1`,
  )
    .bind(id, v.title ?? null, v.description !== undefined ? 1 : 0, v.description ?? null, v.amount ?? null, v.category !== undefined ? 1 : 0, v.category ?? null, v.outside ?? null, Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, "edited", { ...input, clearedApprovals: clear });
  return { clearedApprovals: clear };
}

/** Sign (or take back a signature) for one office. One person can't sign for both offices. */
export async function signBoosterRequest(env: Env, cfg: AppConfig, actor: Actor, id: string, office: BoosterOffice, undo = false): Promise<void> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  const title = office === "president" ? "President" : "Treasurer";
  const mine = office === "president" ? r.president_id : r.treasurer_id;
  const other = office === "president" ? r.treasurer_id : r.president_id;
  if (undo) {
    if (!mine) return;
    if (mine.toLowerCase() !== actor.id.toLowerCase() && actor.role !== "admin") throw new ApiError(403, "forbidden", `Only the person who approved, or an admin, can take back the ${title}'s approval.`);
  } else {
    if (!canSignOffice(cfg, actor, office)) {
      throw new ApiError(403, "forbidden", signers(cfg, office).length ? `Only the Boosters ${title} can approve as ${title}.` : `Only an admin can record the ${title}'s approval.`);
    }
    if (r.denied_at) throw new ApiError(409, "conflict", "This request was denied.");
    if (mine) throw new ApiError(409, "conflict", `The ${title} already approved this request.`);
    if (other && other.toLowerCase() === actor.id.toLowerCase()) throw new ApiError(409, "conflict", "The President and the Treasurer must be two different people.");
  }
  await env.DB.prepare(`UPDATE purchase_booster_requests SET ${office}_by = ?2, ${office}_id = ?3, ${office}_at = ?4, updated_at = ?5 WHERE id = ?1`)
    .bind(id, undo ? null : actorLabel(actor), undo ? null : actor.id, undo ? null : Date.now(), Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, undo ? `${office}_unsigned` : `${office}_signed`);
}

export async function recordBoardVote(env: Env, cfg: AppConfig, actor: Actor, id: string, vote: "approved" | "denied" | null, on?: string | null, note?: string | null): Promise<void> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  if (on && !isDate(on)) throw new ApiError(400, "bad_request", "The vote date must be a date (YYYY-MM-DD).");
  const day = vote ? (on ?? isoDate(cfg.timezone, Date.now())) : null;
  await env.DB.prepare("UPDATE purchase_booster_requests SET board_vote = ?2, board_vote_on = ?3, board_note = ?4, updated_at = ?5 WHERE id = ?1")
    .bind(id, vote, day, vote ? clip(note, 500) : null, Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, "board_vote", { vote, on: day });
}

export async function denyBoosterRequest(env: Env, actor: Actor, id: string, denied: boolean, note?: string | null): Promise<void> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  await env.DB.prepare("UPDATE purchase_booster_requests SET denied_by = ?2, denied_at = ?3, denied_note = ?4, updated_at = ?5 WHERE id = ?1")
    .bind(id, denied ? actorLabel(actor) : null, denied ? Date.now() : null, denied ? clip(note, 500) : null, Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, denied ? "denied" : "undenied", note ? { note } : undefined);
}

/** Link the order (a cart too: approve before ordering) or reimbursement a request covers. undefined = unchanged, null = unlink. */
export async function linkBoosterRequest(env: Env, actor: Actor, id: string, link: { orderId?: string | null; reimbursementId?: string | null }): Promise<void> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  if (link.orderId) {
    const o = await getOrderRow(env, link.orderId);
    if (!o || o.status === "cancelled") throw notFound("Order not found.");
    const other = await env.DB.prepare("SELECT id FROM purchase_booster_requests WHERE order_id = ?1 AND id != ?2").bind(link.orderId, id).first();
    if (other) throw new ApiError(409, "conflict", "Another Booster request already covers that order.");
  }
  if (link.reimbursementId) {
    const m = await getReimbursementRow(env, link.reimbursementId);
    if (!m || m.status === "denied") throw notFound("Reimbursement not found.");
    const other = await env.DB.prepare("SELECT id FROM purchase_booster_requests WHERE reimbursement_id = ?1 AND id != ?2").bind(link.reimbursementId, id).first();
    if (other) throw new ApiError(409, "conflict", "Another Booster request already covers that reimbursement.");
  }
  await env.DB.prepare(
    "UPDATE purchase_booster_requests SET order_id = CASE WHEN ?2 THEN ?3 ELSE order_id END, reimbursement_id = CASE WHEN ?4 THEN ?5 ELSE reimbursement_id END, updated_at = ?6 WHERE id = ?1",
  )
    .bind(id, link.orderId !== undefined ? 1 : 0, link.orderId ?? null, link.reimbursementId !== undefined ? 1 : 0, link.reimbursementId ?? null, Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "booster", id, "linked", link);
}

export async function deleteBoosterRequest(env: Env, actor: Actor, id: string): Promise<void> {
  const r = await getBoosterRow(env, id);
  if (!r) throw notFound("Booster request not found.");
  await env.DB.prepare("DELETE FROM purchase_booster_requests WHERE id = ?1").bind(id).run();
  await logPurchase(env, actorLabel(actor), "booster", id, "deleted", { title: r.title, amount: r.amount_cents });
}

// ---------------------------------------------------------------------------
// WHS purchase orders
// ---------------------------------------------------------------------------

interface PoRow {
  id: string;
  po_number: string | null;
  vendor: string;
  description: string;
  amount_cents: number;
  account: string | null;
  budget_category: string | null;
  status: SchoolPoStatus;
  requested_on: string;
  status_on: string | null;
  order_id: string | null;
  notes: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

async function poDtos(env: Env, rows: PoRow[]): Promise<SchoolPoDto[]> {
  const orders = new Map(
    (await rowsIn<OrderRow>(env, (ph) => `SELECT * FROM purchase_orders WHERE id IN (${ph})`, rows.map((r) => r.order_id).filter((x): x is string => !!x))).map((o) => [o.id, o]),
  );
  return rows.map((r) => {
    const o = r.order_id ? orders.get(r.order_id) : undefined;
    return {
      id: r.id,
      poNumber: r.po_number,
      vendor: r.vendor,
      description: r.description,
      amountCents: r.amount_cents,
      account: r.account,
      category: r.budget_category,
      status: r.status,
      requestedOn: r.requested_on,
      statusOn: r.status_on,
      order: o ? { id: o.id, vendorName: o.vendor_name, vendorOrderNo: o.vendor_order_no, status: o.status } : null,
      notes: r.notes,
      createdBy: r.created_by,
      updatedAt: r.updated_at,
    };
  });
}

export async function listSchoolPos(env: Env): Promise<SchoolPoDto[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM purchase_school_pos ORDER BY CASE WHEN status IN ('requested', 'approved', 'ordered') THEN 0 ELSE 1 END, requested_on DESC, created_at DESC LIMIT 500`,
  ).all<PoRow>();
  return poDtos(env, results);
}

export async function getSchoolPoDto(env: Env, id: string): Promise<SchoolPoDto> {
  const r = await env.DB.prepare("SELECT * FROM purchase_school_pos WHERE id = ?1").bind(id).first<PoRow>();
  if (!r) throw notFound("Purchase order not found.");
  return (await poDtos(env, [r]))[0];
}

/** Create (id null) or edit a WHS purchase order (admin). */
export async function saveSchoolPo(env: Env, cfg: AppConfig, actor: Actor, id: string | null, input: Partial<SchoolPoInput>): Promise<string> {
  const old = id ? await env.DB.prepare("SELECT * FROM purchase_school_pos WHERE id = ?1").bind(id).first<PoRow>() : null;
  if (id && !old) throw notFound("Purchase order not found.");
  const creating = !old;
  const today = isoDate(cfg.timezone, Date.now());
  const pick = <K extends keyof SchoolPoInput>(k: K) => input[k] !== undefined;

  const vendor = pick("vendor") || creating ? clip(input.vendor, 120) : old!.vendor;
  if (!vendor) throw new ApiError(400, "bad_request", "Give the vendor.");
  const description = pick("description") || creating ? clip(input.description, 500) : old!.description;
  if (!description) throw new ApiError(400, "bad_request", "Say what the purchase order is for.");
  const amount = pick("amountCents") || creating ? checkCents(input.amountCents, "Amount") : old!.amount_cents;
  const requestedOn = pick("requestedOn") || creating ? input.requestedOn : old!.requested_on;
  if (!isDate(requestedOn)) throw new ApiError(400, "bad_request", "The request date must be a date (YYYY-MM-DD).");
  const status = pick("status") ? input.status! : (old?.status ?? "requested");
  if (!SCHOOL_PO_STATUSES.includes(status)) throw new ApiError(400, "bad_request", "Unknown status.");
  let statusOn = pick("statusOn") ? (input.statusOn ?? null) : (old?.status_on ?? null);
  if (status !== (old?.status ?? "requested") && !pick("statusOn")) statusOn = today;
  if (creating && !pick("statusOn")) statusOn = status === "requested" ? requestedOn : today;
  if (statusOn !== null && !isDate(statusOn)) throw new ApiError(400, "bad_request", "The status date must be a date (YYYY-MM-DD).");
  const poNumber = pick("poNumber") ? clip(input.poNumber, 60) : (old?.po_number ?? null);
  const account = pick("account") ? resolveAccount(cfg, input.account, { keep: old?.account }) : (old?.account ?? null);
  const category = pick("category") ? resolveCategory(cfg, input.category, old?.budget_category) : (old?.budget_category ?? null);
  const notes = pick("notes") ? clip(input.notes, 1000) : (old?.notes ?? null);
  let orderId = pick("orderId") ? (input.orderId ?? null) : (old?.order_id ?? null);
  if (orderId && pick("orderId")) {
    const o = await getOrderRow(env, orderId);
    if (!o) throw notFound("Linked order not found.");
    orderId = o.id;
  }
  const now = Date.now();
  const newIdValue = id ?? newId("spo");
  await env.DB.prepare(
    `INSERT INTO purchase_school_pos (id, po_number, vendor, description, amount_cents, account, budget_category, status, requested_on, status_on, order_id, notes, created_by, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)
     ON CONFLICT (id) DO UPDATE SET po_number = ?2, vendor = ?3, description = ?4, amount_cents = ?5, account = ?6, budget_category = ?7, status = ?8,
       requested_on = ?9, status_on = ?10, order_id = ?11, notes = ?12, updated_at = ?14`,
  )
    .bind(newIdValue, poNumber, vendor, description, amount, account, category, status, requestedOn, statusOn, orderId, notes, actorLabel(actor), now)
    .run();
  await logPurchase(env, actorLabel(actor), "school_po", newIdValue, creating ? "created" : "edited", { status, amount });
  return newIdValue;
}

export async function deleteSchoolPo(env: Env, actor: Actor, id: string): Promise<void> {
  const r = await env.DB.prepare("SELECT id, vendor, amount_cents FROM purchase_school_pos WHERE id = ?1").bind(id).first<{ vendor: string; amount_cents: number }>();
  if (!r) throw notFound("Purchase order not found.");
  await env.DB.prepare("DELETE FROM purchase_school_pos WHERE id = ?1").bind(id).run();
  await logPurchase(env, actorLabel(actor), "school_po", id, "deleted", { vendor: r.vendor, amount: r.amount_cents });
}

// ---------------------------------------------------------------------------
// Month-end report
// ---------------------------------------------------------------------------

/**
 * The month asked for ("YYYY-MM"), local to cfg.timezone. Without one: this month, or last month
 * during the first week (when the Treasurer closes the books).
 */
export function monthRange(cfg: AppConfig, month?: string | null, now = Date.now()): { month: string; label: string; from: number; to: number } {
  const tz = cfg.timezone;
  let start: DateTime;
  if (month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ApiError(400, "bad_request", "month must look like 2026-12.");
    start = DateTime.fromISO(`${month}-01`, { zone: tz });
  } else {
    const local = DateTime.fromMillis(now, { zone: tz });
    start = (local.day <= 7 ? local.minus({ months: 1 }) : local).startOf("month");
  }
  const end = start.plus({ months: 1 });
  return { month: start.toFormat("yyyy-LL"), label: start.toFormat("LLLL yyyy"), from: start.toMillis(), to: end.toMillis() };
}

const NO_ACCOUNT = "No account";

/** Orders placed and reimbursements paid in a month, by account and budget category. */
export async function monthEnd(env: Env, cfg: AppConfig, month?: string | null, now = Date.now()): Promise<MonthEndDto> {
  const m = monthRange(cfg, month, now);
  const tz = cfg.timezone;
  const fromDay = isoDate(tz, m.from);
  const toDay = isoDate(tz, m.to);

  const [ordersRes, reimbRes, owedRes, poRes, boosterRes] = await env.DB.batch([
    env.DB.prepare("SELECT * FROM purchase_orders WHERE status IN ('ordered', 'received') AND placed_at >= ?1 AND placed_at < ?2 ORDER BY placed_at").bind(m.from, m.to),
    env.DB.prepare("SELECT * FROM purchase_reimbursements WHERE status = 'paid' AND COALESCE(paid_on, purchased_on) >= ?1 AND COALESCE(paid_on, purchased_on) < ?2").bind(fromDay, toDay),
    env.DB.prepare("SELECT * FROM purchase_reimbursements WHERE status IN ('submitted', 'approved') AND purchased_on < ?1 ORDER BY purchased_on LIMIT 200").bind(toDay),
    env.DB.prepare(
      `SELECT * FROM purchase_school_pos WHERE requested_on < ?2 AND (requested_on >= ?1 OR status IN ('requested', 'approved', 'ordered') OR COALESCE(status_on, '') >= ?1)
       ORDER BY requested_on LIMIT 200`,
    ).bind(fromDay, toDay),
    env.DB.prepare(
      `SELECT * FROM purchase_booster_requests
        WHERE created_at < ?2 AND (created_at >= ?1 OR president_at >= ?1 OR treasurer_at >= ?1 OR denied_at >= ?1 OR board_vote_on >= ?3
              OR (denied_at IS NULL AND COALESCE(board_vote, '') != 'denied' AND (president_at IS NULL OR treasurer_at IS NULL OR (outside_budget = 1 AND board_vote IS NULL))))
        ORDER BY created_at LIMIT 200`,
    ).bind(m.from, m.to, fromDay),
  ]);
  const orders = (ordersRes.results ?? []) as OrderRow[];
  const reimbs = ((reimbRes.results ?? []) as ReimbursementRow[]).sort((a, b) => (a.paid_on ?? a.purchased_on).localeCompare(b.paid_on ?? b.purchased_on));
  const items = await rowsIn<ItemRow>(env, (ph) => `SELECT * FROM purchase_items WHERE order_id IN (${ph}) AND status IN ('ordered', 'received') ORDER BY created_at`, orders.map((o) => o.id));
  const files = new Map<string, number>();
  if (orders.length || reimbs.length) {
    const { results } = await env.DB.prepare(
      "SELECT COALESCE(order_id, reimbursement_id) AS owner, COUNT(*) AS n FROM purchase_files WHERE order_id IN (SELECT value FROM json_each(?1)) OR reimbursement_id IN (SELECT value FROM json_each(?2)) GROUP BY owner",
    )
      .bind(JSON.stringify(orders.map((o) => o.id)), JSON.stringify(reimbs.map((r) => r.id)))
      .all<{ owner: string; n: number }>();
    for (const r of results) files.set(r.owner, r.n);
  }
  const cats = await tagCategoryMaps(env, cfg);
  const cover = await approvedCoverage(env);

  const lines: MonthEndLine[] = [];
  const itemsByOrder = new Map<string, ItemRow[]>();
  for (const i of items) itemsByOrder.set(i.order_id!, [...(itemsByOrder.get(i.order_id!) ?? []), i]);

  for (const o of orders) {
    const its = itemsByOrder.get(o.id) ?? [];
    const actual = orderActual(o, its.reduce((n, i) => n + i.unit_price_cents * i.qty, 0));
    const own = o.budget_category ? (canonCategory(cfg, o.budget_category) ?? o.budget_category) : null;
    const base = {
      kind: "order" as const,
      ref: o.id,
      date: isoDate(tz, o.placed_at!),
      account: o.account ?? null,
      payee: o.vendor_name,
      reference: o.vendor_order_no,
      receipts: files.get(o.id) ?? 0,
      needsReview: !!o.needs_review,
      boosterUnapproved: isBoosterAccount(cfg, o.account) && !cover.orders.has(o.id),
    };
    if (!its.length) {
      lines.push({ ...base, category: own ?? UNCATEGORIZED, categoryFrom: own ? "order" : "none", description: o.notes?.slice(0, 200) || "Order total", cents: actual });
      continue;
    }
    const parts = allocate(actual, its.map((i) => i.unit_price_cents * i.qty));
    // One line per category on this order, in Settings order.
    const byCat = new Map<string, { cents: number; names: string[]; from: MonthEndLine["categoryFrom"] }>();
    its.forEach((i, k) => {
      const fromTags = cats.byRequest.get(i.request_id) ?? null;
      const cat = own ?? fromTags ?? UNCATEGORIZED;
      const from: MonthEndLine["categoryFrom"] = own ? "order" : fromTags ? "tags" : "none";
      const g = byCat.get(cat) ?? { cents: 0, names: [], from };
      g.cents += parts[k];
      g.names.push(i.qty > 1 ? `${i.name} x${i.qty}` : i.name);
      byCat.set(cat, g);
    });
    const ordered = [...byCat.keys()].sort((a, b) => (firstCategory(cfg, [a, b]) === a ? -1 : 1));
    for (const cat of ordered) {
      const g = byCat.get(cat)!;
      lines.push({ ...base, category: cat, categoryFrom: g.from, description: shorten(g.names.join("; "), 300), cents: g.cents });
    }
  }

  for (const r of reimbs) {
    const own = r.budget_category ? (canonCategory(cfg, r.budget_category) ?? r.budget_category) : null;
    const fromTags = cats.byReimb.get(r.id) ?? null;
    lines.push({
      kind: "reimbursement",
      ref: r.id,
      date: r.paid_on ?? r.purchased_on,
      account: r.account ?? null,
      category: own ?? fromTags ?? UNCATEGORIZED,
      categoryFrom: own ? "order" : fromTags ? "tags" : "none",
      payee: `${r.store} (reimbursed to ${r.submitter_name ?? "submitter"})`,
      description: shorten(r.description, 300),
      reference: r.paid_ref,
      cents: r.amount_cents,
      receipts: files.get(r.id) ?? 0,
      needsReview: false,
      boosterUnapproved: isBoosterAccount(cfg, r.account) && !cover.reimbs.has(r.id),
    });
  }
  lines.sort((a, b) => a.date.localeCompare(b.date));

  // Summaries.
  const acctLabel = (a: string | null) => (a ? accountKeyOf(cfg, a).label : NO_ACCOUNT);
  const accountOrder = [...cfg.purchases.accounts];
  const categoryOrder = [...cfg.purchases.budget_categories];
  const byAccount = new Map<string, Map<string, number>>();
  const byCategory = new Map<string, Map<string, number>>();
  let total = 0;
  let uncategorized = 0;
  let noAccount = 0;
  for (const l of lines) {
    const a = acctLabel(l.account);
    total += l.cents;
    if (l.category === UNCATEGORIZED) uncategorized += l.cents;
    if (!l.account) noAccount += l.cents;
    const ac = byAccount.get(a) ?? new Map<string, number>();
    ac.set(l.category, (ac.get(l.category) ?? 0) + l.cents);
    byAccount.set(a, ac);
    const ca = byCategory.get(l.category) ?? new Map<string, number>();
    ca.set(a, (ca.get(a) ?? 0) + l.cents);
    byCategory.set(l.category, ca);
  }
  const ordered = (keys: string[], order: string[], last: string) => {
    const rank = (k: string) => {
      if (k === last) return Number.MAX_SAFE_INTEGER;
      const i = order.findIndex((x) => x.toLowerCase() === k.toLowerCase());
      return i < 0 ? order.length : i;
    };
    return [...keys].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  };
  const sum = (mm: Map<string, number>) => [...mm.values()].reduce((x, y) => x + y, 0);

  const owed = ((owedRes.results ?? []) as ReimbursementRow[]).map((r) => ({
    id: r.id,
    name: r.submitter_name,
    store: r.store,
    purchasedOn: r.purchased_on,
    amountCents: r.amount_cents,
    status: r.status as "submitted" | "approved",
    description: shorten(r.description, 200),
  }));

  return {
    month: m.month,
    label: m.label,
    from: m.from,
    to: m.to,
    totalCents: total,
    uncategorizedCents: uncategorized,
    noAccountCents: noAccount,
    lines,
    byAccount: ordered([...byAccount.keys()], accountOrder, NO_ACCOUNT).map((a) => {
      const cm = byAccount.get(a)!;
      return { account: a, totalCents: sum(cm), categories: ordered([...cm.keys()], categoryOrder, UNCATEGORIZED).map((c) => ({ category: c, cents: cm.get(c)! })) };
    }),
    byCategory: ordered([...byCategory.keys()], categoryOrder, UNCATEGORIZED).map((c) => {
      const am = byCategory.get(c)!;
      return { category: c, totalCents: sum(am), byAccount: Object.fromEntries(am) };
    }),
    owed,
    schoolPos: await poDtos(env, (poRes.results ?? []) as PoRow[]),
    boosterRequests: await boosterDtos(env, (boosterRes.results ?? []) as BoosterRow[]),
  };
}

function shorten(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/** CSV rows for the month-end export. "lines": one row per line, in the report's columns. "summary": category × account. */
export function monthEndCsv(d: MonthEndDto, layout: "lines" | "summary"): { name: string; header: string[]; rows: unknown[][] } {
  const dollars = (c: number) => (c / 100).toFixed(2);
  if (layout === "summary") {
    const accounts = d.byAccount.map((a) => a.account);
    const rows: unknown[][] = d.byCategory.map((c) => {
      const [cat, sub] = splitCategory(c.category);
      return ["Expense", cat, sub, ...accounts.map((a) => (c.byAccount[a] ? dollars(c.byAccount[a]) : "")), dollars(c.totalCents)];
    });
    rows.push(["Total", "", "", ...d.byAccount.map((a) => dollars(a.totalCents)), dollars(d.totalCents)]);
    return { name: `treasurer-summary-${d.month}.csv`, header: ["Type", "Category", "Subcategory", ...accounts, "Total"], rows };
  }
  const rows = d.lines.map((l) => {
    const [cat, sub] = l.category === UNCATEGORIZED ? [UNCATEGORIZED, ""] : splitCategory(l.category);
    const flags = [l.needsReview ? "needs review" : "", l.boosterUnapproved ? "no Booster approval" : "", l.receipts ? "" : "no receipt"].filter(Boolean).join("; ");
    return [l.date, l.account ?? NO_ACCOUNT, "Expense", cat, sub, l.payee, l.description, dollars(l.cents), l.reference, l.kind === "order" ? "Order" : "Reimbursement", flags];
  });
  return {
    name: `treasurer-${d.month}.csv`,
    header: ["Date", "Source", "Type", "Category", "Subcategory", "Vendor / payee", "Description", "Amount", "Order # / ref", "Kind", "Check"],
    rows,
  };
}
