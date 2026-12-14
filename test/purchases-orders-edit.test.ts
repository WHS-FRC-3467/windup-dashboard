/** Windup Purchases (#38): editing a placed order's amounts, cancelling a line, and "Undo Mark ordered". */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "x", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import { purchasesApp } from "../src/apps/purchases/index";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  budget: { season_total: 5000, season_start: "06-01" }
  tags: [Drivetrain, Electrical]
`;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("editing, cancelling and undoing placed orders (#38)", () => {
  let env: any;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);
  let admin: string, viewer: string, student: string;

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
  }
  async function call(method: string, path: string, cookie: string | null, body?: unknown, origin?: string) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    if (origin) headers.origin = origin;
    const res = await app.request(`/api/purchases${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, data };
  }
  const spending = async () => (await call("GET", "/spending", viewer)).data;

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, YAML);
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({}, 404)),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  // Store items (no vendor lookups): $10 bolts ×3 and a $50 drill ×1 at Home Depot.
  const bolts = { vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Bolts", unitPriceCents: 1000, qty: 3 };
  const drill = { vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Drill", unitPriceCents: 5000, qty: 1 };

  /** A request approved into the Home Depot cart; returns the cart and the request. */
  async function cartWith(items: unknown[], tags = ["Drivetrain"]) {
    const r = (await call("POST", "/requests", student, { newTags: tags, items })).data;
    await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", viewer)).data.find((c: any) => c.vendorName === "Home Depot");
    return { cart, r };
  }
  async function placed(extra: Record<string, unknown> = {}) {
    const { cart, r } = await cartWith([bolts, drill]);
    const o = (await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD-1", shippingCents: 500, taxCents: 200, ...extra })).data;
    expect(o.status).toBe("ordered");
    return { o, r };
  }

  it("recomputes the total when amounts change, an explicit total wins, and spending follows", async () => {
    // The typo from the issue: $1,234 entered for $123.40.
    const { o } = await placed({ totalCents: 123400 });
    expect((await spending()).spentCents).toBe(123400);

    // Changing shipping without a total: total = subtotal + shipping + tax (subtotal 8000 from the cart).
    let e = (await call("PATCH", `/orders/${o.id}`, admin, { shippingCents: 4140 })).data;
    expect(e).toMatchObject({ subtotalCents: 8000, shippingCents: 4140, taxCents: 200, totalCents: 12340 });
    let sp = await spending();
    expect(sp.spentCents).toBe(12340);
    expect(sp.byAccount.find((a: any) => a.label === "WHS").spentCents).toBe(12340);
    expect(sp.byTag.find((t: any) => t.label === "Drivetrain").spentCents).toBe(12340);

    // An explicit total wins over the sum (e.g. a discount).
    e = (await call("PATCH", `/orders/${o.id}`, admin, { taxCents: 0, totalCents: 10000 })).data;
    expect(e).toMatchObject({ taxCents: 0, totalCents: 10000 });
    expect((await spending()).spentCents).toBe(10000);

    // A null total means "add it up"; a null subtotal is the items' estimate.
    e = (await call("PATCH", `/orders/${o.id}`, admin, { subtotalCents: null, totalCents: null })).data;
    expect(e).toMatchObject({ subtotalCents: 8000, totalCents: 8000 + 4140 });

    // Order number, date and notes edit without touching the money.
    const day = Date.UTC(2026, 10, 20, 17);
    e = (await call("PATCH", `/orders/${o.id}`, admin, { vendorOrderNo: "HD-2", placedAt: day, notes: "fixed typo" })).data;
    expect(e).toMatchObject({ vendorOrderNo: "HD-2", placedAt: day, notes: "fixed typo", totalCents: 12140 });

    // Audited, and logged with the totals.
    const audits = await env.DB.prepare("SELECT action, detail FROM audit_log WHERE action = 'purchases.order.edit' ORDER BY rowid").all();
    expect(audits.results).toHaveLength(4);
    expect(JSON.parse(audits.results[0].detail)).toMatchObject({ order: o.id, fields: ["shippingCents"], totalBefore: 123400, totalAfter: 12340 });
    const log = await env.DB.prepare("SELECT detail FROM purchase_log WHERE entity_id = ?1 AND action = 'edited' ORDER BY id").bind(o.id).all();
    expect(JSON.parse(log.results[0].detail)).toMatchObject({ shippingCents: 4140, totalBefore: 123400, totalAfter: 12340 });

    // Mentors can't edit.
    expect((await call("PATCH", `/orders/${o.id}`, viewer, { totalCents: 1 })).status).toBe(403);
    // Cross-site writes are refused.
    expect((await call("PATCH", `/orders/${o.id}`, admin, { totalCents: 1 }, "https://evil.example")).status).toBe(403);
  });

  it("refuses amounts on an open cart", async () => {
    const { cart } = await cartWith([bolts]);
    for (const body of [{ subtotalCents: 100 }, { shippingCents: 100 }, { taxCents: 0 }, { totalCents: 100 }, { totalCents: null }]) {
      const res = await call("PATCH", `/orders/${cart.id}`, admin, body);
      expect(res.status).toBe(400);
      expect(res.data.message).toMatch(/cart has no amounts/);
    }
    expect((await call("PATCH", `/orders/${cart.id}`, admin, { notes: "for the bumpers" })).data.notes).toBe("for the bumpers");
    const row = await env.DB.prepare("SELECT total_cents FROM purchase_orders WHERE id = ?1").bind(cart.id).first();
    expect(row.total_cents).toBeNull();
  });

  it("cancelling a line takes its estimate off the order's amounts, and a fully cancelled order leaves spending", async () => {
    const { o } = await placed();
    const total = 8000 + 500 + 200;
    expect((await spending()).spentCents).toBe(total);
    const boltsId = o.items.find((i: any) => i.name === "Bolts").id;
    const drillId = o.items.find((i: any) => i.name === "Drill").id;

    expect((await call("POST", `/items/${boltsId}/cancel`, viewer, {})).status).toBe(403);
    expect((await call("POST", `/items/${boltsId}/cancel`, admin, { note: "out of stock" })).status).toBe(200);
    let now = (await call("GET", `/orders/${o.id}`, viewer)).data;
    expect(now).toMatchObject({ status: "ordered", subtotalCents: 5000, totalCents: total - 3000 });
    expect(now.items.map((i: any) => i.name)).toEqual(["Drill"]);
    let sp = await spending();
    expect(sp.spentCents).toBe(total - 3000);
    expect(sp.byAccount.find((a: any) => a.label === "WHS").spentCents).toBe(total - 3000);

    // A line that arrived in part can't be cancelled.
    await call("POST", `/orders/${o.id}/receive`, admin, { items: [{ id: drillId, qty: 0 }] });
    await env.DB.prepare("UPDATE purchase_items SET received_qty = 1 WHERE id = ?1").bind(drillId).run(); // part of a pack
    expect((await call("POST", `/items/${drillId}/cancel`, admin, {})).status).toBe(409);
    await env.DB.prepare("UPDATE purchase_items SET received_qty = 0 WHERE id = ?1").bind(drillId).run();

    // The last line: the order is cancelled and no longer counted.
    expect((await call("POST", `/items/${drillId}/cancel`, admin, {})).status).toBe(200);
    now = (await call("GET", `/orders/${o.id}`, viewer)).data;
    expect(now.status).toBe("cancelled");
    sp = await spending();
    expect(sp.spentCents).toBe(0);
  });

  it("Undo Mark ordered puts the order back as the vendor's cart", async () => {
    const { o, r } = await placed({ items: undefined });
    // A changed quantity and Needs review, to see what undo keeps and clears.
    const boltsId = o.items.find((i: any) => i.name === "Bolts").id;
    await call("PATCH", `/orders/${o.id}/quantities`, admin, { items: [{ id: boltsId, qty: 5 }] });
    await env.DB.prepare("UPDATE purchase_orders SET needs_review = 1 WHERE id = ?1").bind(o.id).run();
    // Two more $10 bolts: the recorded total and Spending follow the corrected quantity.
    expect((await spending()).spentCents).toBe(10000 + 700);

    expect((await call("POST", `/orders/${o.id}/unplace`, viewer, {})).status).toBe(403);
    expect((await call("POST", `/orders/${o.id}/unplace`, admin, {}, "https://evil.example")).status).toBe(403);
    const res = await call("POST", `/orders/${o.id}/unplace`, admin, {});
    expect(res.status).toBe(200);
    const cart = res.data;
    expect(cart).toMatchObject({
      id: o.id,
      status: "cart",
      vendorOrderNo: null,
      placedBy: null,
      placedAt: null,
      subtotalCents: null,
      shippingCents: null,
      taxCents: null,
      totalCents: null,
      account: null,
      needsReview: false,
    });
    expect(cart.items.map((i: any) => [i.name, i.status, i.qty, i.requestedQty])).toEqual([
      ["Bolts", "in_cart", 5, 3], // quantities stay as ordered; what was asked for is kept
      ["Drill", "in_cart", 1, null],
    ]);
    expect((await call("GET", "/orders?view=carts", viewer)).data.map((c: any) => c.id)).toEqual([o.id]);
    expect((await call("GET", "/orders?view=open", viewer)).data).toEqual([]);
    expect((await call("GET", `/requests/${r.id}`, student)).data.status).not.toBe("ordered");

    // Spending: nothing spent, the parts are committed again at their estimate.
    const sp = await spending();
    expect(sp.spentCents).toBe(0);
    expect(sp.committedCents).toBe(5 * 1000 + 5000);
    expect(sp.byAccount.every((a: any) => a.spentCents === 0)).toBe(true);

    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'purchases.order.unplace'").first();
    expect(JSON.parse(audit.detail)).toMatchObject({ order: o.id, cart: o.id, merged: false, items: 2 });
    const log = await env.DB.prepare("SELECT detail FROM purchase_log WHERE entity_id = ?1 AND action = 'unplaced'").bind(o.id).first();
    expect(JSON.parse(log.detail)).toMatchObject({ order_no: "HD-1", total: 10000 + 700, account: "WHS" });

    // It can be marked ordered again.
    const again = (await call("POST", `/orders/${o.id}/place`, admin, { account: "ADI", vendorOrderNo: "HD-9" })).data;
    expect(again).toMatchObject({ status: "ordered", account: "ADI", totalCents: 10000 });
  });

  it("Undo Mark ordered is refused after anything was received, with tracking, and for recorded orders", async () => {
    const { o } = await placed();
    const drillId = o.items.find((i: any) => i.name === "Drill").id;

    await call("POST", `/orders/${o.id}/receive`, admin, { items: [{ id: drillId, qty: 1 }] });
    let res = await call("POST", `/orders/${o.id}/unplace`, admin, {});
    expect(res.status).toBe(409);
    expect(res.data.message).toMatch(/already received/);
    await call("POST", `/orders/${o.id}/receive`, admin, { items: [{ id: drillId, qty: 0 }] }); // a mistake, set back

    const withShip = (await call("POST", `/orders/${o.id}/shipments`, admin, { tracking_no: "1Z999AA10123456784" })).data;
    res = await call("POST", `/orders/${o.id}/unplace`, admin, {});
    expect(res.status).toBe(409);
    expect(res.data.message).toMatch(/tracking numbers/);
    await call("DELETE", `/shipments/${withShip.shipments[0].id}`, admin);
    expect((await call("POST", `/orders/${o.id}/unplace`, admin, {})).status).toBe(200);
    // Already a cart.
    expect((await call("POST", `/orders/${o.id}/unplace`, admin, {})).status).toBe(409);

    // Fully received orders and recorded past orders are not undone.
    const { o: o2 } = await placed();
    await call("POST", `/orders/${o2.id}/receive`, admin, { all: true });
    expect((await call("POST", `/orders/${o2.id}/unplace`, admin, {})).status).toBe(409);
    const past = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Framework", orderedOn: "2026-11-16", lines: [{ name: "Laptop", qty: 1, unitPriceCents: 100 }], received: false })).data;
    res = await call("POST", `/orders/${past.id}/unplace`, admin, {});
    expect(res.status).toBe(409);
    expect(res.data.message).toMatch(/Delete it instead/);
  });

  it("Undo Mark ordered merges into the vendor's open cart (one cart per vendor) and leaves no empty order", async () => {
    const { o } = await placed();
    // Upload-free stand-in for a receipt on the order.
    await env.DB.prepare("INSERT INTO purchase_files (id, order_id, drive_file_id, name, at) VALUES ('pf_1', ?1, 'drive1', 'receipt.pdf', 1)").bind(o.id).run();
    // Cancel one line first: cancelled lines move along and stay cancelled.
    const drillId = o.items.find((i: any) => i.name === "Drill").id;
    await call("POST", `/items/${drillId}/cancel`, admin, {});

    // A new approval opens a fresh Home Depot cart.
    const { cart: open } = await cartWith([{ ...bolts, name: "Nuts", unitPriceCents: 200, qty: 10 }], ["Electrical"]);
    expect(open.id).not.toBe(o.id);

    const res = await call("POST", `/orders/${o.id}/unplace`, admin, {});
    expect(res.status).toBe(200);
    expect(res.data.id).toBe(open.id);
    expect(res.data.status).toBe("cart");
    expect(res.data.items.map((i: any) => i.name).sort()).toEqual(["Bolts", "Nuts"]);
    expect(res.data.files.map((f: any) => f.name)).toEqual(["receipt.pdf"]);

    // The undone order's row is gone; every item points at the one cart.
    expect(await env.DB.prepare("SELECT id FROM purchase_orders WHERE id = ?1").bind(o.id).first()).toBeNull();
    const carts = await env.DB.prepare("SELECT id FROM purchase_orders WHERE status = 'cart'").all();
    expect(carts.results).toHaveLength(1);
    const drill = await env.DB.prepare("SELECT status, order_id FROM purchase_items WHERE id = ?1").bind(drillId).first();
    expect(drill).toEqual({ status: "cancelled", order_id: open.id });
    expect((await call("GET", "/orders?view=open", viewer)).data).toEqual([]);
    expect((await call("GET", "/orders?view=history", viewer)).data).toEqual([]);

    const sp = await spending();
    expect(sp.spentCents).toBe(0);
    expect(sp.committedCents).toBe(3000 + 2000);
    const audit = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'purchases.order.unplace'").first();
    expect(JSON.parse(audit.detail)).toMatchObject({ order: o.id, cart: open.id, merged: true, items: 1 });
  });

  it("merges into an empty open cart too", async () => {
    const { o } = await placed();
    // An empty cart left for the vendor (e.g. its parts were taken back out).
    const { cart, r } = await cartWith([{ ...bolts, name: "Washers" }]);
    await call("POST", `/items/${r.items[0].id}/unapprove`, admin, {});
    expect((await call("GET", "/orders?view=carts", viewer)).data).toEqual([]);
    const res = await call("POST", `/orders/${o.id}/unplace`, admin, {});
    expect(res.status).toBe(200);
    expect(res.data.id).toBe(cart.id);
    expect(res.data.items.map((i: any) => i.name)).toEqual(["Bolts", "Drill"]);
    expect((await call("GET", "/orders?view=carts", viewer)).data.map((c: any) => c.id)).toEqual([cart.id]);
  });

  it("Approve all is refused when the request changed after the admin opened it", async () => {
    const r = (await call("POST", "/requests", student, { newTags: ["Drivetrain"], items: [bolts] })).data;
    const seen = r.items.map((i: any) => i.id);
    // The requester swaps 3 bolts for 100 before the admin clicks.
    const edited = await call("PUT", `/requests/${r.id}`, student, { newTags: ["Drivetrain"], items: [{ ...bolts, qty: 100 }] });
    expect(edited.status).toBe(200);
    const stale = await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", seen });
    expect(stale.status).toBe(409);
    expect(stale.data.message).toMatch(/changed since you opened it/);
    expect((await call("GET", "/orders?view=carts", viewer)).data).toEqual([]);
    // With what is there now, it goes through.
    const fresh = await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", seen: edited.data.items.map((i: any) => i.id) });
    expect(fresh.status).toBe(200);
  });
});
