/**
 * Staff ↔ Slack account links (src/auth/staffSlack.ts): the resolver, "Connect Slack" (Sign in with
 * Slack while signed in with Google), disconnecting, the admin Settings endpoints and /api/me.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { seedConfig, testConfig } from "./helpers/config";
import { checkinRoutes } from "../src/checkin/routes";
import { authRoutes } from "../src/api/auth";
import { configRoutes } from "../src/api/config";
import { hubRoutes } from "../src/api/hub";
import { jsonErrorHandler } from "../src/api/http";
import { _resetBotTeamCache } from "../src/checkin/slackOidc";
import { base64urlEncode } from "../src/lib/crypto";
import { linkStaffSlack, staffSlackFor, staffSlackIds, unlinkStaffSlack } from "../src/auth/staffSlack";
import { staffSlackId } from "../src/apps/purchases/db";

const ADMIN = testConfig().access.admins[0].toLowerCase();
const MENTOR = testConfig().access.viewers[0].toLowerCase();

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

async function slackUser(env: any, userId: string, email: string | null, extra: { deleted?: number; is_bot?: number; real_name?: string } = {}) {
  await env.DB.prepare(
    "INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
  )
    .bind(userId, userId.toLowerCase(), extra.real_name ?? `Name ${userId}`, email, extra.is_bot ?? 0, extra.deleted ?? 0)
    .run();
}

async function session(env: any, id: string, kind: "google" | "slack", subject: string) {
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?1, ?4, ?5)")
    .bind(id, kind, subject, Date.now(), Date.now() + 86_400_000)
    .run();
}

describe("staff Slack resolver", () => {
  let env: any;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });

  it("uses the one roster account with the same email", async () => {
    await slackUser(env, "UM1", MENTOR.toUpperCase());
    expect(await staffSlackFor(env, MENTOR)).toEqual({ userId: "UM1", source: "email", name: "Name UM1" });
    expect(await staffSlackId(env, MENTOR)).toBe("UM1");
  });

  it("finds nobody when two accounts share the email, or the account is deactivated or a bot", async () => {
    await slackUser(env, "UA", "a@x.org");
    await slackUser(env, "UB", "a@x.org");
    await slackUser(env, "UC", "c@x.org", { deleted: 1 });
    await slackUser(env, "UD", "d@x.org", { is_bot: 1 });
    expect([...(await staffSlackIds(env, ["a@x.org", "c@x.org", "d@x.org", "none@x.org"]))]).toEqual([]);
  });

  it("a link wins over the email match, and unlinking brings the match back", async () => {
    await slackUser(env, "UM1", MENTOR);
    await slackUser(env, "UM2", "personal@gmail.com");
    await linkStaffSlack(env, MENTOR, "UM2", "slack_signin", MENTOR);
    expect(await staffSlackFor(env, MENTOR)).toMatchObject({ userId: "UM2", source: "slack_signin" });
    expect(await unlinkStaffSlack(env, MENTOR)).toBe(true);
    expect(await staffSlackFor(env, MENTOR)).toMatchObject({ userId: "UM1", source: "email" });
  });

  it("works for a linked account that isn't on the roster yet", async () => {
    await linkStaffSlack(env, MENTOR, "UNEW", "admin", ADMIN);
    expect(await staffSlackFor(env, MENTOR)).toEqual({ userId: "UNEW", source: "admin", name: null });
  });

  it("never matches by email an account linked to someone else", async () => {
    await slackUser(env, "UM1", MENTOR);
    await linkStaffSlack(env, ADMIN, "UM1", "admin", ADMIN);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
    expect(await staffSlackId(env, ADMIN)).toBe("UM1");
  });

  it("a Slack account belongs to one person: linking it again moves it", async () => {
    await linkStaffSlack(env, ADMIN, "UX", "admin", ADMIN);
    expect(await linkStaffSlack(env, MENTOR, "UX", "slack_signin", MENTOR)).toEqual({ replaced: ADMIN });
    expect(await staffSlackId(env, ADMIN)).toBeNull();
    expect(await staffSlackId(env, MENTOR)).toBe("UX");
  });

  it("drops a linked account Slack has deactivated", async () => {
    await slackUser(env, "UOLD", null, { deleted: 1 });
    await linkStaffSlack(env, MENTOR, "UOLD", "admin", ADMIN);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
  });
});

describe("Connect Slack", () => {
  let env: any;
  const app = new Hono<any>();
  app.onError(jsonErrorHandler as any);
  app.route("/auth", authRoutes);
  app.route("/checkin", checkinRoutes);
  app.route("/api", hubRoutes);

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    _resetBotTeamCache();
    await session(env, "mentor", "google", MENTOR);
    await session(env, "admin", "google", ADMIN);
  });
  afterEach(() => vi.unstubAllGlobals());

  const idToken = (claims: Record<string, unknown>) => `${base64urlEncode(JSON.stringify({ alg: "RS256" }))}.${base64urlEncode(JSON.stringify(claims))}.sig`;

  function mockSlack(userId: string, nonce: string) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any) => {
        const url = typeof input === "string" ? input : input.url;
        if (url === "https://slack.com/api/openid.connect.token") {
          return json({
            ok: true,
            id_token: idToken({
              aud: "123.456",
              nonce,
              exp: Math.floor(Date.now() / 1000) + 300,
              "https://slack.com/user_id": userId,
              "https://slack.com/team_id": "T_TEAM",
              name: "Morgan Mentor",
            }),
          });
        }
        if (url.includes("auth.test")) return json({ ok: true, team_id: "T_TEAM", user_id: "UBOT" });
        return new Response("no", { status: 404 });
      }),
    );
  }

  async function start(cookie: string, redirect = "/purchases") {
    const res = await app.request(`/auth/slack/link?redirect=${encodeURIComponent(redirect)}`, { headers: { cookie } }, env);
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get("location")!);
    expect(u.origin + u.pathname).toBe("https://slack.com/openid/connect/authorize");
    expect(u.searchParams.get("redirect_uri")).toBe("https://ww.test/checkin/auth/slack/callback");
    return { state: u.searchParams.get("state")!, nonce: u.searchParams.get("nonce")! };
  }

  it("links the Slack account for the signed-in mentor, without a student session", async () => {
    const { state, nonce } = await start("att_dash=mentor");
    mockSlack("UMENTOR", nonce);
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, { headers: { cookie: "att_dash=mentor" } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/purchases");
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/att_student=/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE kind = 'slack'").first("n")).toBe(0);
    expect(await staffSlackFor(env, MENTOR)).toMatchObject({ userId: "UMENTOR", source: "slack_signin" });

    const me = await (await app.request("/api/me", { headers: { cookie: "att_dash=mentor" } }, env)).json();
    expect(me).toMatchObject({ kind: "staff", slackUserId: "UMENTOR", slack: { userId: "UMENTOR", source: "slack_signin" } });
  });

  it("refuses a callback finished in another person's browser", async () => {
    const { state, nonce } = await start("att_dash=mentor");
    mockSlack("UATTACKER", nonce);
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, { headers: { cookie: "att_dash=admin" } }, env);
    expect(res.status).toBe(403);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
    expect(await staffSlackId(env, ADMIN)).toBeNull();
  });

  it("refuses a callback with no dashboard sign-in", async () => {
    const { state, nonce } = await start("att_dash=mentor");
    mockSlack("UMENTOR", nonce);
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env);
    expect(res.status).toBe(403);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
  });

  it("sends someone not signed in to Google sign-in first", async () => {
    const res = await app.request("/auth/slack/link?redirect=/purchases", {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/google/login?redirect=%2Fpurchases");
  });

  it("cancelling at Slack goes back to where they started", async () => {
    // Cancelled at Slack: back to where they started, nothing linked.
    const { state } = await start("att_dash=mentor");
    const res = await app.request(`/checkin/auth/slack/callback?error=access_denied&state=${state}`, { headers: { cookie: "att_dash=mentor" } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/purchases");
    expect(await staffSlackId(env, MENTOR)).toBeNull();
  });

  it("disconnect removes only your own link", async () => {
    await linkStaffSlack(env, MENTOR, "UM", "slack_signin", MENTOR);
    await linkStaffSlack(env, ADMIN, "UA", "admin", ADMIN);
    const res = await app.request("/auth/slack/unlink", { method: "POST", headers: { cookie: "att_dash=mentor", origin: "https://ww.test" } }, env);
    expect(res.status).toBe(200);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
    expect(await staffSlackId(env, ADMIN)).toBe("UA");
    const cross = await app.request("/auth/slack/unlink", { method: "POST", headers: { cookie: "att_dash=admin", origin: "https://evil.test" } }, env);
    expect(cross.status).toBe(403);
    expect(await staffSlackId(env, ADMIN)).toBe("UA");
  });
});

describe("Settings → Staff Slack accounts", () => {
  let env: any;
  const app = new Hono<any>();
  app.onError(jsonErrorHandler as any);
  app.route("/api", configRoutes);

  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    await session(env, "mentor", "google", MENTOR);
    await session(env, "admin", "google", ADMIN);
  });

  const call = (method: string, who: string, body?: unknown) =>
    app.request(
      "/api/config/staff-slack",
      { method, headers: { cookie: `att_dash=${who}`, "content-type": "application/json", origin: "https://ww.test" }, body: body === undefined ? undefined : JSON.stringify(body) },
      env,
    );

  it("lists staff with their accounts, and lets an admin set and remove a link", async () => {
    await slackUser(env, "UADMIN", ADMIN);
    let res = await call("GET", "admin");
    expect(res.status).toBe(200);
    let body: any = await res.json();
    expect(body.staff.find((s: any) => s.email === ADMIN).slack).toMatchObject({ userId: "UADMIN", source: "email" });
    expect(body.staff.find((s: any) => s.email === MENTOR).slack).toBeNull();

    res = await call("PUT", "admin", { email: MENTOR.toUpperCase(), userId: "um123456" });
    body = await res.json();
    expect(body.staff.find((s: any) => s.email === MENTOR)).toMatchObject({ slack: { userId: "UM123456", source: "admin" }, linkedBy: ADMIN });

    res = await call("PUT", "admin", { email: MENTOR, userId: null });
    body = await res.json();
    expect(body.staff.find((s: any) => s.email === MENTOR).slack).toBeNull();
    const actions = (await env.DB.prepare("SELECT action FROM audit_log ORDER BY id").all()).results.map((r: any) => r.action);
    expect(actions).toEqual(["staff_slack_link", "staff_slack_unlink"]);
  });

  it("is admin only and checks the member id", async () => {
    expect((await call("GET", "mentor")).status).toBe(403);
    expect((await call("PUT", "mentor", { email: MENTOR, userId: "UM123456" })).status).toBe(403);
    expect((await call("PUT", "admin", { email: MENTOR, userId: "not-an-id" })).status).toBe(400);
    expect(await staffSlackId(env, MENTOR)).toBeNull();
  });

  it("links many at once and hands back lines it couldn't read", async () => {
    const res = await app.request(
      "/api/config/staff-slack/bulk",
      {
        method: "POST",
        headers: { cookie: "att_dash=admin", "content-type": "application/json", origin: "https://ww.test" },
        body: JSON.stringify({ text: `${MENTOR.toUpperCase()}, u0aa11bb\n\nPat Person\tother@x.org\tU0CC22DD\njust a name` }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toMatchObject({ linked: 2, skipped: ["just a name"] });
    expect(await staffSlackFor(env, MENTOR)).toMatchObject({ userId: "U0AA11BB", source: "admin" });
    expect(await staffSlackId(env, "other@x.org")).toBe("U0CC22DD");
  });
});
