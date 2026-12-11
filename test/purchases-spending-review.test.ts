/** Windup Purchases (#40): orders under Needs review still count as spent, and Spending shows how much of Spent they are. */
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
import { spendingFor } from "../src/apps/purchases/spending";
import { purchasesMcpTools } from "../src/apps/purchases/mcp";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  budget: { season_total: 5000, season_start: "06-01" }
  accounts: [WHS, FIRST]
`;

function cfgOf(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("spending: the part awaiting review (#40)", () => {
  let env: any;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  async function session(subject: string, name: string) {
    const id = `google-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, ?3, ?4, ?5)")
      .bind(id, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return `att_dash=${id}`;
  }
  async function call(method: string, path: string, cookie: string, body?: unknown) {
    const res = await app.request(`/api/purchases${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* csv */
    }
    return { status: res.status, data };
  }
  const past = (store: string, orderedOn: string, account: string, unitPriceCents: number, extra: Record<string, unknown> = {}) =>
    call("POST", "/orders/past", admin, { account, storeName: store, orderedOn, lines: [{ name: `${store} part`, qty: 2, unitPriceCents }], received: false, ...extra });
  const flag = (id: string) => env.DB.prepare("UPDATE purchase_orders SET needs_review = 1 WHERE id = ?1").bind(id).run();

  let admin: string, viewer: string;
  beforeEach(async () => {
    // A fixed "today" in the 2026-27 season, so the season filter doesn't depend on when this runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T12:00:00Z"));
    env = makeEnv();
    await seedConfig(env, YAML);
    admin = await session(ADMIN, "Ada Admin");
    viewer = await session(VIEWER, "Vic Viewer");
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 404)));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("counts as spent, is shown as a part of Spent (season and per account), and clears after Looks right", async () => {
    const a = (await past("Home Depot", "2026-11-16", "WHS", 1000, { shippingCents: 794, taxCents: 600 })).data;
    await past("Amazon", "2026-11-17", "FIRST", 300);
    // Last season: not counted in Spent, so not in the awaiting-review part either.
    const old = (await past("Lowes", "2025-11-16", "WHS", 5000)).data;
    const cfg = cfgOf(YAML);

    const before = await spendingFor(env, cfg);
    expect(before.awaitingReviewCents).toBe(0);
    expect(before.awaitingReviewOrders).toBe(0);

    await flag(a.id);
    await flag(old.id);
    const s = await spendingFor(env, cfg);
    // Totals are unchanged by the flag.
    expect(s.spentCents).toBe(before.spentCents);
    expect(s.remainingCents).toBe(before.remainingCents);
    // The awaiting part is exactly what that order adds to Spent (2 x $10 + $7.94 shipping + $6 tax).
    expect(s.awaitingReviewCents).toBe(2000 + 794 + 600);
    expect(s.awaitingReviewOrders).toBe(1);
    expect(s.spentCents).toBe(2000 + 794 + 600 + 600);
    expect(s.byAccount.find((r) => r.label === "WHS")).toMatchObject({ spentCents: 3394, awaitingReviewCents: 3394 });
    expect(s.byAccount.find((r) => r.label === "FIRST")).toMatchObject({ spentCents: 600, awaitingReviewCents: 0 });

    // The page's JSON has it too; the CSV marks the order's lines and still adds up to the page.
    const page = (await call("GET", "/spending", viewer)).data;
    expect(page).toMatchObject({ awaitingReviewCents: 3394, awaitingReviewOrders: 1 });
    const csv = String((await call("GET", "/spending.csv", viewer)).data).trim().split("\n").slice(1);
    const amounts = csv.map((line) => Number(line.match(/,"?(\d+\.\d{2})"?,/)![1]));
    expect(Math.round(amounts.reduce((x, y) => x + y, 0) * 100)).toBe(page.spentCents);
    expect(csv.filter((l) => l.includes("(awaiting review)"))).toHaveLength(1);
    expect(csv.find((l) => l.includes("(awaiting review)"))).toContain("Home Depot");

    // "Looks right" clears it; Spent stays the same.
    expect((await call("POST", `/orders/${a.id}/review`, admin)).status).toBe(200);
    const after = await spendingFor(env, cfg);
    expect(after.awaitingReviewCents).toBe(0);
    expect(after.awaitingReviewOrders).toBe(0);
    expect(after.spentCents).toBe(s.spentCents);
    expect(after.lines.some((l) => l.status.includes("awaiting review"))).toBe(false);
  });

  it("the connector's purchases_spending returns the awaiting-review amount and says so", async () => {
    const a = (await past("Home Depot", "2026-11-16", "WHS", 1000)).data;
    await flag(a.id);
    const cfg = cfgOf(YAML);
    const tool = purchasesMcpTools.find((t) => t.name === "purchases_spending")!;
    expect(tool.description).toMatch(/awaiting review/);
    const out: any = await tool.run({ env, cfg, caller: { email: VIEWER, name: "Vic", role: "mentor" }, waitUntil: () => {} } as any, tool.input.parse({}));
    expect(out).toMatchObject({ awaitingReviewCents: 2000, awaitingReviewOrders: 1, spentCents: 2000 });
    expect(out).not.toHaveProperty("lines");
  });

  it("an account row opens to its orders and reimbursements, which add up to the row (#account drill-down)", async () => {
    const a = (await past("Home Depot", "2026-11-16", "WHS", 1000, { shippingCents: 794, taxCents: 600 })).data;
    const b = (await past("Amazon", "2026-12-01", "whs", 300)).data; // old spelling lands on WHS
    await past("Lowes", "2026-11-20", "FIRST", 700);
    await past("Lowes", "2025-11-16", "WHS", 5000); // last season: not listed
    await flag(b.id);
    const rid = (await call("POST", "/reimbursements", admin, { store: "Staples", purchasedOn: "2026-11-30", amountCents: 1250, description: "Poster board" })).data.id;
    await call("POST", `/reimbursements/${rid}/decide`, admin, { decision: "approve" });
    expect((await call("POST", `/reimbursements/${rid}/paid`, admin, { paid_on: "2026-12-02", account: "WHS" })).status).toBe(200);

    const page = (await call("GET", "/spending", viewer)).data;
    const whs = page.byAccount.find((r: any) => r.label === "WHS");
    const res = await call("GET", `/spending/accounts/${encodeURIComponent(whs.key)}`, viewer);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ key: whs.key, label: "WHS", spentCents: whs.spentCents });
    // Newest first; each carries what it adds to the row, and together they make the row's Spent.
    expect(res.data.orders.map((o: any) => [o.id, o.spentCents, o.needsReview])).toEqual([
      [b.id, 600, true],
      [a.id, 3394, false],
    ]);
    expect(res.data.reimbursements.map((r: any) => [r.id, r.spentCents])).toEqual([[rid, 1250]]);
    const sum = [...res.data.orders, ...res.data.reimbursements].reduce((n: number, x: any) => n + x.spentCents, 0);
    expect(sum).toBe(whs.spentCents);

    // "No account" only exists when something has no account; an unknown key is a 404 too.
    const empty = await call("GET", "/spending/accounts/none", viewer);
    expect(empty.status).toBe(404);
    const first = page.byAccount.find((r: any) => r.label === "FIRST");
    expect((await call("GET", `/spending/accounts/${encodeURIComponent(first.key)}`, viewer)).data.orders).toHaveLength(1);
    expect((await call("GET", "/spending/accounts/account%3Anope", viewer)).status).toBe(404);
  });
});
