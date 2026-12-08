/** Windup Purchases (#42): a mentor's request made in Slack shows under their own My requests on the dashboard. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { slackRoutes } from "../src/slack/routes";
import { hmacHex } from "../src/lib/crypto";
import { purchasesApp } from "../src/apps/purchases/index";
import { requestModal, VIEW_REQUEST, type ModalState } from "../src/apps/purchases/slack";
import { ownsRow, staffSlackId } from "../src/apps/purchases/db";

const ADMIN = testConfig().access.admins[0];
const MENTOR = testConfig().access.viewers[0];

const YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
`;

async function signedPayload(payload: unknown) {
  const body = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `v0=${await hmacHex("test-signing-secret", `v0:${ts}:${body}`)}`;
  return { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": ts, "x-slack-signature": sig }, body };
}

describe("Slack-made requests belong to the staff member who made them (#42)", () => {
  let env: any;
  const app = new Hono();
  app.route("/api/purchases", purchasesApp.api as any);
  const ctx = { waitUntil: () => {}, passThroughOnException() {} } as any;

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
  async function slackUser(id: string, name: string, email: string | null) {
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, display_name, email, is_bot, deleted, updated_at) VALUES (?1, ?2, ?2, ?2, ?3, 0, 0, 1)").bind(id, name, email).run();
  }
  /** Submit the Slack request modal as this Slack user; returns the new request id. */
  async function slackRequest(userId: string, title: string): Promise<string> {
    const st: ModalState = { r: 1, i: [{ st: "Amazon", src: "m", n: "Zip ties", c: 750, q: 2 }] };
    const view = { id: "V1", hash: "h1", ...requestModal(env, st), callback_id: VIEW_REQUEST, state: { values: { title: { "purchases:title": { value: title } } } } };
    const res = await slackRoutes.request("/interactions", await signedPayload({ type: "view_submission", user: { id: userId }, view }), env, ctx);
    expect(((await res.json()) as any).response_action).toBe("update");
    return (await env.DB.prepare("SELECT id FROM purchase_requests WHERE title = ?1").bind(title).first()).id;
  }
  const titles = (list: any[]) => list.map((r) => r.title).sort();

  let mentor: string, admin: string, sam: string, kim: string;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env, YAML);
    await slackUser("U_MENTOR", "Mia Mentor", MENTOR.toUpperCase()); // emails match case-insensitively
    await slackUser("U_ADMIN", "Ada Admin", ADMIN);
    await slackUser("U01", "Sam Student", "sam@student.test");
    await slackUser("U02", "Kim Student", "kim@student.test");
    mentor = await session("google", MENTOR, "Mia Mentor");
    admin = await session("google", ADMIN, "Ada Admin");
    sam = await session("slack", "U01", "Sam Student");
    kim = await session("slack", "U02", "Kim Student");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a mentor sees their Slack request under My requests and can edit and withdraw it", async () => {
    const id = await slackRequest("U_MENTOR", "Mentor parts");
    // Stored under the Slack identity, as before (connector duplicate check and history unchanged).
    expect(await env.DB.prepare("SELECT requester_kind, requester_id FROM purchase_requests WHERE id = ?1").bind(id).first()).toEqual({ requester_kind: "slack", requester_id: "U_MENTOR" });

    const mine = (await call("GET", "/my/requests", mentor)).data;
    expect(titles(mine)).toEqual(["Mentor parts"]);
    expect(mine[0].editable).toBe(true);

    const edited = await call("PUT", `/requests/${id}`, mentor, {
      title: "Mentor parts v2",
      reason: null,
      neededBy: null,
      priority: "normal",
      tagIds: [],
      newTags: [],
      items: [{ vendorKey: "other", storeName: "Amazon", source: "manual", name: "Zip ties", unitPriceCents: 750, qty: 3 }],
    });
    expect(edited.status).toBe(200);
    expect(edited.data.title).toBe("Mentor parts v2");
    expect(edited.data.items[0].qty).toBe(3);

    const w = await call("POST", `/requests/${id}/withdraw`, mentor);
    expect(w.status).toBe(200);
    expect(w.data.status).toBe("withdrawn");
  });

  it("another staff member doesn't get it under Mine and can't change it", async () => {
    const id = await slackRequest("U_MENTOR", "Mentor parts");
    expect(titles((await call("GET", "/my/requests", admin)).data)).toEqual([]);
    const r = (await call("GET", `/requests/${id}`, admin)).data; // staff see every request (Approvals)
    expect(r.editable).toBe(false);
    expect((await call("POST", `/requests/${id}/withdraw`, admin)).status).toBe(403);
  });

  it("students are unaffected: own Slack requests only, never anyone else's", async () => {
    const samId = await slackRequest("U01", "Sam parts");
    await slackRequest("U_MENTOR", "Mentor parts");
    expect(titles((await call("GET", "/my/requests", sam)).data)).toEqual(["Sam parts"]);
    expect(titles((await call("GET", "/my/requests", kim)).data)).toEqual([]);
    expect((await call("GET", `/requests/${samId}`, kim)).status).toBe(404);
    expect((await call("POST", `/requests/${samId}/withdraw`, kim)).status).toBe(403);
    // And the mentor doesn't get a student's request under Mine.
    expect(titles((await call("GET", "/my/requests", mentor)).data)).toEqual(["Mentor parts"]);
  });

  it("links a staff member to a Slack account only when exactly one roster account has their email", async () => {
    expect(await staffSlackId(env, MENTOR)).toBe("U_MENTOR");
    await slackUser("U_OTHER", "Someone", MENTOR); // a second account claiming the same email
    expect(await staffSlackId(env, MENTOR)).toBeNull();
    await slackRequest("U_MENTOR", "Mentor parts");
    expect(titles((await call("GET", "/my/requests", mentor)).data)).toEqual([]);

    expect(await staffSlackId(env, "nobody@team.test")).toBeNull();
    await env.DB.prepare("UPDATE slack_users SET deleted = 1 WHERE user_id = 'U_OTHER'").run();
    expect(await staffSlackId(env, MENTOR)).toBe("U_MENTOR");
  });

  it("ownsRow never lets a student match through slackId", () => {
    expect(ownsRow({ kind: "slack", id: "U02", name: null, role: "student", slackId: "U01" }, "slack", "U01")).toBe(false);
    expect(ownsRow({ kind: "google", id: MENTOR, name: null, role: "mentor", slackId: "U_MENTOR" }, "slack", "U_MENTOR")).toBe(true);
    expect(ownsRow({ kind: "google", id: MENTOR, name: null, role: "mentor", slackId: "U_MENTOR" }, "slack", "u_mentor")).toBe(false);
    expect(ownsRow({ kind: "google", id: MENTOR, name: null, role: "mentor", slackId: null }, "slack", "U_MENTOR")).toBe(false);
  });
});
