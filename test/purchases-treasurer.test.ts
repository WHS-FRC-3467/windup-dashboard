/** Windup Purchases, Treasurer tab: budget categories, month-end report, Booster approvals, WHS purchase orders. */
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
import { boosterStatus, firstCategory, monthRange, splitCategory, tagCategory } from "../src/apps/purchases/treasurer";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { peopleInYaml, withoutPeople } from "../src/config/people";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const ADMIN2 = "second-admin@team3467.org";

function yamlWith(extra = "") {
  return `${TEST_CONFIG_YAML.replace("admins: [admin@team3467.org]", `admins: [admin@team3467.org, ${ADMIN2}]`)}
hub:
  apps:
    purchases: { enabled: true }
purchases:
  budget: { season_total: 5000, season_start: "06-01" }
  accounts: [WHS, 4H, BOOSTERS]
  tags: [Drivetrain, Tools, Outreach]
${extra}`;
}

function cfgOf(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("Treasurer tab", () => {
  let env: any;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return kind === "google" ? `att_dash=${id}` : `att_student=${id}`;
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
  const past = (store: string, orderedOn: string, account: string, lines: Array<{ name: string; qty: number; unitPriceCents: number }>, extra: Record<string, unknown> = {}) =>
    call("POST", "/orders/past", admin, { account, storeName: store, orderedOn, lines, received: true, ...extra });

  let admin: string, admin2: string, viewer: string, student: string;
  async function setup(extra = "") {
    env = makeEnv();
    await seedConfig(env, yamlWith(extra));
    admin = await session("google", ADMIN, "Ada Admin");
    admin2 = await session("google", ADMIN2, "Bo Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
  }

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 404)));
    await setup();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("maps tags to categories: defaults for starter tags, admin overrides, Settings order wins", () => {
    const cfg = cfgOf(yamlWith());
    expect(tagCategory(cfg, { name: "Drivetrain", budget_category: null })).toEqual({ category: "Parts (Robot)", isDefault: true });
    expect(tagCategory(cfg, { name: "Outreach", budget_category: null })).toEqual({ category: null, isDefault: false });
    expect(tagCategory(cfg, { name: "Drivetrain", budget_category: "" })).toEqual({ category: null, isDefault: false });
    expect(tagCategory(cfg, { name: "Outreach", budget_category: "operational: marketing and printing" }).category).toBe("Operational: Marketing and Printing");
    expect(firstCategory(cfg, ["Tools: Tools", null, "Parts (Robot)"])).toBe("Parts (Robot)");
    expect(splitCategory("Tools: Safety Gear")).toEqual(["Tools", "Safety Gear"]);
    expect(splitCategory("Parts (Robot)")).toEqual(["Parts (Robot)", ""]);
    // First week of a month: last month by default.
    expect(monthRange(cfg, null, Date.parse("2026-12-03T15:00:00Z")).month).toBe("2026-11");
    expect(monthRange(cfg, null, Date.parse("2026-12-15T15:00:00Z")).month).toBe("2026-12");
    expect(() => monthRange(cfg, "2026-13")).toThrow();
  });

  it("builds the month-end report by account and category, with CSVs that add up", async () => {
    // Two requests (different tags) in one Amazon cart, placed this month with shipping.
    const item = (name: string, cents: number) => ({ source: "manual", storeName: "Amazon", name, unitPriceCents: cents, qty: 1 });
    const r1 = (await call("POST", "/requests", admin, { newTags: ["Drivetrain"], items: [item("Bearing", 3000)] })).data;
    const r2 = (await call("POST", "/requests", admin, { newTags: ["Tools"], items: [item("Drill", 1000)] })).data;
    await call("POST", `/requests/${r1.id}/decide`, admin, { decision: "approve" });
    await call("POST", `/requests/${r2.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    const placed = (await call("POST", `/orders/${cart.id}/place`, admin, { account: "4H", vendorOrderNo: "A-1", shippingCents: 400, taxCents: 0 })).data;
    expect(placed.totalCents).toBe(4400);

    // A recorded order with an Outreach tag (no default: Uncategorized), and one last month.
    const flyers = (await past("Staples", "2026-12-02", "WHS", [{ name: "Flyers", qty: 1, unitPriceCents: 2500 }], { newTags: ["Outreach"] })).data;
    await past("Staples", "2026-11-20", "WHS", [{ name: "Old", qty: 1, unitPriceCents: 999 }]);
    // A reimbursement paid this month, and one still owed.
    const paid = (await call("POST", "/reimbursements", viewer, { store: "Lowes", purchasedOn: "2026-11-28", amountCents: 1250, description: "Plywood", newTags: ["Tools"] })).data;
    await call("POST", `/reimbursements/${paid.id}/decide`, admin, { decision: "approve" });
    await call("POST", `/reimbursements/${paid.id}/paid`, admin, { paid_on: "2026-12-05", account: "WHS" });
    await call("POST", "/reimbursements", viewer, { store: "Target", purchasedOn: "2026-12-10", amountCents: 700, description: "Snacks" });

    let d = (await call("GET", "/treasurer/month-end?month=2026-12", viewer)).data;
    expect(d.label).toBe("December 2026");
    expect(d.totalCents).toBe(4400 + 2500 + 1250);
    // The Amazon order is split by item cost into two categories; its lines add up to its total.
    const amazon = d.lines.filter((l: any) => l.ref === placed.id);
    expect(amazon.map((l: any) => [l.category, l.cents])).toEqual([
      ["Parts (Robot)", 3300],
      ["Tools: Tools", 1100],
    ]);
    expect(amazon[0]).toMatchObject({ account: "4H", payee: "Amazon", reference: "A-1", categoryFrom: "tags" });
    expect(d.uncategorizedCents).toBe(2500);
    expect(d.byCategory.map((c: any) => c.category)).toEqual(["Parts (Robot)", "Tools: Tools", "Uncategorized"]);
    expect(d.byCategory.find((c: any) => c.category === "Tools: Tools").byAccount).toEqual({ "4H": 1100, WHS: 1250 });
    expect(d.byAccount.map((a: any) => a.account)).toEqual(["WHS", "4H"]);
    expect(d.owed).toHaveLength(1);
    expect(d.owed[0]).toMatchObject({ store: "Target", amountCents: 700, status: "submitted" });

    // An admin puts the Outreach order under a category; mentors can't.
    expect((await call("PATCH", `/treasurer/orders/${flyers.id}/category`, viewer, { category: "Operational: Marketing and Printing" })).status).toBe(403);
    expect((await call("PATCH", `/treasurer/orders/${flyers.id}/category`, admin, { category: "Nope" })).status).toBe(400);
    expect((await call("PATCH", `/treasurer/orders/${flyers.id}/category`, admin, { category: "operational: marketing and printing" })).status).toBe(200);
    d = (await call("GET", "/treasurer/month-end?month=2026-12", viewer)).data;
    expect(d.uncategorizedCents).toBe(0);
    expect(d.lines.find((l: any) => l.ref === flyers.id)).toMatchObject({ category: "Operational: Marketing and Printing", categoryFrom: "order" });

    // Mapping a tag moves its spending; "Uncategorized" turns a default off; null resets it.
    const tags = (await call("GET", "/treasurer/categories", viewer)).data.tags;
    const tools = tags.find((t: any) => t.name === "Tools");
    expect(tools).toMatchObject({ category: "Tools: Tools", isDefault: true, custom: false });
    let cats = (await call("PATCH", `/treasurer/tags/${tools.id}/category`, admin, { category: "Tools: Other" })).data;
    expect(cats.tags.find((t: any) => t.name === "Tools")).toMatchObject({ category: "Tools: Other", isDefault: false, custom: true });
    cats = (await call("PATCH", `/treasurer/tags/${tools.id}/category`, admin, { category: "Uncategorized" })).data;
    expect(cats.tags.find((t: any) => t.name === "Tools").category).toBeNull();
    cats = (await call("PATCH", `/treasurer/tags/${tools.id}/category`, admin, { category: null })).data;
    expect(cats.tags.find((t: any) => t.name === "Tools").category).toBe("Tools: Tools");

    // CSVs: the lines add up to the total, and the summary's total row matches.
    const lines = String((await call("GET", "/treasurer/month-end.csv?month=2026-12", viewer)).data).replace(/^﻿/, "").trim().split(/\r?\n/);
    expect(lines[0]).toBe("Date,Source,Type,Category,Subcategory,Vendor / payee,Description,Amount,Order # / ref,Kind,Check");
    const amounts = lines.slice(1).map((l) => Number(l.match(/,(\d+\.\d{2}),/)![1]));
    expect(Math.round(amounts.reduce((a, b) => a + b, 0) * 100)).toBe(d.totalCents);
    expect(lines.some((l) => l.includes(",Tools,Tools,"))).toBe(true);
    const summary = String((await call("GET", "/treasurer/month-end.csv?month=2026-12&layout=summary", viewer)).data).replace(/^﻿/, "").trim().split(/\r?\n/);
    expect(summary[0]).toBe("Type,Category,Subcategory,WHS,4H,Total");
    expect(summary.at(-1)).toBe("Total,,,37.50,44.00,81.50");

    // Students never see it.
    expect((await call("GET", "/treasurer/month-end", student)).status).toBe(403);

    // The connector tool returns the same report.
    const tool = purchasesMcpTools.find((t) => t.name === "purchases_month_end")!;
    const out: any = await tool.run({ env, cfg: cfgOf(yamlWith()), caller: { email: VIEWER, name: "Vic", role: "mentor" }, waitUntil: () => {} } as any, tool.input.parse({ month: "2026-12" }));
    expect(out.totalCents).toBe(d.totalCents);
    expect(out.lines).toHaveLength(d.lines.length);
  });

  it("Booster requests need the President and the Treasurer (two people), and a Board vote when outside budget", async () => {
    expect(boosterStatus({ denied_at: null, board_vote: null, president_by: "a", treasurer_by: "b", outside_budget: 1 })).toEqual({ status: "needs_board", missing: ["Board vote"] });

    const order = (await past("Hotel", "2026-12-08", "BOOSTERS", [{ name: "DCMP deposit", qty: 1, unitPriceCents: 50000 }])).data;
    let b = (await call("GET", "/treasurer/boosters", admin)).data;
    expect(b.gaps).toEqual([expect.objectContaining({ kind: "order", id: order.id, cents: 50000, requestId: null })]);
    expect(b.openOffices).toEqual({ president: true, treasurer: true });
    expect(b.canSign).toEqual({ president: true, treasurer: true });
    let me = (await call("GET", "/treasurer/month-end?month=2026-12", admin)).data;
    expect(me.lines[0].boosterUnapproved).toBe(true);

    // Mentors can read but not create.
    expect((await call("POST", "/treasurer/boosters", viewer, { title: "x", amountCents: 100 })).status).toBe(403);
    expect((await call("POST", "/treasurer/boosters", admin, { title: "DCMP hotel", amountCents: 0 })).status).toBe(400);
    let r = (await call("POST", "/treasurer/boosters", admin, { title: "DCMP hotel", amountCents: 50000, outsideBudget: true })).data;
    expect(r).toMatchObject({ status: "waiting", missing: ["President", "Treasurer", "Board vote"] });
    r = (await call("PATCH", `/treasurer/boosters/${r.id}/link`, admin, { orderId: order.id })).data;
    expect(r.order).toMatchObject({ id: order.id, totalCents: 50000 });

    // No named signers: admins record each office; a mentor can't; one admin can't sign both.
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, viewer, { office: "president" })).status).toBe(403);
    r = (await call("POST", `/treasurer/boosters/${r.id}/sign`, admin, { office: "president" })).data;
    expect(r.president.by).toBe("Ada Admin");
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, admin, { office: "treasurer" })).status).toBe(409);
    r = (await call("POST", `/treasurer/boosters/${r.id}/sign`, admin2, { office: "treasurer" })).data;
    expect(r).toMatchObject({ status: "needs_board", missing: ["Board vote"] });
    expect((await call("GET", "/treasurer/boosters", admin)).data.gaps).toHaveLength(1);

    r = (await call("POST", `/treasurer/boosters/${r.id}/board`, admin, { vote: "approved", on: "2026-12-10", note: "7-0" })).data;
    expect(r).toMatchObject({ status: "approved", missing: [], board: { vote: "approved", on: "2026-12-10", note: "7-0" } });
    b = (await call("GET", "/treasurer/boosters", admin)).data;
    expect(b.gaps).toEqual([]);
    me = (await call("GET", "/treasurer/month-end?month=2026-12", admin)).data;
    expect(me.lines[0].boosterUnapproved).toBe(false);
    expect(me.boosterRequests.map((x: any) => x.id)).toEqual([r.id]);

    // A new amount clears every approval (they were for the old one).
    r = (await call("PATCH", `/treasurer/boosters/${r.id}`, admin, { amountCents: 60000 })).data;
    expect(r).toMatchObject({ status: "waiting", president: null, treasurer: null, board: null });
    // A note-only edit keeps them.
    await call("POST", `/treasurer/boosters/${r.id}/sign`, admin, { office: "president" });
    r = (await call("PATCH", `/treasurer/boosters/${r.id}`, admin, { description: "Two rooms" })).data;
    expect(r.president).not.toBeNull();

    // Another request can't cover the same order.
    const r2 = (await call("POST", "/treasurer/boosters", admin, { title: "Dup", amountCents: 100 })).data;
    expect((await call("PATCH", `/treasurer/boosters/${r2.id}/link`, admin, { orderId: order.id })).status).toBe(409);
    r = (await call("POST", `/treasurer/boosters/${r2.id}/deny`, admin, { denied: true, note: "duplicate" })).data;
    expect(r.status).toBe("denied");
    expect((await call("POST", `/treasurer/boosters/${r2.id}/sign`, admin, { office: "president" })).status).toBe(409);
    expect((await call("DELETE", `/treasurer/boosters/${r2.id}`, admin)).status).toBe(200);
  });

  it("named signers: only the named President and Treasurer may approve, mentors included", async () => {
    await setup(`  boosters:\n    accounts: [BOOSTERS]\n    presidents: [${VIEWER}]\n    treasurers: [${ADMIN2}]\n`);
    const r = (await call("POST", "/treasurer/boosters", admin, { title: "Insurance", amountCents: 120000 })).data;
    expect((await call("GET", "/treasurer/boosters", viewer)).data.canSign).toEqual({ president: true, treasurer: false });
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, admin, { office: "president" })).status).toBe(403);
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, viewer, { office: "treasurer" })).status).toBe(403);
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, viewer, { office: "president" })).status).toBe(200);
    const done = (await call("POST", `/treasurer/boosters/${r.id}/sign`, admin2, { office: "treasurer" })).data;
    expect(done).toMatchObject({ status: "approved", president: { by: "Vic Viewer" }, treasurer: { by: "Bo Admin" } });
    // The President takes theirs back; nobody else but an admin could.
    expect((await call("POST", `/treasurer/boosters/${r.id}/sign`, viewer, { office: "president", undo: true })).data.status).toBe("waiting");
  });

  it("keeps the Booster signers' emails out of the committed YAML", () => {
    const yaml = "purchases:\n  boosters:\n    accounts: [BOOSTERS]\n    presidents: [p@x.org]\n    treasurers: [t@x.org]\n";
    expect(peopleInYaml(yaml)).toMatchObject({ booster_presidents: ["p@x.org"], booster_treasurers: ["t@x.org"] });
    const pub = withoutPeople(yaml);
    expect(pub).not.toContain("@x.org");
    expect(pub).toContain("BOOSTERS");
  });

  it("tracks WHS purchase orders and lists the open ones on the month-end report", async () => {
    expect((await call("POST", "/treasurer/pos", viewer, { vendor: "WCP", description: "Gears", amountCents: 100, requestedOn: "2026-12-01" })).status).toBe(403);
    expect((await call("POST", "/treasurer/pos", admin, { vendor: "WCP", description: "Gears", amountCents: 100, requestedOn: "2026-12-01", account: "Nope" })).status).toBe(400);
    const po = (await call("POST", "/treasurer/pos", admin, { vendor: "West Coast Products", description: "Swerve modules", amountCents: 240000, requestedOn: "2026-11-20", account: "whs", category: "Parts (Robot)" })).data;
    expect(po).toMatchObject({ status: "requested", statusOn: "2026-11-20", account: "WHS", category: "Parts (Robot)", poNumber: null });
    const done = (await call("POST", "/treasurer/pos", admin, { vendor: "Bambu Lab", description: "Printer", amountCents: 99900, requestedOn: "2026-10-01", status: "paid" })).data;
    expect(done.statusOn).toBe("2026-12-15");

    // Still open at the end of December: listed. The paid one changed status in December: listed too.
    let me = (await call("GET", "/treasurer/month-end?month=2026-12", viewer)).data;
    expect(me.schoolPos.map((p: any) => p.vendor).sort()).toEqual(["Bambu Lab", "West Coast Products"]);
    me = (await call("GET", "/treasurer/month-end?month=2026-10", viewer)).data;
    expect(me.schoolPos.map((p: any) => p.vendor)).toEqual(["Bambu Lab"]);

    const edited = (await call("PATCH", `/treasurer/pos/${po.id}`, admin, { status: "approved", poNumber: "PO-4471" })).data;
    expect(edited).toMatchObject({ status: "approved", statusOn: "2026-12-15", poNumber: "PO-4471", vendor: "West Coast Products" });
    expect((await call("GET", "/treasurer/pos", viewer)).data.map((p: any) => p.id)).toEqual([po.id, done.id]);
    expect((await call("DELETE", `/treasurer/pos/${po.id}`, admin)).status).toBe(200);
    expect((await call("GET", "/treasurer/pos", viewer)).data).toHaveLength(1);
  });
});
