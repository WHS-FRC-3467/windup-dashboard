import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({ ...(await orig<typeof import("../src/slack/roster")>()), getExpectedResponders: vi.fn(async () => []) }));

import { apiRoutes } from "../src/api/routes";
import { SlackClient } from "../src/slack/api";
import { dmPlainText, logDm } from "../src/slack/dmLog";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig } from "./helpers/config";
import type { AppEnv } from "../src/env";

const app = new Hono<AppEnv>();
app.route("/api", apiRoutes);
const DAY = 86_400_000;
let env: any;

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

function fakeSlack(opts: { fail?: string } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url === "https://slack.com/api/conversations.open") return json({ ok: true, channel: { id: `D_${body.users}` } });
      if (url === "https://slack.com/api/chat.postMessage") return opts.fail ? json({ ok: false, error: opts.fail }) : json({ ok: true, ts: "1.1", channel: body.channel });
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
}

async function get(path: string, as = "admin@team3467.org") {
  const id = `s_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'T', ?3, ?4)")
    .bind(id, as, Date.now(), Date.now() + DAY)
    .run();
  return app.request(`https://ww.test${path}`, { headers: { cookie: `att_dash=${id}` } }, env);
}

const dmRows = () => env.DB.prepare("SELECT * FROM dm_log ORDER BY id").all().then((r: any) => r.results);

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
});
afterEach(() => vi.unstubAllGlobals());

describe("DM logging", () => {
  it("logs every DM sent through postDm with what it was for and the readable text", async () => {
    fakeSlack();
    const blocks = [
      { type: "header", text: { type: "plain_text", text: "Team meeting" } },
      { type: "section", text: { type: "mrkdwn", text: "Can you make it?" } },
      { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "I will attend" } }] },
      { type: "context", elements: [{ type: "mrkdwn", text: "Responses close Tue" }] },
    ];
    await SlackClient.fromEnv(env).postDm("U1", "fallback", blocks, { kind: "rsvp_reminder", eventId: "ev1" });
    const [row] = await dmRows();
    expect(row).toMatchObject({ user_id: "U1", kind: "rsvp_reminder", event_id: "ev1", ok: 1, error: null });
    expect(row.text).toBe("Team meeting\nCan you make it?\nResponses close Tue");
  });

  it("logs failed sends too, and still throws", async () => {
    fakeSlack({ fail: "cannot_dm_bot" });
    await expect(SlackClient.fromEnv(env).postDm("U2", "hello")).rejects.toThrow(/cannot_dm_bot/);
    const [row] = await dmRows();
    expect(row).toMatchObject({ user_id: "U2", kind: "other", text: "hello", ok: 0 });
    expect(row.error).toContain("cannot_dm_bot");
  });

  it("clients built by hand (no env) don't log", async () => {
    fakeSlack();
    await new SlackClient("xoxb").postDm("U1", "hi");
    expect(await dmRows()).toHaveLength(0);
  });

  it("dmPlainText falls back to text and caps very long messages", () => {
    expect(dmPlainText("just text")).toBe("just text");
    expect(dmPlainText("x".repeat(5000)).length).toBe(3000);
  });

  it("a logging failure never breaks the send", async () => {
    const broken = { DB: { prepare: () => { throw new Error("db down"); } } } as any;
    await expect(logDm(broken, { userId: "U1", kind: "other", text: "x", ok: true })).resolves.toBeUndefined();
  });
});

describe("activity feed with bot DMs", () => {
  async function seed() {
    const ev = await insertEvent(env, { title: "Kickoff" });
    await env.DB.prepare(
      "INSERT INTO response_log (event_id, user_id, action, previous, at, source, late, rejected) VALUES (?1, 'U1', 'attending', NULL, 1000, 'channel', 0, 0)",
    )
      .bind(ev)
      .run();
    await logDm(env, { userId: "U1", kind: "slip_prompt", eventId: ev, text: "📝 *Kickoff* needs a slip", ok: true, at: 2000 });
    await logDm(env, { userId: "U2", kind: "transport", text: "🚌 Bus leaves at 6", ok: false, error: "Slack chat.postMessage failed: not_in_channel", at: 3000 });
    return ev;
  }

  it("hides DMs by default and shows them with dms=1", async () => {
    const ev = await seed();
    const plain = (await (await get("/api/activity")).json()) as any;
    expect(plain.items.map((i: any) => i.kind)).toEqual(["first"]);

    const all = (await (await get("/api/activity?dms=1")).json()) as any;
    expect(all.items.map((i: any) => i.key)).toEqual(["d2", "d1", "r1"]);
    expect(all.items[0]).toMatchObject({
      kind: "dm",
      userId: "U2",
      eventId: null,
      dm: { kind: "transport", label: "Transport", text: "🚌 Bus leaves at 6", ok: false },
    });
    expect(all.items[1]).toMatchObject({ kind: "dm", eventId: ev, eventTitle: "Kickoff", dm: { label: "Permission slip request", ok: true } });
  });

  it("filters DMs by person and event, and pages through them", async () => {
    const ev = await seed();
    const byUser = (await (await get("/api/activity?dms=1&user=U2")).json()) as any;
    expect(byUser.items.map((i: any) => i.key)).toEqual(["d2"]);
    const byEvent = (await (await get(`/api/activity?dms=1&event=${ev}`)).json()) as any;
    expect(byEvent.items.map((i: any) => i.key)).toEqual(["d1", "r1"]);

    const p1 = (await (await get("/api/activity?dms=1&limit=1")).json()) as any;
    expect(p1.nextBefore).toBe("3000_d_2");
    const p2 = (await (await get(`/api/activity?dms=1&limit=1&before=${p1.nextBefore}`)).json()) as any;
    expect(p2.items.map((i: any) => i.key)).toEqual(["d1"]);
    const p3 = (await (await get(`/api/activity?dms=1&limit=5&before=${p2.nextBefore}`)).json()) as any;
    expect(p3.items.map((i: any) => i.key)).toEqual(["r1"]);
  });

  it("includes DMs in the CSV only when asked", async () => {
    await seed();
    const without = await (await get("/api/export/activity.csv")).text();
    expect(without).not.toContain("Bot DM");
    const csv = await (await get("/api/export/activity.csv?dms=1")).text();
    expect(csv).toContain("Bot DM: Permission slip request");
    expect(csv).toContain("NOT SENT (Slack chat.postMessage failed: not_in_channel): 🚌 Bus leaves at 6");
  });

  it("viewers can see DMs too (read-only feed)", async () => {
    await seed();
    const r = await get("/api/activity?dms=1", "viewer@team3467.org");
    expect(r.status).toBe(200);
  });
});

describe("Transport DMs", () => {
  it("are logged as kind transport, and nothing is sent or logged while its messages are off", async () => {
    const { dm } = await import("../src/apps/transport/notify");
    const { TEST_CONFIG_YAML } = await import("./helpers/config");
    fakeSlack();
    expect(await dm(env, "U1", "🚌 hi")).toBe(false); // send_messages defaults to false
    expect(await dmRows()).toHaveLength(0);
    await seedConfig(env, `${TEST_CONFIG_YAML}\nhub:\n  apps:\n    transport: { enabled: true }\ntransport:\n  send_messages: true\n`);
    expect(await dm(env, "U1", "🚌 *Bus* leaves at 6")).toBe(true);
    expect(await dmRows()).toEqual([expect.objectContaining({ user_id: "U1", kind: "transport", event_id: null, text: "🚌 *Bus* leaves at 6", ok: 1 })]);
  });
});
