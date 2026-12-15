/**
 * Windup Purchases: rows, ids, tags, seasons, the activity log and the loaders that turn rows
 * into the DTOs in ./types.ts. Mutations live in ./ops.ts.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { randomId } from "../../lib/crypto";
import { MAX_TRACKING_FAILURES } from "./tracking";
import type {
  BoardItem,
  BoardOrder,
  FileDto,
  ItemDto,
  ItemStatus,
  OrderDto,
  OrderStatus,
  ReimbursementDto,
  RequestDto,
  RequestStatus,
  ShipmentDto,
  ShipmentStatus,
  TagDto,
} from "./types";
import { canonicalVendorKey, cartPermalink, historyUrl } from "./vendors/sites";

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface RequestRow {
  id: string;
  requester_kind: "slack" | "google";
  requester_id: string;
  requester_name: string | null;
  title: string | null;
  reason: string | null;
  needed_by: string | null;
  priority: "normal" | "urgent";
  source: "dashboard" | "slack" | "past_order";
  withdrawn_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ItemRow {
  id: string;
  request_id: string;
  vendor_key: string;
  vendor_name: string;
  source: "vendor" | "link" | "manual";
  handle: string | null;
  variant_id: string | null;
  sku: string | null;
  name: string;
  variant_label: string | null;
  url: string | null;
  image_url: string | null;
  /** Last attempt to find a photo for an item without one (migration 0013). */
  photo_checked_at?: number | null;
  unit_price_cents: number;
  qty: number;
  /** What was asked for, once an admin changed qty (migration 0020); null = never changed. */
  requested_qty?: number | null;
  in_stock_at_request: number | null;
  in_stock_now: number | null;
  price_now_cents: number | null;
  checked_at: number | null;
  notes: string | null;
  status: ItemStatus;
  decided_by: string | null;
  decided_at: number | null;
  decision_note: string | null;
  order_id: string | null;
  received_qty: number;
  received_by: string | null;
  received_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface OrderRow {
  id: string;
  vendor_key: string;
  vendor_name: string;
  status: OrderStatus;
  vendor_order_no: string | null;
  placed_by: string | null;
  placed_at: number | null;
  subtotal_cents: number | null;
  shipping_cents: number | null;
  tax_cents: number | null;
  total_cents: number | null;
  notes: string | null;
  origin: "cart" | "past_order";
  received_at: number | null;
  created_at: number;
  updated_at: number;
  /** Where an order recorded through the Claude connector came from (an email's Message-ID). Migration 0012. */
  source_ref?: string | null;
  /** 1 until an admin confirms an order recorded through the Claude connector. Migration 0012. */
  needs_review?: number;
  /** Financial account that paid (one of purchases.accounts). Migration 0019. */
  account?: string | null;
  /** Budget category for the Treasurer's report, winning over its items' tags. Migration 0028. */
  budget_category?: string | null;
}

export interface ShipmentRow {
  id: string;
  order_id: string;
  carrier: string | null;
  tracking_no: string;
  status: ShipmentStatus;
  status_source: "manual" | "17track";
  last_event: string | null;
  last_location: string | null;
  eta: string | null;
  delivered_at: number | null;
  registered: number;
  checked_at: number | null;
  created_at: number;
  /** Tracking backoff (migration 0022, tracking.ts): consecutive failed lookups, next try, last reason. */
  track_failures?: number;
  track_retry_at?: number | null;
  track_error?: string | null;
  track_error_kind?: "rejected" | "error" | null;
}

export interface ReimbursementRow {
  id: string;
  submitter_kind: "slack" | "google";
  submitter_id: string;
  submitter_name: string | null;
  store: string;
  purchased_on: string;
  amount_cents: number;
  description: string;
  status: "submitted" | "approved" | "denied" | "paid";
  decided_by: string | null;
  decided_at: number | null;
  decision_note: string | null;
  paid_on: string | null;
  paid_ref: string | null;
  /** Financial account it was paid from. Migration 0019. */
  account?: string | null;
  /** Budget category for the Treasurer's report, winning over its tags. Migration 0028. */
  budget_category?: string | null;
  created_at: number;
  updated_at: number;
}

export interface FileRow {
  id: string;
  order_id: string | null;
  reimbursement_id: string | null;
  drive_file_id: string;
  name: string;
  mime: string | null;
  uploaded_by: string | null;
  at: number;
}

interface TagRow {
  id: number;
  name: string;
  color: string | null;
  hidden: number;
}

/** Who is acting: a mentor (Google) or a student (Slack). */
export interface Actor {
  kind: "google" | "slack";
  /** Email (google) or Slack user id. */
  id: string;
  name: string | null;
  role: "admin" | "mentor" | "student";
  /**
   * Staff only: their own Slack user id (see staffSlackId), so requests they made in Slack, which
   * are stored under that Slack id, count as theirs. Never set for students.
   */
  slackId?: string | null;
}

export const actorLabel = (a: Actor) => a.name || a.id;
export const isStaff = (a: Actor) => a.role === "admin" || a.role === "mentor";

/**
 * Whether a row made by (kind, id) belongs to this actor: same identity, or, for staff, the row
 * was made in Slack by their own Slack account (#42). A student only ever matches their own id.
 */
export function ownsRow(a: Actor, kind: string, id: string): boolean {
  if (a.kind === kind && a.id.toLowerCase() === id.toLowerCase()) return true;
  return a.kind === "google" && isStaff(a) && !!a.slackId && kind === "slack" && id === a.slackId;
}

/**
 * A staff member's own Slack user id: their linked account, or else the one roster account with
 * their sign-in email (src/auth/staffSlack.ts). Null when there is none, so an ambiguous roster never
 * links a mentor to someone else's Slack requests.
 */
export { staffSlackId } from "../../auth/staffSlack";

export const newId = (prefix: string) => `${prefix}_${randomId(9)}`;

/** Run a list of statements atomically. */
export async function batch(env: Env, stmts: D1PreparedStatement[]): Promise<void> {
  if (stmts.length) await env.DB.batch(stmts);
}

export async function logPurchase(env: Env, actor: string | null, entity: string, entityId: string, action: string, detail?: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO purchase_log (at, actor, entity, entity_id, action, detail) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(Date.now(), actor, entity, entityId, action, detail === undefined ? null : JSON.stringify(detail))
    .run();
}

// ---------------------------------------------------------------------------
// Seasons
// ---------------------------------------------------------------------------

export interface Season {
  from: number;
  to: number;
  label: string;
}

/** The season containing `now`: from purchases.budget.season_start (MM-DD, local) for one year. */
export function seasonFor(cfg: AppConfig, now = Date.now()): Season {
  const [m, d] = cfg.purchases.budget.season_start.split("-").map(Number);
  const local = DateTime.fromMillis(now, { zone: cfg.timezone });
  let start = DateTime.fromObject({ year: local.year, month: m, day: d }, { zone: cfg.timezone });
  if (!start.isValid) start = DateTime.fromObject({ year: local.year, month: m, day: 28 }, { zone: cfg.timezone });
  if (local < start) start = start.minus({ years: 1 });
  const end = start.plus({ years: 1 });
  return { from: start.toMillis(), to: end.toMillis(), label: `${start.year}–${String(end.year).slice(-2)}` };
}

/** "YYYY-MM-DD" (local) → ms at local midnight; null if invalid. */
export function localDateMs(tz: string, date: string): number | null {
  const d = DateTime.fromISO(date, { zone: tz });
  return d.isValid ? d.startOf("day").toMillis() : null;
}

// ---------------------------------------------------------------------------
// Tags
// ---------------------------------------------------------------------------

const tagDto = (t: TagRow): TagDto => ({ id: t.id, name: t.name, color: t.color, hidden: !!t.hidden });

/**
 * Add the starter tags from config, once. They count as seeded while any tag made from config
 * is left (renaming keeps it, created_by stays 'config') or once an admin has ever renamed,
 * recolored, hidden or merged a tag (purchase_log entity 'tag'). Without that, a starter tag
 * renamed ("Drivetrain" → "Drive") or merged away came back empty on the next read.
 */
export async function seedTags(env: Env, cfg: AppConfig): Promise<void> {
  if (!cfg.purchases.tags.length) return;
  const seeded = await env.DB.prepare(
    "SELECT EXISTS (SELECT 1 FROM purchase_tags WHERE created_by = 'config') OR EXISTS (SELECT 1 FROM purchase_log WHERE entity = 'tag') AS done",
  ).first<{ done: number }>();
  if (seeded?.done) return;
  const now = Date.now();
  await batch(
    env,
    cfg.purchases.tags.map((name) => env.DB.prepare("INSERT OR IGNORE INTO purchase_tags (name, created_by, created_at) VALUES (?1, 'config', ?2)").bind(name.trim(), now)),
  );
}

export async function listTags(env: Env, cfg: AppConfig, includeHidden = false): Promise<TagDto[]> {
  await seedTags(env, cfg);
  const { results } = await env.DB.prepare(`SELECT id, name, color, hidden FROM purchase_tags ${includeHidden ? "" : "WHERE hidden = 0"} ORDER BY name COLLATE NOCASE`).all<TagRow>();
  return results.map(tagDto);
}

/** Clean a typed tag name: trimmed, single spaces, ≤ 40 chars. */
export const cleanTagName = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 40);

/** Find a tag by name (case-insensitive) or create it. Hidden tags that are typed again come back. */
export async function ensureTag(env: Env, name: string, createdBy: string): Promise<TagDto | null> {
  const n = cleanTagName(name);
  if (!n) return null;
  await env.DB.prepare("INSERT OR IGNORE INTO purchase_tags (name, created_by, created_at) VALUES (?1, ?2, ?3)").bind(n, createdBy, Date.now()).run();
  const row = await env.DB.prepare("SELECT id, name, color, hidden FROM purchase_tags WHERE name = ?1 COLLATE NOCASE").bind(n).first<TagRow>();
  if (row?.hidden) await env.DB.prepare("UPDATE purchase_tags SET hidden = 0 WHERE id = ?1").bind(row.id).run();
  return row ? tagDto({ ...row, hidden: 0 }) : null;
}

/** Tag ids from picked ids (must exist) plus new names (created). De-duplicated, at most 10. */
export async function resolveTagIds(env: Env, createdBy: string, tagIds: number[] = [], newTags: string[] = []): Promise<number[]> {
  const ids = new Set<number>();
  const picked = tagIds.slice(0, 20);
  if (picked.length) {
    // One read for all of them (each D1 call counts toward the request's 50 subrequests).
    const { results } = await env.DB.prepare("SELECT id FROM purchase_tags WHERE id IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(picked)).all<{ id: number }>();
    const found = new Set(results.map((r) => r.id));
    for (const id of picked) if (found.has(id)) ids.add(id);
  }
  for (const n of newTags.slice(0, 10)) {
    const t = await ensureTag(env, n, createdBy);
    if (t) ids.add(t.id);
  }
  return [...ids].slice(0, 10);
}

async function tagsByOwner(env: Env, table: "purchase_request_tags" | "purchase_reimbursement_tags", col: "request_id" | "reimbursement_id", ids: string[]): Promise<Map<string, TagDto[]>> {
  const out = new Map<string, TagDto[]>();
  for (const chunk of chunks(ids, 80)) {
    const { results } = await env.DB.prepare(
      `SELECT x.${col} AS owner, t.id, t.name, t.color, t.hidden FROM ${table} x JOIN purchase_tags t ON t.id = x.tag_id WHERE x.${col} IN (${chunk.map((_, i) => `?${i + 1}`).join(",")}) ORDER BY t.name COLLATE NOCASE`,
    )
      .bind(...chunk)
      .all<TagRow & { owner: string }>();
    for (const r of results) {
      const list = out.get(r.owner) ?? [];
      list.push(tagDto(r));
      out.set(r.owner, list);
    }
  }
  return out;
}

export function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `?${i + from}`).join(",");

// ---------------------------------------------------------------------------
// Status helpers
// ---------------------------------------------------------------------------

const SHIP_RANK: Record<ShipmentStatus, number> = { unknown: 0, expired: 0, exception: 1, info_received: 2, in_transit: 3, out_for_delivery: 4, delivered: 5 };

/** The most advanced shipment status of an order (null with no shipments). */
export function bestShipping(ships: Array<{ status: ShipmentStatus }>): ShipmentStatus | null {
  if (!ships.length) return null;
  return ships.reduce((a, s) => (SHIP_RANK[s.status] > SHIP_RANK[a] ? s.status : a), ships[0].status);
}

/** A request's status from its items. */
export function requestStatus(items: Array<{ status: ItemStatus }>): RequestStatus {
  const st = items.map((i) => i.status);
  if (!st.length) return "withdrawn";
  const active = st.filter((s) => s !== "withdrawn" && s !== "cancelled" && s !== "denied");
  if (!active.length) return st.includes("denied") ? "denied" : "withdrawn";
  if (active.every((s) => s === "received")) return "received";
  if (active.every((s) => s === "ordered" || s === "received")) return "ordered";
  if (active.every((s) => s === "pending")) return "pending";
  if (active.every((s) => s === "in_cart")) return "approved";
  if (active.every((s) => s === "pending" || s === "in_cart")) return "partly_approved";
  return "mixed";
}

export const lineCents = (i: Pick<ItemRow, "unit_price_cents" | "qty">) => i.unit_price_cents * i.qty;

function itemFlags(i: ItemRow): ItemDto["flags"] {
  const flags: ItemDto["flags"] = [];
  const stock = i.in_stock_now ?? i.in_stock_at_request;
  if (stock === 0 && (i.status === "pending" || i.status === "in_cart")) flags.push("out_of_stock");
  if (i.price_now_cents !== null && i.price_now_cents !== i.unit_price_cents && (i.status === "pending" || i.status === "in_cart")) flags.push("price_changed");
  return flags;
}

const bool = (x: number | null) => (x === null ? null : x === 1);

export function itemDto(i: ItemRow, order: OrderRow | undefined, ships: ShipmentRow[]): ItemDto {
  return {
    id: i.id,
    requestId: i.request_id,
    vendorKey: i.vendor_key,
    vendorName: i.vendor_name,
    source: i.source,
    handle: i.handle,
    variantId: i.variant_id,
    sku: i.sku,
    name: i.name,
    variantLabel: i.variant_label,
    url: i.url,
    imageUrl: i.image_url,
    unitPriceCents: i.unit_price_cents,
    qty: i.qty,
    requestedQty: i.requested_qty != null && i.requested_qty !== i.qty ? i.requested_qty : null,
    lineCents: lineCents(i),
    inStockAtRequest: bool(i.in_stock_at_request),
    inStockNow: bool(i.in_stock_now),
    priceNowCents: i.price_now_cents,
    checkedAt: i.checked_at,
    flags: itemFlags(i),
    notes: i.notes,
    status: i.status,
    decidedBy: i.decided_by,
    decidedAt: i.decided_at,
    decisionNote: i.decision_note,
    orderId: i.order_id,
    orderStatus: order?.status ?? null,
    shipping: bestShipping(ships),
    receivedQty: i.received_qty,
    receivedAt: i.received_at,
    historyUrl: historyUrl(i.vendor_key, i.sku, i.sku ? null : i.name),
  };
}

const CARRIER_URL: Record<string, (n: string) => string> = {
  ups: (n) => `https://www.ups.com/track?tracknum=${encodeURIComponent(n)}`,
  usps: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(n)}`,
  fedex: (n) => `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(n)}`,
  dhl: (n) => `https://www.dhl.com/us-en/home/tracking/tracking-express.html?tracking-id=${encodeURIComponent(n)}`,
  amazon: (n) => `https://track.amazon.com/tracking/${encodeURIComponent(n)}`,
};

/** Guess the carrier from the tracking number's shape. */
export function guessCarrier(n: string): string | null {
  const s = n.replace(/\s+/g, "").toUpperCase();
  if (/^1Z[0-9A-Z]{16}$/.test(s)) return "ups";
  if (/^TBA\d{9,}$/.test(s)) return "amazon";
  if (/^(94|93|92|95)\d{18,20}$/.test(s) || /^[A-Z]{2}\d{9}US$/.test(s) || /^420\d{5}(9\d{21})$/.test(s)) return "usps";
  if (/^\d{12}$/.test(s) || /^\d{15}$/.test(s) || /^\d{20}$/.test(s) || /^\d{22}$/.test(s)) return "fedex";
  if (/^\d{10}$/.test(s)) return "dhl";
  return null;
}

/** Carrier tracking page, or a universal tracker when the carrier is unknown. */
export function trackingUrl(carrier: string | null, n: string): string {
  const f = carrier ? CARRIER_URL[carrier] : undefined;
  return f ? f(n) : `https://t.17track.net/en#nums=${encodeURIComponent(n)}`;
}

export function shipmentDto(s: ShipmentRow): ShipmentDto {
  return {
    id: s.id,
    carrier: s.carrier,
    trackingNo: s.tracking_no,
    trackingUrl: trackingUrl(s.carrier, s.tracking_no),
    status: s.status,
    statusSource: s.status_source,
    lastEvent: s.last_event,
    lastLocation: s.last_location,
    eta: s.eta,
    deliveredAt: s.delivered_at,
    checkedAt: s.checked_at,
    trackingProblem: trackingProblem(s),
  };
}

function trackingProblem(s: ShipmentRow): ShipmentDto["trackingProblem"] {
  const n = s.track_failures ?? 0;
  if (n <= 0) return null;
  const stopped = n >= MAX_TRACKING_FAILURES;
  return { kind: s.track_error_kind === "rejected" ? "rejected" : "error", reason: s.track_error ?? null, failures: n, stopped, retryAt: stopped ? null : (s.track_retry_at ?? null) };
}

const fileDto = (f: FileRow): FileDto => ({ id: f.id, driveFileId: f.drive_file_id, name: f.name, uploadedBy: f.uploaded_by, at: f.at });

// ---------------------------------------------------------------------------
// Loaders
// ---------------------------------------------------------------------------

export async function rowsIn<T>(env: Env, sql: (ph: string) => string, ids: string[]): Promise<T[]> {
  const out: T[] = [];
  for (const chunk of chunks([...new Set(ids)], 80)) {
    const { results } = await env.DB.prepare(sql(placeholders(chunk.length)))
      .bind(...chunk)
      .all<T>();
    out.push(...results);
  }
  return out;
}

const groupBy = <T, K>(xs: T[], key: (x: T) => K) => {
  const m = new Map<K, T[]>();
  for (const x of xs) {
    const k = key(x);
    const l = m.get(k);
    if (l) l.push(x);
    else m.set(k, [x]);
  }
  return m;
};

/** Requests (rows given) → DTOs with items, tags and shipping. */
export async function requestDtos(env: Env, reqs: RequestRow[], viewer?: Actor): Promise<RequestDto[]> {
  if (!reqs.length) return [];
  const ids = reqs.map((r) => r.id);
  const items = await rowsIn<ItemRow>(env, (ph) => `SELECT * FROM purchase_items WHERE request_id IN (${ph}) ORDER BY created_at, rowid`, ids);
  const orderIds = items.map((i) => i.order_id).filter((x): x is string => !!x);
  const orders = new Map((await rowsIn<OrderRow>(env, (ph) => `SELECT * FROM purchase_orders WHERE id IN (${ph})`, orderIds)).map((o) => [o.id, o]));
  const ships = groupBy(await rowsIn<ShipmentRow>(env, (ph) => `SELECT * FROM purchase_shipments WHERE order_id IN (${ph})`, orderIds), (s) => s.order_id);
  const tags = await tagsByOwner(env, "purchase_request_tags", "request_id", ids);
  const byReq = groupBy(items, (i) => i.request_id);
  return reqs.map((r) => {
    const its = byReq.get(r.id) ?? [];
    const dtos = its.map((i) => itemDto(i, i.order_id ? orders.get(i.order_id) : undefined, i.order_id ? (ships.get(i.order_id) ?? []) : []));
    const own = !!viewer && ownsRow(viewer, r.requester_kind, r.requester_id);
    return {
      id: r.id,
      requester: { kind: r.requester_kind, id: r.requester_id, name: r.requester_name },
      title: r.title,
      reason: r.reason,
      tags: tags.get(r.id) ?? [],
      neededBy: r.needed_by,
      priority: r.priority,
      source: r.source,
      status: requestStatus(its),
      items: dtos,
      estimatedCents: its.filter((i) => !["denied", "withdrawn", "cancelled"].includes(i.status)).reduce((n, i) => n + lineCents(i), 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      editable: own && r.source !== "past_order" && its.length > 0 && its.every((i) => i.status === "pending"),
    };
  });
}

export async function getRequestRow(env: Env, id: string): Promise<RequestRow | null> {
  return env.DB.prepare("SELECT * FROM purchase_requests WHERE id = ?1").bind(id).first<RequestRow>();
}

export async function getRequestDto(env: Env, id: string, viewer?: Actor): Promise<RequestDto | null> {
  const r = await getRequestRow(env, id);
  return r ? ((await requestDtos(env, [r], viewer))[0] ?? null) : null;
}

export async function getItemRow(env: Env, id: string): Promise<ItemRow | null> {
  return env.DB.prepare("SELECT * FROM purchase_items WHERE id = ?1").bind(id).first<ItemRow>();
}

export async function getOrderRow(env: Env, id: string): Promise<OrderRow | null> {
  return env.DB.prepare("SELECT * FROM purchase_orders WHERE id = ?1").bind(id).first<OrderRow>();
}

/** Orders (rows given) → DTOs with items (+ requester, tags), shipments, files, cart link. */
export async function orderDtos(env: Env, orders: OrderRow[]): Promise<OrderDto[]> {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const items = await rowsIn<ItemRow>(env, (ph) => `SELECT * FROM purchase_items WHERE order_id IN (${ph}) AND status NOT IN ('cancelled') ORDER BY created_at, rowid`, ids);
  const reqs = new Map((await rowsIn<RequestRow>(env, (ph) => `SELECT * FROM purchase_requests WHERE id IN (${ph})`, items.map((i) => i.request_id))).map((r) => [r.id, r]));
  const tags = await tagsByOwner(env, "purchase_request_tags", "request_id", [...reqs.keys()]);
  const ships = groupBy(await rowsIn<ShipmentRow>(env, (ph) => `SELECT * FROM purchase_shipments WHERE order_id IN (${ph}) ORDER BY created_at`, ids), (s) => s.order_id);
  const files = groupBy(await rowsIn<FileRow>(env, (ph) => `SELECT * FROM purchase_files WHERE order_id IN (${ph}) ORDER BY at`, ids), (f) => f.order_id);
  const byOrder = groupBy(items, (i) => i.order_id);
  return orders.map((o) => {
    const its = byOrder.get(o.id) ?? [];
    const os = ships.get(o.id) ?? [];
    const dtos = its.map((i) => ({
      ...itemDto(i, o, os),
      requesterName: reqs.get(i.request_id)?.requester_name ?? null,
      tags: tags.get(i.request_id) ?? [],
    }));
    return {
      id: o.id,
      vendorKey: o.vendor_key,
      vendorName: o.vendor_name,
      status: o.status,
      origin: o.origin,
      vendorOrderNo: o.vendor_order_no,
      placedBy: o.placed_by,
      placedAt: o.placed_at,
      estimatedCents: its.reduce((n, i) => n + lineCents(i), 0),
      subtotalCents: o.subtotal_cents,
      shippingCents: o.shipping_cents,
      taxCents: o.tax_cents,
      totalCents: o.total_cents,
      account: o.account ?? null,
      notes: o.notes,
      receivedAt: o.received_at,
      needsReview: !!o.needs_review,
      sourceRef: o.source_ref ?? null,
      items: dtos,
      shipments: os.map(shipmentDto),
      files: (files.get(o.id) ?? []).map(fileDto),
      flaggedCount: dtos.filter((d) => d.flags.length).length,
      cartUrl: o.status === "cart" ? cartPermalink(o.vendor_key, its.map((i) => ({ variantId: i.variant_id, qty: i.qty }))) : null,
      copyList: its.map((i) => `${i.sku || i.name} ${i.qty}`).join("\n"),
      createdAt: o.created_at,
      updatedAt: o.updated_at,
    };
  });
}

export async function getOrderDto(env: Env, id: string): Promise<OrderDto | null> {
  const o = await getOrderRow(env, id);
  return o ? ((await orderDtos(env, [o]))[0] ?? null) : null;
}

export type OrderView = "carts" | "open" | "history" | "review";

export async function listOrders(env: Env, view: OrderView): Promise<OrderDto[]> {
  const sql =
    view === "carts"
      ? "SELECT o.* FROM purchase_orders o WHERE o.status = 'cart' AND EXISTS (SELECT 1 FROM purchase_items i WHERE i.order_id = o.id AND i.status = 'in_cart') ORDER BY o.vendor_name"
      : view === "open"
        ? "SELECT * FROM purchase_orders WHERE status = 'ordered' ORDER BY placed_at DESC"
        : view === "review"
          ? "SELECT * FROM purchase_orders WHERE needs_review = 1 ORDER BY created_at DESC LIMIT 200"
          : // Finished orders, plus placed orders with something already received (partial receipt):
            // those show in both History (what arrived) and Tracking (what is still on the way).
            `SELECT o.* FROM purchase_orders o
              WHERE o.status IN ('received', 'cancelled')
                 OR (o.status = 'ordered' AND EXISTS (SELECT 1 FROM purchase_items i WHERE i.order_id = o.id AND i.received_qty > 0 AND i.status IN ('ordered', 'received')))
              ORDER BY COALESCE(o.received_at, (SELECT MAX(i.received_at) FROM purchase_items i WHERE i.order_id = o.id), o.placed_at, o.updated_at) DESC LIMIT 500`;
  const { results } = await env.DB.prepare(sql).all<OrderRow>();
  return orderDtos(env, results);
}

/** A vendor order number compared loosely: trimmed, no leading "#", any case. */
export const normOrderNo = (s: string | null | undefined) =>
  (s ?? "")
    .trim()
    .replace(/^#+/, "")
    .trim()
    .toLowerCase();
const ORDER_NO_SQL = "lower(trim(ltrim(trim(vendor_order_no), '#')))";

/**
 * An existing order that a new one would duplicate: the same vendor + order number (compared with
 * normOrderNo), or the same source reference (an email's Message-ID). Null when there is none.
 */
export async function findDuplicateOrder(
  env: Env,
  q: { vendorKey?: string | null; vendorOrderNo?: string | null; sourceRef?: string | null; excludeId?: string },
): Promise<OrderRow | null> {
  const ref = (q.sourceRef ?? "").trim();
  if (ref) {
    const r = await env.DB.prepare("SELECT * FROM purchase_orders WHERE source_ref = ?1 AND id != ?2 LIMIT 1").bind(ref, q.excludeId ?? "").first<OrderRow>();
    if (r) return r;
  }
  const no = normOrderNo(q.vendorOrderNo);
  if (no && q.vendorKey) {
    const r = await env.DB.prepare(`SELECT * FROM purchase_orders WHERE vendor_key = ?1 AND vendor_order_no IS NOT NULL AND ${ORDER_NO_SQL} = ?2 AND id != ?3 LIMIT 1`)
      .bind(q.vendorKey, no, q.excludeId ?? "")
      .first<OrderRow>();
    if (r) return r;
  }
  return null;
}

/** Days either side of a new order's date in which an order with the same vendor and total is "probably the same order". */
export const PROBABLE_DUPLICATE_DAYS = 3;

/**
 * An existing order that a new one probably repeats although findDuplicateOrder found no match
 * (issue #40: one copy typed without an order number): same vendor, same total, placed within
 * PROBABLE_DUPLICATE_DAYS local days of it, not a cart or cancelled, and with no different order
 * number (two different numbers are two orders). Null without a total. Closest date first.
 */
export async function findProbableDuplicateOrder(
  env: Env,
  cfg: AppConfig,
  q: { vendorKey: string; totalCents: number | null | undefined; placedAt: number; vendorOrderNo?: string | null; excludeId?: string },
): Promise<OrderRow | null> {
  if (!q.totalCents) return null;
  const day = DateTime.fromMillis(q.placedAt, { zone: cfg.timezone }).startOf("day");
  const from = day.minus({ days: PROBABLE_DUPLICATE_DAYS }).toMillis();
  const to = day.plus({ days: PROBABLE_DUPLICATE_DAYS + 1 }).toMillis();
  return env.DB.prepare(
    `SELECT * FROM purchase_orders
     WHERE vendor_key = ?1 AND total_cents = ?2 AND placed_at >= ?3 AND placed_at < ?4 AND status NOT IN ('cart', 'cancelled') AND id != ?5
       AND (?6 = '' OR vendor_order_no IS NULL OR ${ORDER_NO_SQL} = '' OR ${ORDER_NO_SQL} = ?6)
     ORDER BY abs(placed_at - ?7), created_at LIMIT 1`,
  )
    .bind(q.vendorKey, q.totalCents, from, to, q.excludeId ?? "", normOrderNo(q.vendorOrderNo), q.placedAt)
    .first<OrderRow>();
}

/** The note put on an order flagged by findProbableDuplicateOrder; the Needs review list shows it. */
export function probableDuplicateNote(cfg: AppConfig, twin: OrderRow): string {
  const on = twin.placed_at === null ? "" : ` placed ${DateTime.fromMillis(twin.placed_at, { zone: cfg.timezone }).toISODate()}`;
  const no = twin.vendor_order_no ? `order ${twin.vendor_order_no}` : "order with no order number";
  const total = `$${((twin.total_cents ?? 0) / 100).toFixed(2)}`;
  return `Possible duplicate: same vendor and total (${total}) as ${twin.vendor_name} ${no}${on} (${twin.id}). If it is the same order, delete this one.`;
}

export interface OrderFilter {
  /** Part of the vendor's order number (any case, "#" ignored). */
  vendorOrderNo?: string;
  /** A supported vendor's key, or a store key or store name in any spelling ("store:amazon-com", "Amazon.com"). */
  vendorKey?: string;
  /** Exactly this total (integer cents). */
  totalCents?: number;
  /** Placed on or after / on or before these local dates (YYYY-MM-DD). */
  from?: string;
  to?: string;
  status?: OrderStatus;
  needsReview?: boolean;
  limit?: number;
}

/** Orders matching a filter, newest first (at most 100). */
export async function findOrders(env: Env, cfg: AppConfig, f: OrderFilter): Promise<OrderDto[]> {
  const where: string[] = [];
  const vals: unknown[] = [];
  const add = (sql: (n: string) => string, v: unknown) => {
    vals.push(v);
    where.push(sql(`?${vals.length}`));
  };
  const no = normOrderNo(f.vendorOrderNo);
  if (no) add((n) => `instr(${ORDER_NO_SQL}, ${n}) > 0`, no);
  if (f.vendorKey?.trim()) add((n) => `vendor_key = ${n}`, canonicalVendorKey(f.vendorKey));
  if (f.totalCents !== undefined) add((n) => `total_cents = ${n}`, f.totalCents);
  if (f.status) add((n) => `status = ${n}`, f.status);
  if (f.needsReview !== undefined) add((n) => `needs_review = ${n}`, f.needsReview ? 1 : 0);
  const from = f.from ? localDateMs(cfg.timezone, f.from) : null;
  if (from !== null) add((n) => `placed_at >= ${n}`, from);
  const to = f.to ? localDateMs(cfg.timezone, f.to) : null;
  if (to !== null) add((n) => `placed_at < ${n}`, DateTime.fromMillis(to, { zone: cfg.timezone }).plus({ days: 1 }).toMillis());
  const limit = Math.max(1, Math.min(100, Math.floor(f.limit ?? 100)));
  const { results } = await env.DB.prepare(
    `SELECT * FROM purchase_orders ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY COALESCE(placed_at, created_at) DESC LIMIT ${limit}`,
  )
    .bind(...vals)
    .all<OrderRow>();
  return orderDtos(env, results);
}

export type RequestListStatus = "pending" | "open" | "all";

/** Requests for the staff list: "pending" (any item awaiting approval, urgent first), "open" (anything not yet received) or "all" (newest 500, past orders left out). */
export async function listRequestRows(env: Env, status: RequestListStatus): Promise<RequestRow[]> {
  const sql =
    status === "pending"
      ? "SELECT r.* FROM purchase_requests r WHERE EXISTS (SELECT 1 FROM purchase_items i WHERE i.request_id = r.id AND i.status = 'pending') ORDER BY CASE r.priority WHEN 'urgent' THEN 0 ELSE 1 END, r.created_at"
      : status === "open"
        ? "SELECT r.* FROM purchase_requests r WHERE EXISTS (SELECT 1 FROM purchase_items i WHERE i.request_id = r.id AND i.status IN ('pending', 'in_cart', 'ordered')) ORDER BY r.created_at DESC"
        : "SELECT * FROM purchase_requests WHERE source != 'past_order' ORDER BY created_at DESC LIMIT 500";
  const { results } = await env.DB.prepare(sql).all<RequestRow>();
  return results;
}

export async function boardItems(env: Env): Promise<BoardItem[]> {
  const since = Date.now() - 60 * 86_400_000;
  const { results: items } = await env.DB.prepare(
    `SELECT * FROM purchase_items
     WHERE status IN ('pending', 'in_cart', 'ordered') OR (status = 'received' AND received_at >= ?1)
     ORDER BY created_at DESC LIMIT 1000`,
  )
    .bind(since)
    .all<ItemRow>();
  const orderIds = items.map((i) => i.order_id).filter((x): x is string => !!x);
  const orders = new Map((await rowsIn<OrderRow>(env, (ph) => `SELECT * FROM purchase_orders WHERE id IN (${ph})`, orderIds)).map((o) => [o.id, o]));
  const ships = groupBy(await rowsIn<ShipmentRow>(env, (ph) => `SELECT * FROM purchase_shipments WHERE order_id IN (${ph})`, orderIds), (s) => s.order_id);
  const reqs = new Map((await rowsIn<RequestRow>(env, (ph) => `SELECT * FROM purchase_requests WHERE id IN (${ph})`, items.map((i) => i.request_id))).map((r) => [r.id, r]));
  const tags = await tagsByOwner(env, "purchase_request_tags", "request_id", [...reqs.keys()]);
  return items.map((i) => {
    const os = i.order_id ? (ships.get(i.order_id) ?? []) : [];
    const dto = itemDto(i, i.order_id ? orders.get(i.order_id) : undefined, os);
    const column: BoardItem["column"] =
      i.status === "pending" ? "requested" : i.status === "in_cart" ? "in_cart" : i.status === "received" ? "received" : os.some((s) => s.status !== "unknown") ? "shipped" : "ordered";
    const r = reqs.get(i.request_id);
    const o = i.order_id ? orders.get(i.order_id) : undefined;
    const order: BoardOrder | null = o
      ? { id: o.id, status: o.status, origin: o.origin, vendorOrderNo: o.vendor_order_no, placedAt: o.placed_at, totalCents: o.total_cents, needsReview: !!o.needs_review }
      : null;
    return { ...dto, requesterName: r?.requester_name ?? null, requestTitle: r?.title ?? null, tags: tags.get(i.request_id) ?? [], column, order };
  });
}

// ---------------------------------------------------------------------------
// Reimbursements
// ---------------------------------------------------------------------------

export async function reimbursementDtos(env: Env, rows: ReimbursementRow[]): Promise<ReimbursementDto[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const tags = await tagsByOwner(env, "purchase_reimbursement_tags", "reimbursement_id", ids);
  const files = groupBy(await rowsIn<FileRow>(env, (ph) => `SELECT * FROM purchase_files WHERE reimbursement_id IN (${ph}) ORDER BY at`, ids), (f) => f.reimbursement_id);
  return rows.map((r) => {
    const fs = files.get(r.id) ?? [];
    return {
      id: r.id,
      submitter: { kind: r.submitter_kind, id: r.submitter_id, name: r.submitter_name },
      store: r.store,
      purchasedOn: r.purchased_on,
      amountCents: r.amount_cents,
      description: r.description,
      tags: tags.get(r.id) ?? [],
      status: r.status,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at,
      decisionNote: r.decision_note,
      paidOn: r.paid_on,
      paidRef: r.paid_ref,
      account: r.account ?? null,
      files: fs.map(fileDto),
      receiptNeeded: fs.length === 0,
      createdAt: r.created_at,
    };
  });
}

export async function getReimbursementRow(env: Env, id: string): Promise<ReimbursementRow | null> {
  return env.DB.prepare("SELECT * FROM purchase_reimbursements WHERE id = ?1").bind(id).first<ReimbursementRow>();
}

export async function getReimbursementDto(env: Env, id: string): Promise<ReimbursementDto | null> {
  const r = await getReimbursementRow(env, id);
  return r ? ((await reimbursementDtos(env, [r]))[0] ?? null) : null;
}
