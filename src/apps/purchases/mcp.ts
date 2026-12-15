/**
 * Windup Purchases tools for the Claude connector (/mcp, docs/MCP_PLAN.md §6). Each tool calls the
 * same functions as the dashboard API (./api.ts) and checks input with the same schemas
 * (./schemas.ts). The MCP server checks who may call what (read: staff; write: admins with
 * mcp writes on) before `run`. Not offered: approve/deny, cancel, receive, reimbursements, editing
 * tags, deletes (tags can be read with purchases_list_tags and set when recording an order or
 * making a request). Requests made here wait for approval like any other. Vendor sites are only reached through searchVendor → vendorFetch().
 */
import { z } from "zod";
import { ApiError } from "../../api/http";
import { isoDate } from "../../lib/time";
import { defineTool, type McpTool, type McpToolContext } from "../../mcp/types";
import { findOrders, getOrderDto, getRequestDto, listOrders, listRequestRows, listTags, localDateMs, requestDtos, type Actor, type ShipmentRow } from "./db";
import { addShipment, correctOrderFromConfirmation, createRequest, placeImportedOrder, recordImportedOrder, setOrderQuantities } from "./ops";
import { attachOrderFile, receiptsEnabled } from "./files";
import { refreshShipments } from "./tracking";
import { spendingFor } from "./spending";
import { monthEnd } from "./treasurer";
import { searchVendor, vendorList } from "./vendors/index";
import { vendorByKey } from "./vendors/sites";
import { Cents, DateStr, MAX_LINE_QTY, OptText, PastZ, PlaceZ, TagsZ } from "./schemas";
import type { OrderDto, RequestDto } from "./types";

/** Max decoded size of an attached invoice. */
export const MAX_INVOICE_BYTES = 10 * 1024 * 1024;

/** The caller as a Purchases actor; the log shows "<name> via Claude". */
export function mcpActor(ctx: McpToolContext): Actor {
  const c = ctx.caller;
  return { kind: "google", id: c.email, name: `${c.name ?? c.email} via Claude`, role: c.role };
}

const day = (ctx: McpToolContext, ms: number | null) => (ms === null ? null : isoDate(ctx.cfg.timezone, ms));

/** An order without the dashboard-only fields (cart links, copy lists, images). */
function orderSummary(ctx: McpToolContext, o: OrderDto) {
  return {
    id: o.id,
    vendorKey: o.vendorKey,
    vendorName: o.vendorName,
    status: o.status,
    origin: o.origin,
    vendorOrderNo: o.vendorOrderNo,
    placedOn: day(ctx, o.placedAt),
    placedBy: o.placedBy,
    receivedOn: day(ctx, o.receivedAt),
    estimatedCents: o.estimatedCents,
    subtotalCents: o.subtotalCents,
    shippingCents: o.shippingCents,
    taxCents: o.taxCents,
    totalCents: o.totalCents,
    account: o.account,
    needsReview: o.needsReview,
    sourceRef: o.sourceRef,
    notes: o.notes,
    items: o.items.map((i) => ({
      id: i.id,
      sku: i.sku,
      name: i.name,
      variantLabel: i.variantLabel,
      qty: i.qty,
      requestedQty: i.requestedQty,
      unitPriceCents: i.unitPriceCents,
      status: i.status,
      receivedQty: i.receivedQty,
      requesterName: i.requesterName,
      tags: i.tags.map((t) => t.name),
    })),
    shipments: o.shipments.map((s) => ({ trackingNo: s.trackingNo, carrier: s.carrier, status: s.status, eta: s.eta })),
    files: o.files.map((f) => f.name),
  };
}

function requestSummary(ctx: McpToolContext, r: RequestDto) {
  return {
    id: r.id,
    title: r.title,
    reason: r.reason,
    requesterName: r.requester.name,
    status: r.status,
    priority: r.priority,
    neededBy: r.neededBy,
    createdOn: day(ctx, r.createdAt),
    tags: r.tags.map((t) => t.name),
    estimatedCents: r.estimatedCents,
    items: r.items.map((i) => ({
      id: i.id,
      vendorKey: i.vendorKey,
      vendorName: i.vendorName,
      sku: i.sku,
      name: i.name,
      variantLabel: i.variantLabel,
      qty: i.qty,
      unitPriceCents: i.unitPriceCents,
      status: i.status,
      orderId: i.orderId,
    })),
  };
}

async function orderOr404(ctx: McpToolContext, id: string): Promise<OrderDto> {
  const o = await getOrderDto(ctx.env, id);
  if (!o) throw new ApiError(404, "not_found", `No order with id ${id}. Use purchases_find_orders to look it up.`);
  return o;
}

const OrderId = z.string().min(1).max(40).describe('Windup order id (starts with "po_"), from purchases_find_orders or purchases_open_carts.');

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

const listVendors = defineTool({
  name: "purchases_list_vendors",
  title: "List vendors",
  description:
    "The FRC vendors Windup Purchases knows (key, name, store URL), the other stores the team uses, and the team's financial accounts (the names accepted as account when recording an order). Every listed vendor supports live part search (purchases_search_parts). Use the key as vendorKey in other tools; for any other store, pass storeName instead.",
  input: z.object({}),
  access: "read",
  async run(ctx) {
    const vendors = await vendorList(ctx.env);
    return {
      vendors: vendors.map((v) => ({ key: v.key, name: v.name, url: v.url, liveSearch: true, answeringNow: v.available })),
      otherStores: ctx.cfg.purchases.other_stores,
      accounts: ctx.cfg.purchases.accounts,
    };
  },
});

/** How Claude should tag what it records (shared by the tool descriptions and the connector instructions). */
export const TAGGING_GUIDE =
  "Tag it: call purchases_list_tags and pass tagIds for the existing tags that best describe what the parts are for " +
  "(the robot subsystem such as drivetrain or electrical, tools, shop supplies, outreach, competition, or a project). " +
  "Usually one or two tags; prefer existing tags, and use newTags only when nothing fits. Mentors can change tags later.";

const listTagsTool = defineTool({
  name: "purchases_list_tags",
  title: "List tags",
  description: "The tags the team uses to sort purchases (id and name), e.g. by robot subsystem or project. Use them as tagIds when recording an order.",
  input: z.object({}),
  access: "read",
  async run(ctx) {
    return { tags: (await listTags(ctx.env, ctx.cfg)).map((t) => ({ id: t.id, name: t.name })) };
  },
});

const findOrdersTool = defineTool({
  name: "purchases_find_orders",
  title: "Find orders",
  description:
    "Find orders and carts, newest first (at most 100). Always call this before recording, placing or adding to an order, to see whether it is already in Windup: search by the vendor's order number first, then by vendor + totalCents + a few days around the order date, because an order may have been recorded without its number. Dates filter on the day the order was placed.",
  input: z.object({
    vendorOrderNo: z.string().max(80).optional().describe('The vendor\'s order number, or part of it (any case, a leading "#" is ignored).'),
    vendorKey: z.string().max(60).optional().describe('Vendor key from purchases_list_vendors, or a store key like "store:amazon" or the store\'s name ("Amazon.com" finds store:amazon).'),
    totalCents: Cents.optional().describe("Only orders with exactly this total (integer cents)."),
    from: DateStr.optional().describe("Placed on or after this date, YYYY-MM-DD."),
    to: DateStr.optional().describe("Placed on or before this date, YYYY-MM-DD."),
    status: z.enum(["cart", "ordered", "received", "cancelled"]).optional().describe("cart = approved parts not ordered yet; ordered = on the way; received; cancelled."),
    needsReview: z.boolean().optional().describe("Only orders imported through Claude that a mentor hasn't checked yet (true), or only checked ones (false)."),
  }),
  access: "read",
  async run(ctx, input) {
    const orders = await findOrders(ctx.env, ctx.cfg, { ...input, limit: 100 });
    return { count: orders.length, orders: orders.map((o) => orderSummary(ctx, o)) };
  },
});

const getOrder = defineTool({
  name: "purchases_get_order",
  title: "Get an order",
  description: "One order or cart in full: lines, totals (integer cents), shipments with tracking, attached files.",
  input: z.object({ orderId: OrderId }),
  access: "read",
  async run(ctx, { orderId }) {
    const o = await orderOr404(ctx, orderId);
    return { ...orderSummary(ctx, o), shipments: o.shipments, files: o.files.map((f) => ({ name: f.name, uploadedBy: f.uploadedBy, on: day(ctx, f.at) })) };
  },
});

const openCarts = defineTool({
  name: "purchases_open_carts",
  title: "Open carts",
  description:
    "Approved parts waiting to be ordered, one cart per vendor, with each cart's order id. When an order confirmation email matches a cart (same vendor, same parts), record it with purchases_place_cart_order on that cart instead of purchases_record_order.",
  input: z.object({}),
  access: "read",
  async run(ctx) {
    const carts = await listOrders(ctx.env, "carts");
    return {
      carts: carts.map((o) => {
        const s = orderSummary(ctx, o);
        return { id: s.id, vendorKey: s.vendorKey, vendorName: s.vendorName, estimatedCents: s.estimatedCents, items: s.items.filter((i) => i.status === "in_cart") };
      }),
    };
  },
});

const listRequests = defineTool({
  name: "purchases_list_requests",
  title: "List part requests",
  description: "Part requests from students and mentors with their items (at most 100). pending = waiting for approval; open = anything not yet received; all = newest requests.",
  input: z.object({
    status: z.enum(["pending", "open", "all"]).optional().describe("Which requests (default pending)."),
    from: DateStr.optional().describe("Only requests made on or after this date, YYYY-MM-DD."),
  }),
  access: "read",
  async run(ctx, { status, from }) {
    let rows = await listRequestRows(ctx.env, status ?? "pending");
    const since = from ? localDateMs(ctx.cfg.timezone, from) : null;
    if (since !== null) rows = rows.filter((r) => r.created_at >= since);
    const total = rows.length;
    const dtos = await requestDtos(ctx.env, rows.slice(0, 100));
    return { count: total, shown: dtos.length, requests: dtos.map((r) => requestSummary(ctx, r)) };
  },
});

const spending = defineTool({
  name: "purchases_spending",
  title: "Season spending",
  description:
    "This season's budget and spending in integer cents: spent (placed orders + paid reimbursements), committed (carts + approved reimbursements), pending approval, remaining, and breakdowns by tag, vendor, month and financial account (byAccount: money spent from each account; \"No account\" = not set yet). Spent includes awaitingReviewCents (awaitingReviewOrders orders still under Needs review, also per account), so say \"includes $X awaiting review\" when it is above 0.",
  input: z.object({}),
  access: "read",
  async run(ctx) {
    const { lines: _lines, ...dto } = await spendingFor(ctx.env, ctx.cfg);
    return dto;
  },
});

const monthEndTool = defineTool({
  name: "purchases_month_end",
  title: "Treasurer month-end report",
  description:
    "One month's spending for the Treasurer's monthly financial report, in integer cents: placed orders (actual totals, shipping and tax split over items) and paid reimbursements, each line with its financial account and budget category (\"Category: Subcategory\", from the order's own category or its tags; \"Uncategorized\" = none). Also totals by account and category, reimbursements still owed to people, WHS purchase orders requested or open, and Booster spending requests with their approvals. Lines flagged boosterUnapproved were paid from a Boosters account without an approved request; needsReview lines are under Needs review. Without month: this month, or last month in the first week.",
  input: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().describe("The month, YYYY-MM, e.g. 2026-11.") }),
  access: "read",
  async run(ctx, { month }) {
    const d = await monthEnd(ctx.env, ctx.cfg, month ?? null);
    return {
      ...d,
      lines: d.lines.slice(0, 150),
      linesTruncated: d.lines.length > 150 ? d.lines.length : undefined,
      schoolPos: d.schoolPos.slice(0, 100).map(({ createdBy: _c, ...p }) => p),
      boosterRequests: d.boosterRequests.slice(0, 100),
      owed: d.owed.slice(0, 100),
    };
  },
});

const searchParts = defineTool({
  name: "purchases_search_parts",
  title: "Search a vendor's parts",
  description:
    "Live part search at one supported vendor (prices in integer cents, stock). Results are cached for an hour and vendors are rate-limited, so search for specific parts rather than browsing; if a vendor is busy you get a note and maybe older results.",
  input: z.object({
    vendorKey: z.string().max(40).describe("Vendor key from purchases_list_vendors, e.g. \"wcp\" or \"rev\"."),
    query: z.string().min(2).max(80).describe("Part name or SKU, e.g. \"Kraken X60\" or \"WCP-0940\"."),
  }),
  access: "read",
  async run(ctx, { vendorKey, query }) {
    if (!vendorByKey(vendorKey)) throw new ApiError(400, "bad_request", `Unknown vendor "${vendorKey}". Use a key from purchases_list_vendors.`);
    const r = await searchVendor(ctx.env, ctx.cfg, vendorKey, query);
    return {
      note: r.note,
      stale: r.stale,
      results: r.results.slice(0, 25).map(({ product: _p, imageUrl: _i, ...hit }) => hit),
    };
  },
});

// ---------------------------------------------------------------------------
// Write tools (admins only, checked by the server)
// ---------------------------------------------------------------------------

const QtyLinesZ = z
  .array(
    z.object({
      itemId: z.string().min(1).max(40).describe("The item's id from purchases_open_carts / purchases_get_order."),
      qty: z.number().int().min(1).max(MAX_LINE_QTY).describe("How many the confirmation says were ordered."),
    }),
  )
  .min(1)
  .max(200);

const placeCartOrder = defineTool({
  name: "purchases_place_cart_order",
  title: "Mark a cart ordered",
  description:
    "An order confirmation matches one of Windup's open carts (see purchases_open_carts): mark that cart as ordered with the vendor's order number, date and actual totals. The order then waits under Needs review for an admin to check. " +
    "Compare each cart item's qty with the confirmation: for every line where the confirmation's quantity differs, pass it in quantities so Windup records what was really ordered. " +
    "Refused if another order already has this vendor order number (check purchases_find_orders first). Pass account only when the email or the person says which of the team's accounts paid.",
  input: PlaceZ.omit({ placedAt: true, items: true }).extend({
    orderId: OrderId,
    vendorOrderNo: z.string().min(1).max(80).describe("The vendor's order number, as printed on the confirmation."),
    orderedOn: DateStr.describe("Date the order was placed, YYYY-MM-DD (team's local date)."),
    quantities: QtyLinesZ.optional().describe("Cart items whose ordered quantity on the confirmation differs from the cart. Leave out when every quantity matches."),
  }),
  access: "write",
  async run(ctx, { orderId, orderedOn, quantities, ...rest }) {
    const placedAt = localDateMs(ctx.cfg.timezone, orderedOn);
    if (placedAt === null) throw new ApiError(400, "bad_request", "orderedOn must be a date (YYYY-MM-DD).");
    const changed = await placeImportedOrder(ctx.env, ctx.cfg, mcpActor(ctx), orderId, { ...rest, placedAt, items: quantities?.map((q) => ({ id: q.itemId, qty: q.qty })) });
    return { ...orderSummary(ctx, await orderOr404(ctx, orderId)), quantitiesChanged: changed };
  },
});

const updateQuantities = defineTool({
  name: "purchases_update_order_quantities",
  title: "Correct ordered quantities",
  description:
    "An order already in Windup (found with purchases_find_orders, e.g. a mentor marked the cart ordered before the confirmation email arrived) lists different quantities than the confirmation: " +
    "set each differing line to the quantity actually ordered. Only lines that differ change; the order then waits under Needs review for a mentor to check. " +
    "For an open cart use purchases_place_cart_order with quantities instead. Never use this to remove a line: if a part wasn't ordered at all, tell the person.",
  input: z.object({
    orderId: OrderId,
    quantities: QtyLinesZ.describe("Items whose ordered quantity differs from the confirmation."),
  }),
  access: "write",
  async run(ctx, { orderId, quantities }) {
    const o = await orderOr404(ctx, orderId);
    if (o.status === "cart") throw new ApiError(409, "conflict", "This is an open cart: use purchases_place_cart_order with quantities to mark it ordered.");
    const changed = await setOrderQuantities(ctx.env, mcpActor(ctx), orderId, quantities.map((q) => ({ id: q.itemId, qty: q.qty })), { needsReview: true });
    return { quantitiesChanged: changed, order: orderSummary(ctx, await orderOr404(ctx, orderId)) };
  },
});

const updateDetails = defineTool({
  name: "purchases_update_order_details",
  title: "Correct an order's number and amounts",
  description:
    "An order already in Windup (found with purchases_find_orders) has a different order number, subtotal, shipping, tax or total than the vendor's confirmation, receipt or invoice, or is missing them: " +
    "set them to what the document says. Pass only the values printed on it; values left out stay as they are, and nothing can be cleared. " +
    "When subtotal, shipping or tax change and no total is passed, the total becomes their sum. The order then waits under Needs review for a mentor to check. " +
    "Refused if another order of the vendor already has that order number. For an open cart use purchases_place_cart_order instead; for quantities use purchases_update_order_quantities.",
  input: z.object({
    orderId: OrderId,
    vendorOrderNo: z.string().min(1).max(80).optional().describe("The vendor's order number, as printed on the confirmation or receipt."),
    subtotalCents: Cents.optional().describe("Items subtotal (merchandise) in integer cents."),
    shippingCents: Cents.optional().describe("Shipping in integer cents."),
    taxCents: Cents.optional().describe("Tax in integer cents."),
    totalCents: Cents.optional().describe("Order total in integer cents, as printed."),
  }),
  access: "write",
  async run(ctx, { orderId, ...rest }) {
    if (Object.values(rest).every((v) => v === undefined)) throw new ApiError(400, "bad_request", "Pass at least one of vendorOrderNo, subtotalCents, shippingCents, taxCents or totalCents.");
    const changed = await correctOrderFromConfirmation(ctx.env, ctx.cfg, mcpActor(ctx), orderId, rest);
    return { changed, order: orderSummary(ctx, await orderOr404(ctx, orderId)) };
  },
});

const RequestItemZ = z.object({
  vendorKey: z.string().max(40).optional().describe('Vendor key from purchases_list_vendors (e.g. "wcp"). Leave out for any other store and set storeName.'),
  storeName: z.string().max(60).optional().describe('Store name for parts not from a listed vendor, e.g. "Amazon" or "Home Depot".'),
  handle: OptText(200).describe("The part's handle from purchases_search_parts (lets Windup read the current price and stock)."),
  sku: OptText(80).describe("Vendor part number / SKU, if known."),
  name: z.string().min(1).max(200).describe("Part name."),
  variantLabel: OptText(120).describe("Which option, e.g. size, length or color (optional)."),
  url: OptText(1000).describe("Product link (http/https), especially for other stores."),
  unitPriceCents: Cents.describe("Unit price in integer cents, from purchases_search_parts or the product page. Never guess; for listed vendors Windup re-reads the current price."),
  qty: z.number().int().min(1).max(10_000).describe("How many."),
  notes: OptText(500).describe("Short note about this part (optional)."),
});

/** Same requester, same parts and quantities, in the last day, not withdrawn: treat as a repeat. */
async function findDuplicateRequest(ctx: McpToolContext, actorId: string, items: Array<{ vendorKey?: string; storeName?: string; name: string; qty: number }>): Promise<string | null> {
  const key = (vendor: string, name: string, qty: number) => `${vendor.trim().toLowerCase()}|${name.trim().toLowerCase()}|${qty}`;
  const want = items
    .map((i) => key(vendorByKey(i.vendorKey)?.name ?? i.storeName ?? "", i.name, i.qty))
    .sort()
    .join("\n");
  const { results } = await ctx.env.DB.prepare(
    `SELECT r.id, group_concat(lower(trim(i.vendor_name)) || '|' || lower(trim(i.name)) || '|' || i.qty, char(10)) AS sig
     FROM purchase_requests r JOIN purchase_items i ON i.request_id = r.id
     WHERE r.requester_kind = 'google' AND lower(r.requester_id) = lower(?1) AND r.created_at > ?2 AND r.withdrawn_at IS NULL AND r.source != 'past_order'
     GROUP BY r.id
     -- A request whose every item was denied, withdrawn or cancelled doesn't count: asking again is legitimate.
     HAVING SUM(i.status NOT IN ('denied', 'withdrawn', 'cancelled')) > 0`,
  )
    .bind(actorId, Date.now() - 86_400_000)
    .all<{ id: string; sig: string }>();
  return results.find((r) => r.sig.split("\n").sort().join("\n") === want)?.id ?? null;
}

const createRequestTool = defineTool({
  name: "purchases_create_request",
  title: "Request parts",
  description:
    "Make a part request, the same as the dashboard's Request page: it waits under Approvals for an admin to approve it, then goes into that vendor's cart. " +
    "For parts from a listed vendor, find them with purchases_search_parts first and pass vendorKey, handle, sku and price from the results. " +
    "For other stores pass storeName, the product link and the price shown there. Say what the parts are for in reason. " +
    "The same parts and quantities requested by you in the last day are not requested twice ({duplicate: true}). " +
    TAGGING_GUIDE,
  input: z.object({
    title: OptText(120).describe('Short title, e.g. "Swerve spares" (optional).'),
    reason: z.string().min(1).max(2000).describe("What the parts are for."),
    requestedFor: OptText(80).describe('Who it is for if not you, e.g. a subteam ("Build team") or a student\'s name. Shown as "For".'),
    neededBy: DateStr.nullable().optional().describe("Date needed by, YYYY-MM-DD (optional)."),
    priority: z.enum(["normal", "urgent"]).optional(),
    ...TagsZ,
    items: z.array(RequestItemZ).min(1).max(50),
  }),
  access: "write",
  async run(ctx, { requestedFor, items, ...rest }) {
    for (const [n, i] of items.entries()) {
      if (!vendorByKey(i.vendorKey) && !i.storeName?.trim()) throw new ApiError(400, "bad_request", `Item ${n + 1}: set vendorKey (from purchases_list_vendors) or storeName.`);
    }
    const actor = mcpActor(ctx);
    const dup = await findDuplicateRequest(ctx, actor.id, items);
    if (dup) return { duplicate: true, requestId: dup, message: "You already requested these parts today; nothing was written." };
    const id = await createRequest(ctx.env, ctx.cfg, actor, {
      ...rest,
      items: items.map((i) => {
        const vendor = !!vendorByKey(i.vendorKey);
        return {
          ...i,
          vendorKey: vendor ? i.vendorKey : "other",
          source: vendor && (i.handle || i.sku) ? ("vendor" as const) : i.url ? ("link" as const) : ("manual" as const),
        };
      }),
    });
    const name = requestedFor?.trim();
    if (name) await ctx.env.DB.prepare("UPDATE purchase_requests SET requester_name = ?2 WHERE id = ?1").bind(id, name.slice(0, 80)).run();
    const r = await getRequestDto(ctx.env, id);
    return { duplicate: false, requestId: id, request: r ? requestSummary(ctx, r) : null };
  },
});

const recordOrder = defineTool({
  name: "purchases_record_order",
  title: "Record an order",
  description:
    "Record an order that was NOT placed through Windup (e.g. found in an order confirmation email). Check purchases_find_orders and purchases_open_carts first: if it matches an open cart use purchases_place_cart_order instead. If the same email (sourceRef) or the same vendor + order number is already recorded, nothing is written and you get {duplicate: true, orderId}. New orders are tagged \"from-email\" and wait for a mentor to check them. If an order with the same vendor and total was placed within a few days, the new order is still recorded but noted as a possible duplicate (probableDuplicateOf names the other order); tell the person. " +
    TAGGING_GUIDE,
  input: PastZ.extend({
    sourceRef: z.string().max(300).optional().describe("The source email's Message-ID header, so the same email is never recorded twice."),
  }),
  access: "write",
  async run(ctx, input) {
    const r = await recordImportedOrder(ctx.env, ctx.cfg, mcpActor(ctx), input);
    if (r.duplicate) return { duplicate: true, orderId: r.orderId, message: "Already recorded; nothing was written. Use purchases_get_order to see it." };
    return { duplicate: false, orderId: r.orderId, probableDuplicateOf: r.probableDuplicateOf ?? null, order: orderSummary(ctx, await orderOr404(ctx, r.orderId)) };
  },
});

const addTracking = defineTool({
  name: "purchases_add_tracking",
  title: "Add a tracking number",
  description:
    "Add a shipment's tracking number to an order (from a shipping notice). The order must already be ordered (not a cart). Status updates come in automatically afterwards when tracking is on.",
  input: z.object({
    orderId: OrderId,
    trackingNo: z.string().min(1).max(80).describe("Tracking number as printed (spaces are removed)."),
    carrier: z.string().max(20).nullable().optional().describe("ups, usps, fedex, dhl or amazon; leave out to guess from the number."),
  }),
  access: "write",
  async run(ctx, { orderId, trackingNo, carrier }) {
    const id = await addShipment(ctx.env, mcpActor(ctx), orderId, trackingNo, carrier);
    const row = await ctx.env.DB.prepare("SELECT * FROM purchase_shipments WHERE id = ?1").bind(id).first<ShipmentRow>();
    if (row) ctx.waitUntil(refreshShipments(ctx.env, [row]).catch((e) => console.error("purchases: tracking refresh failed", e)));
    return orderSummary(ctx, await orderOr404(ctx, orderId));
  },
});

const MIME_EXT = { "application/pdf": ".pdf", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp" } as const;

/** Decode base64 (whitespace allowed); null if it isn't valid base64. */
function decodeBase64(b64: string): Uint8Array | null {
  const clean = b64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

const attachInvoice = defineTool({
  name: "purchases_attach_invoice",
  title: "Attach an invoice",
  description: "Save an invoice or receipt (PDF or image, at most 10 MB) to an order's folder in the team Shared Drive and list it on the order.",
  input: z.object({
    orderId: OrderId,
    fileName: z.string().min(1).max(150).describe("File name, e.g. \"invoice-12345.pdf\"."),
    mimeType: z.enum(["application/pdf", "image/png", "image/jpeg", "image/webp"]).describe("The file's type."),
    base64: z.string().min(4).max(14_500_000).describe("The file's bytes, base64-encoded (at most 10 MB decoded)."),
  }),
  access: "write",
  async run(ctx, { orderId, fileName, mimeType, base64 }) {
    if (!receiptsEnabled(ctx.cfg)) throw new ApiError(409, "receipts_off", "Receipt uploads are off until an admin sets the receipts folder in Settings.");
    await orderOr404(ctx, orderId);
    const bytes = decodeBase64(base64);
    if (!bytes || !bytes.length) throw new ApiError(400, "bad_request", "base64 isn't valid base64.");
    if (bytes.length > MAX_INVOICE_BYTES) throw new ApiError(400, "bad_request", "That file is over 10 MB.");
    // The stored name follows the dashboard's ("<date> <vendor> <order #>"); only the extension comes from here, and it matches the type.
    const name = `${fileName.replace(/\.[^.]*$/, "") || "invoice"}${MIME_EXT[mimeType]}`;
    await attachOrderFile(ctx.env, ctx.cfg, mcpActor(ctx), orderId, new File([bytes], name, { type: mimeType }));
    return orderSummary(ctx, await orderOr404(ctx, orderId));
  },
});

export const purchasesMcpTools: McpTool[] = [
  listVendors,
  listTagsTool,
  findOrdersTool,
  getOrder,
  openCarts,
  listRequests,
  spending,
  monthEndTool,
  searchParts,
  placeCartOrder,
  updateQuantities,
  updateDetails,
  createRequestTool,
  recordOrder,
  addTracking,
  attachInvoice,
];
