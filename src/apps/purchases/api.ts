/**
 * Windup Purchases dashboard API, mounted by the hub at /api/purchases. Endpoints and DTOs: ./types.ts.
 * "member" routes take a mentor (Google, on the access list) or a student (Slack); "staff" routes
 * need a mentor; admin routes need an admin. Students only ever see their own requests and
 * reimbursements, and never spending.
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppEnv, Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { resolveRole } from "../../auth/roles";
import { getConfig } from "../../config/load";
import { audit, getSession } from "../../auth/session";
import { ApiError, jsonBody, jsonErrorHandler, notFound, sameOriginOnly } from "../../api/http";
import { csvResponse } from "../../api/csv";
import { isoDate } from "../../lib/time";
import type { NewRequest, OrderDto, PurchasesMeta, ReimbursementDto, RequestDto } from "./types";
import {
  actorLabel,
  boardItems,
  getItemRow,
  getOrderDto,
  getReimbursementDto,
  getReimbursementRow,
  getRequestDto,
  getRequestRow,
  isStaff,
  listOrders,
  listRequestRows,
  listTags,
  ensureTag,
  ownsRow,
  staffSlackId,
  reimbursementDtos,
  requestDtos,
  seasonFor,
  type Actor,
  type ItemRow,
  type ReimbursementRow,
  type RequestRow,
  type ShipmentRow,
} from "./db";
import {
  addFile,
  addShipment,
  cancelItem,
  createPastOrder,
  createReimbursement,
  createRequest,
  decideItem,
  decideReimbursement,
  assertPendingItems,
  decideRequest,
  deletePastOrder,
  deleteShipment,
  editOrder,
  editOrderDetails,
  setOrderQuantities,
  setPendingQuantities,
  setRequestTags,
  markOrderReviewed,
  markReimbursementPaid,
  setReimbursementAccount,
  mergeTag,
  patchTag,
  placeOrder,
  receive,
  RECHECK_NOW_MAX,
  recheckItems,
  SHIPMENT_STATUSES,
  unapproveItem,
  undoPlaceOrder,
  updateRequest,
  updateShipment,
  withdrawRequest,
} from "./ops";
import { lookupUrl, productFor, searchVendor, vendorList } from "./vendors/index";
import { vendorByKey } from "./vendors/sites";
import { accountSpending, spendingFor } from "./spending";
import {
  boostersDto,
  categoriesDto,
  createBoosterRequest,
  deleteBoosterRequest,
  deleteSchoolPo,
  denyBoosterRequest,
  editBoosterRequest,
  getBoosterDto,
  getSchoolPoDto,
  linkBoosterRequest,
  listSchoolPos,
  monthEnd,
  monthEndCsv,
  recordBoardVote,
  saveSchoolPo,
  setRowCategory,
  setTagCategory,
  signBoosterRequest,
} from "./treasurer";
import { attachOrderFile, readUpload, receiptsEnabled, uploadReceipt } from "./files";
import { refreshShipments, trackingAuto } from "./tracking";
import { messagingOn, notifyRequesters } from "./notify";
import { sendReminderNow } from "./reminders";
import { DateStr, DecideAllZ, DecideZ, OptText, PastZ, PlaceCartZ, PlaceZ, QtyChangesZ, ReimbZ, RequestZ, TagsZ } from "./schemas";

type PEnv = { Bindings: Env; Variables: AppEnv["Variables"] & { actor: Actor; cfg: AppConfig } };
type C = Context<PEnv>;

export const purchasesApi = new Hono<PEnv>();
purchasesApi.onError(jsonErrorHandler as any);
purchasesApi.use("*", sameOriginOnly as any);
purchasesApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

/** Who is signed in: a mentor on the access list (Google) first, else a student (Slack). */
export async function currentActor(c: Context<any>, cfg: AppConfig): Promise<Actor | null> {
  const g = await getSession(c, "google");
  const role = g ? await resolveRole(c.env, cfg, g.subject) : null;
  // Staff also own the requests they made in Slack (stored under their Slack id, #42).
  if (g && role) return { kind: "google", id: g.subject, name: g.name, role, slackId: await staffSlackId(c.env, g.subject) };
  const s = await getSession(c, "slack");
  if (s) return { kind: "slack", id: s.subject, name: s.name, role: "student" };
  if (g) throw new ApiError(403, "forbidden", "Your account is not on the dashboard allowlist.");
  return null;
}

purchasesApi.use("*", async (c, next) => {
  const cfg = await getConfig(c.env);
  const actor = await currentActor(c, cfg);
  if (!actor) return c.json({ error: "unauthenticated" }, 401);
  c.set("cfg", cfg);
  c.set("actor", actor);
  await next();
});

const staffOnly: MiddlewareHandler<PEnv> = async (c, next) => {
  if (!isStaff(c.get("actor"))) return c.json({ error: "forbidden", message: "Mentors only." }, 403);
  await next();
};
/** Writes mentors may make under otherwise admin-only paths: adding and refreshing tracking. */
const MENTOR_WRITES: [string, RegExp][] = [
  ["POST", /\/orders\/[^/]+\/shipments$/],
  ["POST", /\/shipments\/[^/]+\/refresh$/],
];
const adminOnly: MiddlewareHandler<PEnv> = async (c, next) => {
  const role = c.get("actor").role;
  const mentorOk = role === "mentor" && MENTOR_WRITES.some(([m, re]) => c.req.method === m && re.test(c.req.path));
  if (role !== "admin" && !mentorOk) return c.json({ error: "forbidden", message: "Admins only." }, 403);
  await next();
};

/** Run slow work after the response when possible. */
async function later(c: C, work: Promise<unknown>): Promise<void> {
  const p = work.catch((e) => console.error("purchases background work failed", e));
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    await p; // no execution context (tests)
  }
}

async function adminAudit(c: C, action: string, detail?: unknown) {
  const a = c.get("actor");
  await audit(c.env, a.id, `purchases.${action}`, detail);
}

// ---------------------------------------------------------------------------
// Member routes
// ---------------------------------------------------------------------------

purchasesApi.get("/meta", async (c) => {
  const cfg = c.get("cfg");
  const a = c.get("actor");
  const staff = isStaff(a);
  const season = seasonFor(cfg);
  const body: PurchasesMeta = {
    vendors: await vendorList(c.env),
    tags: await listTags(c.env, cfg, a.role === "admin"),
    otherStores: cfg.purchases.other_stores,
    accounts: staff ? cfg.purchases.accounts : [],
    me: { kind: staff ? "staff" : "student", id: a.id, name: a.name, role: a.role },
    canApprove: a.role === "admin",
    canTrack: staff,
    canSeeSpending: staff,
    receiptsEnabled: receiptsEnabled(cfg),
    trackingAuto: trackingAuto(c.env),
    budget: staff
      ? { seasonTotalCents: Math.round(cfg.purchases.budget.season_total * 100), seasonStart: cfg.purchases.budget.season_start, seasonLabel: season.label, seasonFrom: season.from, seasonTo: season.to }
      : undefined,
  };
  return c.json(body);
});

purchasesApi.get("/search", async (c) => {
  const vendor = c.req.query("vendor") ?? "";
  const q = c.req.query("q") ?? "";
  if (!vendorByKey(vendor)) throw new ApiError(400, "bad_request", "Unknown vendor.");
  return c.json(await searchVendor(c.env, c.get("cfg"), vendor, q));
});

purchasesApi.get("/lookup", async (c) => {
  const cfg = c.get("cfg");
  const url = c.req.query("url");
  if (url) {
    const r = await lookupUrl(c.env, cfg, url);
    if (r.kind === "invalid") throw new ApiError(400, "bad_request", r.message);
    return c.json(r);
  }
  const vendor = c.req.query("vendor") ?? "";
  if (!vendorByKey(vendor)) throw new ApiError(400, "bad_request", "Unknown vendor.");
  try {
    const p = await productFor(c.env, cfg, vendor, { handle: c.req.query("handle") ?? null, sku: c.req.query("sku") ?? null });
    if (!p) throw notFound("That part wasn't found at the vendor.");
    return c.json({ kind: "product", product: p });
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(503, "vendor_unavailable", `${vendorByKey(vendor)!.name} isn't answering right now. Enter the part by hand or try again later.`);
  }
});

purchasesApi.post("/tags", async (c) => {
  const { name } = await jsonBody(c as any, z.object({ name: z.string().min(1).max(60) }));
  const t = await ensureTag(c.env, name, actorLabel(c.get("actor")));
  if (!t) throw new ApiError(400, "bad_request", "A tag needs a name.");
  return c.json(t);
});

purchasesApi.post("/requests", async (c) => {
  const input = (await jsonBody(c as any, RequestZ)) as NewRequest;
  const id = await createRequest(c.env, c.get("cfg"), c.get("actor"), input);
  return c.json(await getRequestDto(c.env, id, c.get("actor")));
});

purchasesApi.get("/my/requests", async (c) => {
  const a = c.get("actor");
  // Staff: also the requests they made in Slack, under their own Slack id (ownsRow). ?3 is null for students.
  const slackId = a.kind === "google" && isStaff(a) ? (a.slackId ?? null) : null;
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM purchase_requests
      WHERE ((requester_kind = ?1 AND lower(requester_id) = lower(?2)) OR (?3 IS NOT NULL AND requester_kind = 'slack' AND requester_id = ?3))
        AND source != 'past_order' ORDER BY created_at DESC LIMIT 200`,
  )
    .bind(a.kind, a.id, slackId)
    .all<RequestRow>();
  return c.json(await requestDtos(c.env, results, a));
});

function canSeeRequest(a: Actor, r: RequestRow): boolean {
  return isStaff(a) || ownsRow(a, r.requester_kind, r.requester_id);
}

purchasesApi.get("/requests/:id", async (c) => {
  const r = await getRequestRow(c.env, c.req.param("id"));
  if (!r || !canSeeRequest(c.get("actor"), r)) throw notFound("Request not found.");
  return c.json((await requestDtos(c.env, [r], c.get("actor")))[0]);
});

purchasesApi.put("/requests/:id", async (c) => {
  const input = (await jsonBody(c as any, RequestZ)) as NewRequest;
  await updateRequest(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), input);
  return c.json(await getRequestDto(c.env, c.req.param("id"), c.get("actor")));
});

purchasesApi.post("/requests/:id/withdraw", async (c) => {
  await withdrawRequest(c.env, c.get("actor"), c.req.param("id"));
  return c.json(await getRequestDto(c.env, c.req.param("id"), c.get("actor")));
});

/** A reimbursement for its submitter: students never see which account paid. */
async function ownReimbursement(c: C, id: string): Promise<ReimbursementDto | null> {
  const d = await getReimbursementDto(c.env, id);
  return d && !isStaff(c.get("actor")) ? { ...d, account: null } : d;
}

purchasesApi.get("/my/reimbursements", async (c) => {
  const a = c.get("actor");
  const { results } = await c.env.DB.prepare("SELECT * FROM purchase_reimbursements WHERE submitter_kind = ?1 AND lower(submitter_id) = lower(?2) ORDER BY created_at DESC LIMIT 200")
    .bind(a.kind, a.id)
    .all<ReimbursementRow>();
  const dtos = await reimbursementDtos(c.env, results);
  // Students never see which account paid.
  return c.json(isStaff(a) ? dtos : dtos.map((d) => ({ ...d, account: null })));
});

purchasesApi.post("/reimbursements", async (c) => {
  const input = await jsonBody(c as any, ReimbZ);
  const id = await createReimbursement(c.env, c.get("actor"), input);
  return c.json(await ownReimbursement(c, id));
});

purchasesApi.post("/reimbursements/:id/receipt", async (c) => {
  const a = c.get("actor");
  const cfg = c.get("cfg");
  const r = await getReimbursementRow(c.env, c.req.param("id"));
  const own = r && a.kind === r.submitter_kind && a.id.toLowerCase() === r.submitter_id.toLowerCase();
  if (!r || !(own || a.role === "admin")) throw notFound("Reimbursement not found.");
  const file = await readUpload(c.req.raw);
  const up = await uploadReceipt(c.env, cfg, "Reimbursements", `${r.purchased_on} ${r.store} ${r.submitter_name ?? ""} ${r.id}`, file);
  await addFile(c.env, a, { reimbursementId: r.id }, up.id, up.name, file.type);
  return c.json(await ownReimbursement(c, r.id));
});

// ---------------------------------------------------------------------------
// Staff routes
// ---------------------------------------------------------------------------

for (const p of ["/requests", "/board", "/orders", "/orders/*", "/spending", "/spending/*", "/spending.csv", "/reimbursements"]) {
  purchasesApi.on("GET", p, staffOnly);
}

purchasesApi.get("/requests", async (c) => {
  const q = c.req.query("status") ?? "pending";
  const status = q === "pending" || q === "open" ? q : "all";
  return c.json(await requestDtos(c.env, await listRequestRows(c.env, status), c.get("actor")));
});

purchasesApi.get("/board", async (c) => c.json(await boardItems(c.env)));

purchasesApi.get("/orders", async (c) => {
  const view = c.req.query("view") ?? "carts";
  if (view !== "carts" && view !== "open" && view !== "history" && view !== "review") throw new ApiError(400, "bad_request", "view must be carts, open, history or review.");
  return c.json(await listOrders(c.env, view));
});

purchasesApi.get("/orders/:id", async (c) => {
  const o = await getOrderDto(c.env, c.req.param("id"));
  if (!o) throw notFound("Order not found.");
  return c.json(o);
});

purchasesApi.get("/orders/:id/export.csv", async (c) => {
  const o = await getOrderDto(c.env, c.req.param("id"));
  if (!o) throw notFound("Order not found.");
  const tz = c.get("cfg").timezone;
  const rows = o.items.map((i) => [
    o.vendorName,
    i.sku,
    i.name,
    i.variantLabel,
    i.qty,
    (i.unitPriceCents / 100).toFixed(2),
    (i.lineCents / 100).toFixed(2),
    i.flags.join(" "),
    i.requesterName,
    i.tags.map((t) => t.name).join("; "),
    i.url,
    `${c.env.PUBLIC_BASE_URL}/purchases/my?request=${i.requestId}`,
  ]);
  const name = `${o.vendorName.replace(/[^A-Za-z0-9]+/g, "-")}-${o.status === "cart" ? "cart" : (o.vendorOrderNo ?? "order")}-${isoDate(tz, Date.now())}.csv`;
  return csvResponse(name, ["Vendor", "SKU", "Name", "Variant", "Qty", "Unit price", "Line total", "Flags", "Requested by", "Tags", "Link", "Request"], rows);
});

purchasesApi.get("/spending", async (c) => {
  const { lines: _lines, ...dto } = await spendingFor(c.env, c.get("cfg"));
  return c.json(dto);
});

purchasesApi.get("/spending/accounts/:key", async (c) => {
  const d = await accountSpending(c.env, c.get("cfg"), c.req.param("key"));
  if (!d) throw notFound("No such account this season.");
  return c.json(d);
});

purchasesApi.get("/spending.csv", async (c) => {
  const cfg = c.get("cfg");
  const s = await spendingFor(c.env, cfg);
  const rows = s.lines.map((l) => [isoDate(cfg.timezone, l.date), l.kind, l.vendor, l.orderNo, l.sku, l.name, l.qty, (l.cents / 100).toFixed(2), l.tags.join("; "), l.account, l.status]);
  return csvResponse(`purchases-spending-${s.seasonLabel.replace(/[^0-9]+/g, "-")}.csv`, ["Date", "Kind", "Vendor / store", "Order # / ref", "SKU", "Item", "Qty", "Amount (incl. shipping & tax share)", "Tags", "Account", "Status"], rows);
});

purchasesApi.get("/reimbursements", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM purchase_reimbursements ORDER BY CASE status WHEN 'submitted' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC LIMIT 500").all<ReimbursementRow>();
  return c.json(await reimbursementDtos(c.env, results));
});

// ---------------------------------------------------------------------------
// Treasurer tab (./treasurer.ts). Reads: staff. Writes: admins, except signing a Booster
// request, which the office's named signers may do (canSignOffice).
// ---------------------------------------------------------------------------

purchasesApi.use("/treasurer/*", async (c, next) => {
  const a = c.get("actor");
  if (!isStaff(a)) return c.json({ error: "forbidden", message: "Mentors only." }, 403);
  const signing = c.req.method === "POST" && /\/treasurer\/boosters\/[^/]+\/sign$/.test(c.req.path);
  if (c.req.method !== "GET" && !signing && a.role !== "admin") return c.json({ error: "forbidden", message: "Admins only." }, 403);
  await next();
});

const CategoryZ = z.object({ category: z.string().max(60).nullable() });
const BoosterZ = z.object({
  title: z.string().max(120),
  description: OptText(2000),
  amountCents: z.number().int(),
  category: OptText(60),
  outsideBudget: z.boolean().optional(),
});
const PoZ = z.object({
  poNumber: OptText(60),
  vendor: z.string().max(120),
  description: z.string().max(500),
  amountCents: z.number().int(),
  account: OptText(40),
  category: OptText(60),
  status: z.enum(["requested", "approved", "ordered", "received", "paid", "denied", "cancelled"]).optional(),
  requestedOn: DateStr,
  statusOn: DateStr.nullable().optional(),
  orderId: z.string().max(40).nullable().optional(),
  notes: OptText(1000),
});

purchasesApi.get("/treasurer/month-end", async (c) => c.json(await monthEnd(c.env, c.get("cfg"), c.req.query("month"))));

purchasesApi.get("/treasurer/month-end.csv", async (c) => {
  const layout = c.req.query("layout") === "summary" ? "summary" : "lines";
  const d = await monthEnd(c.env, c.get("cfg"), c.req.query("month"));
  const csv = monthEndCsv(d, layout);
  return csvResponse(csv.name, csv.header, csv.rows as any);
});

purchasesApi.get("/treasurer/categories", async (c) => c.json(await categoriesDto(c.env, c.get("cfg"))));

purchasesApi.patch("/treasurer/tags/:id/category", async (c) => {
  const { category } = await jsonBody(c as any, CategoryZ);
  await setTagCategory(c.env, c.get("cfg"), c.get("actor"), Number(c.req.param("id")), category);
  await adminAudit(c, "tag.category", { tag: c.req.param("id"), category });
  return c.json(await categoriesDto(c.env, c.get("cfg")));
});

for (const kind of ["orders", "reimbursements"] as const) {
  purchasesApi.patch(`/treasurer/${kind}/:id/category`, async (c) => {
    const { category } = await jsonBody(c as any, CategoryZ);
    await setRowCategory(c.env, c.get("cfg"), c.get("actor"), kind === "orders" ? "order" : "reimbursement", c.req.param("id"), category);
    await adminAudit(c, `${kind === "orders" ? "order" : "reimbursement"}.category`, { id: c.req.param("id"), category });
    return c.json({ ok: true });
  });
}

purchasesApi.get("/treasurer/boosters", async (c) => c.json(await boostersDto(c.env, c.get("cfg"), c.get("actor"))));

purchasesApi.post("/treasurer/boosters", async (c) => {
  const input = await jsonBody(c as any, BoosterZ);
  const id = await createBoosterRequest(c.env, c.get("cfg"), c.get("actor"), input);
  await adminAudit(c, "booster.create", { id, amount: input.amountCents });
  return c.json(await getBoosterDto(c.env, id));
});

purchasesApi.patch("/treasurer/boosters/:id", async (c) => {
  const input = await jsonBody(c as any, BoosterZ.partial());
  const r = await editBoosterRequest(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), input);
  await adminAudit(c, "booster.edit", { id: c.req.param("id"), fields: Object.keys(input), ...r });
  return c.json(await getBoosterDto(c.env, c.req.param("id")));
});

purchasesApi.post("/treasurer/boosters/:id/sign", async (c) => {
  const { office, undo } = await jsonBody(c as any, z.object({ office: z.enum(["president", "treasurer"]), undo: z.boolean().optional() }));
  await signBoosterRequest(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), office, !!undo);
  await adminAudit(c, undo ? "booster.unsign" : "booster.sign", { id: c.req.param("id"), office });
  return c.json(await getBoosterDto(c.env, c.req.param("id")));
});

purchasesApi.post("/treasurer/boosters/:id/board", async (c) => {
  const { vote, on, note } = await jsonBody(c as any, z.object({ vote: z.enum(["approved", "denied"]).nullable(), on: DateStr.nullable().optional(), note: OptText(500) }));
  await recordBoardVote(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), vote, on, note);
  await adminAudit(c, "booster.board", { id: c.req.param("id"), vote });
  return c.json(await getBoosterDto(c.env, c.req.param("id")));
});

purchasesApi.post("/treasurer/boosters/:id/deny", async (c) => {
  const { denied, note } = await jsonBody(c as any, z.object({ denied: z.boolean(), note: OptText(500) }));
  await denyBoosterRequest(c.env, c.get("actor"), c.req.param("id"), denied, note);
  await adminAudit(c, denied ? "booster.deny" : "booster.undeny", { id: c.req.param("id") });
  return c.json(await getBoosterDto(c.env, c.req.param("id")));
});

purchasesApi.patch("/treasurer/boosters/:id/link", async (c) => {
  const link = await jsonBody(c as any, z.object({ orderId: z.string().max(40).nullable().optional(), reimbursementId: z.string().max(40).nullable().optional() }));
  await linkBoosterRequest(c.env, c.get("actor"), c.req.param("id"), link);
  await adminAudit(c, "booster.link", { id: c.req.param("id"), ...link });
  return c.json(await getBoosterDto(c.env, c.req.param("id")));
});

purchasesApi.delete("/treasurer/boosters/:id", async (c) => {
  await deleteBoosterRequest(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "booster.delete", { id: c.req.param("id") });
  return c.json({ ok: true });
});

purchasesApi.get("/treasurer/pos", async (c) => c.json(await listSchoolPos(c.env)));

purchasesApi.post("/treasurer/pos", async (c) => {
  const input = await jsonBody(c as any, PoZ);
  const id = await saveSchoolPo(c.env, c.get("cfg"), c.get("actor"), null, input);
  await adminAudit(c, "school_po.create", { id });
  return c.json(await getSchoolPoDto(c.env, id));
});

purchasesApi.patch("/treasurer/pos/:id", async (c) => {
  const input = await jsonBody(c as any, PoZ.partial());
  await saveSchoolPo(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), input);
  await adminAudit(c, "school_po.edit", { id: c.req.param("id"), fields: Object.keys(input) });
  return c.json(await getSchoolPoDto(c.env, c.req.param("id")));
});

purchasesApi.delete("/treasurer/pos/:id", async (c) => {
  await deleteSchoolPo(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "school_po.delete", { id: c.req.param("id") });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Admin routes
// ---------------------------------------------------------------------------

for (const p of ["/requests/:id/decide", "/requests/:id/tags", "/items/*", "/orders/*", "/shipments/*", "/reimbursements/:id/decide", "/reimbursements/:id/paid", "/reimbursements/:id/account", "/tags/:id", "/tags/:id/*"]) {
  purchasesApi.on(["POST", "PATCH", "DELETE", "PUT"], p, adminOnly);
}

/**
 * Re-check price and stock now, at most RECHECK_NOW_MAX vendor lookups (#36: subrequest budget).
 * Items over the cap are marked due and the cron re-check (purchases-recheck) takes them first,
 * a few minutes later.
 */
async function recheckNow(c: C, items: ItemRow[]): Promise<void> {
  await recheckItems(c.env, c.get("cfg"), items, RECHECK_NOW_MAX);
}

/** Tell requesters their order shipped: on its first tracking number only, for the items not here yet. */
async function notifyShipped(c: C, orderId: string): Promise<void> {
  if (!(await messagingOn(c.env))) return;
  const [n, items] = await c.env.DB.batch<{ n?: number; id?: string }>([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_shipments WHERE order_id = ?1").bind(orderId),
    c.env.DB.prepare("SELECT id FROM purchase_items WHERE order_id = ?1 AND status = 'ordered'").bind(orderId),
  ]);
  if (n.results[0]?.n !== 1) return;
  await notifyRequesters(
    c.env,
    c.get("actor"),
    items.results.map((i) => i.id!),
    "shipped",
  );
}

const reqDto = async (c: C, id: string): Promise<RequestDto> => (await getRequestDto(c.env, id, c.get("actor")))!;
const ordDto = async (c: C, id: string): Promise<OrderDto> => {
  const o = await getOrderDto(c.env, id);
  if (!o) throw notFound("Order not found.");
  return o;
};

/** "Send reminder": DM purchases.reminders.people what waits for approval or in a cart, now. */
purchasesApi.post("/reminders/send", adminOnly, async (c) => {
  const sent = await sendReminderNow(c.env, c.get("cfg"));
  await adminAudit(c, "reminder.send", { people: sent.to.length, toApprove: sent.toApprove, carts: sent.carts });
  return c.json(sent);
});

purchasesApi.post("/requests/:id/decide", async (c) => {
  const { decision, note, items, seen } = await jsonBody(c as any, DecideAllZ);
  if (seen) await assertPendingItems(c.env, c.req.param("id"), seen);
  // Quantities edited on the Approvals page are set first (all or nothing), then everything is approved.
  const qtyChanges = decision === "approve" && items?.length ? await setPendingQuantities(c.env, c.get("actor"), c.req.param("id"), items) : [];
  const ids = await decideRequest(c.env, c.get("actor"), c.req.param("id"), decision, note, { seen });
  await adminAudit(c, `request.${decision}`, { request: c.req.param("id"), items: ids.length, ...(qtyChanges.length ? { quantities: qtyChanges } : {}) });
  await later(c, notifyRequesters(c.env, c.get("actor"), ids, decision === "approve" ? "approved" : "denied"));
  if (decision === "approve") {
    // One read for all the approved items, in request order.
    const { results } = await c.env.DB.prepare("SELECT * FROM purchase_items WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY rowid").bind(JSON.stringify(ids)).all<ItemRow>();
    await later(c, recheckNow(c, results));
  }
  return c.json(await reqDto(c, c.req.param("id")));
});

purchasesApi.post("/items/:id/decide", async (c) => {
  const { decision, note, qty } = await jsonBody(c as any, DecideZ);
  const item = await decideItem(c.env, c.get("actor"), c.req.param("id"), decision, note, qty);
  await adminAudit(c, `item.${decision}`, { item: item.id, request: item.request_id });
  await later(c, notifyRequesters(c.env, c.get("actor"), [item.id], decision === "approve" ? "approved" : "denied"));
  if (decision === "approve") await later(c, recheckNow(c, [item]));
  return c.json(await reqDto(c, item.request_id));
});

purchasesApi.post("/items/:id/unapprove", async (c) => {
  const item = await unapproveItem(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "item.unapprove", { item: item.id, request: item.request_id });
  return c.json(await reqDto(c, item.request_id));
});

purchasesApi.post("/items/:id/cancel", async (c) => {
  const { note } = await jsonBody(c as any, z.object({ note: OptText(500) }));
  const item = await cancelItem(c.env, c.get("actor"), c.req.param("id"), note);
  await adminAudit(c, "item.cancel", { item: item.id });
  return c.json(await reqDto(c, item.request_id));
});

purchasesApi.post("/items/:id/recheck", async (c) => {
  const item = await getItemRow(c.env, c.req.param("id"));
  if (!item) throw notFound("Item not found.");
  await recheckNow(c, [item]);
  return c.json(await reqDto(c, item.request_id));
});

purchasesApi.post("/orders/past", async (c) => {
  const input = await jsonBody(c as any, PastZ);
  const id = await createPastOrder(c.env, c.get("cfg"), c.get("actor"), input, { requireAccount: true });
  await adminAudit(c, "order.record_past", { order: id });
  return c.json(await ordDto(c, id));
});

purchasesApi.post("/orders/:id/recheck", async (c) => {
  // Least recently checked first, so pressing it again moves on to the rest of a big cart.
  const { results } = await c.env.DB.prepare("SELECT * FROM purchase_items WHERE order_id = ?1 AND status = 'in_cart' ORDER BY COALESCE(checked_at, 0), rowid")
    .bind(c.req.param("id"))
    .all<ItemRow>();
  await recheckNow(c, results);
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.post("/orders/:id/place", async (c) => {
  const input = await jsonBody(c as any, PlaceCartZ);
  await placeOrder(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), input, { requireAccount: true });
  await adminAudit(c, "order.place", { order: c.req.param("id") });
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.patch("/orders/:id", async (c) => {
  const input = await jsonBody(c as any, PlaceZ.omit({ items: true }));
  const edit = await editOrder(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), input);
  if (input.account !== undefined) await adminAudit(c, "order.account", { order: c.req.param("id"), account: input.account });
  const { account: _account, ...rest } = input;
  if (Object.keys(rest).length) await adminAudit(c, "order.edit", { order: c.req.param("id"), fields: Object.keys(rest), ...edit });
  return c.json(await ordDto(c, c.req.param("id")));
});

/** "Undo Mark ordered": the order goes back to the vendor's open cart (see undoPlaceOrder). Returns that cart. */
purchasesApi.post("/orders/:id/unplace", async (c) => {
  const r = await undoPlaceOrder(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "order.unplace", { order: c.req.param("id"), cart: r.cartId, merged: r.merged, items: r.items });
  return c.json(await ordDto(c, r.cartId));
});

purchasesApi.patch("/orders/:id/quantities", async (c) => {
  const { items } = await jsonBody(c as any, z.object({ items: QtyChangesZ }));
  const changed = await setOrderQuantities(c.env, c.get("actor"), c.req.param("id"), items);
  if (changed.length) await adminAudit(c, "order.quantities", { order: c.req.param("id"), items: changed });
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.patch("/requests/:id/tags", async (c) => {
  const input = await jsonBody(c as any, z.object(TagsZ));
  await setRequestTags(c.env, c.get("actor"), c.req.param("id"), input);
  await adminAudit(c, "request.tags", { request: c.req.param("id") });
  return c.json(await reqDto(c, c.req.param("id")));
});

purchasesApi.patch("/orders/:id/details", async (c) => {
  const input = await jsonBody(c as any, z.object({ requesterName: OptText(80), ...TagsZ }));
  await editOrderDetails(c.env, c.get("actor"), c.req.param("id"), input);
  await adminAudit(c, "order.edit_details", { order: c.req.param("id") });
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.delete("/orders/:id", async (c) => {
  await deletePastOrder(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "order.delete_past", { order: c.req.param("id") });
  return c.json({ ok: true });
});

purchasesApi.post("/orders/:id/review", async (c) => {
  await markOrderReviewed(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "order.reviewed", { order: c.req.param("id") });
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.post("/orders/:id/shipments", async (c) => {
  const { tracking_no, carrier } = await jsonBody(c as any, z.object({ tracking_no: z.string().min(1).max(80), carrier: OptText(20) }));
  const id = await addShipment(c.env, c.get("actor"), c.req.param("id"), tracking_no, carrier);
  const row = await c.env.DB.prepare("SELECT * FROM purchase_shipments WHERE id = ?1").bind(id).first<ShipmentRow>();
  if (row) await later(c, refreshShipments(c.env, [row]));
  await later(c, notifyShipped(c, c.req.param("id")));
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.patch("/shipments/:id", async (c) => {
  const p = await jsonBody(
    c as any,
    z.object({ status: z.enum(SHIPMENT_STATUSES as [string, ...string[]]).optional(), carrier: OptText(20), tracking_no: z.string().max(80).optional(), eta: OptText(40) }),
  );
  const orderId = await updateShipment(c.env, c.get("actor"), c.req.param("id"), { status: p.status as any, carrier: p.carrier, trackingNo: p.tracking_no, eta: p.eta });
  await adminAudit(c, "shipment.edit", { shipment: c.req.param("id"), order: orderId, fields: Object.keys(p).filter((k) => (p as Record<string, unknown>)[k] !== undefined) });
  return c.json(await ordDto(c, orderId));
});

purchasesApi.delete("/shipments/:id", async (c) => {
  const orderId = await deleteShipment(c.env, c.get("actor"), c.req.param("id"));
  await adminAudit(c, "shipment.delete", { shipment: c.req.param("id"), order: orderId });
  return c.json(await ordDto(c, orderId));
});

purchasesApi.post("/shipments/:id/refresh", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM purchase_shipments WHERE id = ?1").bind(c.req.param("id")).first<ShipmentRow>();
  if (!row) throw notFound("Shipment not found.");
  if (!trackingAuto(c.env)) throw new ApiError(409, "tracking_off", "Automatic tracking is off (no 17TRACK key). Set the status by hand.");
  await refreshShipments(c.env, [row]);
  return c.json(await ordDto(c, row.order_id));
});

purchasesApi.post("/orders/:id/receive", async (c) => {
  const input = await jsonBody(c as any, z.object({ items: z.array(z.object({ id: z.string(), qty: z.number().int().min(0).max(100_000) })).max(200).optional(), all: z.boolean().optional() }));
  if (!input.all && !input.items?.length) throw new ApiError(400, "bad_request", "Say which items arrived.");
  const arrived = await receive(c.env, c.get("actor"), c.req.param("id"), input);
  await later(c, notifyRequesters(c.env, c.get("actor"), arrived, "received"));
  await adminAudit(c, "order.receive", { order: c.req.param("id"), ...(input.all ? { all: true } : { items: input.items }) });
  return c.json(await ordDto(c, c.req.param("id")));
});

purchasesApi.post("/orders/:id/files", async (c) => {
  const o = await ordDto(c, c.req.param("id"));
  const file = await readUpload(c.req.raw);
  await attachOrderFile(c.env, c.get("cfg"), c.get("actor"), o.id, file);
  await adminAudit(c, "order.file", { order: o.id });
  return c.json(await ordDto(c, o.id));
});

purchasesApi.post("/reimbursements/:id/decide", async (c) => {
  const { decision, note } = await jsonBody(c as any, z.object({ decision: z.enum(["approve", "deny"]), note: OptText(500) }));
  await decideReimbursement(c.env, c.get("actor"), c.req.param("id"), decision, note);
  await adminAudit(c, `reimbursement.${decision}`, { id: c.req.param("id") });
  return c.json((await getReimbursementDto(c.env, c.req.param("id"))) as ReimbursementDto);
});

purchasesApi.post("/reimbursements/:id/paid", async (c) => {
  const { paid_on, paid_ref, account } = await jsonBody(c as any, z.object({ paid_on: DateStr, paid_ref: OptText(120), account: OptText(40) }));
  await markReimbursementPaid(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), paid_on, paid_ref, account);
  await adminAudit(c, "reimbursement.paid", { id: c.req.param("id"), account });
  return c.json((await getReimbursementDto(c.env, c.req.param("id"))) as ReimbursementDto);
});

purchasesApi.patch("/reimbursements/:id/account", async (c) => {
  const { account } = await jsonBody(c as any, z.object({ account: z.string().max(40).nullable() }));
  await setReimbursementAccount(c.env, c.get("cfg"), c.get("actor"), c.req.param("id"), account);
  await adminAudit(c, "reimbursement.account", { id: c.req.param("id"), account });
  return c.json((await getReimbursementDto(c.env, c.req.param("id"))) as ReimbursementDto);
});

purchasesApi.patch("/tags/:id", async (c) => {
  const p = await jsonBody(c as any, z.object({ name: z.string().max(60).optional(), color: z.string().max(7).nullable().optional(), hidden: z.boolean().optional() }));
  const id = Number(c.req.param("id"));
  await patchTag(c.env, c.get("actor"), id, p);
  await adminAudit(c, "tag.edit", { tag: id, ...p });
  const t = (await listTags(c.env, c.get("cfg"), true)).find((x) => x.id === id);
  return c.json(t);
});

purchasesApi.post("/tags/:id/merge", async (c) => {
  const { into } = await jsonBody(c as any, z.object({ into: z.number().int() }));
  await mergeTag(c.env, c.get("actor"), Number(c.req.param("id")), into);
  await adminAudit(c, "tag.merge", { from: c.req.param("id"), into });
  return c.json({ ok: true });
});
