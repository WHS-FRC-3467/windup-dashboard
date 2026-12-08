/**
 * Windup Purchases requester DMs (#42): approved, denied, shipped and arrived, queued in the DM
 * outbox, and nothing at all while purchases.send_messages is off.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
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
import { drainDmOutbox } from "../src/slack/outbox";
import { parseConfigYaml } from "../src/config/schema";
import { getConfig } from "../src/config/load";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const yaml = (on: boolean | null) => `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
purchases:
${on === null ? "" : `  send_messages: ${on}\n`}  budget: { season_total: 5000, season_start: "06-01" }
`;

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

describe("purchases requester DMs (#42)", () => {
  let env: any;
  let slackCalls: Array<{ method: string; body: any }>;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
  }
  async function call(method: string, path: string, cookie: string, body?: unknown) {
    const res = await app.request(`/api/purchases${path}`, { method, headers: { "content-type": "application/json", cookie }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    return { status: res.status, data: (await res.json()) as any };
  }
  const slackUser = (id: string, email: string | null) =>
    env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?1, ?1, ?2, 0, 0, ?3)").bind(id, email, Date.now()).run();
  const queued = async () => (await env.DB.prepare("SELECT user_id, text, kind FROM dm_outbox ORDER BY id").all()).results as Array<{ user_id: string; text: string; kind: string }>;
  const clear = () => env.DB.prepare("DELETE FROM dm_outbox").run();

  let admin: string, viewer: string, student: string;
  async function world(on: boolean | null) {
    env = makeEnv();
    await seedConfig(env, yaml(on));
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
    await slackUser("U01", null);
    await slackUser("UADMIN", ADMIN);
    await slackUser("UVIEW", VIEWER);
    slackCalls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : input.url;
        if (url.startsWith("https://slack.com/api/")) {
          const method = url.slice("https://slack.com/api/".length);
          slackCalls.push({ method, body: JSON.parse(init?.body ?? "{}") });
          return json(method === "conversations.open" ? { ok: true, channel: { id: "D1" } } : { ok: true, ts: "1.1" });
        }
        return json({}, 404);
      }),
    );
  }
  afterEach(() => vi.unstubAllGlobals());

  const zip = { vendorKey: "other", storeName: "Home Depot", source: "link", name: "Zip <ties>", url: "https://www.homedepot.com/p/1", unitPriceCents: 1000, qty: 10 };
  const tape = { vendorKey: "other", storeName: "Home Depot", source: "link", name: "Tape", url: "https://www.homedepot.com/p/2", unitPriceCents: 500, qty: 2 };

  /** A student's request approved, denied, ordered, shipped and received. Returns the ids. */
  async function lifecycle() {
    const r = (await call("POST", "/requests", student, { items: [zip, tape] })).data;
    const [z, t] = r.items.map((i: any) => i.id);
    return { r, z, t };
  }

  it("a config that doesn't mention the setting has messages off", async () => {
    const parsed = parseConfigYaml(yaml(null));
    expect(parsed.ok && parsed.config.purchases.send_messages).toBe(false);
  });

  for (const on of [false, null] as const) {
    it(`send_messages ${on === null ? "not set" : "off"}: a whole request's life queues and sends nothing`, async () => {
      await world(on);
      const { r, z, t } = await lifecycle();
      await call("POST", `/items/${t}/decide`, admin, { decision: "deny", note: "We have these" });
      await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve" });
      const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
      expect((await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD1" })).status).toBe(200);
      expect((await call("POST", `/orders/${cart.id}/shipments`, admin, { tracking_no: "1Z999AA10123456784" })).status).toBe(200);
      expect((await call("POST", `/orders/${cart.id}/receive`, admin, { all: true })).status).toBe(200);
      expect((await call("GET", `/requests/${r.id}`, student)).data.items.find((i: any) => i.id === z).status).toBe("received");

      expect(await queued()).toEqual([]);
      await drainDmOutbox(env);
      expect(slackCalls).toEqual([]);
      expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_log").first()) as any).n).toBe(0);
    });
  }

  it("send_messages on: the requester hears about each step once, through the outbox", async () => {
    await world(true);
    const { r, z, t } = await lifecycle();

    await call("POST", `/items/${t}/decide`, admin, { decision: "deny", note: "We have *these*" });
    let q = await queued();
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ user_id: "U01", kind: "purchases" });
    expect(q[0].text).toContain("Not approved");
    expect(q[0].text).toContain("2 × Tape: We have these");
    expect(q[0].text).toContain(`/purchases/my?request=${r.id}`);
    await clear();

    // Approved with a smaller quantity: the DM says what was asked for, and escapes the name.
    await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve", items: [{ id: z, qty: 4 }] });
    q = await queued();
    expect(q).toHaveLength(1);
    expect(q[0].text).toContain("Approved");
    expect(q[0].text).toContain("4 × Zip &lt;ties&gt; (you asked for 10)");
    expect(q[0].text).not.toContain("Tape");
    await clear();

    // Marking the cart ordered is not one of the four messages.
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD1" });
    expect(await queued()).toEqual([]);

    // Shipped: on the first tracking number only. A mentor may add tracking.
    await call("POST", `/orders/${cart.id}/shipments`, viewer, { tracking_no: "1Z999AA10123456784" });
    q = await queued();
    expect(q).toHaveLength(1);
    expect(q[0].text).toContain("Shipped");
    expect(q[0].text).not.toContain("1Z999AA10123456784");
    await call("POST", `/orders/${cart.id}/shipments`, admin, { tracking_no: "1Z999AA10123456785" });
    expect(await queued()).toHaveLength(1);
    await clear();

    // Arrived: when an item becomes fully received, not for a partial count and not twice.
    await call("POST", `/orders/${cart.id}/receive`, admin, { items: [{ id: z, qty: 1 }] });
    expect(await queued()).toEqual([]);
    await call("POST", `/orders/${cart.id}/receive`, admin, { all: true });
    q = await queued();
    expect(q).toHaveLength(1);
    expect(q[0].text).toContain("Arrived");
    await call("POST", `/orders/${cart.id}/receive`, admin, { all: true });
    expect(await queued()).toHaveLength(1);

    // No Slack call was made by any of those requests; the outbox run sends and logs the DM.
    expect(slackCalls).toEqual([]);
    await drainDmOutbox(env);
    expect(slackCalls.map((c) => c.method)).toEqual(["conversations.open", "chat.postMessage"]);
    expect(slackCalls[0].body.users).toBe("U01");
    const log = (await env.DB.prepare("SELECT user_id, kind, ok FROM dm_log").all()).results;
    expect(log).toEqual([{ user_id: "U01", kind: "purchases", ok: 1 }]);
  });

  it("send_messages on: nobody is told about their own action, and a Google requester is reached by roster email", async () => {
    await world(true);
    // The admin approves their own request (made on the dashboard): no DM to themselves.
    const own = (await call("POST", "/requests", admin, { items: [tape] })).data;
    await call("POST", `/requests/${own.id}/decide`, admin, { decision: "approve" });
    expect(await queued()).toEqual([]);

    // A mentor's request, approved by the admin: the mentor's Slack account hears.
    const theirs = (await call("POST", "/requests", viewer, { items: [zip] })).data;
    await call("POST", `/requests/${theirs.id}/decide`, admin, { decision: "approve" });
    const q = await queued();
    expect(q.map((d) => d.user_id)).toEqual(["UVIEW"]);
    expect(q[0].text).not.toContain("@");
    await clear();

    // Two roster accounts with that email: ambiguous, so nobody is messaged.
    await slackUser("UVIEW2", VIEWER);
    const again = (await call("POST", "/requests", viewer, { items: [tape] })).data;
    await call("POST", `/requests/${again.id}/decide`, admin, { decision: "deny" });
    expect(await queued()).toEqual([]);
  });

  it("send_messages on: tracking added through the Claude connector messages nobody", async () => {
    await world(true);
    const { r } = await lifecycle();
    await call("POST", `/requests/${r.id}/decide`, admin, { decision: "approve" });
    const cart = (await call("GET", "/orders?view=carts", admin)).data[0];
    await call("POST", `/orders/${cart.id}/place`, admin, { account: "WHS", vendorOrderNo: "HD1" });
    await clear();

    const tool = purchasesMcpTools.find((t) => t.name === "purchases_add_tracking")!;
    const ctx: any = { env, cfg: await getConfig(env), caller: { email: ADMIN, name: "Ada", role: "admin" }, waitUntil: () => {} };
    await tool.run(ctx, tool.input.parse({ orderId: cart.id, trackingNo: "1Z999AA10123456784" }));
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM purchase_shipments").first()) as any).n).toBe(1);
    expect(await queued()).toEqual([]);
    expect(slackCalls).toEqual([]);
  });
});
