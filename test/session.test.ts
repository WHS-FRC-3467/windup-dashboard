import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { consumeOAuthState, createOAuthState, destroySession, dropSessionsOfRemovedSlackUsers, getSession, sessionCookies, SESSION_TTL_MS } from "../src/auth/session";
import { app as worker } from "../src/index";
import { makeEnv } from "./helpers/d1";
import { seedConfig } from "./helpers/config";
import type { AppEnv } from "../src/env";

const DAY = 86_400_000;
const app = new Hono<AppEnv>();
app.get("/s/:kind", async (c) => {
  const s = await getSession(c, c.req.param("kind") as "google" | "slack");
  return c.json(s ? { expiresAt: s.expires_at } : null);
});

let env: any;
beforeEach(() => {
  env = makeEnv();
});

async function insert(kind: "google" | "slack", expiresAt: number): Promise<string> {
  const id = `s_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, 'x', NULL, ?3, ?4)")
    .bind(id, kind, Date.now(), expiresAt)
    .run();
  return id;
}

async function call(kind: "google" | "slack", id: string) {
  const cookie = `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
  return app.request(`https://ww.test/s/${kind}`, { headers: { cookie } }, env);
}

async function storedExpiry(id: string): Promise<number> {
  return (await env.DB.prepare("SELECT expires_at FROM sessions WHERE id = ?1").bind(id).first()).expires_at;
}

describe("sliding sessions", () => {
  it("staff sessions last 14 days", () => {
    expect(SESSION_TTL_MS.google).toBe(14 * DAY);
  });

  it("leaves a fresh session alone (no write, no cookie)", async () => {
    const exp = Date.now() + 13 * DAY;
    const id = await insert("google", exp);
    const res = await call("google", id);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await storedExpiry(id)).toBe(exp);
  });

  it("renews a session past its halfway point and resends the cookie", async () => {
    const id = await insert("google", Date.now() + 2 * DAY);
    const before = Date.now();
    const res = await call("google", id);
    const body = (await res.json()) as { expiresAt: number };
    expect(body.expiresAt).toBeGreaterThanOrEqual(before + 14 * DAY);
    expect(await storedExpiry(id)).toBe(body.expiresAt);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain(`att_dash=${id}`);
    expect(cookie).toContain(`Max-Age=${14 * 86_400}`);
    expect(cookie).toContain("HttpOnly");
  });

  it("renews student sessions the same way", async () => {
    const id = await insert("slack", Date.now() + 10 * DAY);
    const res = await call("slack", id);
    expect(res.headers.get("set-cookie")).toContain(`att_student=${id}`);
    expect(await storedExpiry(id)).toBeGreaterThan(Date.now() + 179 * DAY);
  });

  it("never revives an expired session", async () => {
    const id = await insert("google", Date.now() - 1000);
    const res = await call("google", id);
    expect(await res.json()).toBeNull();
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

describe("students removed from Slack", () => {
  it("lose their session; active students and staff keep theirs", async () => {
    const add = (id: string, kind: string, subject: string) =>
      env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, NULL, ?4, ?5)")
        .bind(id, kind, subject, Date.now(), Date.now() + 90 * DAY)
        .run();
    const user = (id: string, deleted: number, isBot = 0) =>
      env.DB.prepare("INSERT INTO slack_users (user_id, name, is_bot, deleted, updated_at) VALUES (?1, ?1, ?2, ?3, 1)").bind(id, isBot, deleted).run();
    await user("U_GONE", 1);
    await user("U_HERE", 0);
    await user("U_BOT", 0, 1);
    await add("s_gone", "slack", "U_GONE");
    await add("s_gone_2", "slack", "U_GONE");
    await add("s_here", "slack", "U_HERE");
    await add("s_bot", "slack", "U_BOT");
    await add("s_unknown", "slack", "U_NOT_SYNCED_YET");
    // A staff session is keyed by email and never matches a Slack id, even one that looks alike.
    await add("s_staff", "google", "U_GONE");

    expect(await dropSessionsOfRemovedSlackUsers(env)).toBe(3);
    const left = (await env.DB.prepare("SELECT id FROM sessions ORDER BY id").all()).results.map((r: any) => r.id);
    expect(left).toEqual(["s_here", "s_staff", "s_unknown"]);
    expect((await call("slack", "s_gone")).status).toBe(200);
    expect(await (await call("slack", "s_gone")).json()).toBeNull();
    expect(await (await call("slack", "s_here")).json()).not.toBeNull();
  });
});

/** Like the Worker: `sessionCookies` wraps routes that return their own Response. */
const raw = new Hono<AppEnv>();
raw.use("*", sessionCookies);
raw.get("/raw/:kind", async (c) => {
  await getSession(c, c.req.param("kind") as "google" | "slack");
  return new Response("a,b", { headers: { "content-type": "text/csv" } });
});
raw.get("/redirect/:kind", async (c) => {
  await getSession(c, c.req.param("kind") as "google" | "slack");
  return Response.redirect("https://ww.test/elsewhere", 302); // immutable headers
});
raw.get("/json/:kind", async (c) => {
  await getSession(c, c.req.param("kind") as "google" | "slack");
  return c.json({ ok: true });
});
raw.get("/logout-raw", async (c) => {
  await getSession(c, "google");
  await destroySession(c, "google");
  return new Response("bye");
});

const cookieName = (kind: "google" | "slack") => (kind === "google" ? "att_dash" : "att_student");
const rawCall = (path: string, kind: "google" | "slack", id: string) => raw.request(`https://ww.test${path}`, { headers: { cookie: `${cookieName(kind)}=${id}` } }, env);

describe("renewed cookie on any kind of response", () => {
  for (const kind of ["google", "slack"] as const) {
    const ttlS = Math.floor(SESSION_TTL_MS[kind] / 1000);
    const nearlyDone = () => Date.now() + (kind === "google" ? 2 : 10) * DAY;

    it(`${kind}: a route returning a raw Response still sends the renewed cookie`, async () => {
      const id = await insert(kind, nearlyDone());
      const res = await rawCall(`/raw/${kind}`, kind, id);
      expect(await res.text()).toBe("a,b");
      expect(res.headers.get("content-type")).toBe("text/csv");
      const cookies = res.headers.getSetCookie();
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toBe(`${cookieName(kind)}=${id}; Max-Age=${ttlS}; Path=/; HttpOnly; Secure; SameSite=Lax`);
      expect(await storedExpiry(id)).toBeGreaterThan(Date.now() + SESSION_TTL_MS[kind] - 60_000);
    });

    it(`${kind}: a raw redirect (immutable headers) gets it too`, async () => {
      const id = await insert(kind, nearlyDone());
      const res = await rawCall(`/redirect/${kind}`, kind, id);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("https://ww.test/elsewhere");
      expect(res.headers.getSetCookie()).toEqual([`${cookieName(kind)}=${id}; Max-Age=${ttlS}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
    });

    it(`${kind}: a c.json response carries exactly one Set-Cookie`, async () => {
      const id = await insert(kind, nearlyDone());
      const res = await rawCall(`/json/${kind}`, kind, id);
      expect(res.headers.getSetCookie()).toEqual([`${cookieName(kind)}=${id}; Max-Age=${ttlS}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
    });

    it(`${kind}: no cookie when the session isn't renewed`, async () => {
      const id = await insert(kind, Date.now() + SESSION_TTL_MS[kind] - DAY);
      expect((await rawCall(`/raw/${kind}`, kind, id)).headers.getSetCookie()).toEqual([]);
    });
  }

  it("a sign-out on a raw Response clears the cookie instead of renewing it", async () => {
    const id = await insert("google", Date.now() + 2 * DAY);
    const res = await rawCall("/logout-raw", "google", id);
    expect(res.headers.getSetCookie()).toEqual(["att_dash=; Max-Age=0; Path=/"]);
  });

  describe("through the Worker", () => {
    beforeEach(async () => {
      await seedConfig(env);
    });

    async function staff(): Promise<string> {
      const id = `s_${Math.random().toString(36).slice(2)}`;
      await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', 'admin@team3467.org', 'Ada', ?2, ?3)")
        .bind(id, Date.now(), Date.now() + 2 * DAY)
        .run();
      return id;
    }

    it("a CSV export renews the staff cookie", async () => {
      const id = await staff();
      const res = await worker.request("https://ww.test/api/export/hours.csv", { headers: { cookie: `att_dash=${id}` } }, env);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.getSetCookie()).toEqual([`att_dash=${id}; Max-Age=${14 * 86_400}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
    });

    it("/api/me (c.json) sends the renewed cookie once, for staff and students", async () => {
      const id = await staff();
      const res = await worker.request("https://ww.test/api/me", { headers: { cookie: `att_dash=${id}` } }, env);
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie()).toEqual([`att_dash=${id}; Max-Age=${14 * 86_400}; Path=/; HttpOnly; Secure; SameSite=Lax`]);

      const sid = await insert("slack", Date.now() + 10 * DAY);
      const st = await worker.request("https://ww.test/api/me", { headers: { cookie: `att_student=${sid}` } }, env);
      expect(st.status).toBe(200);
      expect(st.headers.getSetCookie()).toEqual([`att_student=${sid}; Max-Age=${180 * 86_400}; Path=/; HttpOnly; Secure; SameSite=Lax`]);
    });
  });
});

describe("OAuth state", () => {
  it("is usable once", async () => {
    const state = await createOAuthState(env, "google", "/attendance", "n1");
    expect(await consumeOAuthState(env, state, "google")).toEqual({ kind: "google", subject: null, redirect: "/attendance", nonce: "n1" });
    expect(await consumeOAuthState(env, state, "google")).toBeNull();
  });

  it("refuses an expired state and removes it", async () => {
    const state = await createOAuthState(env, "slack", null);
    await env.DB.prepare("UPDATE oauth_states SET expires_at = ?1 WHERE state = ?2").bind(Date.now() - 1, state).run();
    expect(await consumeOAuthState(env, state, "slack")).toBeNull();
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states").first("n")).toBe(0);
  });

  it("refuses a state of the other kind, and that uses it up", async () => {
    const state = await createOAuthState(env, "google", null);
    expect(await consumeOAuthState(env, state, "slack")).toBeNull();
    expect(await consumeOAuthState(env, state, "google")).toBeNull();
  });

  it("refuses an unknown state", async () => {
    expect(await consumeOAuthState(env, "nope", "google")).toBeNull();
  });
});
