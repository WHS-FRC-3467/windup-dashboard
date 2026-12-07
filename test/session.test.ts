import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { dropSessionsOfRemovedSlackUsers, getSession, SESSION_TTL_MS } from "../src/auth/session";
import { makeEnv } from "./helpers/d1";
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
