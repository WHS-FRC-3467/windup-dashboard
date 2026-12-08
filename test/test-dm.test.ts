/**
 * Settings → "Slack test messages": the private test recipient and the sample DMs
 * (src/slack/testDm.ts, /api/config/test-dm).
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { configRoutes } from "../src/api/config";
import { jsonErrorHandler } from "../src/api/http";
import { getActiveConfig } from "../src/config/load";
import { drainDmOutbox } from "../src/slack/outbox";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const TESTER = "UTESTER01";

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

describe("Slack test messages", () => {
  let env: any;
  let slack: Array<{ method: string; body: any }>;
  let refuse: string | null;
  const app = new Hono();
  app.onError(jsonErrorHandler as any);
  app.route("/api", configRoutes as any);

  async function world() {
    env = makeEnv();
    // Every app's messages are off, as shipped.
    await seedConfig(env, TEST_CONFIG_YAML);
    for (const [id, email] of [
      ["admin", ADMIN],
      ["viewer", VIEWER],
    ]) {
      await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, ?1, ?3, ?4)")
        .bind(id, email, Date.now(), Date.now() + 86_400_000)
        .run();
    }
    slack = [];
    refuse = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: any) => {
        const url = typeof input === "string" ? input : input.url;
        if (!url.startsWith("https://slack.com/api/")) return new Response("no", { status: 404 });
        const method = url.slice("https://slack.com/api/".length);
        slack.push({ method, body: JSON.parse(init?.body ?? "{}") });
        if (refuse) return json({ ok: false, error: refuse });
        return json(method === "conversations.open" ? { ok: true, channel: { id: "D1" } } : { ok: true, ts: "1.1" });
      }),
    );
  }
  afterEach(() => vi.unstubAllGlobals());

  async function call(method: string, who: "admin" | "viewer", body?: unknown) {
    const res = await app.request(
      "https://ww.test/api/config/test-dm",
      { method, headers: { cookie: `att_dash=${who}`, "content-type": "application/json", origin: "https://ww.test" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
    );
    return { status: res.status, data: (await res.json()) as any };
  }
  const dmLog = async () => (await env.DB.prepare("SELECT user_id, kind, ok, text FROM dm_log ORDER BY id").all()).results as any[];

  it("admins only", async () => {
    await world();
    expect((await call("GET", "viewer")).status).toBe(403);
    expect((await call("PUT", "viewer", { userId: TESTER })).status).toBe(403);
    expect((await call("POST", "viewer")).status).toBe(403);
    expect(slack).toEqual([]);
  });

  it("the recipient is saved in private_settings and never reaches the config YAML or the audit detail", async () => {
    await world();
    expect((await call("GET", "admin")).data).toEqual({ recipient: null });
    expect((await call("PUT", "admin", { userId: "not an id" })).status).toBe(400);
    expect((await call("PUT", "admin", { userId: ` ${TESTER.toLowerCase()} ` })).data).toEqual({ recipient: { userId: TESTER, name: null } });

    // On the roster: the name is shown.
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, 'tess', 'Tess Tester', NULL, 0, 0, 1)").bind(TESTER).run();
    expect((await call("GET", "admin")).data).toEqual({ recipient: { userId: TESTER, name: "Tess Tester" } });

    expect((await getActiveConfig(env)).yaml).not.toContain(TESTER);
    const everythingElse = JSON.stringify([
      (await env.DB.prepare("SELECT * FROM config").all()).results,
      (await env.DB.prepare("SELECT * FROM config_history").all()).results,
      (await env.DB.prepare("SELECT * FROM audit_log").all()).results,
      (await env.DB.prepare("SELECT * FROM private_people").all()).results,
    ]);
    expect(everythingElse).not.toContain(TESTER);
    expect(everythingElse).toContain("test_dm_recipient");

    expect((await call("PUT", "admin", { userId: null })).data).toEqual({ recipient: null });
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM private_settings").first()) as any).n).toBe(0);
  });

  it("no recipient saved: nothing is sent", async () => {
    await world();
    const r = await call("POST", "admin");
    expect(r.data).toMatchObject({ ok: false, error: "no_recipient", queued: 0 });
    expect(slack).toEqual([]);
  });

  it("sends one DM now and queues four samples, all to the saved account, with every app's messages off", async () => {
    await world();
    await call("PUT", "admin", { userId: TESTER });
    const r = await call("POST", "admin");
    expect(r.data).toEqual({ ok: true, queued: 4 });

    // The first DM went straight to Slack.
    expect(slack.map((c) => c.method)).toEqual(["conversations.open", "chat.postMessage"]);
    expect(slack[0].body.users).toBe(TESTER);
    expect(slack[1].body.text).toContain("Test message");

    const queued = (await env.DB.prepare("SELECT user_id, kind, text, blocks FROM dm_outbox ORDER BY id").all()).results as any[];
    expect(queued.map((q) => [q.user_id, q.kind])).toEqual(Array(4).fill([TESTER, "test"]));
    for (const [i, word] of ["Approved", "Not approved", "Shipped", "Arrived"].entries()) {
      expect(queued[i].text).toContain("Test message");
      expect(queued[i].text).toContain(word);
      expect(queued[i].blocks).not.toContain('"actions"'); // no buttons to press
    }

    // The outbox run delivers them, and all five are logged as test messages.
    await drainDmOutbox(env);
    expect(slack.filter((c) => c.method === "chat.postMessage")).toHaveLength(5);
    expect(new Set(slack.filter((c) => c.method === "conversations.open").map((c) => c.body.users))).toEqual(new Set([TESTER]));
    const log = await dmLog();
    expect(log.map((l) => [l.user_id, l.kind, l.ok])).toEqual(Array(5).fill([TESTER, "test", 1]));
    expect(JSON.stringify(log)).not.toContain("@");
  });

  it("Slack refuses: the error and a hint come back, nothing is queued, the failure is logged", async () => {
    await world();
    await call("PUT", "admin", { userId: TESTER });
    refuse = "user_not_found";
    const r = await call("POST", "admin");
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ ok: false, error: "user_not_found", queued: 0 });
    expect(r.data.hint).toContain("Copy member ID");
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM dm_outbox").first()) as any).n).toBe(0);
    expect((await dmLog()).map((l) => [l.kind, l.ok])).toEqual([["test", 0]]);
  });
});
