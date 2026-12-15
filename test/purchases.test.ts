/** Windup Purchases (docs/PURCHASES_PLAN.md): vendor parsing, polite fetcher, request → cart → order → received, spending, past orders, permissions. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "x", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import { purchasesApp } from "../src/apps/purchases/index";
import { parseProduct, parseSuggest, variantInStock } from "../src/apps/purchases/vendors/shopify";
import { parseRevFeed, revProducts, searchRevProducts, splitRevName } from "../src/apps/purchases/vendors/rev";
import { parseProductPage, isPublicUrl, storeNameForHost } from "../src/apps/purchases/vendors/generic";
import { cartPermalink, vendorByKey, vendorOfUrl, storeKey, historyUrl, VENDORS, vendorInfo, canonicalVendorKey, resolveVendor } from "../src/apps/purchases/vendors/sites";
import { createRequest, decideRequest } from "../src/apps/purchases/ops";
import { findDuplicateOrder, findOrders, listOrders } from "../src/apps/purchases/db";
import { qtyChanges, vendorForSku } from "../dashboard/src/apps/purchases/logic";
import { takeToken, vendorFetch, VendorBusy, VendorError, cached, looksLikeChallenge } from "../src/apps/purchases/vendors/fetcher";
import { productFor, searchVendor } from "../src/apps/purchases/vendors/index";
import { allocate } from "../src/apps/purchases/spending";
import { requestStatus, seasonFor, guessCarrier, type Actor } from "../src/apps/purchases/db";
import { parseTrackInfo, refreshShipments } from "../src/apps/purchases/tracking";
import { decideItem } from "../src/apps/purchases/ops";
import { runScheduledJobs } from "../src/jobs/index";
import { fillMissingPhotos } from "../src/apps/purchases/jobs";
import { sameProduct } from "../src/apps/purchases/vendors/index";
import { appEnabled, parseConfigYaml } from "../src/config/schema";

const fixture = (f: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", "purchases", f), "utf8"));
const WCP = vendorByKey("wcp")!;
const AM = vendorByKey("andymark")!;
// The test config's mentor accounts.
const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const PURCHASES_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  budget: { season_total: 5000, season_start: "06-01" }
  tags: [Drivetrain, Electrical]
`;

function cfgOf(yaml: string) {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });

describe("vendor parsing", () => {
  it("parses Shopify search suggestions", () => {
    const hits = parseSuggest(WCP, fixture("wcp-suggest.json"));
    expect(hits.length).toBeGreaterThan(0);
    const k = hits.find((h) => h.handle === "wcp-0940")!;
    expect(k.name).toMatch(/Kraken X60/);
    expect(k.priceCents).toBe(21799);
    expect(k.inStock).toBe(true);
    expect(k.url).toBe("https://wcproducts.com/products/wcp-0940");
  });

  it("parses a Storefront API product with variants", () => {
    const p = parseProduct(AM, fixture("am-product.json"), 1000)!;
    expect(p.name).toBe("Compliant Wheels");
    expect(p.variants.length).toBeGreaterThan(1);
    const v = p.variants[0];
    expect(v.variantId).toMatch(/^\d+$/);
    expect(v.sku).toMatch(/^am-/);
    expect(typeof v.priceCents).toBe("number");
    expect(v.label).not.toBe("Default Title");
    expect(p.historyUrl).toContain("vendor=andymark");
    expect(parseProduct(AM, { data: { product: null } }, 1)).toBeNull();
  });

  it("groups and searches REV's feed", () => {
    const rows = parseRevFeed(fixture("rev-feed.json"));
    const products = revProducts(rows, 1);
    const multi = products.find((p) => p.name === "JST PH 4-pin Sensor Cables")!;
    expect(multi.variants.length).toBe(3);
    expect(multi.variants[0].label).toMatch(/30cm/);
    expect(splitRevName("Plain name")).toEqual({ base: "Plain name", label: null });
    expect(splitRevName("NEO Pinions (20DP NEO Pinion Gear - 8mm Keyed - 10T (REV-21-1998))")).toEqual({ base: "NEO Pinions", label: "20DP NEO Pinion Gear - 8mm Keyed - 10T" });
    expect(searchRevProducts(products, "sensor cable 4-pin")[0].name).toBe("JST PH 4-pin Sensor Cables");
    expect(searchRevProducts(products, "REV-31-1408-PK4")[0]).toBe(multi);
  });

  it("reads other stores' product tags and refuses private hosts", () => {
    const html = `<html><head><meta property="og:title" content="Shop Vac &amp; Filter"><meta property="og:image" content="https://img/x.jpg">
      <script type="application/ld+json">{"@type":"Product","name":"Shop Vac 5 gal","offers":{"price":"49.98"}}</script></head></html>`;
    expect(parseProductPage(html)).toEqual({ name: "Shop Vac 5 gal", priceCents: 4998, imageUrl: "https://img/x.jpg" });
    expect(isPublicUrl(new URL("http://127.0.0.1/x"))).toBe(false);
    expect(isPublicUrl(new URL("http://localhost:8787/"))).toBe(false);
    expect(isPublicUrl(new URL("https://www.homedepot.com/p/1"))).toBe(true);
    expect(storeNameForHost("www.homedepot.com")).toBe("Home Depot");
    expect(storeKey("Lowe's")).toBe("store:lowes");
  });

  it("decodes a product page's entities once, never twice", () => {
    const html = `<meta property="og:title" content="Bolt &amp;lt;b&amp;gt; &amp;amp; Nut &#39;10-pack&#39; &quot;M5&quot;">`;
    expect(parseProductPage(html).name).toBe(`Bolt &lt;b&gt; &amp; Nut '10-pack' "M5"`);
  });

  it("gives a store one key however its name is spelled (#40)", () => {
    for (const n of ["Amazon", "amazon", "Amazon.com", "amazon.com", "www.amazon.com", " AMAZON.COM "]) expect(storeKey(n)).toBe("store:amazon");
    expect(storeKey("Home Depot")).toBe("store:home-depot");
    expect(storeKey("homedepot.com")).toBe("store:homedepot");
    expect(storeKey("McMaster-Carr")).toBe("store:mcmaster-carr");
    expect(storeKey("digikey.net")).toBe("store:digikey");
    expect(storeKey("bambulab.io")).toBe("store:bambulab");
    // Nothing but a suffix or "www" is left alone rather than emptied.
    expect(storeKey("com")).toBe("store:com");
    expect(storeKey("www")).toBe("store:www");
    expect(storeKey("")).toBe("store:other");
    expect(canonicalVendorKey("wcp")).toBe("wcp");
    expect(canonicalVendorKey("store:amazon-com")).toBe("store:amazon");
    expect(canonicalVendorKey("Amazon.com")).toBe("store:amazon");
    expect(canonicalVendorKey("store:amazon")).toBe("store:amazon");
    // Supported vendors keep their fixed keys.
    for (const v of VENDORS) expect(resolveVendor(v.key, "anything")?.key).toBe(v.key);
  });

  it("knows vendor links, history links and cart permalinks", () => {
    expect(vendorOfUrl(new URL("https://www.wcproducts.com/products/wcp-0940"))?.key).toBe("wcp");
    expect(vendorOfUrl(new URL("https://store.ctr-electronics.com/products/x"))?.key).toBe("ctre");
    expect(vendorOfUrl(new URL("https://amazon.com/x"))).toBeUndefined();
    expect(historyUrl("wcp", "WCP-0940")).toBe("https://public-vendordiff.vercel.app/search?vendor=wcp&q=WCP-0940");
    expect(cartPermalink("wcp", [{ variantId: "11", qty: 2 }, { variantId: "22", qty: 1 }, { variantId: "11", qty: 1 }])).toBe("https://wcproducts.com/cart/11:3,22:1");
    expect(cartPermalink("wcp", [{ variantId: null, qty: 1 }])).toBeNull();
    expect(cartPermalink("rev", [{ variantId: "1", qty: 1 }])).toBeNull();
  });

  it("detects bot-check pages", () => {
    expect(looksLikeChallenge("text/html", "<!doctype html><title>Just a moment</title>", "json")).toBe(true);
    expect(looksLikeChallenge("application/json", '{"ok":1}', "json")).toBe(false);
    expect(looksLikeChallenge("text/html", "<html>please solve this captcha</html>", "html")).toBe(true);
  });
});

describe("polite fetcher", () => {
  let env: any;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, PURCHASES_YAML);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("limits requests per host per minute and per day", async () => {
    const c = cfgOf(PURCHASES_YAML.replace("  tags: [Drivetrain, Electrical]", "  tags: [Drivetrain]\n  vendor_limits: { per_minute: 3, per_day: 10 }"));
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 3; i++) await takeToken(env, c, "a.test", t0);
    await expect(takeToken(env, c, "a.test", t0)).rejects.toBeInstanceOf(VendorBusy);
    await takeToken(env, c, "a.test", t0 + 60_000); // refilled
    await takeToken(env, c, "b.test", t0); // other hosts unaffected
    const d = cfgOf(PURCHASES_YAML.replace("  tags: [Drivetrain, Electrical]", "  tags: [Drivetrain]\n  vendor_limits: { per_minute: 20, per_day: 10 }"));
    for (let i = 0; i < 10; i++) await takeToken(env, d, "c.test", t0 + i * 60_000);
    await expect(takeToken(env, d, "c.test", t0 + 11 * 60_000)).rejects.toMatchObject({ reason: "daily" });
  });

  it("backs off after a 429 (honouring Retry-After) and sends an honest user agent", async () => {
    const seen: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: string, init: RequestInit) => {
        seen.push(init.headers);
        return new Response("slow down", { status: 429, headers: { "retry-after": "3600" } });
      }),
    );
    const cfg = testConfig();
    await expect(vendorFetch(env, cfg, "https://wcproducts.com/x", { expect: "json" })).rejects.toBeInstanceOf(VendorError);
    expect((seen[0] as any)["User-Agent"]).toMatch(/^WindupDashboard\/1\.0 \(FRC Team 3467/);
    const g = await env.DB.prepare("SELECT * FROM purchase_fetch_guard WHERE host = 'wcproducts.com'").first();
    expect(g.breaker_level).toBe(1);
    expect(g.breaker_until - Date.now()).toBeGreaterThan(59 * 60_000); // Retry-After 1 h beats the 15 min base
    await expect(vendorFetch(env, cfg, "https://wcproducts.com/x", { expect: "json" })).rejects.toMatchObject({ reason: "breaker" });
    expect(seen.length).toBe(1); // the second call never reached the vendor
  });

  it("serves fresh cache without asking, and stale cache when the vendor fails", async () => {
    let calls = 0;
    const load = async () => {
      calls++;
      if (calls > 1) throw new Error("down");
      return { v: 1 };
    };
    const t = Date.now();
    expect((await cached(env, "wcp", "k", load, { now: t }))!.stale).toBe(false);
    expect((await cached(env, "wcp", "k", load, { now: t + 1000 }))!.value).toEqual({ v: 1 });
    expect(calls).toBe(1);
    const stale = await cached(env, "wcp", "k", load, { now: t + 2 * 3_600_000 });
    expect(stale!.stale).toBe(true);
    expect(calls).toBe(2);
  });

  it("search never errors: it explains when the vendor isn't answering", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("err", { status: 503 })));
    const r = await searchVendor(env, testConfig(), "wcp", "kraken");
    expect(r.results).toEqual([]);
    expect(r.note).toMatch(/WCP isn't answering/);
  });

  it("finds a part by SKU when the store's search hides it, and shows preorder as not in stock", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init?: RequestInit) => {
        seen.push(String(u));
        if (String(u).includes("suggest.json")) return json({ resources: { results: { products: [] } } });
        if (String(u).includes("graphql.json") && JSON.parse(String(init?.body)).variables.handle === "wcp-2114")
          return json({
            data: { product: { id: "gid://shopify/Product/9", title: '0.3125" ID x 0.500" OD x 0.4375" WD (Needle Bearing)', handle: "wcp-2114", featuredImage: null, variants: { nodes: [{ id: "gid://shopify/ProductVariant/77", title: "Default Title", sku: "WCP-2114", price: { amount: "2.99" }, availableForSale: true, currentlyNotInStock: true }] } } },
          });
        return json({ data: { product: null } });
      }),
    );
    const r = await searchVendor(env, testConfig(), "wcp", "WCP-2114");
    expect(seen.some((u) => u.includes("suggest.json") && u.includes("variants.sku"))).toBe(true);
    expect(r.results).toHaveLength(1);
    const h = r.results[0];
    expect(h.sku).toBe("WCP-2114");
    expect(h.priceCents).toBe(299);
    expect(h.inStock).toBe(false);
    expect(h.product?.variants[0].inStock).toBe(false);
    // Words never trigger the handle fallback.
    seen.length = 0;
    expect((await searchVendor(env, testConfig(), "wcp", "needle bearing")).results).toEqual([]);
    expect(seen.some((u) => u.includes("graphql.json"))).toBe(false);
  });

  it("never serves products cached by older code", async () => {
    // A row the previous release saved: preorder shown as in stock.
    const old = { vendorKey: "wcp", vendorName: "WCP", handle: "wcp-3001", name: "Old", url: null, imageUrl: null, variants: [{ variantId: "1", sku: "WCP-3001", label: null, priceCents: 299, inStock: true }], historyUrl: null, fetchedAt: Date.now(), stale: false };
    await cached(env, "wcp", "product:wcp-3001", async () => old);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        json({ data: { product: { id: "gid://shopify/Product/3", title: "Fresh", handle: "wcp-3001", featuredImage: null, variants: { nodes: [{ id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: "WCP-3001", price: { amount: "2.99" }, availableForSale: true, currentlyNotInStock: true }] } } } }),
      ),
    );
    const p = await productFor(env, testConfig(), "wcp", { handle: "wcp-3001" });
    expect(p?.name).toBe("Fresh");
    expect(p?.variants[0].inStock).toBe(false);
  });

  it("picks the store from a SKU prefix", () => {
    const vendors = VENDORS.map((v) => vendorInfo(v, true));
    expect(vendorForSku("WCP-2114", vendors)).toBe("wcp");
    expect(vendorForSku("  am-0028", vendors)).toBe("andymark");
    expect(vendorForSku("REV-21-1650", vendors)).toBe("rev");
    expect(vendorForSku("TTB-0123", vendors)).toBe("thriftybot");
    expect(vendorForSku("am-", vendors)).toBeNull();
    expect(vendorForSku("amp", vendors)).toBeNull();
    expect(vendorForSku("Kraken X60", vendors)).toBeNull();
  });

  it("reads stock from availableForSale and currentlyNotInStock", () => {
    expect(variantInStock({ availableForSale: true, currentlyNotInStock: false })).toBe(true);
    expect(variantInStock({ availableForSale: true })).toBe(true);
    expect(variantInStock({ availableForSale: true, currentlyNotInStock: true })).toBe(false);
    expect(variantInStock({ availableForSale: false })).toBe(false);
    expect(variantInStock({})).toBeNull();
  });
});

describe("helpers", () => {
  it("splits an order total over items exactly", () => {
    expect(allocate(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(allocate(1000, [0, 0])).toEqual([500, 500]);
    expect(allocate(1099, [300, 700]).reduce((a, b) => a + b)).toBe(1099);
  });
  it("reads typed ordered quantities: only changes are sent, bad boxes are reported", () => {
    const items = [
      { id: "a", name: "Kraken", qty: 2 },
      { id: "b", name: "Vac", qty: 1 },
      { id: "c", name: "Tape", qty: 5 },
    ];
    const ok = qtyChanges(items, { a: "3", b: "1" });
    expect(ok).toMatchObject({ changes: [{ id: "a", qty: 3 }], problem: null });
    expect(ok.qtyOf.get("a")).toBe(3);
    expect(ok.qtyOf.has("c")).toBe(false);
    expect(qtyChanges(items, { a: "", b: "1.5" }).problem).toMatch(/Kraken/);
    expect(qtyChanges(items, { c: "0" }).problem).toMatch(/Tape/);
    expect(qtyChanges(items, { c: "-2" }).changes).toEqual([]);
  });

  it("derives request status", () => {
    expect(requestStatus([{ status: "pending" }, { status: "in_cart" }])).toBe("partly_approved");
    expect(requestStatus([{ status: "denied" }, { status: "in_cart" }])).toBe("approved");
    expect(requestStatus([{ status: "ordered" }, { status: "received" }])).toBe("ordered");
    expect(requestStatus([{ status: "denied" }])).toBe("denied");
  });
  it("finds the season from season_start", () => {
    const cfg = cfgOf(PURCHASES_YAML);
    const s = seasonFor(cfg, Date.parse("2026-11-19T12:00:00Z"));
    expect(s.label).toBe("2026–27");
    expect(new Date(s.from).toISOString()).toBe("2026-06-01T04:00:00.000Z");
    expect(seasonFor(cfg, Date.parse("2026-05-20T12:00:00Z")).label).toBe("2025–26");
  });
  it("guesses carriers and parses 17TRACK", () => {
    expect(guessCarrier("1Z999AA10123456784")).toBe("ups");
    expect(guessCarrier("9400111899223197428490")).toBe("usps");
    expect(guessCarrier("TBA123456789000")).toBe("amazon");
    const t = parseTrackInfo({
      number: "1Z",
      track_info: {
        latest_status: { status: "Delivered" },
        latest_event: { time_iso: "2026-11-18T15:00:00-05:00", description: "Delivered, front door", location: "Windham, ME" },
        time_metrics: { estimated_delivery_date: { from: "2026-11-18T00:00:00", to: null } },
      },
    });
    expect(t).toMatchObject({ status: "delivered", lastEvent: "Delivered, front door", lastLocation: "Windham, ME", eta: "2026-11-18" });
    expect(t.deliveredAt).toBe(Date.parse("2026-11-18T15:00:00-05:00"));
  });
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

describe("purchases API", () => {
  let env: any;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
  }

  async function call(method: string, path: string, cookie: string | null, body?: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cookie) headers.cookie = cookie;
    const res = await app.request(`/api/purchases${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* csv */
    }
    return { status: res.status, data };
  }

  let admin: string, viewer: string, student: string, other: string;

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, PURCHASES_YAML);
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
    other = await session("slack", "U02", "Olive Other");
    // Vendors: every Storefront call answers WCP's wcp-0940 at $217.99, in stock.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        if (String(u).includes("graphql.json"))
          return json({
            data: { product: { id: "gid://shopify/Product/1", title: "Kraken X60", handle: "wcp-0940", featuredImage: null, variants: { nodes: [{ id: "gid://shopify/ProductVariant/4397", title: "Default Title", sku: "WCP-0940", price: { amount: "217.99" }, availableForSale: true }] } } },
          });
        return json({}, 404);
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const kraken = { vendorKey: "wcp", source: "vendor", handle: "wcp-0940", variantId: "4397", sku: "WCP-0940", name: "Kraken X60", unitPriceCents: 1, qty: 2 };
  const vac = { vendorKey: "other", storeName: "Home Depot", source: "link", name: "Shop vac", url: "https://www.homedepot.com/p/1", unitPriceCents: 4998, qty: 1 };

  it("mentors add and refresh tracking, but can't edit or remove it", async () => {
    expect((await call("GET", "/meta", viewer)).data).toMatchObject({ canApprove: false, canTrack: true });
    expect((await call("GET", "/meta", student)).data.canTrack).toBe(false);
    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Framework", orderedOn: "2026-11-16", lines: [{ name: "Laptop", qty: 1, unitPriceCents: 100 }], received: false })).data;

    const added = await call("POST", `/orders/${o.id}/shipments`, viewer, { tracking_no: "1Z999AA10123456784" });
    expect(added.status).toBe(200);
    const s = added.data.shipments[0];
    expect(s.trackingNo).toBe("1Z999AA10123456784");
    expect((await call("POST", `/shipments/${s.id}/refresh`, viewer, {})).status).not.toBe(403);
    expect((await call("PATCH", `/shipments/${s.id}`, viewer, { status: "delivered" })).status).toBe(403);
    expect((await call("DELETE", `/shipments/${s.id}`, viewer)).status).toBe(403);
    expect((await call("POST", `/orders/${o.id}/receive`, viewer, { all: true })).status).toBe(403);
    expect((await call("POST", `/orders/${o.id}/shipments`, student, { tracking_no: "1Z999AA10123456785" })).status).toBe(403);
  });

  it("needs a sign-in; students see their own requests only and never spending", async () => {
    expect((await call("GET", "/meta", null)).status).toBe(401);
    const meta = (await call("GET", "/meta", student)).data;
    expect(meta.me.kind).toBe("student");
    expect(meta.canSeeSpending).toBe(false);
    expect(meta.budget).toBeUndefined();
    expect(meta.tags.map((t: any) => t.name)).toEqual(["Drivetrain", "Electrical"]);

    const r = (await call("POST", "/requests", student, { reason: "new swerve", newTags: ["Shop cleaning supplies", "drivetrain"], items: [kraken, vac] })).data;
    expect(r.items).toHaveLength(2);
    expect(r.items[0].unitPriceCents).toBe(21799); // server re-read the price
    expect(r.items[0].inStockAtRequest).toBe(true);
    expect(r.items[1].vendorKey).toBe("store:home-depot");
    expect(r.tags.map((t: any) => t.name).sort()).toEqual(["Drivetrain", "Shop cleaning supplies"]); // typed "drivetrain" folded in
    expect(r.editable).toBe(true);

    expect((await call("GET", `/requests/${r.id}`, other)).status).toBe(404);
    expect((await call("GET", `/requests/${r.id}`, viewer)).status).toBe(200);
    expect((await call("GET", "/spending", student)).status).toBe(403);
    expect((await call("GET", "/requests", student)).status).toBe(403);
    expect((await call("POST", `/items/${r.items[0].id}/decide`, viewer, { decision: "approve" })).status).toBe(403);
    expect((await call("GET", "/spending", viewer)).status).toBe(200);
    expect((await call("GET", "/my/requests", other)).data).toEqual([]);
  });

  it("request → approve into vendor cart → place → track → receive, with spending", async () => {
    const r1 = (await call("POST", "/requests", student, { newTags: ["Drivetrain"], items: [kraken] })).data;
    const r2 = (await call("POST", "/requests", other, { newTags: ["Electrical"], items: [{ ...kraken, qty: 1 }, vac] })).data;

    // Approve r1 and the Kraken from r2: one WCP cart holds both.
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const d = (await call("POST", `/items/${r2.items[0].id}/decide`, admin, { decision: "approve", qty: 2 })).data;
    expect(d.status).toBe("partly_approved");
    expect((await call("PUT", `/requests/${r2.id}`, other, { items: [vac] })).status).toBe(409); // partly decided → no edits

    const carts = (await call("GET", "/orders?view=carts", viewer)).data;
    expect(carts).toHaveLength(1);
    const cart = carts[0];
    expect(cart.vendorName).toBe("WCP");
    expect(cart.items).toHaveLength(2);
    expect(cart.estimatedCents).toBe(21799 * 4);
    expect(cart.cartUrl).toBe("https://wcproducts.com/cart/4397:4");
    expect(cart.copyList).toBe("WCP-0940 2\nWCP-0940 2");

    const csv = await call("GET", `/orders/${cart.id}/export.csv`, viewer);
    expect(csv.status).toBe(200);
    expect(String(csv.data)).toContain("WCP-0940");

    let sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.budgetCents).toBe(500000);
    expect(sp.committedCents).toBe(21799 * 4);
    expect(sp.pendingCents).toBe(4998);

    // Place the order with actuals; the vendor has no open cart afterwards.
    // Marking a cart ordered needs the financial account that pays.
    expect((await call("POST", `/orders/${cart.id}/place`, admin, { vendorOrderNo: "W123" })).status).toBe(400);
    const placed = (await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "W123", shippingCents: 1500, taxCents: 0 })).data;
    expect(placed.status).toBe("ordered");
    expect(placed.account).toBe("WHS");
    expect(placed.totalCents).toBe(21799 * 4 + 1500);
    expect((await call("GET", "/orders?view=carts", viewer)).data).toEqual([]);

    sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.spentCents).toBe(21799 * 4 + 1500);
    expect(sp.committedCents).toBe(0);
    expect(sp.byAccount.find((a: any) => a.label === "WHS").spentCents).toBe(sp.spentCents);
    const dt = sp.byTag.find((t: any) => t.label === "Drivetrain");
    const el = sp.byTag.find((t: any) => t.label === "Electrical");
    expect(dt.spentCents + el.spentCents).toBe(sp.spentCents); // split by item cost, shipping included

    // Tracking (manual: no 17TRACK key) and receiving.
    const withShip = (await call("POST", `/orders/${cart.id}/shipments`, admin, { tracking_no: "1Z999AA10123456784" })).data;
    expect(withShip.shipments[0]).toMatchObject({ carrier: "ups", status: "unknown", statusSource: "manual" });
    expect(withShip.shipments[0].trackingUrl).toContain("ups.com");
    await call("PATCH", `/shipments/${withShip.shipments[0].id}`, admin, { status: "in_transit" });
    const mine = (await call("GET", "/my/requests", student)).data;
    expect(mine[0].items[0].shipping).toBe("in_transit");
    const shipped = (await call("GET", "/board", viewer)).data.filter((b: any) => b.column === "shipped");
    expect(shipped).toHaveLength(2);
    // The Board groups items into one card per order, so each item carries its order.
    for (const b of shipped) expect(b.order).toMatchObject({ id: cart.id, status: "ordered", origin: "cart" });

    const part = (await call("POST", `/orders/${cart.id}/receive`, admin, { items: [{ id: r1.items[0].id, qty: 1 }] })).data;
    expect(part.status).toBe("ordered");
    expect(part.items.find((i: any) => i.id === r1.items[0].id).receivedQty).toBe(1);
    // Partly received: in History (what arrived) and still in Tracking (what hasn't).
    expect((await call("GET", "/orders?view=history", viewer)).data.map((o: any) => o.id)).toEqual([cart.id]);
    expect((await call("GET", "/orders?view=open", viewer)).data.map((o: any) => o.id)).toEqual([cart.id]);
    const done = (await call("POST", `/orders/${cart.id}/receive`, admin, { all: true })).data;
    expect(done.status).toBe("received");
    expect((await call("GET", "/orders?view=history", viewer)).data).toHaveLength(1);
    expect((await call("GET", "/orders?view=open", viewer)).data).toEqual([]);
    expect((await call("GET", `/requests/${r1.id}`, student)).data.status).toBe("received");
  });

  it("admins change ordered quantities on a cart, while marking it ordered, and on a placed order", async () => {
    const r = (await call("POST", "/requests", student, { newTags: ["Drivetrain"], items: [{ ...kraken, qty: 3 }, vac] })).data;
    await call("POST", `/items/${r.items[0].id}/decide`, admin, { decision: "approve", qty: 4 }); // approved with a different qty
    await call("POST", `/items/${r.items[1].id}/decide`, admin, { decision: "approve" });
    const carts = (await call("GET", "/orders?view=carts", viewer)).data;
    const wcp = carts.find((c: any) => c.vendorKey === "wcp");
    const hd = carts.find((c: any) => c.vendorKey !== "wcp");
    const k = r.items[0].id;
    const v = r.items[1].id;
    expect(wcp.items[0]).toMatchObject({ qty: 4, requestedQty: 3 });

    // Only admins, only items of this order, whole numbers ≥ 1.
    expect((await call("PATCH", `/orders/${wcp.id}/quantities`, viewer, { items: [{ id: k, qty: 2 }] })).status).toBe(403);
    expect((await call("PATCH", `/orders/${wcp.id}/quantities`, admin, { items: [{ id: v, qty: 2 }] })).status).toBe(400);
    expect((await call("PATCH", `/orders/${wcp.id}/quantities`, admin, { items: [{ id: k, qty: 0 }] })).status).toBe(400);
    expect((await call("PATCH", `/orders/${wcp.id}/quantities`, admin, { items: [{ id: k, qty: 2 }, { id: k, qty: 3 }] })).status).toBe(400);

    // On a cart: the estimate follows, and the request keeps what was asked for.
    const c2 = (await call("PATCH", `/orders/${wcp.id}/quantities`, admin, { items: [{ id: k, qty: 2 }] })).data;
    expect(c2.estimatedCents).toBe(21799 * 2);
    expect(c2.items[0]).toMatchObject({ qty: 2, requestedQty: 3, status: "in_cart" });
    expect(c2.needsReview).toBe(false);
    const mine = (await call("GET", `/requests/${r.id}`, student)).data;
    expect(mine.items[0]).toMatchObject({ qty: 2, requestedQty: 3 });

    // Marking ordered with quantities: the estimated subtotal uses them.
    const placed = (await call("POST", `/orders/${hd.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD1", items: [{ id: v, qty: 2 }] })).data;
    expect(placed).toMatchObject({ status: "ordered", subtotalCents: 4998 * 2, totalCents: 4998 * 2, needsReview: false });
    expect(placed.items[0]).toMatchObject({ qty: 2, requestedQty: 1, status: "ordered" });

    // On a placed order: lowering to what arrived closes it; raising it again reopens it.
    await call("POST", `/orders/${hd.id}/receive`, admin, { items: [{ id: v, qty: 1 }] });
    const lower = (await call("PATCH", `/orders/${hd.id}/quantities`, admin, { items: [{ id: v, qty: 1 }] })).data;
    expect(lower.status).toBe("received");
    expect(lower.items[0]).toMatchObject({ qty: 1, receivedQty: 1, status: "received", requestedQty: null }); // back to what was asked
    expect(lower).toMatchObject({ subtotalCents: 4998, totalCents: 4998 }); // the amounts follow the corrected quantity
    const raise = (await call("PATCH", `/orders/${hd.id}/quantities`, admin, { items: [{ id: v, qty: 3 }] })).data;
    expect(raise.status).toBe("ordered");
    expect(raise.items[0]).toMatchObject({ qty: 3, receivedQty: 1, status: "ordered", requestedQty: 1 });

    const log = await env.DB.prepare("SELECT detail FROM purchase_log WHERE entity_id = ?1 AND action = 'quantities_changed' ORDER BY id").bind(hd.id).all();
    expect(log.results.map((l: any) => JSON.parse(l.detail).items[0])).toEqual([
      { id: v, name: "Shop vac", from: 2, to: 1 },
      { id: v, name: "Shop vac", from: 1, to: 3 },
    ]);
    // The order edit route ignores items.
    const edited = (await call("PATCH", `/orders/${hd.id}`, admin, { notes: "x", items: [{ id: v, qty: 9 }] })).data;
    expect(edited.items[0].qty).toBe(3);
  });

  it("deny, withdraw, unapprove and cancel", async () => {
    const r = (await call("POST", "/requests", student, { items: [kraken, vac] })).data;
    await call("POST", `/items/${r.items[1].id}/decide`, admin, { decision: "deny", note: "we have one" });
    const after = (await call("GET", `/requests/${r.id}`, student)).data;
    expect(after.items[1]).toMatchObject({ status: "denied", decisionNote: "we have one" });
    expect(after.editable).toBe(false);
    const w = (await call("POST", `/requests/${r.id}/withdraw`, student)).data;
    expect(w.items[0].status).toBe("withdrawn");
    expect(w.status).toBe("denied");

    const r2 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    const back = (await call("POST", `/items/${r2.items[0].id}/unapprove`, admin)).data;
    expect(back.items[0].status).toBe("pending");
    const cancelled = (await call("POST", `/items/${r2.items[0].id}/cancel`, admin, { note: "discontinued" })).data;
    expect(cancelled.items[0].status).toBe("cancelled");
    expect((await call("POST", `/requests/${r2.id}/withdraw`, other)).status).toBe(403);
  });

  it("records past orders that count toward history and spending, and deletes them", async () => {
    const lines = [
      { sku: "am-1234", name: "Bearing", qty: 10, unitPriceCents: 150 },
      { sku: "am-5678", name: "Hex shaft", qty: 2, unitPriceCents: 1200 },
    ];
    expect((await call("POST", "/orders/past", viewer, { vendorKey: "andymark", orderedOn: "2026-09-10", lines, received: true })).status).toBe(403);
    const o = (
      await call("POST", "/orders/past", admin, { account: "WHS",
        vendorKey: "andymark",
        vendorOrderNo: "AM-9",
        orderedOn: "2026-09-10",
        requesterName: "Build team",
        newTags: ["Drivetrain"],
        lines,
        shippingCents: 800,
        received: true,
        receivedOn: "2026-09-15",
      })
    ).data;
    expect(o).toMatchObject({ origin: "past_order", status: "received", vendorName: "AndyMark", totalCents: 1500 + 2400 + 800 });
    expect(o.items.every((i: any) => i.status === "received" && i.receivedQty === i.qty)).toBe(true);
    expect(o.items[0].requesterName).toBe("Build team");

    const onTheWay = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Amazon", orderedOn: "2026-11-15", lines: [{ name: "Zip ties", qty: 1, unitPriceCents: 999 }], received: false, trackingNumbers: ["TBA123456789000"] })).data;
    expect(onTheWay.status).toBe("ordered");
    expect(onTheWay.shipments[0].carrier).toBe("amazon");
    expect((await call("GET", "/orders?view=open", viewer)).data.map((x: any) => x.id)).toContain(onTheWay.id);

    const sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.spentCents).toBe(4700 + 999);
    expect(sp.byMonth).toEqual([
      { month: "2026-09", spentCents: 4700 },
      { month: "2026-11", spentCents: 999 },
    ]);
    // Past orders don't show up as anyone's "my requests".
    expect((await call("GET", "/my/requests", admin)).data).toEqual([]);

    expect((await call("DELETE", `/orders/${o.id}`, admin)).status).toBe(200);
    expect((await call("GET", `/orders/${o.id}`, viewer)).status).toBe(404);
    const cartReq = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${cartReq.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", viewer)).data[0];
    expect((await call("DELETE", `/orders/${cart.id}`, admin)).status).toBe(409);
  });

  it("Record a past order: one like an order already recorded is kept but goes under Needs review, saying which (#40)", async () => {
    const lines = [{ name: "Zip ties", qty: 2, unitPriceCents: 999 }];
    const first = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Amazon.com", vendorOrderNo: "112-1", orderedOn: "2026-11-10", lines, received: false })).data;
    expect(first.needsReview).toBe(false);
    // Typed again without the order number, a day later, spelled "Amazon".
    const again = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Amazon", orderedOn: "2026-11-11", lines, received: false, notes: "From the receipt" })).data;
    expect(again).toMatchObject({ vendorKey: "store:amazon", needsReview: true, status: "ordered" });
    expect(again.notes).toBe(`Possible duplicate: same vendor and total ($19.98) as Amazon.com order 112-1 placed 2026-11-10 (${first.id}). If it is the same order, delete this one.\nFrom the receipt`);
    expect((await call("GET", "/orders?view=review", viewer)).data.map((o: any) => o.id)).toEqual([again.id]);
    // An exact repeat by order number is still recorded as before (the dashboard doesn't refuse it), and flagged.
    const third = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "amazon", vendorOrderNo: "#112-1", orderedOn: "2026-11-10", lines, received: false })).data;
    expect(third.needsReview).toBe(true);
    // A cancelled order is not counted as a twin.
    await env.DB.prepare("UPDATE purchase_orders SET status = 'cancelled' WHERE id IN (?1, ?2, ?3)").bind(first.id, again.id, third.id).run();
    const fourth = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Amazon", orderedOn: "2026-11-10", lines, received: false })).data;
    expect(fourth.needsReview).toBe(false);
  });

  it("reimbursements: submit, receipt needed while uploads are off, approve, pay", async () => {
    const r = (await call("POST", "/reimbursements", other, { store: "Home Depot", purchasedOn: "2026-11-01", amountCents: 2599, description: "Cleaning supplies", newTags: ["Shop supplies"] })).data;
    expect(r).toMatchObject({ status: "submitted", receiptNeeded: true });
    const form = new FormData();
    form.append("file", new File([new Uint8Array([1, 2, 3])], "r.jpg", { type: "image/jpeg" }));
    const up = await app.request(`/api/purchases/reimbursements/${r.id}/receipt`, { method: "POST", headers: { cookie: other }, body: form }, env);
    expect(up.status).toBe(409); // drive_folder_id empty
    expect((await call("GET", "/reimbursements", other)).status).toBe(403);
    expect((await call("POST", `/reimbursements/${r.id}/paid`, admin, { paid_on: "2026-11-05" })).status).toBe(409);
    await call("POST", `/reimbursements/${r.id}/decide`, admin, { decision: "approve" });
    expect((await call("GET", "/spending", viewer)).data.committedCents).toBe(2599);
    expect((await call("POST", `/reimbursements/${r.id}/paid`, admin, { paid_on: "2026-11-05" })).status).toBe(400); // no account
    const paid = (await call("POST", `/reimbursements/${r.id}/paid`, admin, { paid_on: "2026-11-05", paid_ref: "check 1001", account: "4H" })).data;
    expect(paid.status).toBe("paid");
    expect(paid.account).toBe("4H");
    // The student who submitted it never sees which account paid.
    expect((await call("GET", "/my/reimbursements", other)).data[0].account).toBeNull();
    const sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.spentCents).toBe(2599);
    expect(sp.byAccount.find((a: any) => a.label === "4H").spentCents).toBe(2599);
    const moved = (await call("PATCH", `/reimbursements/${r.id}/account`, admin, { account: "FIRST" })).data;
    expect(moved.account).toBe("FIRST");
    expect(sp.byTag.find((t: any) => t.label === "Shop supplies").spentCents).toBe(2599);
  });

  it("accounts: picked from Settings, required on the dashboard, reported apart from tags", async () => {
    const past = { storeName: "Framework", orderedOn: "2026-11-16", lines: [{ name: "Laptop", qty: 1, unitPriceCents: 10000 }], received: true, newTags: ["Drivetrain"] };
    expect((await call("POST", "/orders/past", admin, past)).status).toBe(400);
    expect((await call("POST", "/orders/past", admin, { ...past, account: "Bake sale" })).status).toBe(400);
    const o = (await call("POST", "/orders/past", admin, { ...past, account: "whs" })).data;
    expect(o.account).toBe("WHS"); // spelled as in Settings

    // Staff get the list for the dropdown; students don't.
    expect((await call("GET", "/meta", viewer)).data.accounts).toEqual(["ADI", "WHS", "4H", "FIRST", "Personal/Donation"]);
    expect((await call("GET", "/meta", student)).data.accounts).toEqual([]);

    let sp = (await call("GET", "/spending", viewer)).data;
    // Every account is listed in Settings order, even at $0, and the rows add up to what was spent.
    expect(sp.byAccount.map((a: any) => a.label)).toEqual(["ADI", "WHS", "4H", "FIRST", "Personal/Donation"]);
    expect(sp.byAccount.find((a: any) => a.label === "WHS")).toMatchObject({ spentCents: 10000, committedCents: 0, pendingCents: 0 });
    expect(sp.byAccount.reduce((n: number, a: any) => n + a.spentCents, 0)).toBe(sp.spentCents);
    // An account is not a tag.
    expect(sp.byTag.map((t: any) => t.label)).toEqual(["Drivetrain"]);
    expect((await call("GET", "/meta", viewer)).data.tags.some((t: any) => t.name === "WHS")).toBe(false);

    // Admins move an order to another account; mentors can't.
    expect((await call("PATCH", `/orders/${o.id}`, viewer, { account: "FIRST" })).status).toBe(403);
    expect((await call("PATCH", `/orders/${o.id}`, admin, { account: "Nope" })).status).toBe(400);
    expect((await call("PATCH", `/orders/${o.id}`, admin, { account: "Personal/Donation" })).data.account).toBe("Personal/Donation");
    sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.byAccount.find((a: any) => a.label === "WHS").spentCents).toBe(0);
    expect(sp.byAccount.find((a: any) => a.label === "Personal/Donation").spentCents).toBe(10000);

    // Cleared (or never set, like orders from before accounts): shown last as "No account".
    expect((await call("PATCH", `/orders/${o.id}`, admin, { account: null })).data.account).toBeNull();
    sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.byAccount.at(-1)).toMatchObject({ key: "none", label: "No account", spentCents: 10000 });

    await call("PATCH", `/orders/${o.id}`, admin, { account: "ADI" });
    const csv = String((await call("GET", "/spending.csv", viewer)).data);
    expect(csv.split("\n")[0]).toContain("Account");
    expect(csv).toMatch(/Laptop.*ADI/);
  });

  it("tags: admins rename, merge and hide", async () => {
    const t = (await call("POST", "/tags", student, { name: "  shop   cleaning " })).data;
    expect(t.name).toBe("shop cleaning");
    const meta = (await call("GET", "/meta", admin)).data;
    const dt = meta.tags.find((x: any) => x.name === "Drivetrain");
    expect((await call("PATCH", `/tags/${t.id}`, admin, { name: "Drivetrain" })).status).toBe(409);
    const r = (await call("POST", "/requests", student, { tagIds: [t.id], items: [vac] })).data;
    await call("POST", `/tags/${t.id}/merge`, admin, { into: dt.id });
    expect((await call("GET", `/requests/${r.id}`, student)).data.tags.map((x: any) => x.name)).toEqual(["Drivetrain"]);
    await call("PATCH", `/tags/${dt.id}`, admin, { hidden: true });
    expect((await call("GET", "/meta", student)).data.tags.map((x: any) => x.name)).toEqual(["Electrical"]);
  });

  it("finds vendor photos for recorded orders' items, without guessing", async () => {
    const o = (
      await call("POST", "/orders/past", admin, { account: "WHS",
        vendorKey: "wcp",
        orderedOn: "2026-11-01",
        lines: [
          { name: "Kraken X60 Powered by TalonFX", qty: 2, unitPriceCents: 21799 },
          { name: "Kraken X60 Powered by TalonFX", qty: 1, unitPriceCents: 21799 },
          { name: "Some part WCP doesn't sell", qty: 1, unitPriceCents: 100 },
        ],
        received: true,
      })
    ).data;
    expect(o.items.every((i: any) => i.imageUrl === null)).toBe(true);
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string) => {
        seen.push(String(u));
        return String(u).includes("suggest.json") ? json(fixture("wcp-suggest.json")) : json({}, 404);
      }),
    );
    // Five lookups in one go (a tick allows one) so every item is tried here.
    expect(await fillMissingPhotos(env, cfgOf(PURCHASES_YAML), Date.now(), 5, 5)).toBe(1);
    const after = (await call("GET", `/orders/${o.id}`, viewer)).data;
    const kraken = after.items.filter((i: any) => i.name.startsWith("Kraken"));
    expect(kraken.every((i: any) => /^https:\/\//.test(i.imageUrl) && i.url === "https://wcproducts.com/products/wcp-0940")).toBe(true);
    expect(after.items.find((i: any) => i.name.startsWith("Some part")).imageUrl).toBeNull();
    // Every item was tried once; nothing left to look up.
    const before = seen.length;
    expect(await fillMissingPhotos(env, cfgOf(PURCHASES_YAML))).toBe(0);
    expect(seen.length).toBe(before);
    expect(sameProduct("MK5n Swerve Module", "MK5n Swerve Module")).toBe(true);
    expect(sameProduct("Kraken X60", "Kraken X44 Powered by TalonFX")).toBe(false);
  });

  it("registers numbers with 17TRACK using the carrier, and shows why when it can't", async () => {
    env.SEVENTEENTRACK_API_KEY = "test-17track-key";
    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Framework", orderedOn: "2026-11-16", lines: [{ name: "Laptop", qty: 1, unitPriceCents: 100 }], received: false, trackingNumbers: ["495921064266", "ZZ999"] })).data;
    expect(o.shipments.map((x: any) => x.carrier)).toEqual(["fedex", null]);
    const registered: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (u: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        expect((init.headers as any)["17token"]).toBe("test-17track-key");
        if (String(u).endsWith("/register")) {
          registered.push(...body);
          // Like 17TRACK: a number it can't place without a carrier is rejected.
          const accepted = body.filter((b: any) => b.carrier).map((b: any) => ({ number: b.number, carrier: b.carrier }));
          const rejected = body.filter((b: any) => !b.carrier).map((b: any) => ({ number: b.number, error: { code: -18019903, message: "The carrier can not be detected." } }));
          return json({ code: 0, data: { accepted, rejected } });
        }
        return json({
          code: 0,
          data: {
            accepted: body.map((b: any) => ({
              number: b.number,
              carrier: 100003,
              track_info: { latest_status: { status: "InTransit" }, latest_event: { time_iso: "2026-11-20T03:08:00+09:00", description: "On the way", location: "SENNAN-SHI JP" }, time_metrics: { estimated_delivery_date: { from: "2026-11-23", to: null } } },
            })),
            rejected: [],
          },
        });
      }),
    );
    const { results } = await env.DB.prepare("SELECT * FROM purchase_shipments ORDER BY tracking_no").all();
    await refreshShipments(env, results as any);
    expect(registered.find((r) => r.number === "495921064266")).toEqual({ number: "495921064266", carrier: 100003 });
    const after = (await call("GET", `/orders/${o.id}`, viewer)).data.shipments;
    const fedex = after.find((x: any) => x.trackingNo === "495921064266");
    expect(fedex).toMatchObject({ status: "in_transit", statusSource: "17track", lastLocation: "SENNAN-SHI JP", eta: "2026-11-23" });
    const other = after.find((x: any) => x.trackingNo === "ZZ999");
    expect(other.status).toBe("unknown");
    expect(other.lastEvent).toMatch(/couldn't start: The carrier can not be detected\. Set the carrier and refresh/);
    expect(other.checkedAt).not.toBeNull(); // waits for the next 2-hour poll, not every tick
    // Setting the carrier makes it register again.
    await call("PATCH", `/shipments/${other.id}`, admin, { carrier: "ups" });
    const row = await env.DB.prepare("SELECT registered, checked_at FROM purchase_shipments WHERE id = ?1").bind(other.id).first();
    expect(row).toEqual({ registered: 0, checked_at: null });
  });

  it("retries photos later when the vendor isn't answering", async () => {
    await call("POST", "/orders/past", admin, { account: "WHS", vendorKey: "wcp", orderedOn: "2026-11-01", lines: [{ name: "Kraken X60 Powered by TalonFX", qty: 1, unitPriceCents: 1 }], received: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));
    expect(await fillMissingPhotos(env, cfgOf(PURCHASES_YAML))).toBe(0);
    const row = await env.DB.prepare("SELECT photo_checked_at FROM purchase_items LIMIT 1").first();
    expect(row.photo_checked_at).toBeNull();
  });

  it("admins override a request's tags; only admins", async () => {
    const r = (await call("POST", "/requests", student, { newTags: ["Electrical"], items: [kraken] })).data;
    expect(r.tags.map((t: any) => t.name)).toEqual(["Electrical"]);
    expect((await call("PATCH", `/requests/${r.id}/tags`, student, { newTags: ["Drivetrain"] })).status).toBe(403);
    expect((await call("PATCH", `/requests/${r.id}/tags`, viewer, { newTags: ["Drivetrain"] })).status).toBe(403);
    const fixed = (await call("PATCH", `/requests/${r.id}/tags`, admin, { newTags: ["Drivetrain", "Swerve rebuild"] })).data;
    expect(fixed.tags.map((t: any) => t.name)).toEqual(["Drivetrain", "Swerve rebuild"]); // replaced, not added
    // Works after approval too, and shows on the cart's items.
    await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve" });
    await call("PATCH", `/requests/${r.id}/tags`, admin, { tagIds: [fixed.tags[0].id] });
    const cart = (await call("GET", "/orders?view=carts", viewer)).data[0];
    expect(cart.items[0].tags.map((t: any) => t.name)).toEqual(["Drivetrain"]);
    // A cart order's "For" stays the requester's: order-level edits are refused.
    expect((await call("PATCH", `/orders/${cart.id}/details`, admin, { requesterName: "Someone else" })).status).toBe(409);
  });

  it("admins edit who a recorded or imported order is for, and its tags", async () => {
    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Framework", orderedOn: "2026-11-16", lines: [{ name: "Laptop", qty: 1, unitPriceCents: 164100 }, { name: "Expansion card", qty: 3, unitPriceCents: 1000 }], received: false })).data;
    expect(o.items.every((i: any) => i.tags.length === 0)).toBe(true);
    expect((await call("PATCH", `/orders/${o.id}/details`, viewer, { requesterName: "Programming" })).status).toBe(403);
    const after = (await call("PATCH", `/orders/${o.id}/details`, admin, { requesterName: "Programming", newTags: ["Laptops"] })).data;
    expect(after.items.map((i: any) => i.requesterName)).toEqual(["Programming", "Programming"]);
    expect(after.items.every((i: any) => i.tags.map((t: any) => t.name).join() === "Laptops")).toBe(true);
    const again = (await call("PATCH", `/orders/${o.id}/details`, admin, { tagIds: [] })).data;
    expect(again.items[0].tags).toEqual([]);
    expect(again.items[0].requesterName).toBe("Programming"); // untouched when not sent
    const sp = (await call("GET", "/spending", viewer)).data;
    expect(sp.byTag.find((t: any) => t.label === "Untagged").spentCents).toBe(164100 + 3000);
  });

  // -------------------------------------------------------------------------
  // Mark ordered vs. a cart that changes underneath it
  // -------------------------------------------------------------------------

  const CHANGED = "This cart changed since you opened it. Reload and check it again.";
  const adminActor: Actor = { kind: "google", id: ADMIN, name: "Ada Admin", role: "admin" };
  const strayInCart = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_items i JOIN purchase_orders o ON o.id = i.order_id WHERE i.status = 'in_cart' AND o.status != 'cart'").first()).n;

  it("Mark ordered refuses a cart that changed since the admin opened it", async () => {
    const r1 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const shown = cart.items.map((i: any) => i.id);
    expect(shown).toEqual([r1.items[0].id]);

    // Another approval lands in the cart after the admin opened it.
    const r2 = (await call("POST", "/requests", other, { items: [{ ...kraken, qty: 5 }] })).data;
    await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    const stale = await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "W1", itemIds: shown });
    expect(stale.status).toBe(409);
    expect(stale.data.message).toBe(CHANGED);
    const now = (await call("GET", `/orders/${cart.id}`, admin)).data;
    expect(now.status).toBe("cart");
    expect(now.vendorOrderNo).toBeNull();
    expect(now.items.map((i: any) => i.status)).toEqual(["in_cart", "in_cart"]);

    // An item taken out of the cart is a change too.
    await call("POST", `/items/${r2.items[0].id}/unapprove`, admin);
    const both = [r1.items[0].id, r2.items[0].id];
    expect((await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", itemIds: both })).status).toBe(409);
    expect((await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", itemIds: [] })).status).toBe(409);

    // The list the admin is looking at now goes through (in any order), and exactly those items are ordered.
    await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    const ok = await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "W1", itemIds: [...both].reverse() });
    expect(ok.status).toBe(200);
    expect(ok.data.status).toBe("ordered");
    expect(ok.data.totalCents).toBe(21799 * 7);
    expect(ok.data.items.map((i: any) => i.status)).toEqual(["ordered", "ordered"]);
    expect((await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", itemIds: both })).status).toBe(409); // already ordered
  });

  it("an approval that lands while a cart is being marked ordered is never ordered unseen", async () => {
    const r1 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const r2 = (await call("POST", "/requests", other, { items: [{ ...kraken, qty: 5 }] })).data;

    // The approval is written after placeOrder has read the cart and before it writes.
    const realBatch = env.DB.batch.bind(env.DB);
    let raced = true;
    env.DB.batch = async (stmts: any[]) => {
      if (!raced) {
        raced = true;
        await decideItem(env, adminActor, r2.items[0].id, "approve");
      }
      return realBatch(stmts);
    };
    // With the list the admin saw, and without one (the Claude connector, older callers).
    for (const body of [{ account: "WHS", itemIds: [r1.items[0].id] }, { account: "WHS" }]) {
      raced = false;
      const res = await call("POST", `/orders/${cart.id}/place`, admin, body);
      expect(raced).toBe(true);
      expect(res.status).toBe(409);
      expect(res.data.message).toBe(CHANGED);
      const after = (await call("GET", `/orders/${cart.id}`, admin)).data;
      expect(after.status).toBe("cart");
      expect(after.items.map((i: any) => i.status)).toEqual(["in_cart", "in_cart"]);
      await call("POST", `/items/${r2.items[0].id}/unapprove`, admin);
    }
    env.DB.batch = realBatch;
    expect(await strayInCart()).toBe(0);
  });

  it("an item approved just as its cart is marked ordered goes into a new cart", async () => {
    const r1 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const r2 = (await call("POST", "/requests", other, { items: [{ ...kraken, qty: 5 }] })).data;

    // The cart is placed after decideItem found it open and before the item is attached to it.
    const realPrepare = env.DB.prepare.bind(env.DB);
    let placed = false;
    env.DB.prepare = (sql: string) => {
      if (!placed && /^\s*UPDATE purchase_items SET status = 'in_cart'/.test(sql)) {
        placed = true;
        void env.DB.exec(`UPDATE purchase_items SET status = 'ordered' WHERE order_id = '${cart.id}' AND status = 'in_cart'`);
        void env.DB.exec(`UPDATE purchase_orders SET status = 'ordered', placed_at = ${Date.now()} WHERE id = '${cart.id}'`);
      }
      return realPrepare(sql);
    };
    const res = await call("POST", `/items/${r2.items[0].id}/decide`, admin, { decision: "approve" });
    env.DB.prepare = realPrepare;
    expect(placed).toBe(true);
    expect(res.status).toBe(200);
    expect(await strayInCart()).toBe(0);
    const item = res.data.items[0];
    expect(item.status).toBe("in_cart");
    expect(item.orderId).not.toBe(cart.id);
    expect(item.orderStatus).toBe("cart");
    const carts = (await call("GET", "/orders?view=carts", admin)).data;
    expect(carts.map((c: any) => c.items.map((i: any) => i.id))).toEqual([[r2.items[0].id]]);
  });

  it("a refused Mark ordered changes no quantities", async () => {
    const r1 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const r2 = (await call("POST", "/requests", other, { items: [{ ...kraken, qty: 5 }] })).data;
    const id = r1.items[0].id;

    // An approval lands after placeOrder read the cart: the order is refused, and so is the new quantity.
    const realBatch = env.DB.batch.bind(env.DB);
    let raced = false;
    env.DB.batch = async (stmts: any[]) => {
      if (!raced) {
        raced = true;
        await decideItem(env, adminActor, r2.items[0].id, "approve");
      }
      return realBatch(stmts);
    };
    const res = await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", itemIds: [id], items: [{ id, qty: 4 }] });
    env.DB.batch = realBatch;
    expect(res.status).toBe(409);
    expect(res.data.message).toBe(CHANGED);
    const row = await env.DB.prepare("SELECT qty, requested_qty, status FROM purchase_items WHERE id = ?1").bind(id).first();
    expect(row).toEqual({ qty: 2, requested_qty: null, status: "in_cart" });

    // With the list as it is now, the quantity change goes through with the order.
    const ok = await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", itemIds: [id, r2.items[0].id], items: [{ id, qty: 4 }] });
    expect(ok.status).toBe(200);
    expect(ok.data.status).toBe("ordered");
    expect(await env.DB.prepare("SELECT qty, requested_qty, status FROM purchase_items WHERE id = ?1").bind(id).first()).toEqual({ qty: 4, requested_qty: 2, status: "ordered" });
    expect(ok.data.totalCents).toBe(21799 * 9);
  });

  it("Approve all never puts an item on a cart that was just marked ordered", async () => {
    const r1 = (await call("POST", "/requests", student, { items: [kraken] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const r2 = (await call("POST", "/requests", other, { items: [{ ...kraken, qty: 5 }] })).data;

    // The cart is placed after Approve all found it open and before its batch runs.
    const realBatch = env.DB.batch.bind(env.DB);
    let placed = false;
    env.DB.batch = async (stmts: any[]) => {
      if (!placed && stmts.length > 1) {
        placed = true;
        await env.DB.exec(`UPDATE purchase_items SET status = 'ordered' WHERE order_id = '${cart.id}' AND status = 'in_cart'`);
        await env.DB.exec(`UPDATE purchase_orders SET status = 'ordered', placed_at = ${Date.now()} WHERE id = '${cart.id}'`);
      }
      return realBatch(stmts);
    };
    const res = await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    env.DB.batch = realBatch;
    expect(placed).toBe(true);
    expect(res.status).toBe(409);
    expect(await strayInCart()).toBe(0);
    expect((await env.DB.prepare("SELECT status FROM purchase_items WHERE id = ?1").bind(r2.items[0].id).first()).status).toBe("pending");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_log WHERE entity_id = ?1 AND action = 'approved'").bind(r2.items[0].id).first()).n).toBe(0);

    // Trying again opens a new cart.
    const again = await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    expect(again.status).toBe(200);
    expect(again.data.items[0].status).toBe("in_cart");
    expect(again.data.items[0].orderId).not.toBe(cart.id);
    expect(await strayInCart()).toBe(0);
  });

  it("is off by default and its jobs run quietly when on", async () => {
    expect(appEnabled(testConfig(), "purchases")).toBe(false);
    const summary = await runScheduledJobs(env, new Date(), [purchasesApp]);
    // (The shared roster steps call Slack, which isn't stubbed here.)
    expect(summary.errors.filter((e) => e.startsWith("purchases"))).toEqual([]);
  });
});

describe("store vendor keys stored before #40 (migration 0023)", () => {
  const MIGRATION = readFileSync(join(__dirname, "..", "migrations", "0023_store_vendor_keys.sql"), "utf8");
  const human = { kind: "google" as const, id: ADMIN, name: "Ada Admin", role: "admin" as const };

  it("rewrites old store keys, merges carts that become one store, and leaves supported vendors alone", async () => {
    const env = makeEnv();
    const cfg = cfgOf(PURCHASES_YAML);
    await seedConfig(env, PURCHASES_YAML);
    const t = 1_760_000_000_000;
    const order = (id: string, key: string, name: string, status: string, created: number) =>
      env.DB.prepare("INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)").bind(id, key, name, status, created).run();
    await env.DB.prepare("INSERT INTO purchase_requests (id, requester_kind, requester_id, created_at, updated_at) VALUES ('pr_old', 'google', 'x', ?1, ?1)").bind(t).run();
    const item = (id: string, key: string, name: string, orderId: string | null, status: string) =>
      env.DB.prepare(
        "INSERT INTO purchase_items (id, request_id, vendor_key, vendor_name, source, name, qty, status, order_id, created_at, updated_at) VALUES (?1, 'pr_old', ?2, ?3, 'manual', ?4, 1, ?5, ?6, ?7, ?7)",
      )
        .bind(id, key, name, `part ${id}`, status, orderId, t)
        .run();
    // Written with the old storeKey: three open carts that are all Amazon, one Lowe's cart, a received order.
    await order("po_a1", "store:amazon-com", "Amazon.com", "cart", t);
    await order("po_a2", "store:amazon", "Amazon", "cart", t + 1);
    await order("po_a3", "store:www-amazon-com", "www.amazon.com", "cart", t + 2);
    await order("po_l", "store:lowes-com", "lowes.com", "cart", t);
    await order("po_hd", "store:home-depot", "Home Depot", "cart", t);
    await order("po_wcp", "wcp", "WCP", "cart", t);
    await order("po_done", "store:amazon-com", "Amazon.com", "received", t);
    await item("pi_1", "store:amazon-com", "Amazon.com", "po_a1", "in_cart");
    await item("pi_2", "store:amazon", "Amazon", "po_a2", "in_cart");
    await item("pi_3", "store:www-amazon-com", "www.amazon.com", "po_a3", "in_cart");
    await item("pi_4", "store:lowes-com", "lowes.com", "po_l", "in_cart");
    await item("pi_5", "store:amazon-com", "Amazon.com", "po_done", "received");
    await item("pi_6", "store:amazon-com", "Amazon.com", null, "pending");
    await item("pi_7", "wcp", "WCP", "po_wcp", "in_cart");

    await env.DB.exec(MIGRATION);

    const orders = Object.fromEntries((await env.DB.prepare("SELECT id, vendor_key FROM purchase_orders").all()).results.map((r: any) => [r.id, r.vendor_key]));
    // The cart already on the new key keeps everything; the others stay, empty, on their old keys.
    expect(orders).toEqual({
      po_a1: "store:amazon-com",
      po_a2: "store:amazon",
      po_a3: "store:www-amazon-com",
      po_l: "store:lowes",
      po_hd: "store:home-depot",
      po_wcp: "wcp",
      po_done: "store:amazon",
    });
    const items = Object.fromEntries((await env.DB.prepare("SELECT id, vendor_key, order_id FROM purchase_items").all()).results.map((r: any) => [r.id, [r.vendor_key, r.order_id]]));
    expect(items).toEqual({
      pi_1: ["store:amazon", "po_a2"],
      pi_2: ["store:amazon", "po_a2"],
      pi_3: ["store:amazon", "po_a2"],
      pi_4: ["store:lowes", "po_l"],
      pi_5: ["store:amazon", "po_done"],
      pi_6: ["store:amazon", null],
      pi_7: ["wcp", "po_wcp"],
    });
    expect((await env.DB.prepare("SELECT name FROM sqlite_master WHERE name LIKE '\\_vendor\\_key%' ESCAPE '\\'").all()).results).toEqual([]);

    // Carts list one Amazon cart, and newly approved parts spelled either way land in it.
    const amazonCarts = async () => (await listOrders(env, "carts")).filter((o) => o.vendorKey.startsWith("store:amazon")).map((o) => [o.id, o.items.length]);
    expect(await amazonCarts()).toEqual([["po_a2", 3]]);
    await decideRequest(env, human, "pr_old", "approve"); // pi_6, typed as Amazon.com before
    const req = await createRequest(env, cfg, human, { items: [{ vendorKey: "other", storeName: "AMAZON.COM", source: "manual", name: "Velcro", unitPriceCents: 500, qty: 1 }] }, { verifyPrices: false });
    await decideRequest(env, human, req, "approve");
    expect(await amazonCarts()).toEqual([["po_a2", 5]]);
    // Running it again changes nothing.
    await env.DB.exec(MIGRATION);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_items WHERE order_id = 'po_a2'").first()).n).toBe(5);
  });

  it("an order stored under an old key is found by any spelling of the store", async () => {
    const env = makeEnv();
    const cfg = cfgOf(PURCHASES_YAML);
    await seedConfig(env, PURCHASES_YAML);
    await env.DB.prepare(
      "INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, vendor_order_no, placed_at, total_cents, created_at, updated_at) VALUES ('po_x', 'store:mcmaster-com', 'mcmaster.com', 'ordered', 'MM-1', 1, 100, 1, 1)",
    ).run();
    await env.DB.exec(MIGRATION);
    expect((await findDuplicateOrder(env, { vendorKey: resolveVendor(null, "McMaster.com")!.key, vendorOrderNo: "mm-1" }))?.id).toBe("po_x");
    expect((await findOrders(env, cfg, { vendorKey: "store:mcmaster-com" })).map((o) => o.id)).toEqual(["po_x"]);
    expect((await findOrders(env, cfg, { vendorKey: "mcmaster.com" })).map((o) => o.id)).toEqual(["po_x"]);
  });
});
