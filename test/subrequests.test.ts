/**
 * Subrequest budget (#36): the free plan allows 50 subrequests per invocation and one D1 batch
 * counts as one. Approve all, a tracking refresh and saving a job's new parts must make the same
 * number of D1 round trips for 2 rows as for 10.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { countCalls } from "./helpers/count";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam } from "./helpers/cam";
import { parseConfigYaml } from "../src/config/schema";
import { Hono } from "hono";
import { createRequest, decideRequest, RECHECK_NOW_MAX } from "../src/apps/purchases/ops";
import { purchasesApp } from "../src/apps/purchases/index";
import { purchasesJobs, recheckCarts, RECHECK_PER_TICK } from "../src/apps/purchases/jobs";
import { GUARD_KEEP_MS, purgeFetchGuard, vendorFetch } from "../src/apps/purchases/vendors/fetcher";
import { refreshShipments } from "../src/apps/purchases/tracking";
import { runJob } from "../src/apps/cam/ops";

const ADMIN = testConfig().access.admins[0];
const human = { kind: "google" as const, id: ADMIN, name: "Ada Admin", role: "admin" as const };

function cfgOf(yaml: string) {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const PURCHASES_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
`;

afterEach(() => vi.unstubAllGlobals());

describe("Approve all (decideRequest)", () => {
  /** A request with `n` items spread over three stores, one of which already has an open cart. */
  async function setup(n: number) {
    const env = makeEnv();
    await seedConfig(env, PURCHASES_YAML);
    const cfg = cfgOf(PURCHASES_YAML);
    await env.DB.prepare("INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, origin, created_at, updated_at) VALUES ('po_old', 'store:lowes', 'Lowes', 'cart', 'cart', 1, 1)").run();
    const stores = ["Lowes", "Home Depot", "Amazon"];
    const items = Array.from({ length: n }, (_, k) => ({ vendorKey: "other", storeName: stores[k % 3], source: "manual" as const, name: `Part ${k}`, unitPriceCents: 100 + k, qty: k + 1 }));
    const id = await createRequest(env, cfg, human, { items }, { verifyPrices: false });
    return { env, id };
  }

  async function roundTrips(n: number, decision: "approve" | "deny") {
    const { env, id } = await setup(n);
    const c = countCalls(env);
    const ids = await decideRequest(env, human, id, decision, "ok");
    c.restore();
    expect(ids).toHaveLength(n);
    return c.d1;
  }

  it("makes the same number of D1 round trips for 2 items as for 10", async () => {
    const counts: Record<string, [number, number]> = {};
    for (const d of ["approve", "deny"] as const) counts[d] = [await roundTrips(2, d), await roundTrips(10, d)];
    console.log(`decideRequest D1 round trips for 2 and 10 items: ${JSON.stringify(counts)}`);
    for (const [two, ten] of Object.values(counts)) expect(ten).toBe(two);
  });

  it("puts every item in its store's one open cart and logs each one", async () => {
    const { env, id } = await setup(5);
    const before = Date.now();
    const ids = await decideRequest(env, human, id, "approve", "  looks good  ");
    const items = (await env.DB.prepare("SELECT * FROM purchase_items WHERE request_id = ?1 ORDER BY rowid").bind(id).all()).results as any[];
    expect(items.map((i) => i.id)).toEqual(ids);
    const carts = (await env.DB.prepare("SELECT id, vendor_key, status, updated_at FROM purchase_orders ORDER BY vendor_key").all()).results as any[];
    expect(carts.map((c) => [c.vendor_key, c.status])).toEqual([
      ["store:amazon", "cart"],
      ["store:home-depot", "cart"],
      ["store:lowes", "cart"],
    ]);
    expect(carts.find((c) => c.vendor_key === "store:lowes").id).toBe("po_old");
    for (const c of carts) expect(c.updated_at).toBeGreaterThanOrEqual(before);
    const cartOf = Object.fromEntries(carts.map((c) => [c.vendor_key, c.id]));
    for (const i of items) {
      expect(i).toMatchObject({ status: "in_cart", order_id: cartOf[i.vendor_key], decided_by: "Ada Admin", decision_note: "looks good", requested_qty: null });
      expect(i.decided_at).toBeGreaterThanOrEqual(before);
    }
    expect(((await env.DB.prepare("SELECT updated_at FROM purchase_requests WHERE id = ?1").bind(id).first()) as any).updated_at).toBeGreaterThanOrEqual(before);
    const log = (await env.DB.prepare("SELECT actor, entity, entity_id, action, detail FROM purchase_log WHERE entity = 'item' ORDER BY id").all()).results;
    expect(log).toEqual(ids.map((x) => ({ actor: "Ada Admin", entity: "item", entity_id: x, action: "approved", detail: JSON.stringify({ request: id, note: "looks good" }) })));
    // Nothing left to decide.
    await expect(decideRequest(env, human, id, "approve")).rejects.toMatchObject({ status: 409 });
  });

  it("denies every pending item and leaves decided ones alone", async () => {
    const { env, id } = await setup(4);
    const first = ((await env.DB.prepare("SELECT id FROM purchase_items WHERE request_id = ?1 ORDER BY rowid").bind(id).first()) as any).id;
    await env.DB.prepare("UPDATE purchase_items SET status = 'withdrawn' WHERE id = ?1").bind(first).run();
    const ids = await decideRequest(env, human, id, "deny", null);
    expect(ids).toHaveLength(3);
    expect(ids).not.toContain(first);
    const rows = (await env.DB.prepare("SELECT id, status, order_id, decided_by, decision_note FROM purchase_items WHERE request_id = ?1 ORDER BY rowid").bind(id).all()).results as any[];
    expect(rows[0]).toMatchObject({ status: "withdrawn", decided_by: null });
    for (const r of rows.slice(1)) expect(r).toMatchObject({ status: "denied", order_id: null, decided_by: "Ada Admin", decision_note: null });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_orders WHERE id != 'po_old'").first()).n).toBe(0);
    const log = (await env.DB.prepare("SELECT entity_id, action, detail FROM purchase_log WHERE entity = 'item' ORDER BY id").all()).results;
    expect(log).toEqual(ids.map((x) => ({ entity_id: x, action: "denied", detail: JSON.stringify({ request: id, note: null }) })));
  });
});

describe("tracking refresh (refreshShipments)", () => {
  const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });

  /** `n` new shipments: register turns down the first, gettrackinfo turns down the second and skips the third. */
  async function roundTrips(n: number) {
    const env = makeEnv({ SEVENTEENTRACK_API_KEY: "test-17track-key" });
    const t0 = Date.now();
    await env.DB.prepare("INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, placed_at, created_at, updated_at) VALUES ('o1', 'wcp', 'WCP', 'ordered', ?1, ?1, ?1)").bind(t0).run();
    for (let k = 0; k < n; k++) {
      await env.DB.prepare("INSERT INTO purchase_shipments (id, order_id, carrier, tracking_no, registered, created_at) VALUES (?1, 'o1', 'ups', ?2, 0, ?3)").bind(`ps${k}`, `N${k}`, t0).run();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { number: string }[];
        if (String(u).endsWith("/register")) {
          return json({ code: 0, data: { accepted: body.filter((b) => b.number !== "N0").map((b) => ({ number: b.number })), rejected: [{ number: "N0", error: { code: -18019903, message: "nope" } }] } });
        }
        const accepted = body.filter((b) => !["N1", "N2"].includes(b.number)).map((b) => ({ number: b.number, carrier: 100002, track_info: { latest_status: { status: "InTransit" } } }));
        return json({ code: 0, data: { accepted, rejected: [{ number: "N1", error: { code: -18019909, message: "no info" } }] } });
      }),
    );
    const rows = (await env.DB.prepare("SELECT * FROM purchase_shipments ORDER BY id").all()).results;
    const c = countCalls(env, { globalFetch: true });
    const updated = await refreshShipments(env, rows as any, t0);
    c.restore();
    expect(updated).toBe(n - 3);
    const after = (await env.DB.prepare("SELECT id, registered, status, track_failures, track_error_kind FROM purchase_shipments").all()).results as any[];
    const by = Object.fromEntries(after.map((r) => [r.id, r]));
    expect(by.ps0).toMatchObject({ registered: 0, track_failures: 1, track_error_kind: "rejected" });
    expect(by.ps1).toMatchObject({ registered: 1, track_failures: 1, track_error_kind: "rejected" });
    expect(by.ps2).toMatchObject({ registered: 1, track_failures: 1, track_error_kind: "error" });
    for (const r of after.filter((r) => !["ps0", "ps1", "ps2"].includes(r.id))) expect(r).toMatchObject({ registered: 1, status: "in_transit", track_failures: 0 });
    return c;
  }

  it("makes the same number of D1 round trips for 4 shipments as for 10 (and as for 40)", async () => {
    const four = await roundTrips(4);
    const ten = await roundTrips(10);
    const forty = await roundTrips(40);
    console.log(`refreshShipments: ${four.d1} D1 round trips for 4 shipments, ${ten.d1} for 10, ${forty.d1} for 40; fetches ${four.fetch}/${ten.fetch}/${forty.fetch}`);
    expect(ten.d1).toBe(four.d1);
    expect(forty.d1).toBe(four.d1);
    expect(ten.fetch).toBe(four.fetch);
  });
});

describe("CAM job with new parts (runJob → savePart)", () => {
  const CAM_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    cam: { enabled: true }
`;
  const who = { email: ADMIN, name: "Ada Admin", role: "admin" as const };

  async function run(n: number, setup?: (env: any) => Promise<void>) {
    const env = makeEnv({ CAM: fakeCam(), CAM_FILES: new TestKV() });
    await seedConfig(env, CAM_YAML);
    const cfg = cfgOf(CAM_YAML);
    await setup?.(env);
    const parts = Array.from({ length: n }, (_, k) => ({ name: `plate ${k}`, dxf: `${DXF}999\n${k}\n` }));
    const c = countCalls(env, { kv: ["CAM_FILES"], fetchers: ["CAM"] });
    const res = await runJob(env, cfg, who, { name: "plates", material: "aluminum", thickness: "6.35mm", parts } as any, "web");
    c.restore();
    return { env, res, c };
  }

  it("makes the same number of D1 round trips for 2 new parts as for 10", async () => {
    const two = (await run(2)).c;
    const ten = (await run(10)).c;
    console.log(`runJob: D1 ${two.d1} for 2 new parts, ${ten.d1} for 10; KV ${two.kv}/${ten.kv}; CAM fetch ${two.fetch}/${ten.fetch}`);
    expect(ten.d1).toBe(two.d1);
    // KV is one put per new part (each DXF is its own key) plus one per program.
    expect(ten.kv - two.kv).toBe(8);
  });

  it("stores each drawing once: a repeat in the job and one already stored reuse the part", async () => {
    const { env, res } = await run(3, async (env) => {
      // plate 1's drawing is already stored, with its body removed by cleanup.
      await env.DB.prepare(
        "INSERT INTO cam_parts (id, name, source, sha256, bytes, created_by, created_at, body_removed_at) VALUES ('cp_old', 'older', 'upload', ?1, 1, 'x@y', 1, 5)",
      )
        .bind(await sha(`${DXF}999\n1\n`))
        .run();
    });
    const ids = res.job.parts.map((p: any) => p.partId);
    expect(ids[1]).toBe("cp_old");
    expect(new Set(ids).size).toBe(3);
    const old = await env.DB.prepare("SELECT * FROM cam_parts WHERE id = 'cp_old'").first();
    expect(old).toMatchObject({ name: "older", body_removed_at: null });
    expect(await env.CAM_FILES.get("part/cp_old")).toBe(`${DXF}999\n1\n`);
    const fresh = (await env.DB.prepare("SELECT * FROM cam_parts WHERE id != 'cp_old' ORDER BY name").all()).results as any[];
    expect(fresh.map((p) => [p.name, p.width, p.height, p.num_holes, p.num_pockets, p.source, p.created_by])).toEqual([
      ["plate 0", 10, 6, 5, 1, "upload", ADMIN],
      ["plate 2", 10, 6, 5, 1, "upload", ADMIN],
    ]);
    for (const p of fresh) expect(await env.CAM_FILES.get(`part/${p.id}`)).not.toBeNull();
  });

  it("the same drawing twice in one job is one part", async () => {
    const env = makeEnv({ CAM: fakeCam(), CAM_FILES: new TestKV() });
    await seedConfig(env, CAM_YAML);
    const res = await runJob(env, cfgOf(CAM_YAML), who, { name: "two", material: "aluminum", thickness: "6.35mm", parts: [{ name: "a", dxf: DXF }, { name: "b", dxf: DXF }] } as any, "web");
    const ids = res.job.parts.map((p: any) => p.partId);
    expect(ids[0]).toBe(ids[1]);
    expect(await env.DB.prepare("SELECT name FROM cam_parts").all()).toMatchObject({ results: [{ name: "a" }] });
  });
});

// ---------------------------------------------------------------------------
// Approve all with the price re-check, the Purchases cron jobs, fetch guard cleanup
// ---------------------------------------------------------------------------

const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });
/** Every subrequest of one route call or cron run. */
const total = (c: { d1: number; kv: number; fetch: number }) => c.d1 + c.kv + c.fetch;

describe("Approve all route with the price re-check", () => {
  /** The whole route, re-check included, stays under this (of the free plan's 50). */
  const BOUND = 35;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  /** WCP answers every product with the handle's name at $2.00, in stock. */
  function stubWcp(seen: string[] = []) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init?: RequestInit) => {
        seen.push(String(u));
        if (!String(u).includes("graphql.json")) return json({ resources: { results: { products: [] } } });
        const h = JSON.parse(String(init?.body)).variables.handle;
        return json({ data: { product: { id: "gid://shopify/Product/1", title: h, handle: h, featuredImage: null, variants: { nodes: [{ id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: h.toUpperCase(), price: { amount: "2.00" }, availableForSale: true }] } } } });
      }),
    );
    return seen;
  }

  /** A request of `n` different WCP parts plus one Home Depot line, and an admin session. */
  async function setup(n: number, yaml = PURCHASES_YAML) {
    const env = makeEnv();
    await seedConfig(env, yaml);
    await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES ('adm', 'google', ?1, 'Ada Admin', ?2, ?3)").bind(ADMIN, Date.now(), Date.now() + 86_400_000).run();
    const items = [
      ...Array.from({ length: n }, (_, k) => ({ vendorKey: "wcp", source: "vendor" as const, handle: `wcp-${1000 + k}`, name: `Part ${k}`, unitPriceCents: 100, qty: 1 })),
      { vendorKey: "other", storeName: "Home Depot", source: "manual" as const, name: "Shop vac", unitPriceCents: 4998, qty: 1 },
    ];
    const id = await createRequest(env, cfgOf(yaml), human, { items }, { verifyPrices: false });
    return { env, id };
  }

  async function approveAll(env: any, id: string) {
    const c = countCalls(env, { globalFetch: true });
    // No execution context in tests: later() awaits the re-check, so it is counted here too.
    const res = await app.request(`/api/purchases/requests/${id}/decide`, { method: "POST", headers: { "content-type": "application/json", cookie: "att_dash=adm" }, body: JSON.stringify({ decision: "approve" }) }, env);
    c.restore();
    expect(res.status).toBe(200);
    return c;
  }

  const rows = async (env: any) => (await env.DB.prepare("SELECT id, vendor_key, status, checked_at, price_now_cents, in_stock_now, decided_at FROM purchase_items ORDER BY rowid").all()).results as any[];

  it("stays under the bound for 2 items and for 25; the vendor is asked at most RECHECK_NOW_MAX times", async () => {
    stubWcp();
    const counts: Record<number, any> = {};
    for (const n of [2, 10, 25]) {
      const { env, id } = await setup(n);
      const c = await approveAll(env, id);
      counts[n] = { d1: c.d1, kv: c.kv, fetch: c.fetch, total: total(c) };
      expect(total(c)).toBeLessThanOrEqual(BOUND);
      expect(c.fetch).toBe(Math.min(n, RECHECK_NOW_MAX));
    }
    console.log(`Approve all route (with re-check) for 2/10/25 items: ${JSON.stringify(counts)}`);
    expect(counts[25].total).toBe(counts[10].total);
  });

  it("re-checks the first items now and marks the rest due; the cron re-check takes them next", async () => {
    const seen = stubWcp();
    const { env, id } = await setup(7);
    await approveAll(env, id);
    let items = await rows(env);
    expect(items.every((i) => i.status === "in_cart")).toBe(true);
    const wcp = items.filter((i) => i.vendor_key === "wcp");
    // The first three WCP parts were read; the Home Depot line is stamped (nothing to read).
    for (const i of wcp.slice(0, RECHECK_NOW_MAX)) {
      expect(i).toMatchObject({ price_now_cents: 200, in_stock_now: 1 });
      expect(i.checked_at).toBeGreaterThanOrEqual(i.decided_at);
    }
    for (const i of wcp.slice(RECHECK_NOW_MAX)) expect(i).toMatchObject({ checked_at: null, price_now_cents: null });
    expect(items.find((i) => i.vendor_key !== "wcp").checked_at).not.toBeNull();

    const cfg = cfgOf(PURCHASES_YAML);
    seen.length = 0;
    const c = countCalls(env, { globalFetch: true });
    expect((await recheckCarts(env, cfg)).lookups).toBe(RECHECK_PER_TICK);
    c.restore();
    expect(total(c)).toBeLessThanOrEqual(2 + 5 * RECHECK_PER_TICK);
    expect(seen.filter((u) => u.includes("graphql.json"))).toHaveLength(RECHECK_PER_TICK);
    await recheckCarts(env, cfg);
    items = await rows(env);
    for (const i of items.filter((i) => i.vendor_key === "wcp")) expect(i).toMatchObject({ price_now_cents: 200, in_stock_now: 1 });
    // Nothing due now: the next tick asks no vendor.
    seen.length = 0;
    expect(await recheckCarts(env, cfg)).toEqual({ checked: 0, lookups: 0 });
    expect(seen).toEqual([]);
  });

  it("deferred approval re-checks still happen when the daily re-check is off", async () => {
    stubWcp();
    const yaml = PURCHASES_YAML.replace("purchases: { enabled: true }", "purchases: { enabled: true }\npurchases:\n  stock_recheck: false");
    const cfg = cfgOf(yaml);
    expect(cfg.purchases.stock_recheck).toBe(false);
    const { env, id } = await setup(5, yaml);
    await approveAll(env, id);
    expect((await rows(env)).filter((i) => i.checked_at === null)).toHaveLength(5 - RECHECK_NOW_MAX);
    await recheckCarts(env, cfg);
    expect((await rows(env)).filter((i) => i.checked_at === null)).toEqual([]);
    // Items last read long ago but after their approval are left alone while it is off.
    await env.DB.prepare("UPDATE purchase_items SET checked_at = 5, decided_at = 1").run();
    expect(await recheckCarts(env, cfg)).toEqual({ checked: 0, lookups: 0 });
  });

  it("a cart's Re-check stock reads the least recently checked first, at most RECHECK_NOW_MAX", async () => {
    const seen = stubWcp();
    const { env, id } = await setup(6);
    await approveAll(env, id);
    const cart = ((await env.DB.prepare("SELECT order_id FROM purchase_items WHERE vendor_key = 'wcp' LIMIT 1").first()) as any).order_id;
    seen.length = 0;
    const c = countCalls(env, { globalFetch: true });
    const res = await app.request(`/api/purchases/orders/${cart}/recheck`, { method: "POST", headers: { "content-type": "application/json", cookie: "att_dash=adm" }, body: "{}" }, env);
    c.restore();
    expect(res.status).toBe(200);
    expect(total(c)).toBeLessThanOrEqual(BOUND);
    expect(seen).toHaveLength(RECHECK_NOW_MAX);
    // The three Approve all left were read now; the three it read are now due for the cron.
    const wcp = (await rows(env)).filter((i) => i.vendor_key === "wcp");
    expect(wcp.slice(RECHECK_NOW_MAX).every((i) => i.checked_at !== null && i.price_now_cents === 200)).toBe(true);
    expect(wcp.slice(0, RECHECK_NOW_MAX).every((i) => i.checked_at === null && i.price_now_cents === 200)).toBe(true);
  });
});

describe("Purchases cron jobs", () => {
  async function seeded(n: number) {
    const env = makeEnv({ SEVENTEENTRACK_API_KEY: "test-17track-key" });
    await seedConfig(env, PURCHASES_YAML);
    const t = Date.now();
    await env.DB.prepare("INSERT INTO purchase_requests (id, requester_kind, requester_id, created_at, updated_at) VALUES ('r1', 'google', 'x', 1, 1)").run();
    for (let k = 0; k < n; k++) {
      // Cart lines never checked, and recorded-order lines with no photo whose link, SKU and name all miss.
      await env.DB.prepare(
        "INSERT INTO purchase_items (id, request_id, vendor_key, vendor_name, source, handle, name, unit_price_cents, qty, status, decided_at, image_url, created_at, updated_at) VALUES (?1, 'r1', 'wcp', 'WCP', 'vendor', ?2, ?3, 100, 1, 'in_cart', ?4, 'https://x.test/p.png', ?4, ?4)",
      )
        .bind(`pc${k}`, `wcp-${2000 + k}`, `Cart part ${k}`, t)
        .run();
      await env.DB.prepare("INSERT INTO purchase_items (id, request_id, vendor_key, vendor_name, source, handle, sku, name, unit_price_cents, qty, status, created_at, updated_at) VALUES (?1, 'r1', 'wcp', 'WCP', 'vendor', ?2, ?3, ?4, 100, 1, 'ordered', ?5, ?5)")
        .bind(`po${k}`, `gone-${k}`, `wcp-${5000 + k}`, `Recorded thing ${k}`, t - 1000)
        .run();
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => (String(u).includes("graphql.json") ? json({ data: { product: null } }) : json({ resources: { results: { products: [] } } }))),
    );
    return env;
  }

  async function runJobs(env: any, names: string[]) {
    const cfg = cfgOf(PURCHASES_YAML);
    const summary = { errors: [] } as any; // one cron run
    const out: Record<string, { d1: number; kv: number; fetch: number }> = {};
    for (const j of purchasesJobs.filter((j) => names.includes(j.name))) {
      const c = countCalls(env, { globalFetch: true });
      await j.run({ env, cfg, now: new Date(), summary });
      c.restore();
      out[j.name] = { d1: c.d1, kv: c.kv, fetch: c.fetch };
    }
    return out;
  }

  it("each job's subrequests per run are the same for 3 rows as for 30", async () => {
    const names = purchasesJobs.map((j) => j.name);
    const few = await runJobs(await seeded(3), names);
    const many = await runJobs(await seeded(30), names);
    console.log(`Purchases cron per run, 3 rows: ${JSON.stringify(few)}; 30 rows: ${JSON.stringify(many)}`);
    expect(many).toEqual(few);
    expect(Object.values(many).reduce((a, c) => a + total(c), 0)).toBeLessThanOrEqual(25);
  });

  it("the photo search waits for a tick where the re-check asked no vendor, then asks for one item", async () => {
    const env = await seeded(4);
    let runs = await runJobs(env, ["purchases-recheck", "purchases-photos"]);
    expect(runs["purchases-recheck"].fetch).toBe(RECHECK_PER_TICK);
    expect(runs["purchases-photos"]).toEqual({ d1: 0, kv: 0, fetch: 0 });
    await runJobs(env, ["purchases-recheck"]);
    runs = await runJobs(env, ["purchases-recheck", "purchases-photos"]);
    expect(runs["purchases-recheck"].fetch).toBe(0);
    const photos = runs["purchases-photos"];
    console.log(`photo search, worst case for one item: ${JSON.stringify(photos)}`);
    expect(photos.fetch).toBeGreaterThan(0);
    expect(total(photos)).toBeLessThanOrEqual(30);
    // One item was asked about and marked tried; the rest wait for later ticks.
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_items WHERE photo_checked_at IS NOT NULL").first()) as any).n).toBe(1);
  });

  it("guard cleanup removes only rows of hosts idle for 30 days and not backing off", async () => {
    const env = makeEnv();
    const now = Date.now();
    const old = now - GUARD_KEEP_MS - 60_000;
    const add = (host: string, refilled: number, until: number, level = 0) =>
      env.DB.prepare("INSERT INTO purchase_fetch_guard (host, tokens, refilled_at, day, day_count, breaker_until, breaker_level) VALUES (?1, 1, ?2, '2026-01-01', 3, ?3, ?4)").bind(host, refilled, until, level).run();
    await add("idle.test", old, 0);
    await add("idle-tripped-long-ago.test", old, old + 3_600_000, 2);
    await add("used-today.test", now - 60_000, 0);
    await add("used-recently.test", now - GUARD_KEEP_MS + 86_400_000, 0, 1);
    await add("backing-off.test", old, now + 3_600_000, 3);
    const c = countCalls(env);
    await purgeFetchGuard(env, now);
    c.restore();
    expect(c.d1).toBe(1);
    const left = (await env.DB.prepare("SELECT host FROM purchase_fetch_guard ORDER BY host").all()).results.map((r: any) => r.host);
    expect(left).toEqual(["backing-off.test", "used-recently.test", "used-today.test"]);
  });

  it("a short wait that times out does not lock the vendor; a patient one does", async () => {
    const env = makeEnv();
    const cfg = testConfig();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      }),
    );
    const until = async () => ((await env.DB.prepare("SELECT breaker_until FROM purchase_fetch_guard WHERE host = 'wcproducts.com'").first()) as any)?.breaker_until ?? 0;
    await expect(vendorFetch(env, cfg, "https://wcproducts.com/a", { expect: "json", timeoutMs: 2500 })).rejects.toThrow(/timeout/);
    expect(await until()).toBe(0);
    await expect(vendorFetch(env, cfg, "https://wcproducts.com/b", { expect: "json" })).rejects.toThrow(/timeout/);
    expect(await until()).toBeGreaterThan(Date.now());
  });

  it("a fetch resets the breaker level only when there is one to reset", async () => {
    const env = makeEnv();
    vi.stubGlobal("fetch", vi.fn(async () => json({ ok: true })));
    const cfg = testConfig();
    await vendorFetch(env, cfg, "https://wcproducts.com/a", { expect: "json" });
    const c = countCalls(env);
    await vendorFetch(env, cfg, "https://wcproducts.com/b", { expect: "json" });
    expect(c.d1).toBe(2); // guard read + token update; no breaker write
    await env.DB.prepare("UPDATE purchase_fetch_guard SET breaker_level = 2").run();
    await vendorFetch(env, cfg, "https://wcproducts.com/c", { expect: "json" });
    c.restore();
    expect(((await env.DB.prepare("SELECT breaker_level FROM purchase_fetch_guard").first()) as any).breaker_level).toBe(0);
  });
});

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
