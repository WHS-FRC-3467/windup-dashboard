/** Windup Purchases (#41): 17TRACK lookups that keep failing back off and then stop; healthy ones keep going. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { purchasesApp } from "../src/apps/purchases/index";
import { MAX_TRACKING_FAILURES, pollShipments } from "../src/apps/purchases/tracking";
import { shipmentDto } from "../src/apps/purchases/db";

const YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
`;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

/** A fake 17TRACK. Numbers in `rejectRegister`/`rejectGet` are turned down; `registerDown`/`getDown` answer 503. */
function fake17track() {
  const w = {
    rejectRegister: new Set<string>(),
    rejectGet: new Set<string>(),
    registerDown: false,
    getDown: false,
    /** Every number sent, per endpoint, in order. */
    sent: { register: [] as string[], gettrackinfo: [] as string[] },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { number: string }[];
      const path = String(u).endsWith("/register") ? "register" : "gettrackinfo";
      w.sent[path].push(...body.map((b) => b.number));
      if (path === "register") {
        if (w.registerDown) return new Response("down", { status: 503 });
        const rejected = body.filter((b) => w.rejectRegister.has(b.number)).map((b) => ({ number: b.number, error: { code: -18019903, message: "The carrier can not be detected." } }));
        return json({ code: 0, data: { accepted: body.filter((b) => !w.rejectRegister.has(b.number)).map((b) => ({ number: b.number })), rejected } });
      }
      if (w.getDown) return new Response("down", { status: 503 });
      const rejected = body.filter((b) => w.rejectGet.has(b.number)).map((b) => ({ number: b.number, error: { code: -18019909, message: "No tracking information at this time." } }));
      const accepted = body
        .filter((b) => !w.rejectGet.has(b.number))
        .map((b) => ({ number: b.number, carrier: 100002, track_info: { latest_status: { status: "InTransit" }, latest_event: { time_iso: "2026-11-20T03:08:00Z", description: "On the way", location: "X" } } }));
      return json({ code: 0, data: { accepted, rejected } });
    }),
  );
  return w;
}

describe("17TRACK backoff", () => {
  let env: any;
  let t0: number;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  async function ship(no: string, opts: { registered?: 0 | 1; checkedAt?: number | null; failures?: number; retryAt?: number | null } = {}) {
    await env.DB.prepare(
      "INSERT INTO purchase_shipments (id, order_id, carrier, tracking_no, registered, checked_at, track_failures, track_retry_at, created_at) VALUES (?1, 'o1', 'ups', ?2, ?3, ?4, ?5, ?6, ?7)",
    )
      .bind(`ps-${no}`, no, opts.registered ?? 1, opts.checkedAt ?? null, opts.failures ?? 0, opts.retryAt ?? null, t0 - DAY)
      .run();
    return `ps-${no}`;
  }
  const row = (id: string) => env.DB.prepare("SELECT * FROM purchase_shipments WHERE id = ?1").bind(id).first();

  beforeEach(async () => {
    env = makeEnv({ SEVENTEENTRACK_API_KEY: "test-17track-key" });
    await seedConfig(env, YAML);
    t0 = Date.now();
    await env.DB.prepare("INSERT INTO purchase_orders (id, vendor_key, vendor_name, status, placed_at, created_at, updated_at) VALUES ('o1', 'wcp', 'WCP', 'ordered', ?1, ?1, ?1)").bind(t0 - DAY).run();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a rejected number moves checked_at, counts, and waits out the backoff; healthy ones are still polled", async () => {
    const w = fake17track();
    w.rejectGet.add("BAD1");
    const bad = await ship("BAD1");
    const good = await ship("GOOD1");
    expect(await pollShipments(env, t0)).toBe(1);
    expect(w.sent.gettrackinfo).toEqual(["BAD1", "GOOD1"]);
    expect(await row(bad)).toMatchObject({ checked_at: t0, track_failures: 1, track_retry_at: t0 + 5 * MIN, track_error_kind: "rejected", track_error: "No tracking information at this time." });
    expect(await row(good)).toMatchObject({ status: "in_transit", checked_at: t0, track_failures: 0 });

    // Not again until 5 minutes have passed.
    w.sent.gettrackinfo = [];
    await pollShipments(env, t0 + 4 * MIN);
    expect(w.sent.gettrackinfo).toEqual([]);
    await pollShipments(env, t0 + 5 * MIN);
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]); // GOOD1 waits for its 2 hours
    expect(await row(bad)).toMatchObject({ track_failures: 2, track_retry_at: t0 + 5 * MIN + HOUR });

    // Then 1 hour, then 1 day.
    w.sent.gettrackinfo = [];
    await pollShipments(env, t0 + 5 * MIN + HOUR - 1);
    expect(w.sent.gettrackinfo).toEqual([]);
    const t3 = t0 + 5 * MIN + HOUR;
    await pollShipments(env, t3);
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]);
    expect(await row(bad)).toMatchObject({ track_failures: 3, track_retry_at: t3 + DAY });
    w.sent.gettrackinfo = [];
    await pollShipments(env, t3 + DAY - 1);
    expect(w.sent.gettrackinfo).toEqual(["GOOD1"]);
  });

  it("stops after the limit and says so to staff", async () => {
    const w = fake17track();
    w.rejectGet.add("BAD1");
    const bad = await ship("BAD1");
    let now = t0;
    for (let k = 1; k <= MAX_TRACKING_FAILURES; k++) {
      await pollShipments(env, now);
      expect((await row(bad)).track_failures).toBe(k);
      now = (await row(bad)).track_retry_at;
    }
    expect(w.sent.gettrackinfo.length).toBe(MAX_TRACKING_FAILURES);
    await pollShipments(env, now + 10 * DAY);
    expect(w.sent.gettrackinfo.length).toBe(MAX_TRACKING_FAILURES);
    expect(shipmentDto(await row(bad)).trackingProblem).toEqual({ kind: "rejected", reason: "No tracking information at this time.", failures: MAX_TRACKING_FAILURES, stopped: true, retryAt: null });
  });

  it("a register call that throws counts as a failure and doesn't ask for its status", async () => {
    const w = fake17track();
    w.registerDown = true;
    const fresh = await ship("NEW1", { registered: 0 });
    const good = await ship("GOOD1");
    expect(await pollShipments(env, t0)).toBe(1);
    expect(w.sent.register).toEqual(["NEW1"]);
    expect(w.sent.gettrackinfo).toEqual(["GOOD1"]);
    expect(await row(fresh)).toMatchObject({ checked_at: t0, registered: 0, track_failures: 1, track_error_kind: "error", track_retry_at: t0 + 5 * MIN });
    expect(shipmentDto(await row(fresh)).trackingProblem).toMatchObject({ kind: "error", stopped: false, retryAt: t0 + 5 * MIN });
    expect((await row(good)).track_failures).toBe(0);
    await pollShipments(env, t0 + MIN);
    expect(w.sent.register).toEqual(["NEW1"]);
  });

  it("a register rejection counts as rejected and keeps the reason on the shipment", async () => {
    const w = fake17track();
    w.rejectRegister.add("ZZ999");
    const id = await ship("ZZ999", { registered: 0 });
    await pollShipments(env, t0);
    expect(w.sent.gettrackinfo).toEqual([]);
    expect(await row(id)).toMatchObject({ checked_at: t0, track_failures: 1, track_error_kind: "rejected" });
    expect((await row(id)).last_event).toMatch(/couldn't start: The carrier can not be detected/);
  });

  it("a gettrackinfo call that throws counts against every number in the batch", async () => {
    const w = fake17track();
    w.getDown = true;
    const a = await ship("A1");
    const b = await ship("B1");
    expect(await pollShipments(env, t0)).toBe(0);
    for (const id of [a, b]) expect(await row(id)).toMatchObject({ checked_at: t0, track_failures: 1, track_error_kind: "error", track_error: "17TRACK gettrackinfo HTTP 503" });
    await pollShipments(env, t0 + 2 * MIN);
    expect(w.sent.gettrackinfo).toEqual(["A1", "B1"]);
  });

  it("a success resets the count and returns to the 2-hour schedule", async () => {
    const w = fake17track();
    const id = await ship("BAD1", { checkedAt: t0 - HOUR, failures: 2, retryAt: t0 });
    await pollShipments(env, t0);
    expect(await row(id)).toMatchObject({ status: "in_transit", checked_at: t0, track_failures: 0, track_retry_at: null, track_error: null, track_error_kind: null });
    expect(shipmentDto(await row(id)).trackingProblem).toBeNull();
    await pollShipments(env, t0 + HOUR);
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]);
    await pollShipments(env, t0 + 2 * HOUR + 1);
    expect(w.sent.gettrackinfo).toEqual(["BAD1", "BAD1"]);
  });

  it("backed-off and stopped shipments don't use up the cron's 40-number budget", async () => {
    const w = fake17track();
    // 45 bad ones checked long ago, which the old query sorted first, and one healthy one.
    for (let k = 0; k < 45; k++) await ship(`BAD${k}`, { checkedAt: t0 - 10 * DAY, failures: k % 2 ? MAX_TRACKING_FAILURES : 2, retryAt: t0 + HOUR });
    await ship("GOOD1", { checkedAt: t0 - 3 * HOUR });
    expect(await pollShipments(env, t0)).toBe(1);
    expect(w.sent.gettrackinfo).toEqual(["GOOD1"]);
  });

  it("Refresh tracking retries a stopped shipment, and a success resumes polling", async () => {
    const w = fake17track();
    const id = await ship("BAD1", { checkedAt: t0 - DAY, failures: MAX_TRACKING_FAILURES, retryAt: t0 - HOUR });
    await env.DB.prepare("UPDATE purchase_shipments SET track_error_kind = 'rejected', track_error = 'nope' WHERE id = ?1").bind(id).run();
    await pollShipments(env, t0);
    expect(w.sent.gettrackinfo).toEqual([]);

    const sid = `google-${testConfig().access.admins[0]}`;
    await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'Ada', ?3, ?4)").bind(sid, testConfig().access.admins[0], t0, t0 + DAY).run();
    const res = await app.request(`/api/purchases/shipments/${id}/refresh`, { method: "POST", headers: { cookie: `att_dash=${sid}`, "content-type": "application/json" }, body: "{}" }, env);
    expect(res.status).toBe(200);
    const s = ((await res.json()) as any).shipments.find((x: any) => x.id === id);
    expect(s).toMatchObject({ status: "in_transit", trackingProblem: null });
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]);
    // Back on the normal schedule.
    await pollShipments(env, Date.now() + 2 * HOUR + 1);
    expect(w.sent.gettrackinfo).toEqual(["BAD1", "BAD1"]);
  });

  it("a manual refresh that fails again keeps it stopped", async () => {
    const w = fake17track();
    w.rejectGet.add("BAD1");
    const id = await ship("BAD1", { failures: MAX_TRACKING_FAILURES, retryAt: t0 - HOUR });
    const { refreshShipments } = await import("../src/apps/purchases/tracking");
    await refreshShipments(env, [await row(id)], t0);
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]);
    expect(shipmentDto(await row(id)).trackingProblem).toMatchObject({ stopped: true, failures: MAX_TRACKING_FAILURES + 1 });
    await pollShipments(env, t0 + 10 * DAY);
    expect(w.sent.gettrackinfo).toEqual(["BAD1"]);
  });

  it("editing the carrier or number clears the backoff so the next poll tries again", async () => {
    const w = fake17track();
    const id = await ship("BAD1", { checkedAt: t0 - DAY, failures: MAX_TRACKING_FAILURES, retryAt: t0 - HOUR });
    const { updateShipment } = await import("../src/apps/purchases/ops");
    await updateShipment(env, { kind: "google", id: testConfig().access.admins[0], name: "Ada", role: "admin" }, id, { trackingNo: "1Z999AA10123456784" });
    expect(await row(id)).toMatchObject({ registered: 0, checked_at: null, track_failures: 0, track_retry_at: null, track_error_kind: null });
    await pollShipments(env, Date.now());
    expect(w.sent.register).toEqual(["1Z999AA10123456784"]);
    expect(w.sent.gettrackinfo).toEqual(["1Z999AA10123456784"]);
  });
});
