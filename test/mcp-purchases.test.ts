/** Windup Purchases tools for the Claude connector (src/apps/purchases/mcp.ts, docs/MCP_PLAN.md §6). */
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
import { purchasesMcpTools } from "../src/apps/purchases/mcp";
import { createRequest, decideRequest, placeOrder } from "../src/apps/purchases/ops";
import { listOrders, type Actor } from "../src/apps/purchases/db";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import type { McpToolContext } from "../src/mcp/types";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const YAML = (driveFolder = "") => `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  budget: { season_total: 5000, season_start: "06-01" }
  tags: [Drivetrain, Electrical]
  drive_folder_id: "${driveFolder}"
`;

function cfgOf(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const tool = (name: string) => {
  const t = purchasesMcpTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

describe("purchases MCP tools", () => {
  let env: any;
  let cfg: AppConfig;
  let ctx: McpToolContext;
  let fetches: string[];
  const run = async (name: string, args: unknown): Promise<any> => {
    const t = tool(name);
    return t.run(ctx, t.input.parse(args));
  };
  const human: Actor = { kind: "google", id: ADMIN, name: "Ada Admin", role: "admin" };

  const confirmation = {
    vendorKey: "wcp",
    vendorOrderNo: "#WCP-1001",
    orderedOn: "2026-11-10",
    lines: [{ sku: "WCP-0940", name: "Kraken X60", unitPriceCents: 21799, qty: 2 }],
    shippingCents: 1500,
    received: false,
    trackingNumbers: ["1Z999AA10123456784"],
    sourceRef: "<abc123@mail.wcproducts.com>",
  };

  beforeEach(async () => {
    env = makeEnv();
    cfg = cfgOf(YAML());
    await seedConfig(env, YAML());
    ctx = { env, cfg, caller: { email: ADMIN, name: "Ada", role: "admin" }, waitUntil: () => {} };
    fetches = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        fetches.push(String(u));
        if (String(u).includes("/search/suggest.json"))
          return json({
            resources: {
              results: {
                products: [{ title: "Kraken X60", handle: "wcp-0940", url: "/products/wcp-0940", price: "217.99", price_max: "217.99", available: true, image: null, variants: [{ sku: "WCP-0940" }] }],
              },
            },
          });
        return json({}, 404);
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("every tool is named purchases_* and only the import tools and part requests write", () => {
    expect(purchasesMcpTools.every((t) => t.name.startsWith("purchases_"))).toBe(true);
    expect(purchasesMcpTools.filter((t) => t.access === "write").map((t) => t.name).sort()).toEqual([
      "purchases_add_tracking",
      "purchases_attach_invoice",
      "purchases_create_request",
      "purchases_place_cart_order",
      "purchases_record_order",
      "purchases_update_order_details",
      "purchases_update_order_quantities",
    ]);
    expect(purchasesApp.mcpTools).toBe(purchasesMcpTools);
  });

  it("record_order makes a reviewable, tagged order logged as via Claude; repeats are duplicates", async () => {
    const r = await run("purchases_record_order", confirmation);
    expect(r.duplicate).toBe(false);
    const row = await env.DB.prepare("SELECT * FROM purchase_orders WHERE id = ?1").bind(r.orderId).first();
    expect(row).toMatchObject({ needs_review: 1, source_ref: "<abc123@mail.wcproducts.com>", status: "ordered", vendor_key: "wcp", total_cents: 2 * 21799 + 1500 });
    expect(r.order.items[0].tags).toContain("from-email");
    expect(r.order.shipments).toHaveLength(1);
    const log = await env.DB.prepare("SELECT actor, action FROM purchase_log WHERE entity_id = ?1").bind(r.orderId).all();
    expect(log.results.map((l: any) => l.actor)).toEqual(["Ada via Claude"]);

    // Same email again (different order number) → duplicate, nothing written.
    const again = await run("purchases_record_order", { ...confirmation, vendorOrderNo: "other" });
    expect(again).toMatchObject({ duplicate: true, orderId: r.orderId });
    // Same vendor + order number, different email, "#" / case / spaces ignored → duplicate.
    const same = await run("purchases_record_order", { ...confirmation, sourceRef: "<other@x>", vendorOrderNo: "  wcp-1001 " });
    expect(same).toMatchObject({ duplicate: true, orderId: r.orderId });
    // Same order number at another store is a different order.
    const amazon = await run("purchases_record_order", { ...confirmation, vendorKey: undefined, storeName: "Amazon", sourceRef: undefined });
    expect(amazon.duplicate).toBe(false);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_orders").first();
    expect(n.n).toBe(2);
  });

  it("find_orders filters by order number, vendor, dates, status and review", async () => {
    const a = (await run("purchases_record_order", confirmation)).orderId;
    const b = (await run("purchases_record_order", { ...confirmation, vendorKey: "rev", vendorOrderNo: "R-77", orderedOn: "2026-10-01", sourceRef: "<r@x>", received: true })).orderId;
    const ids = (r: any) => r.orders.map((o: any) => o.id);
    expect(ids(await run("purchases_find_orders", { vendorOrderNo: "1001" }))).toEqual([a]);
    expect(ids(await run("purchases_find_orders", { vendorKey: "rev" }))).toEqual([b]);
    expect(ids(await run("purchases_find_orders", { from: "2026-11-01" }))).toEqual([a]);
    expect(ids(await run("purchases_find_orders", { to: "2026-10-01" }))).toEqual([b]);
    expect(ids(await run("purchases_find_orders", { status: "received" }))).toEqual([b]);
    expect(ids(await run("purchases_find_orders", { needsReview: true })).sort()).toEqual([a, b].sort());
    expect(ids(await run("purchases_find_orders", { needsReview: false }))).toEqual([]);
    const one = await run("purchases_get_order", { orderId: a });
    expect(one).toMatchObject({ vendorOrderNo: "#WCP-1001", placedOn: "2026-11-10", needsReview: true });
    await expect(run("purchases_get_order", { orderId: "po_nope" })).rejects.toThrow(/No order/);
  });

  it("record_order flags an order like one placed from a cart without its number (#40), and find_orders finds it by total", async () => {
    // A mentor marks an Amazon cart ordered without typing the order number...
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Amazon", source: "manual", name: "Zip ties", unitPriceCents: 999, qty: 2 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const cartId = (await listOrders(env, "carts"))[0].id;
    await placeOrder(env, cfg, human, cartId, { placedAt: Date.parse("2026-11-10T15:00:00Z"), totalCents: 2498 });
    // ...then Claude reads the confirmation email, where the store is spelled "Amazon.com".
    const email = { storeName: "Amazon.com", vendorOrderNo: "112-555", orderedOn: "2026-11-12", lines: [{ name: "Zip ties", unitPriceCents: 999, qty: 2 }], shippingCents: 500, received: false, sourceRef: "<amz@x>" };

    // Before recording, Claude can find it by vendor (any spelling) + total + dates.
    const found = await run("purchases_find_orders", { vendorKey: "Amazon.com", totalCents: 2498, from: "2026-11-09", to: "2026-11-15" });
    expect(found.orders.map((o: any) => o.id)).toEqual([cartId]);
    expect((await run("purchases_find_orders", { vendorKey: "store:amazon-com" })).orders.map((o: any) => o.id)).toEqual([cartId]);

    const r = await run("purchases_record_order", email);
    expect(r).toMatchObject({ duplicate: false, probableDuplicateOf: cartId });
    expect(r.order.needsReview).toBe(true);
    expect(r.order.vendorKey).toBe("store:amazon");
    expect(r.order.notes).toMatch(new RegExp(`^Possible duplicate: same vendor and total \\(\\$24\\.98\\) as Amazon order with no order number placed 2026-11-10 \\(${cartId}\\)`));
    // Recorded all the same: two orders until someone deletes one.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_orders WHERE status != 'cart'").first()).n).toBe(2);
    // The same email again is still an exact duplicate.
    expect(await run("purchases_record_order", email)).toMatchObject({ duplicate: true, orderId: r.orderId });
  });

  it("record_order does not flag a different total, another store, more than 3 days apart, a different order number, or no total", async () => {
    const base = { storeName: "Home Depot", orderedOn: "2026-11-10", lines: [{ name: "Shop vac", unitPriceCents: 4998, qty: 1 }], received: true };
    const first = await run("purchases_record_order", { ...base, vendorOrderNo: "HD-1", sourceRef: "<a@x>" });
    expect(first.probableDuplicateOf).toBeNull();
    const cases = [
      { ...base, sourceRef: "<b@x>", shippingCents: 100 }, // different total
      { ...base, storeName: "Lowe's", sourceRef: "<c@x>" }, // another store
      { ...base, orderedOn: "2026-11-14", sourceRef: "<d@x>" }, // 4 days later
      { ...base, orderedOn: "2026-11-06", sourceRef: "<e@x>" }, // 4 days earlier
      { ...base, vendorOrderNo: "HD-2", sourceRef: "<f@x>" }, // both have numbers, and they differ
      { ...base, lines: [{ name: "Free sticker", unitPriceCents: 0, qty: 1 }], sourceRef: "<g@x>" }, // no total to compare
    ];
    for (const c of cases) {
      const r = await run("purchases_record_order", c);
      expect(r.probableDuplicateOf).toBeNull();
      expect(r.order.notes ?? "").not.toMatch(/Possible duplicate/);
    }
    // 3 days later, without a number: flagged.
    const ace = await run("purchases_record_order", { ...base, storeName: "Ace Hardware", vendorOrderNo: "ACE-1", sourceRef: "<i@x>" });
    const near = await run("purchases_record_order", { ...base, storeName: "Ace Hardware", orderedOn: "2026-11-13", sourceRef: "<h@x>" });
    expect(near.probableDuplicateOf).toBe(ace.orderId);
  });

  it("add_tracking adds a shipment to an order", async () => {
    const id = (await run("purchases_record_order", { ...confirmation, trackingNumbers: [] })).orderId;
    const o = await run("purchases_add_tracking", { orderId: id, trackingNo: "9400 1000 0000 0000 0000 00" });
    expect(o.shipments).toEqual([expect.objectContaining({ trackingNo: "9400100000000000000000", carrier: "usps" })]);
    await expect(run("purchases_add_tracking", { orderId: id, trackingNo: "9400100000000000000000" })).rejects.toThrow(/already on this order/);
  });

  it("place_cart_order marks a cart ordered under Needs review, and refuses an order number already recorded", async () => {
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 4998, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const carts = await run("purchases_open_carts", {});
    expect(carts.carts).toHaveLength(1);
    const cartId = carts.carts[0].id;
    expect(carts.carts[0].items[0]).toMatchObject({ name: "Shop vac", qty: 1 });

    await run("purchases_record_order", { ...confirmation, vendorKey: undefined, storeName: "Home Depot", vendorOrderNo: "HD-5", sourceRef: undefined });
    await expect(run("purchases_place_cart_order", { orderId: cartId, vendorOrderNo: "hd-5", orderedOn: "2026-11-12" })).rejects.toThrow(/already recorded/);

    const o = await run("purchases_place_cart_order", { orderId: cartId, vendorOrderNo: "HD-6", orderedOn: "2026-11-12", taxCents: 300 });
    expect(o).toMatchObject({ status: "ordered", vendorOrderNo: "HD-6", placedOn: "2026-11-12", totalCents: 5298, needsReview: true, account: null });
    expect(o.placedBy).toBe("Ada via Claude");
    expect(await listOrders(env, "carts")).toEqual([]);
    expect((await listOrders(env, "review")).map((x) => x.id)).toContain(cartId);
  });

  it("Mark ordered on the dashboard doesn't ask for a review", async () => {
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 4998, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const cartId = (await listOrders(env, "carts"))[0].id;
    await placeOrder(env, cfg, human, cartId, { vendorOrderNo: "HD-7", account: "FIRST", items: [] }, { requireAccount: true });
    expect((await env.DB.prepare("SELECT needs_review FROM purchase_orders WHERE id = ?1").bind(cartId).first()).needs_review).toBe(0);
    expect(await listOrders(env, "review")).toEqual([]);
  });

  it("place_cart_order sets the quantities the confirmation shows and puts the order under review", async () => {
    const reqId = await createRequest(
      env,
      cfg,
      human,
      {
        items: [
          { vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 5000, qty: 3 },
          { vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Zip ties", unitPriceCents: 500, qty: 2 },
        ],
      },
      { verifyPrices: false },
    );
    await decideRequest(env, human, reqId, "approve");
    const cart = (await run("purchases_open_carts", {})).carts[0];
    const vac = cart.items.find((i: any) => i.name === "Shop vac");
    const ties = cart.items.find((i: any) => i.name === "Zip ties");

    const o = await run("purchases_place_cart_order", {
      orderId: cart.id,
      vendorOrderNo: "HD-9",
      orderedOn: "2026-11-12",
      quantities: [
        { itemId: vac.id, qty: 2 },
        { itemId: ties.id, qty: 2 }, // unchanged: not reported
      ],
    });
    expect(o.quantitiesChanged).toEqual([{ id: vac.id, name: "Shop vac", from: 3, to: 2 }]);
    expect(o).toMatchObject({ status: "ordered", needsReview: true, subtotalCents: 2 * 5000 + 2 * 500 });
    expect(o.items.find((i: any) => i.id === vac.id)).toMatchObject({ qty: 2, requestedQty: 3, status: "ordered" });
    expect(o.items.find((i: any) => i.id === ties.id)).toMatchObject({ qty: 2, requestedQty: null });
    const log = await env.DB.prepare("SELECT detail FROM purchase_log WHERE entity_id = ?1 AND action = 'placed'").bind(cart.id).first();
    expect(JSON.parse(log.detail).qty_changes).toEqual([{ id: vac.id, name: "Shop vac", from: 3, to: 2 }]);

    // Matching quantities change nothing (the placed order still waits for a review).
    const req2 = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Tape", unitPriceCents: 300, qty: 4 }] }, { verifyPrices: false });
    await decideRequest(env, human, req2, "approve");
    const cart2 = (await run("purchases_open_carts", {})).carts[0];
    const o2 = await run("purchases_place_cart_order", { orderId: cart2.id, vendorOrderNo: "HD-10", orderedOn: "2026-11-12", quantities: [{ itemId: cart2.items[0].id, qty: 4 }] });
    expect(o2).toMatchObject({ needsReview: true, quantitiesChanged: [] });
    expect(o2.items[0]).toMatchObject({ qty: 4, requestedQty: null });

    // An item from another order is refused, and nothing is placed.
    const req3 = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Glue", unitPriceCents: 300, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, req3, "approve");
    const cart3 = (await run("purchases_open_carts", {})).carts[0];
    await expect(run("purchases_place_cart_order", { orderId: cart3.id, vendorOrderNo: "HD-11", orderedOn: "2026-11-12", quantities: [{ itemId: vac.id, qty: 1 }] })).rejects.toThrow(/isn't part of this order/);
    expect((await listOrders(env, "carts")).map((c) => c.id)).toEqual([cart3.id]);
  });

  it("update_order_quantities corrects a placed order to the confirmation and asks for a review", async () => {
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 5000, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const cart = (await run("purchases_open_carts", {})).carts[0];
    const itemId = cart.items[0].id;
    // A cart is placed with purchases_place_cart_order instead.
    await expect(run("purchases_update_order_quantities", { orderId: cart.id, quantities: [{ itemId, qty: 2 }] })).rejects.toThrow(/open cart/);

    // A mentor marked it ordered on the dashboard before the email came.
    await placeOrder(env, cfg, human, cart.id, { vendorOrderNo: "HD-20" });
    const r = await run("purchases_update_order_quantities", { orderId: cart.id, quantities: [{ itemId, qty: 2 }] });
    expect(r.quantitiesChanged).toEqual([{ id: itemId, name: "Shop vac", from: 1, to: 2 }]);
    expect(r.order).toMatchObject({ needsReview: true });
    expect(r.order.items[0]).toMatchObject({ qty: 2, requestedQty: 1 });
    const log = await env.DB.prepare("SELECT actor FROM purchase_log WHERE entity_id = ?1 AND action = 'quantities_changed'").bind(cart.id).first();
    expect(log.actor).toBe("Ada via Claude");
    await expect(run("purchases_update_order_quantities", { orderId: cart.id, quantities: [{ itemId, qty: 0 }] })).rejects.toThrow();
  });

  it("update_order_details sets a placed order's number and amounts from the receipt and asks for a review", async () => {
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "McMaster-Carr", source: "manual", name: "Press-fit nuts", unitPriceCents: 5344, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const cart = (await run("purchases_open_carts", {})).carts[0];
    // A cart gets these when it is marked ordered.
    await expect(run("purchases_update_order_details", { orderId: cart.id, vendorOrderNo: "1206X" })).rejects.toThrow(/open cart/);

    // A mentor marked it ordered with no order number and no shipping.
    await placeOrder(env, cfg, human, cart.id, {});
    expect((await run("purchases_get_order", { orderId: cart.id })).needsReview).toBe(false);
    await expect(run("purchases_update_order_details", { orderId: cart.id })).rejects.toThrow(/at least one/);

    const r = await run("purchases_update_order_details", { orderId: cart.id, vendorOrderNo: "1206X", subtotalCents: 5344, shippingCents: 1286, totalCents: 6630 });
    expect(r.changed).toEqual([
      { field: "vendorOrderNo", from: null, to: "1206X" },
      { field: "shippingCents", from: null, to: 1286 },
      { field: "totalCents", from: 5344, to: 6630 },
    ]);
    expect(r.order).toMatchObject({ vendorOrderNo: "1206X", subtotalCents: 5344, shippingCents: 1286, totalCents: 6630, needsReview: true, status: "ordered" });
    const log = await env.DB.prepare("SELECT actor FROM purchase_log WHERE entity_id = ?1 AND action = 'edited'").bind(cart.id).first();
    expect(log.actor).toBe("Ada via Claude");

    // The same values again change nothing; a reviewed order stays reviewed.
    await env.DB.prepare("UPDATE purchase_orders SET needs_review = 0 WHERE id = ?1").bind(cart.id).run();
    const again = await run("purchases_update_order_details", { orderId: cart.id, vendorOrderNo: "1206X", shippingCents: 1286, totalCents: 6630 });
    expect(again.changed).toEqual([]);
    expect(again.order.needsReview).toBe(false);

    // Shipping alone: the total follows subtotal + shipping + tax.
    const ship = await run("purchases_update_order_details", { orderId: cart.id, shippingCents: 1000 });
    expect(ship.order).toMatchObject({ shippingCents: 1000, totalCents: 6344, needsReview: true });

    // Another order of the same store already has that number.
    const other = await run("purchases_record_order", { storeName: "McMaster-Carr", vendorOrderNo: "TAKEN-1", orderedOn: "2026-11-01", lines: [{ name: "Tape", qty: 1, unitPriceCents: 500 }], received: false });
    expect(other.duplicate).toBe(false);
    await expect(run("purchases_update_order_details", { orderId: cart.id, vendorOrderNo: "taken-1" })).rejects.toThrow(/already recorded/);
    // Nothing can be cleared, and amounts are whole cents.
    expect(() => tool("purchases_update_order_details").input.parse({ orderId: cart.id, vendorOrderNo: null })).toThrow();
    expect(() => tool("purchases_update_order_details").input.parse({ orderId: cart.id, totalCents: 12.5 })).toThrow();
  });

  it("search_parts goes through the vendor fetcher to the vendor's host only", async () => {
    const r = await run("purchases_search_parts", { vendorKey: "wcp", query: "kraken" });
    expect(r.results[0]).toMatchObject({ handle: "wcp-0940", priceCents: 21799 });
    expect(fetches.length).toBeGreaterThan(0);
    expect(fetches.every((u) => new URL(u).hostname === "wcproducts.com")).toBe(true);
    const guard = await env.DB.prepare("SELECT host FROM purchase_fetch_guard").all();
    expect(guard.results.map((g: any) => g.host)).toContain("wcproducts.com"); // counted by vendorFetch's rate limit
    await expect(run("purchases_search_parts", { vendorKey: "nope", query: "kraken" })).rejects.toThrow(/Unknown vendor/);
  });

  it("lists tags and asks Claude to tag what it records", async () => {
    const t = await run("purchases_list_tags", {});
    expect(t.tags.map((x: any) => x.name)).toEqual(["Drivetrain", "Electrical"]);
    expect(Object.keys(t.tags[0]).sort()).toEqual(["id", "name"]);
    const record = purchasesMcpTools.find((x) => x.name === "purchases_record_order")!;
    expect(record.description).toContain("purchases_list_tags");
    expect(record.description).toMatch(/prefer existing tags/);
    const drive = t.tags.find((x: any) => x.name === "Drivetrain");
    const r = await run("purchases_record_order", {
      vendorKey: "wcp",
      orderedOn: "2026-11-01",
      vendorOrderNo: "TAGGED-1",
      tagIds: [drive.id],
      lines: [{ name: "Kraken X60", qty: 1, unitPriceCents: 21799 }],
      received: false,
    });
    const tags = r.order.items?.[0]?.tags ?? (await run("purchases_get_order", { orderId: r.orderId })).items[0].tags;
    expect(tags).toEqual(expect.arrayContaining(["Drivetrain", "from-email"]));
  });

  it("makes part requests that wait for approval, tagged, without duplicates", async () => {
    const tags = (await run("purchases_list_tags", {})).tags;
    const drive = tags.find((x: any) => x.name === "Drivetrain");
    const args = {
      title: "Swerve spares",
      reason: "Spare motors for the practice bot",
      requestedFor: "Build team",
      tagIds: [drive.id],
      items: [
        { vendorKey: "wcp", handle: "wcp-0940", sku: "WCP-0940", name: "Kraken X60 Powered by TalonFX", unitPriceCents: 21799, qty: 2 },
        { storeName: "Home Depot", name: "Zip ties", url: "https://www.homedepot.com/p/1", unitPriceCents: 999, qty: 1 },
      ],
    };
    const r = await run("purchases_create_request", args);
    expect(r.duplicate).toBe(false);
    expect(r.request).toMatchObject({ title: "Swerve spares", requesterName: "Build team", status: "pending", tags: ["Drivetrain"] });
    expect(r.request.items.map((i: any) => [i.vendorKey, i.qty])).toEqual([
      ["wcp", 2],
      ["store:home-depot", 1],
    ]);
    // It shows under Approvals (pending requests) like a dashboard request.
    const pending = await run("purchases_list_requests", { status: "pending" });
    expect(pending.requests.map((x: any) => x.id)).toContain(r.requestId);
    // Asking again for the same parts doesn't make a second request.
    const again = await run("purchases_create_request", { ...args, title: "Swerve spares again" });
    expect(again).toMatchObject({ duplicate: true, requestId: r.requestId });
    // A different quantity is a new request.
    const more = await run("purchases_create_request", { ...args, items: [{ ...args.items[0], qty: 4 }] });
    expect(more.duplicate).toBe(false);
    // Each item needs a listed vendor or a store name.
    await expect(run("purchases_create_request", { reason: "x", items: [{ name: "Mystery part", unitPriceCents: 100, qty: 1 }] })).rejects.toThrow(/vendorKey .* or storeName/);
    // Written as the signed-in mentor "via Claude"; no Slack messages.
    const log = await env.DB.prepare("SELECT actor FROM purchase_log WHERE entity = 'request' AND entity_id = ?1").bind(r.requestId).first();
    expect(log.actor).toMatch(/via Claude$/);
    expect(tool("purchases_create_request").access).toBe("write");
    expect(tool("purchases_create_request").description).toContain("purchases_list_tags");
  });

  it("a denied or withdrawn earlier request is not a duplicate: the same parts can be asked for again (#42)", async () => {
    const args = { reason: "Spare zip ties", items: [{ storeName: "Home Depot", name: "Zip ties", url: "https://www.homedepot.com/p/1", unitPriceCents: 999, qty: 1 }] };
    const first = await run("purchases_create_request", args);
    expect((await run("purchases_create_request", args)).duplicate).toBe(true);
    // Denied: asking again makes a new request.
    await decideRequest(env, human, first.requestId, "deny", "not now");
    const second = await run("purchases_create_request", args);
    expect(second).toMatchObject({ duplicate: false });
    expect(second.requestId).not.toBe(first.requestId);
    // An approved one still counts.
    await decideRequest(env, human, second.requestId, "approve");
    expect(await run("purchases_create_request", args)).toMatchObject({ duplicate: true, requestId: second.requestId });
    // So does one partly denied: part of it is still on its way.
    await env.DB.prepare("DELETE FROM purchase_items WHERE request_id = ?1").bind(second.requestId).run();
    const two = { reason: "x", items: [...args.items, { storeName: "Home Depot", name: "Tape", unitPriceCents: 500, qty: 1 }] };
    const third = await run("purchases_create_request", two);
    await env.DB.prepare("UPDATE purchase_items SET status = 'denied' WHERE request_id = ?1 AND name = 'Tape'").bind(third.requestId).run();
    expect(await run("purchases_create_request", two)).toMatchObject({ duplicate: true, requestId: third.requestId });
    // Cancelled items too: a request whose every item was cancelled no longer blocks.
    await env.DB.prepare("UPDATE purchase_items SET status = 'cancelled' WHERE request_id = ?1").bind(third.requestId).run();
    expect((await run("purchases_create_request", two)).duplicate).toBe(false);
  });

  it("record_order takes a financial account from Settings, or none; never an unknown one", async () => {
    const order = { ...confirmation, sourceRef: undefined };
    await expect(run("purchases_record_order", { ...order, vendorOrderNo: "A-1", account: "Bake sale" })).rejects.toThrow(/isn't one of the accounts/);
    const none = await run("purchases_record_order", { ...order, vendorOrderNo: "A-2" });
    expect(none.order.account).toBeNull();
    const first = await run("purchases_record_order", { ...order, vendorOrderNo: "A-3", account: "first" });
    expect(first.order.account).toBe("FIRST");
    const s = await run("purchases_spending", {});
    expect(s.byAccount.find((a: any) => a.label === "FIRST").spentCents).toBe(first.order.totalCents);
    expect(s.byAccount.at(-1)).toMatchObject({ label: "No account", spentCents: none.order.totalCents });
  });

  it("read tools: vendors, requests, spending", async () => {
    const v = await run("purchases_list_vendors", {});
    expect(v.vendors.map((x: any) => x.key)).toContain("wcp");
    await createRequest(env, cfg, human, { reason: "vac", items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 4998, qty: 1 }] }, { verifyPrices: false });
    const reqs = await run("purchases_list_requests", {});
    expect(reqs.requests).toHaveLength(1);
    expect(reqs.requests[0].items[0]).toMatchObject({ name: "Shop vac", status: "pending" });
    expect((await run("purchases_list_requests", { from: "2999-01-01" })).requests).toHaveLength(0);
    expect(v.accounts).toEqual(["ADI", "WHS", "4H", "FIRST", "Personal/Donation"]);
    const s = await run("purchases_spending", {});
    expect(s.budgetCents).toBe(500_000);
    expect(s.byAccount.map((a: any) => a.label)).toEqual(v.accounts);
    expect(s).not.toHaveProperty("lines");
  });

  it("attach_invoice uploads to the order's Drive folder and lists it", async () => {
    cfg = cfgOf(YAML("root-folder"));
    ctx = { ...ctx, cfg };
    const id = (await run("purchases_record_order", confirmation)).orderId;
    const uploads: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init?: RequestInit) => {
        const url = String(u);
        if (url.includes("upload/drive")) {
          uploads.push(url);
          return json({ id: "drive-file-1" });
        }
        if (url.includes("googleapis.com/drive") && (!init?.method || init.method === "GET")) return json({ files: [{ id: "folder-1" }] });
        return json({}, 404);
      }),
    );
    const pdf = btoa("%PDF-1.4 test");
    const o = await run("purchases_attach_invoice", { orderId: id, fileName: "invoice.pdf", mimeType: "application/pdf", base64: pdf });
    expect(uploads).toHaveLength(1);
    expect(o.files).toEqual(["2026-11-10 WCP #WCP-1001.pdf"]);
    await expect(run("purchases_attach_invoice", { orderId: id, fileName: "x.pdf", mimeType: "application/pdf", base64: "not base64!" })).rejects.toThrow(/base64/);
  });

  // -------------------------------------------------------------------------
  // Dashboard: Needs review
  // -------------------------------------------------------------------------

  it("POST /orders/:id/review clears needs_review for admins only", async () => {
    const app = new Hono();
    app.route("/api/purchases", purchasesApp.api as any);
    const session = async (subject: string) => {
      const sid = `google-${subject}`;
      await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'x', ?3, ?4)").bind(sid, subject, Date.now(), Date.now() + 86_400_000).run();
      return `att_dash=${sid}`;
    };
    const post = (path: string, cookie: string) => app.request(`/api/purchases${path}`, { method: "POST", headers: { cookie } }, env);
    const id = (await run("purchases_record_order", confirmation)).orderId;

    const list = await app.request("/api/purchases/orders?view=review", { headers: { cookie: await session(VIEWER) } }, env);
    expect(((await list.json()) as any[]).map((o) => o.id)).toEqual([id]);

    expect((await post(`/orders/${id}/review`, await session(VIEWER))).status).toBe(403);
    expect((await env.DB.prepare("SELECT needs_review FROM purchase_orders WHERE id = ?1").bind(id).first()).needs_review).toBe(1);

    const res = await post(`/orders/${id}/review`, await session(ADMIN));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).needsReview).toBe(false);
    expect((await env.DB.prepare("SELECT needs_review FROM purchase_orders WHERE id = ?1").bind(id).first()).needs_review).toBe(0);
    const log = await env.DB.prepare("SELECT action FROM purchase_log WHERE entity_id = ?1 AND action = 'reviewed'").bind(id).all();
    expect(log.results).toHaveLength(1);
    const audit = await env.DB.prepare("SELECT action FROM audit_log WHERE action = 'purchases.order.reviewed'").all();
    expect(audit.results).toHaveLength(1);
  });

  it("a cart placed through Claude shows under Needs review until an admin marks it Looks right", async () => {
    const app = new Hono();
    app.route("/api/purchases", purchasesApp.api as any);
    const sid = "google-admin-review";
    await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'x', ?3, ?4)").bind(sid, ADMIN, Date.now(), Date.now() + 86_400_000).run();
    const cookie = `att_dash=${sid}`;
    const reqId = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "Home Depot", source: "manual", name: "Shop vac", unitPriceCents: 4998, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, reqId, "approve");
    const cartId = (await run("purchases_open_carts", {})).carts[0].id;
    await run("purchases_place_cart_order", { orderId: cartId, vendorOrderNo: "HD-30", orderedOn: "2026-11-12" });

    const list = await app.request("/api/purchases/orders?view=review", { headers: { cookie } }, env);
    expect(((await list.json()) as any[]).map((o) => o.id)).toEqual([cartId]);

    const res = await app.request(`/api/purchases/orders/${cartId}/review`, { method: "POST", headers: { cookie } }, env);
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).needsReview).toBe(false);
    expect((await env.DB.prepare("SELECT needs_review, status FROM purchase_orders WHERE id = ?1").bind(cartId).first())).toMatchObject({ needs_review: 0, status: "ordered" });
    const again = await app.request("/api/purchases/orders?view=review", { headers: { cookie } }, env);
    expect(await again.json()).toEqual([]);
  });
});
