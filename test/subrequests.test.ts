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
import { createRequest, decideRequest } from "../src/apps/purchases/ops";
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

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
