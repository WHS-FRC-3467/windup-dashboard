/** Windup Purchases: smaller findings from the review (#42): tags reseed, status guards, audit entries, Approve all quantities, CSV total, draft per person. */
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
import { updateRequest } from "../src/apps/purchases/ops";
import { seasonFor, type Actor } from "../src/apps/purchases/db";
import { getConfig } from "../src/config/load";
import { DateTime } from "luxon";
import { parseConfigYaml } from "../src/config/schema";
import { arrivedEdits, draftKey, emptyDraft, itemsArrived, itemsToCome, LEGACY_DRAFT_KEY, loadDraft, parseQty, partlyReceived, pendingQtyEdits, receivedEdits, saveDraft } from "../dashboard/src/apps/purchases/logic";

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

describe("purchases review findings (#42)", () => {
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
  const audits = async (action: string) =>
    (await env.DB.prepare("SELECT actor, detail FROM audit_log WHERE action = ?1 ORDER BY id").bind(action).all()).results.map((r: any) => ({ actor: r.actor, detail: JSON.parse(r.detail) }));
  const logs = async (entityId: string, action: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_log WHERE entity_id = ?1 AND action = ?2").bind(entityId, action).first()).n;

  let admin: string, viewer: string, student: string;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, YAML);
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 404)));
  });
  afterEach(() => vi.unstubAllGlobals());

  const zip = { vendorKey: "other", storeName: "Home Depot", source: "link", name: "Zip ties", url: "https://www.homedepot.com/p/1", unitPriceCents: 1000, qty: 10 };
  const tape = { vendorKey: "other", storeName: "Home Depot", source: "link", name: "Tape", url: "https://www.homedepot.com/p/2", unitPriceCents: 500, qty: 2 };

  it("starter tags are seeded once: renamed or merged ones don't come back", async () => {
    let tags = (await call("GET", "/meta", admin)).data.tags;
    expect(tags.map((t: any) => t.name)).toEqual(["Drivetrain", "Electrical"]);
    const dt = tags.find((t: any) => t.name === "Drivetrain");
    const el = tags.find((t: any) => t.name === "Electrical");
    await call("PATCH", `/tags/${dt.id}`, admin, { name: "Drive" });
    tags = (await call("GET", "/meta", admin)).data.tags;
    expect(tags.map((t: any) => t.name)).toEqual(["Drive", "Electrical"]);
    // Merged away (every config-made tag gone): still not re-added.
    await call("POST", `/tags/${el.id}/merge`, admin, { into: dt.id });
    await call("POST", `/tags/${dt.id}/merge`, admin, { into: (await call("POST", "/tags", admin, { name: "General" })).data.id });
    expect((await call("GET", "/meta", admin)).data.tags.map((t: any) => t.name)).toEqual(["General"]);
  });

  it("starter tags are still seeded when someone typed a tag before anyone listed them", async () => {
    await call("POST", "/tags", student, { name: "Shop" });
    expect((await call("GET", "/meta", student)).data.tags.map((t: any) => t.name)).toEqual(["Drivetrain", "Electrical", "Shop"]);
  });

  it("a paid reimbursement counts in the season it was paid in, not the one it was bought in", async () => {
    const cfg = await getConfig(env);
    const season = seasonFor(cfg);
    const day = (ms: number) => DateTime.fromMillis(ms, { zone: cfg.timezone }).toISODate()!;
    const boughtBefore = day(season.from - 3 * 86_400_000);
    const paidOn = day(season.from);
    const id = (await call("POST", "/reimbursements", student, { store: "Home Depot", purchasedOn: boughtBefore, amountCents: 4200, description: "Plywood" })).data.id;
    await call("POST", `/reimbursements/${id}/decide`, admin, { decision: "approve" });
    expect((await call("POST", `/reimbursements/${id}/paid`, admin, { paid_on: paidOn, account: "WHS" })).status).toBe(200);
    const sp = (await call("GET", "/spending", admin)).data;
    expect(sp.spentCents).toBe(4200);
    expect(sp.byMonth).toEqual([{ month: paidOn.slice(0, 7), spentCents: 4200 }]);
    // Paid before this season began: last season's money, even if it is still on the list.
    await env.DB.prepare("UPDATE purchase_reimbursements SET paid_on = ?2 WHERE id = ?1").bind(id, boughtBefore).run();
    expect((await call("GET", "/spending", admin)).data.spentCents).toBe(0);
  });

  it("a reimbursement is decided once, while submitted (also when two admins race)", async () => {
    const mk = async () => (await call("POST", "/reimbursements", student, { store: "Home Depot", purchasedOn: "2026-11-01", amountCents: 2599, description: "Supplies" })).data.id;
    const a = await mk();
    await call("POST", `/reimbursements/${a}/decide`, admin, { decision: "deny", note: "no receipt" });
    const again = await call("POST", `/reimbursements/${a}/decide`, admin, { decision: "approve" });
    expect(again.status).toBe(409);
    expect(again.data.message).toBe("This reimbursement was already denied.");
    expect((await call("GET", "/my/reimbursements", student)).data.find((r: any) => r.id === a).status).toBe("denied");

    const b = await mk();
    await call("POST", `/reimbursements/${b}/decide`, admin, { decision: "approve" });
    await call("POST", `/reimbursements/${b}/paid`, admin, { paid_on: "2026-11-05", account: "WHS" });
    expect((await call("POST", `/reimbursements/${b}/decide`, admin, { decision: "deny" })).data.message).toBe("This reimbursement was already paid.");

    const c = await mk();
    const both = await Promise.all([
      call("POST", `/reimbursements/${c}/decide`, admin, { decision: "approve" }),
      call("POST", `/reimbursements/${c}/decide`, admin, { decision: "deny" }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await logs(c, "approved") + (await logs(c, "denied"))).toBe(1);
  });

  it("deny, unapprove and cancel happen once on a double click; a placed order's total drops once", async () => {
    const r = (await call("POST", "/requests", student, { items: [zip, tape] })).data;
    const [z, t] = r.items.map((i: any) => i.id);
    const deny = await Promise.all([call("POST", `/items/${t}/decide`, admin, { decision: "deny" }), call("POST", `/items/${t}/decide`, admin, { decision: "deny" })]);
    expect(deny.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await logs(t, "denied")).toBe(1);

    const approve = await Promise.all([call("POST", `/items/${z}/decide`, admin, { decision: "approve" }), call("POST", `/items/${z}/decide`, admin, { decision: "approve" })]);
    expect(approve.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await logs(z, "approved")).toBe(1);

    const un = await Promise.all([call("POST", `/items/${z}/unapprove`, admin), call("POST", `/items/${z}/unapprove`, admin)]);
    expect(un.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await logs(z, "removed_from_cart")).toBe(1);

    await call("POST", `/items/${z}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", viewer)).data[0];
    // A second line so the order stays open after one is cancelled.
    const r2 = (await call("POST", "/requests", student, { items: [{ ...zip, name: "Glue", url: "https://www.homedepot.com/p/3" }] })).data;
    await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    const placed = (await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD1", shippingCents: 500 })).data;
    expect(placed.totalCents).toBe(20000 + 500);
    const cancel = await Promise.all([call("POST", `/items/${z}/cancel`, admin, {}), call("POST", `/items/${z}/cancel`, admin, {})]);
    expect(cancel.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(await logs(z, "cancelled")).toBe(1);
    const after = (await call("GET", `/orders/${cart.id}`, viewer)).data;
    expect(after.totalCents).toBe(10000 + 500); // taken off once
    expect(after.status).toBe("ordered");
  });

  it("an edit that races an approval changes nothing (409) instead of adding items next to the approved one", async () => {
    const r = (await call("POST", "/requests", student, { title: "Before", items: [zip] })).data;
    const actor: Actor = { kind: "slack", id: "U01", name: "Sam Student", role: "student" };
    // The approval lands between updateRequest's check and its write.
    const real = env.DB.batch.bind(env.DB);
    let once = true;
    env.DB.batch = async (stmts: any[]) => {
      if (once) {
        once = false;
        await env.DB.prepare("UPDATE purchase_items SET status = 'in_cart' WHERE request_id = ?1").bind(r.id).run();
      }
      return real(stmts);
    };
    const parsed = parseConfigYaml(YAML);
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    await expect(updateRequest(env, parsed.config, actor, r.id, { title: "After", items: [tape] } as any)).rejects.toThrow(/already decided/);
    env.DB.batch = real;
    const now = (await call("GET", `/requests/${r.id}`, viewer)).data;
    expect(now.title).toBe("Before");
    expect(now.items.map((i: any) => [i.name, i.status])).toEqual([["Zip ties", "in_cart"]]);
  });

  it("Approve all approves with the quantities edited on the page, all or nothing", async () => {
    const r = (await call("POST", "/requests", student, { items: [zip, tape] })).data;
    const [z, t] = r.items.map((i: any) => i.id);
    // Bad input changes nothing.
    expect((await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", items: [{ id: z, qty: 0 }] })).status).toBe(400);
    expect((await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", items: [{ id: z, qty: 2.5 }] })).status).toBe(400);
    expect((await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", items: [{ id: "pi_nope", qty: 4 }] })).status).toBe(400);
    expect((await call("POST", `/requests/${r.id}/decide`, viewer, { decision: "approve", items: [{ id: z, qty: 4 }] })).status).toBe(403);
    expect((await call("GET", `/requests/${r.id}`, viewer)).data.items.map((i: any) => [i.status, i.qty])).toEqual([
      ["pending", 10],
      ["pending", 2],
    ]);

    const d = (await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", items: [{ id: z, qty: 4 }, { id: t, qty: 2 }] })).data;
    expect(d.items.map((i: any) => [i.status, i.qty, i.requestedQty])).toEqual([
      ["in_cart", 4, 10],
      ["in_cart", 2, null],
    ]);
    const cart = (await call("GET", "/orders?view=carts", viewer)).data[0];
    expect(cart.estimatedCents).toBe(4 * 1000 + 2 * 500);
    const [audit] = await audits("purchases.request.approve");
    expect(audit.detail).toEqual({ request: r.id, items: 2, quantities: [{ id: z, name: "Zip ties", from: 10, to: 4 }] });

    // An item already decided: nothing is changed.
    const r2 = (await call("POST", "/requests", student, { items: [zip, tape] })).data;
    await call("POST", `/items/${r2.items[1].id}/decide`, admin, { decision: "deny" });
    expect((await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve", items: [{ id: r2.items[0].id, qty: 3 }, { id: r2.items[1].id, qty: 1 }] })).status).toBe(409);
    expect((await call("GET", `/requests/${r2.id}`, viewer)).data.items[0]).toMatchObject({ status: "pending", qty: 10 });
  });

  it("receiving refuses counts that aren't whole numbers of 0 or more", async () => {
    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Home Depot", orderedOn: "2026-11-16", lines: [{ name: "Bolts", qty: 5, unitPriceCents: 100 }], received: false })).data;
    const id = o.items[0].id;
    for (const qty of [null, 1.5, -1, "3"]) expect((await call("POST", `/orders/${o.id}/receive`, admin, { items: [{ id, qty }] })).status).toBe(400);
    // NaN can't travel in JSON: it arrives as null and is refused above.
    expect(JSON.parse(JSON.stringify({ qty: NaN })).qty).toBeNull();
    expect((await call("GET", `/orders/${o.id}`, viewer)).data.items[0].receivedQty).toBe(0);
    expect((await call("POST", `/orders/${o.id}/receive`, admin, { items: [{ id, qty: 2 }] })).status).toBe(200);
  });

  it("admin actions without an audit entry now have one", async () => {
    const r = (await call("POST", "/requests", student, { items: [zip] })).data;
    const z = r.items[0].id;
    await call("POST", `/items/${z}/decide`, admin, { decision: "approve" });
    await call("POST", `/items/${z}/unapprove`, admin);
    expect(await audits("purchases.item.unapprove")).toEqual([{ actor: ADMIN, detail: { item: z, request: r.id } }]);

    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Home Depot", orderedOn: "2026-11-16", lines: [{ name: "Bolts", qty: 5, unitPriceCents: 100 }], received: false })).data;
    const s = (await call("POST", `/orders/${o.id}/shipments`, admin, { tracking_no: "1Z999AA10123456784" })).data.shipments[0];
    await call("PATCH", `/shipments/${s.id}`, admin, { status: "in_transit" });
    expect(await audits("purchases.shipment.edit")).toEqual([{ actor: ADMIN, detail: { shipment: s.id, order: o.id, fields: ["status"] } }]);
    await call("DELETE", `/shipments/${s.id}`, admin);
    expect(await audits("purchases.shipment.delete")).toEqual([{ actor: ADMIN, detail: { shipment: s.id, order: o.id } }]);
    await call("POST", `/orders/${o.id}/receive`, admin, { all: true });
    expect(await audits("purchases.order.receive")).toEqual([{ actor: ADMIN, detail: { order: o.id, all: true } }]);

    const tag = (await call("GET", "/meta", admin)).data.tags[0];
    await call("PATCH", `/tags/${tag.id}`, admin, { color: "#4f9dff" });
    expect(await audits("purchases.tag.edit")).toEqual([{ actor: ADMIN, detail: { tag: tag.id, color: "#4f9dff" } }]);
  });

  it("the spending CSV adds up to the page, also for an order with no ordered items", async () => {
    const o = (await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Home Depot", orderedOn: "2026-11-16", lines: [{ name: "Bolts", qty: 5, unitPriceCents: 100 }], shippingCents: 700, received: false })).data;
    await call("POST", "/orders/past", admin, { account: "WHS", storeName: "Amazon", orderedOn: "2026-11-17", lines: [{ name: "Tape", qty: 1, unitPriceCents: 300 }], received: true });
    // Its lines are no longer ordered (e.g. edited by hand), but the order still counts.
    await env.DB.prepare("UPDATE purchase_items SET status = 'cancelled' WHERE order_id = ?1").bind(o.id).run();
    const page = (await call("GET", "/spending", viewer)).data;
    expect(page.spentCents).toBe(500 + 700 + 300);
    const csv = String((await call("GET", "/spending.csv", viewer)).data).trim().split("\n").slice(1);
    const amounts = csv.map((line) => Number(line.match(/,"?(\d+\.\d{2})"?,/)![1]));
    expect(Math.round(amounts.reduce((a, b) => a + b, 0) * 100)).toBe(page.spentCents);
    expect(csv.some((l) => l.includes("Order total (no ordered items)"))).toBe(true);
  });
});

describe("dashboard helpers (#42)", () => {
  it("reads typed quantities strictly", () => {
    expect(parseQty("4", 1, 10)).toBe(4);
    expect(parseQty(" 0 ", 0, 5)).toBe(0);
    for (const bad of ["", "abc", "1.5", "-1", "1e3", "NaN", "11", undefined]) expect(parseQty(bad, 0, 10)).toBeNull();
    expect(pendingQtyEdits([{ id: "a", qty: 10 }, { id: "b", qty: 2 }], { a: "4", b: "2" })).toEqual({ ok: true, items: [{ id: "a", qty: 4 }] });
    expect(pendingQtyEdits([{ id: "a", qty: 10 }], { a: "" }).ok).toBe(false);
    const r = receivedEdits([{ id: "a", qty: 5, receivedQty: 0 }, { id: "b", qty: 2, receivedQty: 1 }], { a: "x", b: "2" });
    expect(r.ok).toBe(false);
    expect([...r.bad]).toEqual(["a"]);
    expect(r.items).toEqual([{ id: "b", qty: 2 }]);
    expect(receivedEdits([{ id: "a", qty: 5, receivedQty: 0 }], { a: "9" }).ok).toBe(false);
  });

  it("splits a partly received order: what arrived for History, the rest for Tracking", () => {
    // "Arrived now" adds to what was already received, up to what is still to come.
    const a = arrivedEdits([{ id: "a", qty: 10, receivedQty: 4 }, { id: "b", qty: 2, receivedQty: 0 }, { id: "c", qty: 3, receivedQty: 0 }], { a: "6", b: "", c: "0" });
    expect(a).toMatchObject({ ok: true, items: [{ id: "a", qty: 10 }] });
    expect(arrivedEdits([{ id: "a", qty: 10, receivedQty: 4 }], { a: "7" }).ok).toBe(false);

    const line = (id: string, qty: number, receivedQty: number, status = "ordered") => ({ id, status, qty, receivedQty, unitPriceCents: 100, lineCents: qty * 100 });
    const items = [line("a", 10, 4), line("b", 2, 2, "received"), line("c", 3, 0), line("d", 1, 0, "cancelled")];
    expect(itemsToCome(items).map((i) => [i.id, i.toCome])).toEqual([["a", 6], ["c", 3]]);
    expect(itemsArrived(items).map((i) => [i.id, i.qty, i.orderedQty, i.lineCents])).toEqual([["a", 4, 10, 400], ["b", 2, 2, 200]]);
    expect(partlyReceived({ status: "ordered", items })).toBe(true);
    expect(partlyReceived({ status: "ordered", items: [line("c", 3, 0)] })).toBe(false);
    expect(partlyReceived({ status: "received", items: [line("b", 2, 2, "received")] })).toBe(false);
  });

  it("keeps the request draft per person and drops the old shared one", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      const ada = { kind: "staff", id: "ada@example.org" };
      const sam = { kind: "student", id: "U01" };
      expect(draftKey(ada)).not.toBe(draftKey(sam));
      expect(draftKey(ada)).toBe(draftKey({ kind: "staff", id: "ADA@example.org" }));
      expect(draftKey(ada)).not.toContain("@");
      store.set(LEGACY_DRAFT_KEY, JSON.stringify({ ...emptyDraft(), title: "someone else's" }));
      expect(loadDraft(ada)).toBeNull();
      expect(store.has(LEGACY_DRAFT_KEY)).toBe(false);
      saveDraft(ada, { ...emptyDraft(), title: "mine" });
      expect(loadDraft(ada)?.title).toBe("mine");
      expect(loadDraft(sam)).toBeNull();
      saveDraft(ada, null);
      expect(loadDraft(ada)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
