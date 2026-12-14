/**
 * Windup Purchases mutations: requests, approvals, carts, orders, past orders, shipments,
 * receiving, reimbursements and tags. Every change is logged in purchase_log.
 * Callers check permissions (api.ts / slack.ts); these functions check state.
 */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError, notFound } from "../../api/http";
import type { NewItem, NewReimbursement, NewRequest, PastOrderInput, PlaceOrder, QtyChange, ShipmentStatus } from "./types";
import { MAX_LINE_QTY } from "./schemas";
import {
  actorLabel,
  batch,
  findDuplicateOrder,
  findProbableDuplicateOrder,
  getItemRow,
  getOrderRow,
  getReimbursementRow,
  getRequestRow,
  guessCarrier,
  localDateMs,
  logPurchase,
  newId,
  ownsRow,
  probableDuplicateNote,
  resolveTagIds,
  type Actor,
  type ItemRow,
  type OrderRow,
} from "./db";
import { resolveVendor, vendorByKey } from "./vendors/sites";
import { productFor, recheck } from "./vendors/index";

const MAX_ITEMS = 50;
const MAX_CENTS = 100_000_000; // $1,000,000

const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").trim();
  return t ? t.slice(0, n) : null;
};

function checkMoney(n: number | null | undefined, what: string): number | null {
  if (n === null || n === undefined) return null;
  if (!Number.isInteger(n) || n < 0 || n > MAX_CENTS) throw new ApiError(400, "bad_request", `${what} must be a whole number of cents between 0 and $1,000,000.`);
  return n;
}

function safeUrl(u: string | null | undefined): string | null {
  const t = clip(u, 1000);
  if (!t) return null;
  try {
    const x = new URL(t);
    return x.protocol === "https:" || x.protocol === "http:" ? x.toString() : null;
  } catch {
    return null;
  }
}

const isDate = (s: string | null | undefined) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

interface CleanItem {
  vendor_key: string;
  vendor_name: string;
  source: NewItem["source"];
  handle: string | null;
  variant_id: string | null;
  sku: string | null;
  name: string;
  variant_label: string | null;
  url: string | null;
  image_url: string | null;
  unit_price_cents: number;
  qty: number;
  in_stock: number | null;
  price_now: number | null;
  notes: string | null;
}

/**
 * Validate items; for supported vendors, re-read price and stock (cache-first, so a part the
 * requester just looked at costs nothing) unless `verify` is false (Slack: the modal already did).
 */
/**
 * Most vendor lookups one create or edit makes. A lookup the cache can't answer costs about five
 * subrequests and a request may make 50 in all, so a long list is checked only this far; the
 * re-check job (jobs.ts) reads price and stock for the rest.
 */
export const VERIFY_MAX = 6;

async function cleanItems(env: Env, cfg: AppConfig, items: NewItem[], verify: boolean): Promise<CleanItem[]> {
  let lookups = 0;
  if (!items.length) throw new ApiError(400, "bad_request", "Add at least one item.");
  if (items.length > MAX_ITEMS) throw new ApiError(400, "bad_request", `At most ${MAX_ITEMS} items per request.`);
  const out: CleanItem[] = [];
  for (const [n, it] of items.entries()) {
    const name = clip(it.name, 200);
    if (!name) throw new ApiError(400, "bad_request", `Item ${n + 1} needs a name.`);
    if (!Number.isInteger(it.qty) || it.qty < 1 || it.qty > 10_000) throw new ApiError(400, "bad_request", `Item ${n + 1}: quantity must be 1–10,000.`);
    const price = checkMoney(it.unitPriceCents, `Item ${n + 1} price`) ?? 0;
    const vendor = resolveVendor(it.vendorKey, it.storeName);
    if (!vendor) throw new ApiError(400, "bad_request", `Item ${n + 1}: pick a vendor or type the store name.`);
    const supported = !!vendorByKey(vendor.key);
    const c: CleanItem = {
      vendor_key: vendor.key,
      vendor_name: vendor.name,
      source: supported && it.source === "vendor" ? "vendor" : it.source === "manual" ? "manual" : "link",
      handle: supported ? clip(it.handle, 200) : null,
      variant_id: supported && it.variantId && /^\d+$/.test(it.variantId) ? it.variantId : null,
      sku: clip(it.sku, 80),
      name,
      variant_label: clip(it.variantLabel, 120),
      url: safeUrl(it.url),
      image_url: safeUrl(it.imageUrl),
      unit_price_cents: price,
      qty: it.qty,
      in_stock: null,
      price_now: null,
      notes: clip(it.notes, 500),
    };
    if (verify && supported && (c.handle || c.sku || c.url) && lookups < VERIFY_MAX) {
      lookups++;
      try {
        const p = await productFor(env, cfg, vendor.key, { handle: c.handle, sku: c.sku, url: c.url });
        const v =
          p?.variants.find((x) => c.variant_id && x.variantId === c.variant_id) ??
          p?.variants.find((x) => c.sku && x.sku?.toLowerCase() === c.sku.toLowerCase()) ??
          (p?.variants.length === 1 ? p.variants[0] : undefined);
        if (v) {
          if (v.priceCents !== null) c.unit_price_cents = v.priceCents;
          c.in_stock = v.inStock === null ? null : v.inStock ? 1 : 0;
          c.sku ??= v.sku;
          c.variant_id ??= v.variantId;
        }
      } catch {
        /* keep what the requester sent */
      }
    }
    out.push(c);
  }
  return out;
}

/** SQL condition: every item of the request bound at ?n is still pending (updateRequest's guard). */
const allPending = (n: number) => `NOT EXISTS (SELECT 1 FROM purchase_items WHERE request_id = ?${n} AND status != 'pending')`;

function insertItem(
  env: Env,
  requestId: string,
  c: CleanItem,
  now: number,
  status = "pending",
  orderId: string | null = null,
  received = 0,
  receivedBy: string | null = null,
  receivedAt: number | null = null,
  onlyIfAllPending = false,
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO purchase_items (id, request_id, vendor_key, vendor_name, source, handle, variant_id, sku, name, variant_label, url, image_url,
       unit_price_cents, qty, in_stock_at_request, in_stock_now, price_now_cents, checked_at, notes, status, order_id, received_qty, received_by, received_at, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, NULL, NULL, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?23${onlyIfAllPending ? ` WHERE ${allPending(2)}` : ""}`,
  ).bind(
    newId("pi"),
    requestId,
    c.vendor_key,
    c.vendor_name,
    c.source,
    c.handle,
    c.variant_id,
    c.sku,
    c.name,
    c.variant_label,
    c.url,
    c.image_url,
    c.unit_price_cents,
    c.qty,
    c.in_stock,
    c.in_stock === null ? null : now,
    c.notes,
    status,
    orderId,
    received,
    receivedBy,
    receivedAt,
    now,
  );
}

function tagStmts(env: Env, requestId: string, tagIds: number[], onlyIfAllPending = false): D1PreparedStatement[] {
  const g = onlyIfAllPending ? ` AND ${allPending(1)}` : "";
  return [
    env.DB.prepare(`DELETE FROM purchase_request_tags WHERE request_id = ?1${g}`).bind(requestId),
    ...tagIds.map((t) => env.DB.prepare(`INSERT OR IGNORE INTO purchase_request_tags (request_id, tag_id) SELECT ?1, ?2 WHERE 1${g}`).bind(requestId, t)),
  ];
}

function cleanHeader(input: NewRequest) {
  if (input.neededBy && !isDate(input.neededBy)) throw new ApiError(400, "bad_request", "Needed-by must be a date (YYYY-MM-DD).");
  return {
    title: clip(input.title, 120),
    reason: clip(input.reason, 2000),
    needed_by: input.neededBy || null,
    priority: input.priority === "urgent" ? "urgent" : "normal",
  };
}

export async function createRequest(env: Env, cfg: AppConfig, actor: Actor, input: NewRequest, opts: { source?: "dashboard" | "slack"; verifyPrices?: boolean } = {}): Promise<string> {
  const h = cleanHeader(input);
  const items = await cleanItems(env, cfg, input.items ?? [], opts.verifyPrices ?? true);
  const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
  const id = newId("pr");
  const now = Date.now();
  await batch(env, [
    env.DB.prepare(
      `INSERT INTO purchase_requests (id, requester_kind, requester_id, requester_name, title, reason, needed_by, priority, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
    ).bind(id, actor.kind, actor.id, actor.name, h.title, h.reason, h.needed_by, h.priority, opts.source ?? "dashboard", now),
    ...items.map((c) => insertItem(env, id, c, now)),
    ...tagStmts(env, id, tagIds),
  ]);
  await logPurchase(env, actorLabel(actor), "request", id, "created", { items: items.length, source: opts.source ?? "dashboard" });
  return id;
}

function ownsRequest(actor: Actor, r: { requester_kind: string; requester_id: string }): boolean {
  return ownsRow(actor, r.requester_kind, r.requester_id);
}

async function requireEditable(env: Env, actor: Actor, id: string) {
  const r = await getRequestRow(env, id);
  if (!r) throw notFound("Request not found.");
  if (!ownsRequest(actor, r)) throw new ApiError(403, "forbidden", "Only the person who made a request can change it.");
  const { results } = await env.DB.prepare("SELECT status FROM purchase_items WHERE request_id = ?1").bind(id).all<{ status: string }>();
  return { r, statuses: results.map((x) => x.status) };
}

export async function updateRequest(env: Env, cfg: AppConfig, actor: Actor, id: string, input: NewRequest): Promise<void> {
  const { statuses } = await requireEditable(env, actor, id);
  if (!statuses.every((s) => s === "pending")) throw new ApiError(409, "conflict", "Part of this request was already decided, so it can't be edited. Withdraw it or make a new one.");
  const h = cleanHeader(input);
  const items = await cleanItems(env, cfg, input.items ?? [], true);
  const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
  const now = Date.now();
  // Every statement re-checks that the whole request is still pending, so an approval that lands
  // between the check above and this batch makes the edit change nothing (409) instead of adding
  // the edited items next to the approved one.
  const res = await env.DB.batch([
    env.DB.prepare(`UPDATE purchase_requests SET title = ?2, reason = ?3, needed_by = ?4, priority = ?5, updated_at = ?6 WHERE id = ?1 AND ${allPending(1)}`).bind(
      id,
      h.title,
      h.reason,
      h.needed_by,
      h.priority,
      now,
    ),
    env.DB.prepare(`DELETE FROM purchase_items WHERE request_id = ?1 AND status = 'pending' AND ${allPending(1)}`).bind(id),
    ...items.map((c) => insertItem(env, id, c, now, "pending", null, 0, null, null, true)),
    ...tagStmts(env, id, tagIds, true),
  ]);
  if (!res[0].meta.changes) throw new ApiError(409, "conflict", "Part of this request was already decided, so it can't be edited. Withdraw it or make a new one.");
  await logPurchase(env, actorLabel(actor), "request", id, "edited", { items: items.length });
}

export async function withdrawRequest(env: Env, actor: Actor, id: string): Promise<void> {
  const { statuses } = await requireEditable(env, actor, id);
  if (!statuses.includes("pending")) throw new ApiError(409, "conflict", "Nothing left to withdraw: every item was already decided.");
  const now = Date.now();
  await batch(env, [
    env.DB.prepare("UPDATE purchase_items SET status = 'withdrawn', updated_at = ?2 WHERE request_id = ?1 AND status = 'pending'").bind(id, now),
    env.DB.prepare("UPDATE purchase_requests SET withdrawn_at = ?2, updated_at = ?2 WHERE id = ?1").bind(id, now),
  ]);
  await logPurchase(env, actorLabel(actor), "request", id, "withdrawn");
}

// ---------------------------------------------------------------------------
// Approvals and carts
// ---------------------------------------------------------------------------

/** The vendor's open cart, created when needed. */
export async function openCartFor(env: Env, vendorKey: string, vendorName: string): Promise<string> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, origin, created_at, updated_at)
     SELECT ?1, ?2, ?3, 'cart', 'cart', ?4, ?4
     WHERE NOT EXISTS (SELECT 1 FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart')`,
  )
    .bind(newId("po"), vendorKey, vendorName, now)
    .run();
  const row = await env.DB.prepare("SELECT id FROM purchase_orders WHERE vendor_key = ?1 AND status = 'cart'").bind(vendorKey).first<{ id: string }>();
  if (!row) throw new Error(`could not open a cart for ${vendorKey}`);
  return row.id;
}

async function touchRequest(env: Env, requestId: string): Promise<void> {
  await env.DB.prepare("UPDATE purchase_requests SET updated_at = ?2 WHERE id = ?1").bind(requestId, Date.now()).run();
}

/** A guarded UPDATE changed nothing: someone else changed the item first. Always throws (409). */
async function alreadyDecided(env: Env, itemId: string): Promise<never> {
  const now = await getItemRow(env, itemId);
  throw new ApiError(409, "conflict", now ? `This item is already ${now.status.replace("_", " ")}.` : "This item was changed or removed meanwhile. Refresh and try again.");
}

async function pendingItem(env: Env, itemId: string): Promise<ItemRow> {
  const i = await getItemRow(env, itemId);
  if (!i) throw notFound("Item not found.");
  if (i.status !== "pending") throw new ApiError(409, "conflict", `This item is already ${i.status.replace("_", " ")}.`);
  return i;
}

export async function decideItem(env: Env, actor: Actor, itemId: string, decision: "approve" | "deny", note?: string | null, qty?: number): Promise<ItemRow> {
  const i = await pendingItem(env, itemId);
  const now = Date.now();
  const n = clip(note, 500);
  // Each UPDATE re-checks "still pending", so a double click or two admins decide it only once.
  if (decision === "deny") {
    const res = await env.DB.prepare("UPDATE purchase_items SET status = 'denied', decided_by = ?2, decided_at = ?3, decision_note = ?4, updated_at = ?3 WHERE id = ?1 AND status = 'pending'")
      .bind(itemId, actorLabel(actor), now, n)
      .run();
    if (!res.meta.changes) await alreadyDecided(env, itemId);
  } else {
    if (qty !== undefined && (!Number.isInteger(qty) || qty < 1 || qty > 10_000)) throw new ApiError(400, "bad_request", "Quantity must be 1–10,000.");
    // The item joins whichever cart is open at the instant of the write, in one statement, so it can
    // never land on a cart that was marked ordered a moment earlier. If that just happened, nothing
    // is written and a new cart is opened.
    let attached = false;
    for (let attempt = 0; attempt < 3 && !attached; attempt++) {
      await openCartFor(env, i.vendor_key, i.vendor_name);
      const res = await env.DB.prepare(
        `UPDATE purchase_items SET status = 'in_cart', order_id = (SELECT id FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart'),
           requested_qty = CASE WHEN ?3 != qty THEN COALESCE(requested_qty, qty) ELSE requested_qty END,
           qty = ?3, decided_by = ?4, decided_at = ?5, decision_note = ?6, updated_at = ?5
         WHERE id = ?1 AND status = 'pending' AND EXISTS (SELECT 1 FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart')`,
      )
        .bind(itemId, i.vendor_key, qty ?? i.qty, actorLabel(actor), now, n)
        .run();
      attached = !!res.meta?.changes;
      if (!attached) await pendingItem(env, itemId); // someone else decided it meanwhile: say so
    }
    if (!attached) throw new ApiError(409, "conflict", `The ${i.vendor_name} cart was just marked ordered. Try again.`);
    await env.DB.prepare("UPDATE purchase_orders SET updated_at = ?2 WHERE status = 'cart' AND id = (SELECT order_id FROM purchase_items WHERE id = ?1)").bind(itemId, now).run();
  }
  await touchRequest(env, i.request_id);
  await logPurchase(env, actorLabel(actor), "item", itemId, decision === "approve" ? "approved" : "denied", { request: i.request_id, note: n, qty: qty ?? undefined });
  return (await getItemRow(env, itemId))!;
}

/**
 * The open cart of each vendor, created when needed (openCartFor for many vendors at once): one
 * batch of inserts and one read, however many vendors (#36).
 */
async function openCartsFor(env: Env, vendors: Map<string, string>): Promise<Map<string, string>> {
  const keys = [...vendors.keys()];
  if (!keys.length) return new Map();
  const now = Date.now();
  await batch(
    env,
    keys.map((k) =>
      env.DB.prepare(
        `INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, origin, created_at, updated_at)
         SELECT ?1, ?2, ?3, 'cart', 'cart', ?4, ?4
         WHERE NOT EXISTS (SELECT 1 FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart')`,
      ).bind(newId("po"), k, vendors.get(k)!, now),
    ),
  );
  const { results } = await env.DB.prepare(`SELECT id, vendor_key FROM purchase_orders WHERE status = 'cart' AND vendor_key IN (${keys.map((_, i) => `?${i + 1}`).join(",")})`)
    .bind(...keys)
    .all<{ id: string; vendor_key: string }>();
  const carts = new Map(results.map((x) => [x.vendor_key, x.id]));
  for (const k of keys) if (!carts.has(k)) throw new Error(`could not open a cart for ${k}`);
  return carts;
}

/**
 * Approve or deny every pending item of a request. Returns the ids decided. Does what decideItem
 * does for each item, in a constant number of D1 round trips (#36): read the items, open the carts,
 * then one batch for every item, cart, the request and the log.
 */
/** 409 unless the request's pending items are exactly `seen` (see decideRequest). */
export async function assertPendingItems(env: Env, requestId: string, seen: string[]): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM purchase_items WHERE request_id = ?1 AND status = 'pending'").bind(requestId).all<{ id: string }>();
  const s = new Set(seen);
  if (results.length && (s.size !== results.length || results.some((i) => !s.has(i.id)))) {
    throw new ApiError(409, "conflict", "This request changed since you opened it. Reload to see it as it is now, then decide.");
  }
}

export async function decideRequest(
  env: Env,
  actor: Actor,
  requestId: string,
  decision: "approve" | "deny",
  note?: string | null,
  opts: { seen?: string[] } = {},
): Promise<string[]> {
  const r = await getRequestRow(env, requestId);
  if (!r) throw notFound("Request not found.");
  const { results } = await env.DB.prepare("SELECT * FROM purchase_items WHERE request_id = ?1 AND status = 'pending'").bind(requestId).all<ItemRow>();
  if (!results.length) throw new ApiError(409, "conflict", "Nothing in this request is waiting for a decision.");
  // `seen`: the pending items the admin was looking at. Editing a request gives its items new
  // ids, so a requester who changed it after the page loaded is caught here and the admin
  // decides on what is there now, not on what was there (as placeOrder does with itemIds).
  if (opts.seen) {
    const seen = new Set(opts.seen);
    if (seen.size !== results.length || results.some((i) => !seen.has(i.id))) {
      throw new ApiError(409, "conflict", "This request changed since you opened it. Reload to see it as it is now, then decide.");
    }
  }
  const n = clip(note, 500);
  const who = actorLabel(actor);
  const carts = decision === "approve" ? await openCartsFor(env, new Map(results.map((i) => [i.vendor_key, i.vendor_name]))) : new Map<string, string>();
  const now = Date.now();
  const stmts: D1PreparedStatement[] = [];
  for (const i of results) {
    if (decision === "deny") {
      stmts.push(
        env.DB.prepare("UPDATE purchase_items SET status = 'denied', decided_by = ?2, decided_at = ?3, decision_note = ?4, updated_at = ?3 WHERE id = ?1 AND status = 'pending'").bind(i.id, who, now, n),
      );
    } else {
      // As in decideItem: the item joins the cart that is open at the instant of the write, never
      // one that was marked ordered since openCartsFor. If that happened it stays pending.
      stmts.push(
        env.DB.prepare(
          `UPDATE purchase_items SET status = 'in_cart', order_id = (SELECT id FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart'),
             requested_qty = CASE WHEN ?3 != qty THEN COALESCE(requested_qty, qty) ELSE requested_qty END, qty = ?3, decided_by = ?4, decided_at = ?5, decision_note = ?6, updated_at = ?5
           WHERE id = ?1 AND status = 'pending' AND EXISTS (SELECT 1 FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart')`,
        ).bind(i.id, i.vendor_key, i.qty, who, now, n),
      );
    }
  }
  for (const cart of new Set(carts.values())) stmts.push(env.DB.prepare("UPDATE purchase_orders SET updated_at = ?2 WHERE id = ?1 AND status = 'cart'").bind(cart, now));
  stmts.push(env.DB.prepare("UPDATE purchase_requests SET updated_at = ?2 WHERE id = ?1").bind(requestId, now));
  // The same log rows decideItem writes (logPurchase), one per item this call decided, in item order.
  const became = decision === "approve" ? "in_cart" : "denied";
  for (const i of results) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO purchase_log (at, actor, entity, entity_id, action, detail)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM purchase_items WHERE id = ?4 AND status = ?7 AND decided_at = ?1 AND decided_by = ?2)`,
      ).bind(now, who, "item", i.id, decision === "approve" ? "approved" : "denied", JSON.stringify({ request: requestId, note: n }), became),
    );
  }
  const res = await env.DB.batch(stmts);
  // Items someone else decided meanwhile, or whose cart was just marked ordered, are left out.
  const decided = results.filter((_, k) => res[k]?.meta?.changes).map((x) => x.id);
  if (!decided.length) throw new ApiError(409, "conflict", decision === "approve" ? "These items changed meanwhile, or their cart was just marked ordered. Refresh and try again." : "These items changed meanwhile. Refresh and try again.");
  return decided;
}

/**
 * Set the quantities of pending items of one request, before "Approve all" approves them with
 * the quantities edited on the Approvals page. Every item must belong to the request and still
 * be pending; it is all or nothing (one batch whose statements all re-check that). The first
 * change keeps what was asked for in requested_qty, as decideItem does. Returns what changed.
 */
export async function setPendingQuantities(env: Env, actor: Actor, requestId: string, changes: QtyChange[]): Promise<QtyChanged[]> {
  if (!changes.length) return [];
  if (changes.length > MAX_ITEMS) throw new ApiError(400, "bad_request", `At most ${MAX_ITEMS} items.`);
  const { results } = await env.DB.prepare("SELECT * FROM purchase_items WHERE request_id = ?1").bind(requestId).all<ItemRow>();
  const byId = new Map(results.map((i) => [i.id, i]));
  const seen = new Set<string>();
  const changed: QtyChanged[] = [];
  for (const ch of changes) {
    const i = byId.get(ch.id);
    if (!i) throw new ApiError(400, "bad_request", "An item isn't part of this request.");
    if (seen.has(ch.id)) throw new ApiError(400, "bad_request", `${i.name} is listed twice.`);
    seen.add(ch.id);
    if (i.status !== "pending") throw new ApiError(409, "conflict", `${i.name} is already ${i.status.replace("_", " ")}. Refresh and try again.`);
    if (!Number.isInteger(ch.qty) || ch.qty < 1 || ch.qty > 10_000) throw new ApiError(400, "bad_request", `${i.name}: quantity must be 1–10,000.`);
    if (ch.qty !== i.qty) changed.push({ id: i.id, name: i.name, from: i.qty, to: ch.qty });
  }
  if (!changed.length) return [];
  const ids = changed.map((c) => c.id);
  const marks = ids.map((_, k) => `?${k + 5}`).join(", ");
  const now = Date.now();
  const res = await env.DB.batch(
    changed.map((c) =>
      env.DB.prepare(
        `UPDATE purchase_items SET requested_qty = COALESCE(requested_qty, qty), qty = ?2, updated_at = ?3 WHERE id = ?1 AND request_id = ?4 AND status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM purchase_items WHERE id IN (${marks}) AND status != 'pending')`,
      ).bind(c.id, c.to, now, requestId, ...ids),
    ),
  );
  if (res.some((r) => !r.meta.changes)) throw new ApiError(409, "conflict", "Part of this request was decided meanwhile. Refresh and try again.");
  await logPurchase(env, actorLabel(actor), "request", requestId, "quantities_changed", { items: changed });
  return changed;
}

/** Take an item back out of its cart (back to pending). */
export async function unapproveItem(env: Env, actor: Actor, itemId: string): Promise<ItemRow> {
  const i = await getItemRow(env, itemId);
  if (!i) throw notFound("Item not found.");
  if (i.status !== "in_cart") throw new ApiError(409, "conflict", "Only items still in a cart can be taken out.");
  const res = await env.DB.prepare("UPDATE purchase_items SET status = 'pending', order_id = NULL, decided_by = NULL, decided_at = NULL, updated_at = ?2 WHERE id = ?1 AND status = 'in_cart'")
    .bind(itemId, Date.now())
    .run();
  if (!res.meta.changes) throw new ApiError(409, "conflict", "Only items still in a cart can be taken out.");
  await touchRequest(env, i.request_id);
  await logPurchase(env, actorLabel(actor), "item", itemId, "removed_from_cart", { order: i.order_id });
  return (await getItemRow(env, itemId))!;
}

/**
 * Cancel an item that hasn't arrived (e.g. vendor cancelled it). A line of a placed order must
 * not have arrived in part (change its quantity instead). Cancelling it takes its estimated cost
 * (price × quantity) off the order's recorded subtotal and total (never below $0), so spending
 * stops counting it; edit the order if the store refunded a different amount. An order whose
 * every line is cancelled becomes cancelled and drops out of spending (maybeCloseOrder).
 */
export async function cancelItem(env: Env, actor: Actor, itemId: string, note?: string | null): Promise<ItemRow> {
  const i = await getItemRow(env, itemId);
  if (!i) throw notFound("Item not found.");
  if (!["pending", "in_cart", "ordered"].includes(i.status)) throw new ApiError(409, "conflict", `This item is already ${i.status}.`);
  if (i.status === "ordered" && i.received_qty > 0) throw new ApiError(409, "conflict", `${i.received_qty} of this already arrived, so the line can't be cancelled. Change its quantity instead.`);
  const o = i.status === "ordered" && i.order_id ? await getOrderRow(env, i.order_id) : null;
  const placed = !!o && (o.status === "ordered" || o.status === "received");
  const line = i.unit_price_cents * i.qty;
  const now = Date.now();
  // Both statements re-check that the item is still as read above (same status, nothing
  // received), so a double click or two admins cancel it, and take it off the total, only once.
  const still = "status = ?5 AND (status != 'ordered' OR received_qty = 0)";
  const res = await env.DB.batch([
    ...(placed && line > 0
      ? [
          env.DB.prepare(
            `UPDATE purchase_orders SET subtotal_cents = CASE WHEN subtotal_cents IS NULL THEN NULL ELSE MAX(0, subtotal_cents - ?2) END, total_cents = CASE WHEN total_cents IS NULL THEN NULL ELSE MAX(0, total_cents - ?2) END, updated_at = ?3
             WHERE id = ?1 AND EXISTS (SELECT 1 FROM purchase_items WHERE id = ?4 AND order_id = ?1 AND ${still})`,
          ).bind(o!.id, line, now, itemId, i.status),
        ]
      : []),
    env.DB.prepare(`UPDATE purchase_items SET status = 'cancelled', decided_by = ?2, decided_at = ?3, decision_note = ?4, updated_at = ?3 WHERE id = ?1 AND ${still}`).bind(
      itemId,
      actorLabel(actor),
      now,
      clip(note, 500),
      i.status,
    ),
  ]);
  if (!res[res.length - 1].meta.changes) await alreadyDecided(env, itemId);
  await touchRequest(env, i.request_id);
  if (i.order_id) await maybeCloseOrder(env, i.order_id);
  const after = placed ? await getOrderRow(env, o!.id) : null;
  await logPurchase(env, actorLabel(actor), "item", itemId, "cancelled", {
    note: clip(note, 500),
    ...(placed ? { order: o!.id, total_before: o!.total_cents, total_after: after?.total_cents ?? null } : {}),
  });
  return (await getItemRow(env, itemId))!;
}

type Reading = { priceCents: number | null; inStock: boolean | null } | null;

/** The statement storing a fresh price/stock reading on an item (null: couldn't read; only the time moves). */
function recheckStmt(env: Env, itemId: string, r: Reading, now: number): D1PreparedStatement {
  if (!r) return env.DB.prepare("UPDATE purchase_items SET checked_at = ?2 WHERE id = ?1").bind(itemId, now);
  return env.DB.prepare("UPDATE purchase_items SET in_stock_now = ?2, price_now_cents = ?3, checked_at = ?4 WHERE id = ?1").bind(itemId, r.inStock === null ? null : r.inStock ? 1 : 0, r.priceCents, now);
}

/**
 * Vendor lookups one dashboard action may make while re-checking prices (#36). Each costs about
 * 5 subrequests (cache read, rate-limit read and write, the fetch, cache write), and the free plan
 * allows 50 per invocation, the route's own work included. The rest are marked due (no
 * `checked_at`) and the cron re-check takes them first, a few minutes later (jobs.ts).
 */
export const RECHECK_NOW_MAX = 3;

/**
 * Re-check price and stock of `items`, in order, asking vendors about at most `maxLookups`
 * different products; items of stores we can't read cost nothing and are always stamped. All
 * readings are written in one D1 batch. Returns the ids left un-checked (over the cap) and how
 * many vendor lookups were made.
 */
export async function recheckItems(env: Env, cfg: AppConfig | undefined, items: ItemRow[], maxLookups: number): Promise<{ skipped: string[]; lookups: number }> {
  const readings = new Map<string, Reading>();
  const stmts: D1PreparedStatement[] = [];
  const skipped: string[] = [];
  for (const i of items) {
    let r: Reading = null;
    if (vendorByKey(i.vendor_key)) {
      const key = JSON.stringify([i.vendor_key, i.handle, i.variant_id, i.sku, i.url]);
      if (readings.has(key)) r = readings.get(key)!;
      else if (readings.size >= maxLookups) {
        skipped.push(i.id);
        continue;
      } else {
        r = await recheck(env, cfg, i);
        readings.set(key, r);
      }
    }
    stmts.push(recheckStmt(env, i.id, r, Date.now()));
  }
  // No reading time = due: the cron re-check takes these first.
  if (skipped.length) stmts.push(env.DB.prepare("UPDATE purchase_items SET checked_at = NULL WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(skipped)));
  await batch(env, stmts);
  return { skipped, lookups: readings.size };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

/**
 * The financial account named by `value`, spelled as in purchases.accounts (any case matches).
 * Empty → null, or a 400 when `required` and Settings lists at least one account. A name that
 * isn't listed is refused, except `keep`: the account a row already has (it may since have been
 * removed from Settings).
 */
export function resolveAccount(cfg: AppConfig, value: string | null | undefined, opts: { required?: boolean; keep?: string | null } = {}): string | null {
  const name = value?.replace(/\s+/g, " ").trim();
  const accounts = cfg.purchases.accounts;
  if (!name) {
    if (opts.required && accounts.length) throw new ApiError(400, "bad_request", "Pick the account this is paid from.");
    return null;
  }
  const hit = accounts.find((a) => a.toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  if (opts.keep && opts.keep.toLowerCase() === name.toLowerCase()) return opts.keep;
  throw new ApiError(400, "bad_request", `"${name.slice(0, 40)}" isn't one of the accounts in Settings (${accounts.join(", ") || "none set"}).`);
}

function orderMoney(input: PlaceOrder) {
  return {
    subtotal: checkMoney(input.subtotalCents, "Subtotal"),
    shipping: checkMoney(input.shippingCents, "Shipping"),
    tax: checkMoney(input.taxCents, "Tax"),
    total: checkMoney(input.totalCents, "Total"),
  };
}

const cartChanged = () => new ApiError(409, "conflict", "This cart changed since you opened it. Reload and check it again.");

/** One item whose ordered quantity changed. */
export interface QtyChanged {
  id: string;
  name: string;
  from: number;
  to: number;
}

const QTY_STATUSES = ["in_cart", "ordered", "received"] as const;

/**
 * Check new ordered quantities for items of one order and build the statements that set them,
 * without running them. Items must belong to the order and be in its cart, ordered or received.
 * The first change keeps what was asked for in requested_qty. A received count above the new
 * quantity is lowered to it, and an ordered item is "received" once its count reaches it (or
 * back to "ordered" when the quantity grows past it). Unchanged quantities are skipped.
 * `items` is every such item of the order with its new quantity (for estimates).
 */
async function planQuantities(
  env: Env,
  orderId: string,
  changes: QtyChange[],
  now: number,
  opts: { onlyIfOrdered?: boolean } = {},
): Promise<{ stmts: D1PreparedStatement[]; changed: QtyChanged[]; items: ItemRow[] }> {
  const { results } = await env.DB.prepare(`SELECT * FROM purchase_items WHERE order_id = ?1 AND status IN (${QTY_STATUSES.map((s) => `'${s}'`).join(", ")})`)
    .bind(orderId)
    .all<ItemRow>();
  const byId = new Map(results.map((i) => [i.id, i]));
  const seen = new Set<string>();
  // placeOrder runs these after its guarded "cart becomes an order" statement, in the same batch:
  // they apply only if that one did.
  const guard = opts.onlyIfOrdered ? " AND EXISTS (SELECT 1 FROM purchase_orders WHERE id = ?6 AND status = 'ordered')" : "";
  const stmts: D1PreparedStatement[] = [];
  const changed: QtyChanged[] = [];
  for (const ch of changes) {
    const i = byId.get(ch.id);
    if (!i) throw new ApiError(400, "bad_request", "An item isn't part of this order (or was cancelled).");
    if (seen.has(ch.id)) throw new ApiError(400, "bad_request", `${i.name} is listed twice.`);
    seen.add(ch.id);
    if (!Number.isInteger(ch.qty) || ch.qty < 1 || ch.qty > MAX_LINE_QTY) throw new ApiError(400, "bad_request", `${i.name}: quantity must be 1–${MAX_LINE_QTY.toLocaleString("en-US")}.`);
    if (ch.qty === i.qty) continue;
    let received = i.received_qty;
    let status: ItemRow["status"] = i.status;
    if (i.status !== "in_cart") {
      received = Math.min(received, ch.qty);
      status = received > 0 && received >= ch.qty ? "received" : "ordered";
    }
    stmts.push(
      env.DB.prepare(
        `UPDATE purchase_items SET requested_qty = COALESCE(requested_qty, qty), qty = ?2, received_qty = ?3, status = ?4, updated_at = ?5 WHERE id = ?1 AND order_id = ?6 AND status = ?7${guard}`,
      ).bind(i.id, ch.qty, received, status, now, orderId, i.status),
    );
    changed.push({ id: i.id, name: i.name, from: i.qty, to: ch.qty });
    byId.set(i.id, { ...i, qty: ch.qty, received_qty: received, status });
  }
  const requests = new Set(changed.map((c) => byId.get(c.id)!.request_id));
  for (const r of requests) stmts.push(env.DB.prepare("UPDATE purchase_requests SET updated_at = ?2 WHERE id = ?1").bind(r, now));
  return { stmts, changed, items: [...byId.values()] };
}

/**
 * Set how many of each item were really ordered (the vendor's order didn't match the request).
 * Works on carts, placed and received orders; a placed order's subtotal and total move with the
 * change. `needsReview` (the Claude connector, reading an
 * order confirmation) puts the order under Needs review so a person checks the change.
 */
export async function setOrderQuantities(env: Env, actor: Actor, orderId: string, changes: QtyChange[], opts: { needsReview?: boolean } = {}): Promise<QtyChanged[]> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.status === "cancelled") throw new ApiError(409, "conflict", "This order was cancelled.");
  if (!changes.length) return [];
  const now = Date.now();
  const plan = await planQuantities(env, orderId, changes, now);
  if (!plan.changed.length) return [];
  // On a placed order the recorded subtotal and total follow the corrected quantities (price x
  // the change in quantity, never below $0), as cancelling a line does, so Spending counts what
  // was really ordered. Shipping and tax stay; edit the order if the store charged otherwise.
  const price = new Map(plan.items.map((i) => [i.id, i.unit_price_cents]));
  const delta = o.status === "cart" ? 0 : plan.changed.reduce((n, c) => n + (price.get(c.id) ?? 0) * (c.to - c.from), 0);
  await batch(env, [
    ...plan.stmts,
    ...(delta !== 0
      ? [
          env.DB.prepare(
            "UPDATE purchase_orders SET subtotal_cents = CASE WHEN subtotal_cents IS NULL THEN NULL ELSE MAX(0, subtotal_cents + ?2) END, total_cents = CASE WHEN total_cents IS NULL THEN NULL ELSE MAX(0, total_cents + ?2) END WHERE id = ?1 AND status != 'cart'",
          ).bind(orderId, delta),
        ]
      : []),
    env.DB.prepare(`UPDATE purchase_orders SET updated_at = ?2${opts.needsReview && o.status !== "cart" ? ", needs_review = 1" : ""} WHERE id = ?1`).bind(orderId, now),
  ]);
  await maybeCloseOrder(env, orderId);
  await logPurchase(env, actorLabel(actor), "order", orderId, "quantities_changed", { items: plan.changed });
  return plan.changed;
}

/**
 * Mark a cart as ordered on the vendor's site. `requireAccount`: the dashboard insists on a
 * financial account; the Claude connector may leave it out (an email rarely says).
 * `input.items` sets the quantities really ordered (see setOrderQuantities).
 * `needsReview` (the Claude connector) puts the placed order under Needs review for an admin to check.
 * `input.itemIds` (the dashboard sends it) lists the in-cart items the person was shown: if the
 * cart holds anything else by now, nothing is written (409). Either way, exactly the items read
 * here are ordered: an approval that lands between the read and the write refuses the order too.
 */
export async function placeOrder(
  env: Env,
  cfg: AppConfig,
  actor: Actor,
  orderId: string,
  input: PlaceOrder,
  opts: { requireAccount?: boolean; needsReview?: boolean } = {},
): Promise<QtyChanged[]> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Cart not found.");
  if (o.status !== "cart") throw new ApiError(409, "conflict", "This cart was already ordered.");
  const account = resolveAccount(cfg, input.account, { required: opts.requireAccount });
  const now = Date.now();
  const plan = await planQuantities(env, orderId, input.items ?? [], now, { onlyIfOrdered: true });
  const items = plan.items.filter((i) => i.status === "in_cart");
  if (!items.length) throw new ApiError(409, "conflict", "This cart is empty.");
  const ids = items.map((i) => i.id);
  if (input.itemIds !== undefined) {
    const shown = new Set(input.itemIds);
    if (shown.size !== ids.length || !ids.every((id) => shown.has(id))) throw cartChanged();
  }
  const m = orderMoney(input);
  const est = items.reduce((n, i) => n + i.unit_price_cents * i.qty, 0);
  const subtotal = m.subtotal ?? est;
  const total = m.total ?? subtotal + (m.shipping ?? 0) + (m.tax ?? 0);
  const placedAt = input.placedAt && Number.isFinite(input.placedAt) ? input.placedAt : now;
  const review = opts.needsReview ? 1 : 0;
  // One transaction. The cart becomes an order only if it is still open and its in-cart items are
  // exactly the ones read above (ids passed as one JSON value, so a big cart needs no long
  // parameter list); the new quantities and the items follow only if the cart did.
  const idsJson = JSON.stringify(ids);
  const res = await env.DB.batch([
    env.DB.prepare(
      `UPDATE purchase_orders SET status = 'ordered', vendor_order_no = ?2, placed_by = ?3, placed_at = ?4, subtotal_cents = ?5, shipping_cents = ?6,
         tax_cents = ?7, total_cents = ?8, notes = COALESCE(?9, notes), updated_at = ?10, account = ?11, needs_review = MAX(needs_review, ?14)
       WHERE id = ?1 AND status = 'cart'
         AND (SELECT COUNT(*) FROM purchase_items WHERE order_id = ?1 AND status = 'in_cart') = ?12
         AND NOT EXISTS (SELECT 1 FROM purchase_items WHERE order_id = ?1 AND status = 'in_cart' AND id NOT IN (SELECT value FROM json_each(?13)))`,
    ).bind(orderId, clip(input.vendorOrderNo, 80), actorLabel(actor), placedAt, subtotal, m.shipping, m.tax, total, clip(input.notes, 2000), now, account, ids.length, idsJson, review),
    ...plan.stmts,
    env.DB.prepare(
      `UPDATE purchase_items SET status = 'ordered', updated_at = ?2
       WHERE order_id = ?1 AND status = 'in_cart' AND id IN (SELECT value FROM json_each(?3))
         AND EXISTS (SELECT 1 FROM purchase_orders WHERE id = ?1 AND status = 'ordered')`,
    ).bind(orderId, now, idsJson),
  ]);
  if (!res[0]?.meta?.changes) {
    const cur = await getOrderRow(env, orderId);
    throw cur && cur.status !== "cart" ? new ApiError(409, "conflict", "This cart was already ordered.") : cartChanged();
  }
  await logPurchase(env, actorLabel(actor), "order", orderId, "placed", {
    vendor: o.vendor_key,
    order_no: clip(input.vendorOrderNo, 80),
    total,
    account,
    qty_changes: plan.changed.length ? plan.changed : undefined,
  });
  return plan.changed;
}

/** Estimated cost of an order's items that are ordered or received (cancelled lines left out). */
async function orderEstimate(env: Env, orderId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COALESCE(SUM(unit_price_cents * qty), 0) AS est FROM purchase_items WHERE order_id = ?1 AND status IN ('ordered', 'received')")
    .bind(orderId)
    .first<{ est: number }>();
  return r?.est ?? 0;
}

/** What editOrder changed in the order's total (both null when it didn't touch the money). */
export interface OrderEdit {
  totalBefore: number | null;
  totalAfter: number | null;
}

/**
 * Edit an order's order #, date, actual amounts, notes or financial account. A cart has no
 * amounts, date or account yet (they come with Mark ordered), so those are refused on a cart.
 * The total follows the amounts as placeOrder does: when subtotal, shipping or tax change and no
 * total is given (or the total is given as null), it becomes subtotal + shipping + tax. A null
 * subtotal is the items' estimate. A total given as a number always wins.
 */
export async function editOrder(env: Env, cfg: AppConfig, actor: Actor, orderId: string, input: PlaceOrder, opts: { needsReview?: boolean } = {}): Promise<OrderEdit> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  const m = orderMoney(input);
  const moneyGiven = input.subtotalCents !== undefined || input.shippingCents !== undefined || input.taxCents !== undefined || input.totalCents !== undefined;
  if (o.status === "cart") {
    if (moneyGiven) throw new ApiError(400, "bad_request", "A cart has no amounts yet. Enter them when you mark it ordered.");
    if (input.account !== undefined) throw new ApiError(409, "conflict", "A cart gets its account when it's marked ordered.");
  }
  const set: string[] = [];
  const vals: unknown[] = [];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    set.push(`${col} = ?${vals.length + 1}`);
  };
  if (input.vendorOrderNo !== undefined) add("vendor_order_no", clip(input.vendorOrderNo, 80));
  if (input.placedAt !== undefined && o.status !== "cart") add("placed_at", input.placedAt);
  let totalAfter: number | null = o.total_cents;
  if (moneyGiven) {
    const subtotal = input.subtotalCents === undefined ? o.subtotal_cents : (m.subtotal ?? (await orderEstimate(env, orderId)));
    const shipping = input.shippingCents === undefined ? o.shipping_cents : m.shipping;
    const tax = input.taxCents === undefined ? o.tax_cents : m.tax;
    if (input.subtotalCents !== undefined) add("subtotal_cents", subtotal);
    if (input.shippingCents !== undefined) add("shipping_cents", shipping);
    if (input.taxCents !== undefined) add("tax_cents", tax);
    totalAfter = m.total ?? (subtotal ?? (await orderEstimate(env, orderId))) + (shipping ?? 0) + (tax ?? 0);
    add("total_cents", totalAfter);
  }
  if (input.notes !== undefined) add("notes", clip(input.notes, 2000));
  if (input.account !== undefined) add("account", resolveAccount(cfg, input.account, { keep: o.account }));
  if (!set.length) return { totalBefore: null, totalAfter: null };
  add("updated_at", Date.now());
  if (opts.needsReview && o.status !== "cart") set.push("needs_review = 1");
  await env.DB.prepare(`UPDATE purchase_orders SET ${set.join(", ")} WHERE id = ?1`)
    .bind(orderId, ...vals)
    .run();
  const edit: OrderEdit = moneyGiven ? { totalBefore: o.total_cents, totalAfter } : { totalBefore: null, totalAfter: null };
  await logPurchase(env, actorLabel(actor), "order", orderId, "edited", { ...input, ...(moneyGiven ? edit : {}) });
  return edit;
}

/** One order field a confirmation corrected. */
export interface OrderCorrection {
  field: "vendorOrderNo" | "subtotalCents" | "shippingCents" | "taxCents" | "totalCents";
  from: string | number | null;
  to: string | number | null;
}

/**
 * Set a placed order's order number and amounts to what the vendor's confirmation or receipt says
 * (the Claude connector, e.g. a mentor marked the cart ordered before the receipt came). Only
 * values that are given and differ are written, nothing is ever cleared, and an order number
 * another order of the vendor already has is refused. A change puts the order under Needs review
 * so a person checks it. The total follows the amounts as in editOrder. Not for carts (they are
 * placed with placeImportedOrder) or cancelled orders.
 */
export async function correctOrderFromConfirmation(
  env: Env,
  cfg: AppConfig,
  actor: Actor,
  orderId: string,
  input: Pick<PlaceOrder, "vendorOrderNo" | "subtotalCents" | "shippingCents" | "taxCents" | "totalCents">,
): Promise<OrderCorrection[]> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.status === "cart") throw new ApiError(409, "conflict", "This is an open cart: it gets its order number and amounts when it's marked ordered.");
  if (o.status === "cancelled") throw new ApiError(409, "conflict", "This order was cancelled.");
  const edit: PlaceOrder = {};
  const orderNo = clip(input.vendorOrderNo, 80);
  if (orderNo && orderNo !== o.vendor_order_no) {
    const dup = await findDuplicateOrder(env, { vendorKey: o.vendor_key, vendorOrderNo: orderNo, excludeId: orderId });
    if (dup) throw new ApiError(409, "duplicate", `${o.vendor_name} order ${orderNo} is already recorded (order ${dup.id}).`);
    edit.vendorOrderNo = orderNo;
  }
  const m = orderMoney(input);
  if (m.subtotal !== null && m.subtotal !== o.subtotal_cents) edit.subtotalCents = m.subtotal;
  if (m.shipping !== null && m.shipping !== o.shipping_cents) edit.shippingCents = m.shipping;
  if (m.tax !== null && m.tax !== o.tax_cents) edit.taxCents = m.tax;
  const moneyChanged = edit.subtotalCents !== undefined || edit.shippingCents !== undefined || edit.taxCents !== undefined;
  // A stated total wins; it is also sent along with changed amounts so editOrder doesn't re-add them.
  if (m.total !== null && (m.total !== o.total_cents || moneyChanged)) edit.totalCents = m.total;
  if (!Object.keys(edit).length) return [];
  const r = await editOrder(env, cfg, actor, orderId, edit, { needsReview: true });
  const out: OrderCorrection[] = [];
  if (edit.vendorOrderNo !== undefined) out.push({ field: "vendorOrderNo", from: o.vendor_order_no, to: orderNo });
  if (edit.subtotalCents !== undefined) out.push({ field: "subtotalCents", from: o.subtotal_cents, to: m.subtotal });
  if (edit.shippingCents !== undefined) out.push({ field: "shippingCents", from: o.shipping_cents, to: m.shipping });
  if (edit.taxCents !== undefined) out.push({ field: "taxCents", from: o.tax_cents, to: m.tax });
  if (r.totalAfter !== r.totalBefore) out.push({ field: "totalCents", from: r.totalBefore, to: r.totalAfter });
  return out;
}

/** What undoPlaceOrder did: the open cart the parts are in now, and whether that was another cart. */
export interface UndoPlaced {
  cartId: string;
  merged: boolean;
  items: number;
}

/**
 * "Undo Mark ordered" (admin): a placed order that came from a cart goes back to being the
 * vendor's open cart, for when it was marked ordered by mistake or with wrong details.
 *
 * Refused for recorded past orders (delete those instead), for received or cancelled orders,
 * while anything on it has been received (any received count), and while it has tracking numbers
 * (remove them first: a cart has no shipments, and they are not deleted silently).
 *
 * The order loses everything Mark ordered set: order number, who placed it and when, subtotal,
 * shipping, tax, total, account and the Needs review flag. Notes stay. Its ordered items go back
 * to "in cart". Quantities stay as they were ordered (an item whose quantity was changed keeps
 * its requested_qty, so "asked for N" still shows). Cancelled lines stay cancelled. Receipts
 * (Drive files) stay with the parts and show again once the cart is marked ordered.
 *
 * At most one open cart per vendor (idx_purchase_orders_open_cart): when the vendor already has
 * one (even an empty one), every item and receipt moves into it and this order's row is deleted,
 * so no empty "phantom" order is left. One D1 batch; each statement re-checks the state, so a
 * cart opened in between is merged into rather than breaking the unique index.
 */
export async function undoPlaceOrder(env: Env, actor: Actor, orderId: string): Promise<UndoPlaced> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.origin !== "cart") throw new ApiError(409, "conflict", "This order was recorded by hand, not marked ordered from a cart, so there's nothing to undo. Delete it instead if it's wrong.");
  if (o.status === "cart") throw new ApiError(409, "conflict", "This is still a cart: it hasn't been marked ordered.");
  if (o.status === "cancelled") throw new ApiError(409, "conflict", "This order was cancelled, so it can't go back to a cart.");
  const { results: items } = await env.DB.prepare("SELECT * FROM purchase_items WHERE order_id = ?1").bind(orderId).all<ItemRow>();
  if (o.status === "received" || items.some((i) => i.status === "received" || i.received_qty > 0))
    throw new ApiError(409, "conflict", "Something on this order was already received, so it can't go back to a cart. If that was a mistake, set its received counts back to 0 first.");
  const ships = await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_shipments WHERE order_id = ?1").bind(orderId).first<{ n: number }>();
  if (ships?.n) throw new ApiError(409, "conflict", "This order has tracking numbers. Remove them first: a cart has no shipments.");
  const ordered = items.filter((i) => i.status === "ordered");
  if (!ordered.length) throw new ApiError(409, "conflict", "Nothing on this order is still ordered.");

  const now = Date.now();
  const v = o.vendor_key;
  const otherCart = "SELECT id FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart' AND id != ?1";
  await batch(env, [
    env.DB.prepare("UPDATE purchase_items SET status = 'in_cart', received_qty = 0, received_by = NULL, received_at = NULL, updated_at = ?2 WHERE order_id = ?1 AND status = 'ordered'").bind(orderId, now),
    // No open cart for the vendor: this order becomes it.
    env.DB.prepare(
      `UPDATE purchase_orders SET status = 'cart', vendor_order_no = NULL, placed_by = NULL, placed_at = NULL, subtotal_cents = NULL, shipping_cents = NULL,
         tax_cents = NULL, total_cents = NULL, account = NULL, needs_review = 0, received_at = NULL, updated_at = ?3
       WHERE id = ?1 AND status = 'ordered' AND NOT EXISTS (SELECT 1 FROM purchase_orders WHERE vendor_key = ?2 AND status = 'cart')`,
    ).bind(orderId, v, now),
    // Otherwise: everything moves into the open cart, and this order's row goes.
    env.DB.prepare(`UPDATE purchase_items SET order_id = (${otherCart}), updated_at = ?3 WHERE order_id = ?1 AND EXISTS (${otherCart})`).bind(orderId, v, now),
    env.DB.prepare(`UPDATE purchase_files SET order_id = (${otherCart}) WHERE order_id = ?1 AND EXISTS (${otherCart})`).bind(orderId, v),
    env.DB.prepare(
      `DELETE FROM purchase_orders WHERE id = ?1 AND status = 'ordered' AND EXISTS (${otherCart}) AND NOT EXISTS (SELECT 1 FROM purchase_items WHERE order_id = ?1)`,
    ).bind(orderId, v),
    env.DB.prepare("UPDATE purchase_orders SET updated_at = ?2 WHERE vendor_key = ?1 AND status = 'cart'").bind(v, now),
    ...[...new Set(items.map((i) => i.request_id))].map((r) => env.DB.prepare("UPDATE purchase_requests SET updated_at = ?2 WHERE id = ?1").bind(r, now)),
  ]);
  const cart = await env.DB.prepare("SELECT id FROM purchase_orders WHERE vendor_key = ?1 AND status = 'cart'").bind(v).first<{ id: string }>();
  const moved = cart ? await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_items WHERE order_id = ?1 AND id = ?2").bind(cart.id, ordered[0].id).first<{ n: number }>() : null;
  if (!cart || !moved?.n) throw new ApiError(409, "conflict", "This order changed while undoing. Refresh and try again.");
  const result: UndoPlaced = { cartId: cart.id, merged: cart.id !== orderId, items: ordered.length };
  // The purchase log keeps what Mark ordered had recorded.
  await logPurchase(env, actorLabel(actor), "order", orderId, "unplaced", {
    vendor: o.vendor_name,
    order_no: o.vendor_order_no,
    placed_by: o.placed_by,
    placed_at: o.placed_at,
    subtotal: o.subtotal_cents,
    shipping: o.shipping_cents,
    tax: o.tax_cents,
    total: o.total_cents,
    account: o.account,
    notes: o.notes,
    items: ordered.length,
    cart: cart.id,
    merged: result.merged,
  });
  return result;
}

/** Delete a recorded past order (with its request and items). Cart orders can't be deleted. */
export async function deletePastOrder(env: Env, actor: Actor, orderId: string): Promise<void> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.origin !== "past_order") throw new ApiError(409, "conflict", "Only recorded past orders can be deleted. Cancel items instead.");
  const { results } = await env.DB.prepare("SELECT DISTINCT request_id FROM purchase_items WHERE order_id = ?1").bind(orderId).all<{ request_id: string }>();
  await batch(env, [
    env.DB.prepare("DELETE FROM purchase_items WHERE order_id = ?1").bind(orderId),
    ...results.map((r) => env.DB.prepare("DELETE FROM purchase_requests WHERE id = ?1 AND source = 'past_order'").bind(r.request_id)),
    env.DB.prepare("DELETE FROM purchase_orders WHERE id = ?1").bind(orderId),
  ]);
  await logPurchase(env, actorLabel(actor), "order", orderId, "deleted_past_order", { vendor: o.vendor_name, order_no: o.vendor_order_no });
}

/**
 * Record an order that was placed before this app (or outside it). Skips approval. An order that
 * probably repeats one already recorded (findProbableDuplicateOrder) is still recorded, but goes
 * under Needs review with a note naming the other order.
 */
export async function createPastOrder(
  env: Env,
  cfg: AppConfig,
  actor: Actor,
  input: PastOrderInput,
  opts: { sourceRef?: string | null; needsReview?: boolean; requireAccount?: boolean } = {},
): Promise<string> {
  return (await recordPastOrder(env, cfg, actor, input, opts)).orderId;
}

/** createPastOrder, also saying which order (if any) the new one probably duplicates. */
async function recordPastOrder(
  env: Env,
  cfg: AppConfig,
  actor: Actor,
  input: PastOrderInput,
  opts: { sourceRef?: string | null; needsReview?: boolean; requireAccount?: boolean },
): Promise<{ orderId: string; probableDuplicateOf: string | null }> {
  const vendor = resolveVendor(input.vendorKey, input.storeName);
  if (!vendor) throw new ApiError(400, "bad_request", "Pick a vendor or type the store name.");
  const placedAt = isDate(input.orderedOn) ? localDateMs(cfg.timezone, input.orderedOn) : null;
  if (placedAt === null) throw new ApiError(400, "bad_request", "Order date must be a date (YYYY-MM-DD).");
  if (!input.lines?.length) throw new ApiError(400, "bad_request", "Add at least one line.");
  if (input.lines.length > 200) throw new ApiError(400, "bad_request", "At most 200 lines.");
  let receivedAt: number | null = null;
  if (input.received) {
    receivedAt = input.receivedOn && isDate(input.receivedOn) ? localDateMs(cfg.timezone, input.receivedOn) : placedAt;
    if (receivedAt === null) throw new ApiError(400, "bad_request", "Received date must be a date (YYYY-MM-DD).");
  }
  const lines = input.lines.map((l, n) => {
    const name = clip(l.name, 200);
    if (!name) throw new ApiError(400, "bad_request", `Line ${n + 1} needs a name.`);
    if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 100_000) throw new ApiError(400, "bad_request", `Line ${n + 1}: quantity must be 1–100,000.`);
    return {
      vendor_key: vendor.key,
      vendor_name: vendor.name,
      source: "manual" as const,
      handle: null,
      variant_id: null,
      sku: clip(l.sku, 80),
      name,
      variant_label: clip(l.variantLabel, 120),
      url: safeUrl(l.url),
      image_url: null,
      unit_price_cents: checkMoney(l.unitPriceCents, `Line ${n + 1} price`) ?? 0,
      qty: l.qty,
      in_stock: null,
      price_now: null,
      notes: null,
    } satisfies CleanItem;
  });
  const account = resolveAccount(cfg, input.account, { required: opts.requireAccount });
  const m = orderMoney(input);
  const est = lines.reduce((n, l) => n + l.unit_price_cents * l.qty, 0);
  const subtotal = m.subtotal ?? est;
  const total = m.total ?? subtotal + (m.shipping ?? 0) + (m.tax ?? 0);
  const twin = await findProbableDuplicateOrder(env, cfg, { vendorKey: vendor.key, totalCents: total, placedAt, vendorOrderNo: input.vendorOrderNo });
  const notes = clip([twin ? probableDuplicateNote(cfg, twin) : null, input.notes?.trim()].filter(Boolean).join("\n"), 2000);
  const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
  const now = Date.now();
  const reqId = newId("pr");
  const orderId = newId("po");
  const who = actorLabel(actor);
  const status = input.received ? "received" : "ordered";
  const tracking = (input.trackingNumbers ?? []).map((t) => t.trim()).filter(Boolean).slice(0, 20);
  await batch(env, [
    env.DB.prepare(
      `INSERT INTO purchase_requests (id, requester_kind, requester_id, requester_name, title, reason, priority, source, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'normal', 'past_order', ?7, ?8)`,
    ).bind(reqId, actor.kind, actor.id, clip(input.requesterName, 80) ?? actor.name, `${vendor.name} order${input.vendorOrderNo ? ` ${clip(input.vendorOrderNo, 80)}` : ""}`, clip(input.notes, 2000), placedAt, now),
    env.DB.prepare(
      `INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, origin, vendor_order_no, placed_by, placed_at, subtotal_cents, shipping_cents, tax_cents, total_cents, notes, received_at, created_at, updated_at, source_ref, needs_review, account)
       VALUES (?1, ?2, ?3, ?4, 'past_order', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15, ?16, ?17)`,
    ).bind(
      orderId,
      vendor.key,
      vendor.name,
      status,
      clip(input.vendorOrderNo, 80),
      who,
      placedAt,
      subtotal,
      m.shipping,
      m.tax,
      total,
      notes,
      receivedAt,
      now,
      clip(opts.sourceRef, 300),
      opts.needsReview || twin ? 1 : 0,
      account,
    ),
    ...lines.map((l) => insertItem(env, reqId, l, now, status, orderId, input.received ? l.qty : 0, input.received ? who : null, receivedAt)),
    ...tagStmts(env, reqId, tagIds),
    ...(input.received
      ? []
      : tracking.map((t) =>
          env.DB.prepare("INSERT INTO purchase_shipments (id, order_id, carrier, tracking_no, created_at) VALUES (?1, ?2, ?3, ?4, ?5)").bind(newId("ps"), orderId, guessCarrier(t), t.slice(0, 60), now),
        )),
  ]);
  // Items of a past order were never "decided": mark who recorded them.
  await env.DB.prepare("UPDATE purchase_items SET decided_by = ?2, decided_at = ?3 WHERE request_id = ?1").bind(reqId, who, now).run();
  await logPurchase(env, who, "order", orderId, "recorded_past_order", { vendor: vendor.name, lines: lines.length, total, received: input.received, account, probableDuplicateOf: twin?.id ?? null });
  return { orderId, probableDuplicateOf: twin?.id ?? null };
}

// ---------------------------------------------------------------------------
// Imports (orders recorded through the Claude connector, e.g. from vendor emails; docs/MCP_PLAN.md §6.1)
// ---------------------------------------------------------------------------

/** Tag put on every imported order. */
export const IMPORT_TAG = "from-email";

/**
 * Record an order found outside Windup (e.g. in an email) unless it is already here: the same
 * `sourceRef` (the email's Message-ID) or the same vendor + order number returns the existing
 * order's id and writes nothing. New orders are tagged "from-email" and wait under Needs review;
 * `probableDuplicateOf` names an order with the same vendor and total placed a few days apart.
 */
export async function recordImportedOrder(
  env: Env,
  cfg: AppConfig,
  actor: Actor,
  input: PastOrderInput & { sourceRef?: string | null },
): Promise<{ duplicate: boolean; orderId: string; probableDuplicateOf?: string | null }> {
  const { sourceRef, ...past } = input;
  const vendor = resolveVendor(past.vendorKey, past.storeName);
  const dup = await findDuplicateOrder(env, { vendorKey: vendor?.key, vendorOrderNo: past.vendorOrderNo, sourceRef });
  if (dup) return { duplicate: true, orderId: dup.id };
  // At most 10 tags are kept, picked ids first: leave room so "from-email" always makes it.
  const tagIds = (past.tagIds ?? []).slice(0, 9);
  const newTags = [IMPORT_TAG, ...(past.newTags ?? []).filter((t) => t.trim().toLowerCase() !== IMPORT_TAG)];
  try {
    const r = await recordPastOrder(env, cfg, actor, { ...past, tagIds, newTags }, { sourceRef: sourceRef?.trim() || null, needsReview: true });
    return { duplicate: false, ...r };
  } catch (e) {
    // Another call recorded the same email a moment ago (unique index on source_ref, migration 0012).
    const again = sourceRef && /UNIQUE/i.test(String((e as Error)?.message)) ? await findDuplicateOrder(env, { sourceRef }) : null;
    if (again) return { duplicate: true, orderId: again.id };
    throw e;
  }
}

/**
 * placeOrder for an order confirmation found outside Windup: refuses an order number another order
 * already has. Quantities that differ from the cart (`input.items`) are set to what the
 * confirmation says. The placed order always waits under Needs review until an admin checks it.
 */
export async function placeImportedOrder(env: Env, cfg: AppConfig, actor: Actor, orderId: string, input: PlaceOrder): Promise<QtyChanged[]> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Cart not found.");
  const dup = await findDuplicateOrder(env, { vendorKey: o.vendor_key, vendorOrderNo: input.vendorOrderNo, excludeId: orderId });
  if (dup) throw new ApiError(409, "duplicate", `${o.vendor_name} order ${clip(input.vendorOrderNo, 80)} is already recorded (order ${dup.id}).`);
  return placeOrder(env, cfg, actor, orderId, input, { needsReview: true });
}

/**
 * Edit who a recorded or imported order is for, and its tags (admin). Orders built from approved
 * carts keep each requester's name; their tags are changed per request (setRequestTags).
 */
export async function editOrderDetails(
  env: Env,
  actor: Actor,
  orderId: string,
  input: { requesterName?: string | null; tagIds?: number[]; newTags?: string[] },
): Promise<void> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  const { results: reqs } = await env.DB.prepare(
    "SELECT DISTINCT r.id, r.source FROM purchase_requests r JOIN purchase_items i ON i.request_id = r.id WHERE i.order_id = ?1",
  )
    .bind(orderId)
    .all<{ id: string; source: string }>();
  if (!reqs.length) throw new ApiError(409, "conflict", "This order has no items.");
  const recorded = o.origin === "past_order" && reqs.every((r) => r.source === "past_order");
  if (!recorded) throw new ApiError(409, "conflict", "This order is made of team members' requests: each item stays for the person who asked. Change tags on each request instead.");
  const stmts: D1PreparedStatement[] = [];
  const now = Date.now();
  if (input.requesterName !== undefined) {
    for (const r of reqs) stmts.push(env.DB.prepare("UPDATE purchase_requests SET requester_name = ?2, updated_at = ?3 WHERE id = ?1").bind(r.id, clip(input.requesterName, 80), now));
  }
  if (input.tagIds !== undefined || input.newTags !== undefined) {
    const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
    for (const r of reqs) stmts.push(...tagStmts(env, r.id, tagIds));
  }
  if (!stmts.length) return;
  stmts.push(env.DB.prepare("UPDATE purchase_orders SET updated_at = ?2 WHERE id = ?1").bind(orderId, now));
  await batch(env, stmts);
  await logPurchase(env, actorLabel(actor), "order", orderId, "edited_details", { requesterName: input.requesterName, tags: input.tagIds, newTags: input.newTags, });
}

/** Replace a request's tags (admin override: requesters sometimes tag things wrong). Any status. */
export async function setRequestTags(env: Env, actor: Actor, requestId: string, input: { tagIds?: number[]; newTags?: string[] }): Promise<void> {
  const r = await getRequestRow(env, requestId);
  if (!r) throw notFound("Request not found.");
  const before = await env.DB.prepare("SELECT t.name FROM purchase_request_tags x JOIN purchase_tags t ON t.id = x.tag_id WHERE x.request_id = ?1").bind(requestId).all<{ name: string }>();
  const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
  await batch(env, [...tagStmts(env, requestId, tagIds), env.DB.prepare("UPDATE purchase_requests SET updated_at = ?2 WHERE id = ?1").bind(requestId, Date.now())]);
  await logPurchase(env, actorLabel(actor), "request", requestId, "tags_changed", { before: before.results.map((x) => x.name), tagIds, newTags: input.newTags });
}

/** An admin checked an imported order ("Looks right"). */
export async function markOrderReviewed(env: Env, actor: Actor, orderId: string): Promise<void> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (!o.needs_review) return;
  await env.DB.prepare("UPDATE purchase_orders SET needs_review = 0, updated_at = ?2 WHERE id = ?1").bind(orderId, Date.now()).run();
  await logPurchase(env, actorLabel(actor), "order", orderId, "reviewed", { vendor: o.vendor_name, order_no: o.vendor_order_no });
}

// ---------------------------------------------------------------------------
// Shipments and receiving
// ---------------------------------------------------------------------------

export async function addShipment(env: Env, actor: Actor, orderId: string, trackingNo: string, carrier?: string | null): Promise<string> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.status === "cart") throw new ApiError(409, "conflict", "Mark the cart as ordered before adding tracking.");
  const n = trackingNo.replace(/\s+/g, "").slice(0, 60);
  if (n.length < 5) throw new ApiError(400, "bad_request", "That tracking number looks too short.");
  const dup = await env.DB.prepare("SELECT id FROM purchase_shipments WHERE order_id = ?1 AND tracking_no = ?2").bind(orderId, n).first();
  if (dup) throw new ApiError(409, "conflict", "That tracking number is already on this order.");
  const id = newId("ps");
  await env.DB.prepare("INSERT INTO purchase_shipments (id, order_id, carrier, tracking_no, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(id, orderId, clip(carrier, 20)?.toLowerCase() ?? guessCarrier(n), n, Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), "shipment", id, "added", { order: orderId, tracking: n });
  return id;
}

export const SHIPMENT_STATUSES: readonly ShipmentStatus[] = ["unknown", "info_received", "in_transit", "out_for_delivery", "delivered", "exception", "expired"];

export async function updateShipment(
  env: Env,
  actor: Actor,
  id: string,
  patch: { status?: ShipmentStatus; carrier?: string | null; trackingNo?: string; eta?: string | null },
): Promise<string> {
  const s = await env.DB.prepare("SELECT * FROM purchase_shipments WHERE id = ?1").bind(id).first<{ order_id: string; status: string; delivered_at: number | null }>();
  if (!s) throw notFound("Shipment not found.");
  const now = Date.now();
  if (patch.status !== undefined) {
    if (!SHIPMENT_STATUSES.includes(patch.status)) throw new ApiError(400, "bad_request", "Unknown status.");
    await env.DB.prepare("UPDATE purchase_shipments SET status = ?2, status_source = 'manual', delivered_at = ?3, checked_at = ?4 WHERE id = ?1")
      .bind(id, patch.status, patch.status === "delivered" ? (s.delivered_at ?? now) : null, now)
      .run();
  }
  // A new carrier or number means registering with 17TRACK again (it needs the carrier for some
  // numbers), on the next poll, with the failed-lookup backoff cleared (tracking.ts, #41).
  const retrack = "registered = 0, checked_at = NULL, track_failures = 0, track_retry_at = NULL, track_error = NULL, track_error_kind = NULL";
  if (patch.carrier !== undefined)
    await env.DB.prepare(`UPDATE purchase_shipments SET carrier = ?2, ${retrack} WHERE id = ?1`).bind(id, clip(patch.carrier, 20)?.toLowerCase() ?? null).run();
  if (patch.trackingNo !== undefined) {
    const n = patch.trackingNo.replace(/\s+/g, "").slice(0, 60);
    if (n.length < 5) throw new ApiError(400, "bad_request", "That tracking number looks too short.");
    await env.DB.prepare(`UPDATE purchase_shipments SET tracking_no = ?2, status_source = 'manual', ${retrack} WHERE id = ?1`).bind(id, n).run();
  }
  if (patch.eta !== undefined) await env.DB.prepare("UPDATE purchase_shipments SET eta = ?2 WHERE id = ?1").bind(id, clip(patch.eta, 40)).run();
  await logPurchase(env, actorLabel(actor), "shipment", id, "edited", patch);
  return s.order_id;
}

export async function deleteShipment(env: Env, actor: Actor, id: string): Promise<string> {
  const s = await env.DB.prepare("SELECT order_id, tracking_no FROM purchase_shipments WHERE id = ?1").bind(id).first<{ order_id: string; tracking_no: string }>();
  if (!s) throw notFound("Shipment not found.");
  await env.DB.prepare("DELETE FROM purchase_shipments WHERE id = ?1").bind(id).run();
  await logPurchase(env, actorLabel(actor), "shipment", id, "deleted", { order: s.order_id, tracking: s.tracking_no });
  return s.order_id;
}

/** An order is received once every (non-cancelled) item is. */
export async function maybeCloseOrder(env: Env, orderId: string): Promise<void> {
  const o = await getOrderRow(env, orderId);
  if (!o || o.status === "cart") return;
  const { results } = await env.DB.prepare("SELECT status FROM purchase_items WHERE order_id = ?1 AND status != 'cancelled'").bind(orderId).all<{ status: string }>();
  const now = Date.now();
  if (results.length && results.every((r) => r.status === "received")) {
    if (o.status !== "received") await env.DB.prepare("UPDATE purchase_orders SET status = 'received', received_at = ?2, updated_at = ?2 WHERE id = ?1").bind(orderId, now).run();
  } else if (!results.length) {
    await env.DB.prepare("UPDATE purchase_orders SET status = 'cancelled', updated_at = ?2 WHERE id = ?1").bind(orderId, now).run();
  } else if (o.status === "received") {
    await env.DB.prepare("UPDATE purchase_orders SET status = 'ordered', received_at = NULL, updated_at = ?2 WHERE id = ?1").bind(orderId, now).run();
  }
}

/**
 * Record what arrived. `items` sets each item's received quantity (absolute, 0..qty); `all`
 * marks every item fully received. Returns the ids of the items that became fully received now.
 */
export async function receive(env: Env, actor: Actor, orderId: string, input: { items?: Array<{ id: string; qty: number }>; all?: boolean }): Promise<string[]> {
  const o = await getOrderRow(env, orderId);
  if (!o) throw notFound("Order not found.");
  if (o.status === "cart") throw new ApiError(409, "conflict", "This cart hasn't been ordered yet.");
  const { results: items } = await env.DB.prepare("SELECT * FROM purchase_items WHERE order_id = ?1 AND status IN ('ordered', 'received')").bind(orderId).all<ItemRow>();
  const byId = new Map(items.map((i) => [i.id, i]));
  const now = Date.now();
  const who = actorLabel(actor);
  const changes: Array<{ id: string; qty: number }> = input.all ? items.map((i) => ({ id: i.id, qty: i.qty })) : (input.items ?? []);
  const stmts: D1PreparedStatement[] = [];
  const arrived: string[] = [];
  for (const ch of changes) {
    const i = byId.get(ch.id);
    if (!i) throw new ApiError(400, "bad_request", "An item isn't part of this order.");
    if (!Number.isInteger(ch.qty) || ch.qty < 0) throw new ApiError(400, "bad_request", "Received quantity must be 0 or more.");
    const q = Math.min(ch.qty, i.qty);
    const full = q >= i.qty;
    if (full && i.status !== "received") arrived.push(i.id);
    stmts.push(
      env.DB.prepare("UPDATE purchase_items SET received_qty = ?2, status = ?3, received_by = ?4, received_at = ?5, updated_at = ?6 WHERE id = ?1 AND status IN ('ordered', 'received')").bind(
        i.id,
        q,
        full ? "received" : "ordered",
        q > 0 ? who : null,
        q > 0 ? (i.received_at ?? now) : null,
        now,
      ),
    );
  }
  await batch(env, stmts);
  await maybeCloseOrder(env, orderId);
  await logPurchase(env, who, "order", orderId, "received", { items: changes });
  return arrived;
}

// ---------------------------------------------------------------------------
// Files (receipts / invoices), stored in Drive by ./files.ts
// ---------------------------------------------------------------------------

export async function addFile(env: Env, actor: Actor, owner: { orderId?: string; reimbursementId?: string }, driveFileId: string, name: string, mime: string | null): Promise<void> {
  await env.DB.prepare("INSERT INTO purchase_files (id, order_id, reimbursement_id, drive_file_id, name, mime, uploaded_by, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
    .bind(newId("pf"), owner.orderId ?? null, owner.reimbursementId ?? null, driveFileId, name.slice(0, 200), mime, actorLabel(actor), Date.now())
    .run();
  await logPurchase(env, actorLabel(actor), owner.orderId ? "order" : "reimbursement", (owner.orderId ?? owner.reimbursementId)!, "file_uploaded", { name });
}

// ---------------------------------------------------------------------------
// Reimbursements
// ---------------------------------------------------------------------------

export async function createReimbursement(env: Env, actor: Actor, input: NewReimbursement): Promise<string> {
  const store = clip(input.store, 60);
  const description = clip(input.description, 2000);
  if (!store) throw new ApiError(400, "bad_request", "Which store?");
  if (!description) throw new ApiError(400, "bad_request", "Say what it was for.");
  if (!isDate(input.purchasedOn)) throw new ApiError(400, "bad_request", "Purchase date must be a date (YYYY-MM-DD).");
  const amount = checkMoney(input.amountCents, "Amount");
  if (!amount) throw new ApiError(400, "bad_request", "Amount must be more than $0.");
  const tagIds = await resolveTagIds(env, actorLabel(actor), input.tagIds, input.newTags);
  const id = newId("rb");
  const now = Date.now();
  await batch(env, [
    env.DB.prepare(
      `INSERT INTO purchase_reimbursements (id, submitter_kind, submitter_id, submitter_name, store, purchased_on, amount_cents, description, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
    ).bind(id, actor.kind, actor.id, actor.name, store, input.purchasedOn, amount, description, now),
    ...tagIds.map((t) => env.DB.prepare("INSERT OR IGNORE INTO purchase_reimbursement_tags (reimbursement_id, tag_id) VALUES (?1, ?2)").bind(id, t)),
  ]);
  await logPurchase(env, actorLabel(actor), "reimbursement", id, "submitted", { amount, store });
  return id;
}

export async function decideReimbursement(env: Env, actor: Actor, id: string, decision: "approve" | "deny", note?: string | null): Promise<void> {
  const r = await getReimbursementRow(env, id);
  if (!r) throw notFound("Reimbursement not found.");
  const now = Date.now();
  // Decided once, while submitted; the status check is in the UPDATE so two admins can't both decide.
  const res = await env.DB.prepare(
    "UPDATE purchase_reimbursements SET status = ?2, decided_by = ?3, decided_at = ?4, decision_note = ?5, updated_at = ?4 WHERE id = ?1 AND status = 'submitted'",
  )
    .bind(id, decision === "approve" ? "approved" : "denied", actorLabel(actor), now, clip(note, 500))
    .run();
  if (!res.meta.changes) {
    const status = (await getReimbursementRow(env, id))?.status ?? r.status;
    throw new ApiError(409, "conflict", `This reimbursement was already ${status}.`);
  }
  await logPurchase(env, actorLabel(actor), "reimbursement", id, decision === "approve" ? "approved" : "denied", { note: clip(note, 500) });
}

/** Mark an approved reimbursement paid, from one financial account (required when Settings lists any). */
export async function markReimbursementPaid(env: Env, cfg: AppConfig, actor: Actor, id: string, paidOn: string, paidRef?: string | null, account?: string | null): Promise<void> {
  const r = await getReimbursementRow(env, id);
  if (!r) throw notFound("Reimbursement not found.");
  if (r.status !== "approved" && r.status !== "paid") throw new ApiError(409, "conflict", "Approve the reimbursement before marking it paid.");
  if (!isDate(paidOn)) throw new ApiError(400, "bad_request", "Paid date must be a date (YYYY-MM-DD).");
  const acct = resolveAccount(cfg, account, { required: true, keep: r.account });
  await env.DB.prepare("UPDATE purchase_reimbursements SET status = 'paid', paid_on = ?2, paid_ref = ?3, updated_at = ?4, account = ?5 WHERE id = ?1")
    .bind(id, paidOn, clip(paidRef, 120), Date.now(), acct)
    .run();
  await logPurchase(env, actorLabel(actor), "reimbursement", id, "paid", { paid_on: paidOn, account: acct });
}

/** Change which financial account a paid reimbursement came from (admin). */
export async function setReimbursementAccount(env: Env, cfg: AppConfig, actor: Actor, id: string, account: string | null): Promise<void> {
  const r = await getReimbursementRow(env, id);
  if (!r) throw notFound("Reimbursement not found.");
  if (r.status !== "paid") throw new ApiError(409, "conflict", "The account is picked when the reimbursement is marked paid.");
  const acct = resolveAccount(cfg, account, { keep: r.account });
  await env.DB.prepare("UPDATE purchase_reimbursements SET account = ?2, updated_at = ?3 WHERE id = ?1").bind(id, acct, Date.now()).run();
  await logPurchase(env, actorLabel(actor), "reimbursement", id, "account", { account: acct });
}

// ---------------------------------------------------------------------------
// Tags (admin)
// ---------------------------------------------------------------------------

export async function patchTag(env: Env, actor: Actor, id: number, patch: { name?: string; color?: string | null; hidden?: boolean }): Promise<void> {
  const t = await env.DB.prepare("SELECT id FROM purchase_tags WHERE id = ?1").bind(id).first();
  if (!t) throw notFound("Tag not found.");
  if (patch.name !== undefined) {
    const n = patch.name.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!n) throw new ApiError(400, "bad_request", "A tag needs a name.");
    const clash = await env.DB.prepare("SELECT id FROM purchase_tags WHERE name = ?1 COLLATE NOCASE AND id != ?2").bind(n, id).first();
    if (clash) throw new ApiError(409, "conflict", "Another tag already has that name. Merge them instead.");
    await env.DB.prepare("UPDATE purchase_tags SET name = ?2 WHERE id = ?1").bind(id, n).run();
  }
  if (patch.color !== undefined) {
    if (patch.color !== null && !/^#[0-9a-fA-F]{6}$/.test(patch.color)) throw new ApiError(400, "bad_request", "Color must look like #4f9dff.");
    await env.DB.prepare("UPDATE purchase_tags SET color = ?2 WHERE id = ?1").bind(id, patch.color).run();
  }
  if (patch.hidden !== undefined) await env.DB.prepare("UPDATE purchase_tags SET hidden = ?2 WHERE id = ?1").bind(id, patch.hidden ? 1 : 0).run();
  await logPurchase(env, actorLabel(actor), "tag", String(id), "edited", patch);
}

/** Move every use of tag `from` to tag `into`, then delete `from`. */
export async function mergeTag(env: Env, actor: Actor, from: number, into: number): Promise<void> {
  if (from === into) throw new ApiError(400, "bad_request", "Pick a different tag to merge into.");
  const a = await env.DB.prepare("SELECT name FROM purchase_tags WHERE id = ?1").bind(from).first<{ name: string }>();
  const b = await env.DB.prepare("SELECT name FROM purchase_tags WHERE id = ?1").bind(into).first<{ name: string }>();
  if (!a || !b) throw notFound("Tag not found.");
  await batch(env, [
    env.DB.prepare("INSERT OR IGNORE INTO purchase_request_tags (request_id, tag_id) SELECT request_id, ?2 FROM purchase_request_tags WHERE tag_id = ?1").bind(from, into),
    env.DB.prepare("INSERT OR IGNORE INTO purchase_reimbursement_tags (reimbursement_id, tag_id) SELECT reimbursement_id, ?2 FROM purchase_reimbursement_tags WHERE tag_id = ?1").bind(from, into),
    env.DB.prepare("DELETE FROM purchase_tags WHERE id = ?1").bind(from),
  ]);
  await logPurchase(env, actorLabel(actor), "tag", String(from), "merged", { from: a.name, into: b.name });
}

export type { OrderRow };
