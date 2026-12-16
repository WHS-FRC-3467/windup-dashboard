import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import { checkinRoutes, qrApiRoutes } from "../src/checkin/routes";
import { makeQrToken, verifyQrToken, makeScanTicket, verifyScanTicket, QR_SLOT_MS } from "../src/checkin/qr";
import { recordCheckin } from "../src/checkin/record";
import { _resetBotTeamCache } from "../src/checkin/slackOidc";
import { base64urlEncode } from "../src/lib/crypto";

const MIN = 60_000;

function makeApp() {
  const app = new Hono<any>();
  app.route("/api/qr", qrApiRoutes);
  app.route("/checkin", checkinRoutes);
  return app;
}

async function seedSession(env: any, kind: "google" | "slack", subject: string, name: string | null = null): Promise<string> {
  const id = `sess_${kind}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
    .run();
  return id;
}

async function startDisplay(env: any, eventId: string) {
  await env.DB.prepare("INSERT OR REPLACE INTO qr_displays (event_id, admin_email, started_at, expires_at) VALUES (?1, 'admin@team3467.org', ?2, ?3)")
    .bind(eventId, Date.now(), Date.now() + 90_000)
    .run();
}

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response> | undefined;
function mockFetch(handler: Handler) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fn = vi.fn(async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push({ url, init });
    const r = await handler(url, init);
    if (!r) throw new Error(`Unexpected fetch ${url}`);
    return r;
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "content-type": "application/json" } });

describe("QR tokens", () => {
  const env = makeEnv();
  it("accepts the current and the previous two slots", async () => {
    const now = 1_700_000_000_000;
    const { token } = await makeQrToken(env, "ev_1", now);
    expect(await verifyQrToken(env, token, now)).toEqual({ eventId: "ev_1", slot: Math.floor(now / QR_SLOT_MS) });
    expect(await verifyQrToken(env, token, now + 2 * QR_SLOT_MS)).not.toBeNull();
  });

  it("rejects rotated-out tokens and tokens from the future", async () => {
    const now = 1_700_000_000_000;
    const { token } = await makeQrToken(env, "ev_1", now);
    expect(await verifyQrToken(env, token, now + 3 * QR_SLOT_MS)).toBeNull();
    expect(await verifyQrToken(env, token, now - QR_SLOT_MS)).toBeNull();
  });

  it("rejects tampered signatures and swapped event ids", async () => {
    const now = 1_700_000_000_000;
    const { token } = await makeQrToken(env, "ev_1", now);
    const [id, slot, sig] = token.split(".");
    const flipped = sig.slice(0, -1) + (sig.endsWith("A") ? "B" : "A");
    expect(await verifyQrToken(env, `${id}.${slot}.${flipped}`, now)).toBeNull();
    expect(await verifyQrToken(env, `${base64urlEncode("ev_2")}.${slot}.${sig}`, now)).toBeNull();
    expect(await verifyQrToken(env, `${id}.${Number(slot) - 1}.${sig}`, now)).toBeNull();
    expect(await verifyQrToken(env, "garbage", now)).toBeNull();
    expect(await verifyQrToken(makeEnv({ SESSION_SECRET: "other-secret" }), token, now)).toBeNull();
  });

  it("scan tickets expire after 10 minutes and resist tampering", async () => {
    const now = Date.now();
    const t = await makeScanTicket(env, "ev_1", now, "browser-1");
    expect(await verifyScanTicket(env, t, now + 9 * MIN, "browser-1")).toEqual({ eventId: "ev_1", scannedAt: now, exp: now + 10 * MIN });
    expect(await verifyScanTicket(env, t, now + 11 * MIN, "browser-1")).toBeNull();
    const [payload, sig] = t.split(".");
    expect(await verifyScanTicket(env, `${base64urlEncode(JSON.stringify({ e: "ev_2", s: now, x: now + MIN }))}.${sig}`, now, "browser-1")).toBeNull();
    // Changing the browser mark inside the ticket breaks its signature.
    const forged = base64urlEncode(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), b: "x" }));
    expect(await verifyScanTicket(env, `${forged}.${sig}`, now, "browser-1")).toBeNull();
  });

  it("a scan ticket only works in the browser it was made for", async () => {
    const now = Date.now();
    const t = await makeScanTicket(env, "ev_1", now, "browser-1");
    expect(await verifyScanTicket(env, t, now, "browser-2")).toBeNull();
    expect(await verifyScanTicket(env, t, now, undefined)).toBeNull();
    expect(await verifyScanTicket(env, t, now, "")).toBeNull();
  });
});

describe("check-in flow", () => {
  let env: any;
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    app = makeApp();
    _resetBotTeamCache();
    // users.info for slack_users upsert
    mockFetch((url) => {
      if (url.includes("users.info")) return json({ ok: true, user: { id: "U1", name: "sam", profile: { real_name: "Sam Student", display_name: "sam" } } });
      return undefined;
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  async function scan(eventId: string, cookie?: string) {
    const { token } = await makeQrToken(env, eventId, Date.now());
    return app.request(`/checkin?t=${encodeURIComponent(token)}`, { headers: cookie ? { cookie } : {} }, env);
  }

  it("records a check-in when the student already has a Slack session", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 5 * MIN, end_at: Date.now() + 2 * 3_600_000 });
    await startDisplay(env, id);
    const sid = await seedSession(env, "slack", "U1", "Sam Student");
    const res = await scan(id, `att_student=${sid}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Checked in!");
    expect(html).toContain("Checked in as Sam Student");
    expect(html).not.toContain("checked in late");
    const row = await env.DB.prepare("SELECT method, late FROM checkins WHERE event_id = ?1 AND user_id = 'U1'").bind(id).first();
    expect(row).toEqual({ method: "qr", late: 0 });
    const su = await env.DB.prepare("SELECT real_name FROM slack_users WHERE user_id = 'U1'").first();
    expect(su.real_name).toBe("Sam Student");
  });

  it("flags late check-ins and reports already-checked-in", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 20 * MIN, end_at: Date.now() + 60 * MIN });
    await startDisplay(env, id);
    const sid = await seedSession(env, "slack", "U1", "Sam");
    const res = await scan(id, `att_student=${sid}`);
    expect(await res.text()).toContain("checked in late");
    expect(await env.DB.prepare("SELECT late FROM checkins WHERE event_id = ?1").bind(id).first("late")).toBe(1);
    const again = await (await scan(id, `att_student=${sid}`)).text();
    expect(again).toMatch(/Already checked in at \d{1,2}:\d{2} (AM|PM)/);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM checkins").first("n")).toBe(1);
  });

  it("explains when the window isn't open yet or has closed", async () => {
    const future = await insertEvent(env, { start_at: Date.now() + 3 * 3_600_000, end_at: Date.now() + 4 * 3_600_000 });
    await startDisplay(env, future);
    const r1 = await scan(future);
    expect(r1.status).toBe(400);
    expect(await r1.text()).toContain("Check-in opens at");

    const past = await insertEvent(env, { start_at: Date.now() - 3 * 3_600_000, end_at: Date.now() - 3_600_000 });
    await startDisplay(env, past);
    expect(await (await scan(past)).text()).toContain("Check-in is closed");
  });

  it("refuses scans when no admin is displaying the code", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 5 * MIN, end_at: Date.now() + 3_600_000 });
    const res = await scan(id);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("not being displayed");
    await env.DB.prepare("INSERT INTO qr_displays (event_id, admin_email, started_at, expires_at) VALUES (?1, 'a@b', 0, ?2)").bind(id, Date.now() - 1).run();
    expect(await (await scan(id)).text()).toContain("not being displayed");
  });

  it("shows an expired message for bad tokens", async () => {
    const res = await app.request("/checkin?t=nope", {}, env);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("Scan the code on screen again");
  });

  it("redirects to Slack login with a scan ticket when there is no session, and the ticket completes after sign-in", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 5 * MIN, end_at: Date.now() + 3_600_000 });
    await startDisplay(env, id);
    const res = await scan(id);
    expect(res.status).toBe(302);
    const loc = res.headers.get("location")!;
    expect(loc).toMatch(/^\/checkin\/auth\/slack\/login\?ticket=/);
    const ticket = new URL(loc, "https://x").searchParams.get("ticket")!;
    // The scanning browser gets a short-lived HttpOnly cookie the ticket is tied to.
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^att_scan=[^;]+; Max-Age=600; Path=\/checkin; HttpOnly; Secure; SameSite=Lax$/);
    const scanCookie = setCookie.split(";")[0];
    expect(await verifyScanTicket(env, ticket, Date.now(), scanCookie.split("=")[1])).toMatchObject({ eventId: id });

    // Without a session, /complete bounces back to login.
    const noSess = await app.request(`/checkin/complete?ticket=${encodeURIComponent(ticket)}`, { headers: { cookie: scanCookie } }, env);
    expect(noSess.status).toBe(302);

    // Display stopped meanwhile: the ticket still counts.
    await env.DB.prepare("DELETE FROM qr_displays").run();
    const sid = await seedSession(env, "slack", "U1", "Sam");
    const done = await app.request(`/checkin/complete?ticket=${encodeURIComponent(ticket)}`, { headers: { cookie: `att_student=${sid}; ${scanCookie}` } }, env);
    expect(await done.text()).toContain("Checked in!");
    expect(done.headers.get("set-cookie")).toContain("att_scan=;"); // used: cleared
  });

  it("a ticket link passed to someone else does not check them in", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 5 * MIN, end_at: Date.now() + 3_600_000 });
    await startDisplay(env, id);
    const res = await scan(id);
    const ticket = new URL(res.headers.get("location")!, "https://x").searchParams.get("ticket")!;

    // A friend who is signed in, at home, opens the link: they don't have the scanner's cookie.
    const friend = await seedSession(env, "slack", "U2", "Absent Friend");
    const tried = await app.request(`/checkin/complete?ticket=${encodeURIComponent(ticket)}`, { headers: { cookie: `att_student=${friend}` } }, env);
    expect(tried.status).toBe(400);
    expect(await tried.text()).toContain("Scan the code on screen again");
    // Nor does a cookie of their own from some other scan attempt.
    const other = await app.request(`/checkin/complete?ticket=${encodeURIComponent(ticket)}`, { headers: { cookie: `att_student=${friend}; att_scan=made-up` } }, env);
    expect(other.status).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM checkins").first("n")).toBe(0);
  });

  it("recordCheckin computes late from config and is idempotent", async () => {
    const start = Date.now();
    const id = await insertEvent(env, { start_at: start, end_at: start + 3_600_000 });
    expect(await recordCheckin(env, id, "U2", start + 5 * MIN, "manual", "admin@team3467.org")).toEqual({ kind: "recorded", at: start + 5 * MIN, late: false });
    expect(await recordCheckin(env, id, "U3", start + 11 * MIN, "manual")).toMatchObject({ kind: "recorded", late: true });
    expect(await recordCheckin(env, id, "U2", start + 30 * MIN, "qr")).toEqual({ kind: "already", at: start + 5 * MIN, late: false, method: "manual" });
    expect(await recordCheckin(env, "missing", "U2", start, "qr")).toEqual({ kind: "not_found" });
    expect(await env.DB.prepare("SELECT by_email FROM checkins WHERE user_id = 'U2'").first("by_email")).toBe("admin@team3467.org");
  });

  it("never marks check-ins late for all-day events (competitions start at midnight)", async () => {
    const start = Date.now() - 9 * 3_600_000;
    const id = await insertEvent(env, { start_at: start, end_at: start + 86_400_000, all_day: 1 });
    expect(await recordCheckin(env, id, "U4", start + 9 * 3_600_000, "qr")).toMatchObject({ kind: "recorded", late: false });
  });
});

describe("Sign in with Slack", () => {
  let env: any;
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    app = makeApp();
    _resetBotTeamCache();
  });
  afterEach(() => vi.unstubAllGlobals());

  function idToken(claims: Record<string, unknown>) {
    return `${base64urlEncode(JSON.stringify({ alg: "RS256" }))}.${base64urlEncode(JSON.stringify(claims))}.sig`;
  }

  async function startLogin() {
    const res = await app.request("/checkin/auth/slack/login?ticket=abc.def", {}, env);
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get("location")!);
    expect(u.origin + u.pathname).toBe("https://slack.com/openid/connect/authorize");
    expect(res.headers.get("location")).toContain("scope=openid%20profile");
    expect(u.searchParams.get("client_id")).toBe("123.456");
    expect(u.searchParams.get("redirect_uri")).toBe("https://ww.test/checkin/auth/slack/callback");
    return { state: u.searchParams.get("state")!, nonce: u.searchParams.get("nonce")! };
  }

  function mockSlack(claims: Record<string, unknown>, team = "T_TEAM") {
    return mockFetch((url, init) => {
      if (url === "https://slack.com/api/openid.connect.token") {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("code")).toBe("CODE");
        expect(body.get("client_secret")).toBe("slack-client-secret");
        expect(body.get("redirect_uri")).toBe("https://ww.test/checkin/auth/slack/callback");
        return json({ ok: true, access_token: "xoxp", id_token: idToken(claims) });
      }
      if (url.includes("auth.test")) return json({ ok: true, team_id: team, user_id: "UBOT" });
      return undefined;
    });
  }

  const goodClaims = (nonce: string) => ({
    iss: "https://slack.com",
    aud: "123.456",
    sub: "U1",
    nonce,
    exp: Math.floor(Date.now() / 1000) + 300,
    "https://slack.com/user_id": "U1",
    "https://slack.com/team_id": "T_TEAM",
    name: "Sam Student",
  });

  it("creates a slack session and redirects to the completion page", async () => {
    const { state, nonce } = await startLogin();
    mockSlack(goodClaims(nonce));
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/checkin/complete?ticket=abc.def");
    expect(res.headers.get("set-cookie")).toMatch(/att_student=/);
    const s = await env.DB.prepare("SELECT kind, subject, name FROM sessions").first();
    expect(s).toEqual({ kind: "slack", subject: "U1", name: "Sam Student" });
  });

  it("rejects an unknown or reused state", async () => {
    const { state, nonce } = await startLogin();
    mockSlack(goodClaims(nonce));
    expect((await app.request(`/checkin/auth/slack/callback?code=CODE&state=bogus`, {}, env)).status).toBe(400);
    expect((await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env)).status).toBe(302);
    expect((await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env)).status).toBe(400);
  });

  it("rejects a nonce mismatch", async () => {
    const { state } = await startLogin();
    mockSlack(goodClaims("other-nonce"));
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env);
    expect(res.status).toBe(400);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first("n")).toBe(0);
  });

  it("rejects the wrong audience", async () => {
    const { state, nonce } = await startLogin();
    mockSlack({ ...goodClaims(nonce), aud: "999.999" });
    expect((await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env)).status).toBe(400);
  });

  it("rejects users from another workspace", async () => {
    const { state, nonce } = await startLogin();
    mockSlack({ ...goodClaims(nonce), "https://slack.com/team_id": "T_OTHER" });
    const res = await app.request(`/checkin/auth/slack/callback?code=CODE&state=${state}`, {}, env);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("team&#39;s Slack workspace");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first("n")).toBe(0);
  });

  it("logout clears the session", async () => {
    const sid = await seedSession(env, "slack", "U1");
    const res = await app.request("/checkin/auth/logout", { method: "POST", headers: { cookie: `att_student=${sid}` } }, env);
    expect(res.status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first("n")).toBe(0);
  });
});

describe("admin QR API", () => {
  let env: any;
  let app: ReturnType<typeof makeApp>;
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    app = makeApp();
  });

  it("requires an admin dashboard session", async () => {
    const id = await insertEvent(env);
    expect((await app.request(`/api/qr/${id}/start`, { method: "POST" }, env)).status).toBe(401);
    const viewer = await seedSession(env, "google", "viewer@team3467.org");
    expect((await app.request(`/api/qr/${id}/start`, { method: "POST", headers: { cookie: `att_dash=${viewer}` } }, env)).status).toBe(403);
  });

  it("start / token / stop manage the display and return the QR payload", async () => {
    const start = Date.now() + 10 * MIN;
    const id = await insertEvent(env, { start_at: start, end_at: start + 3_600_000 });
    const sid = await seedSession(env, "google", "admin@team3467.org", "Admin");
    const headers = { cookie: `att_dash=${sid}` };

    const res = await app.request(`/api/qr/${id}/start`, { method: "POST", headers }, env);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.url).toBe(`https://ww.test/checkin?t=${body.token}`);
    expect(await verifyQrToken(env, body.token, Date.now())).toMatchObject({ eventId: id });
    expect(body.slotEndsAt % QR_SLOT_MS).toBe(0);
    expect(body.event).toEqual({ id, title: "Team meeting", start_at: start, end_at: start + 3_600_000, all_day: false });
    expect(body.window).toEqual({ opensAt: start - 30 * MIN, closesAt: start + 3_600_000, lateAfter: start + 10 * MIN });
    expect(body.checkedInCount).toBe(0);
    expect(body.displayExpiresAt).toBeGreaterThan(Date.now());
    const d = await env.DB.prepare("SELECT admin_email, expires_at FROM qr_displays WHERE event_id = ?1").bind(id).first();
    expect(d.admin_email).toBe("admin@team3467.org");

    await recordCheckin(env, id, "U1", Date.now(), "qr");
    const hb: any = await (await app.request(`/api/qr/${id}/token`, { headers }, env)).json();
    expect(hb.checkedInCount).toBe(1);

    expect((await app.request(`/api/qr/${id}/stop`, { method: "POST", headers }, env)).status).toBe(200);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM qr_displays").first("n")).toBe(0);
    const actions = (await env.DB.prepare("SELECT action FROM audit_log ORDER BY id").all()).results.map((r: any) => r.action);
    expect(actions).toEqual(["qr.start", "qr.stop"]);
  });

  it("lists who's coming and who's checked in, by first name and last initial", async () => {
    const start = Date.now() + 10 * MIN;
    const id = await insertEvent(env, { start_at: start, end_at: start + 3_600_000 });
    const now = Date.now();
    const users: [string, string][] = [["U1", "Ada Lovelace"], ["U2", "Grace Hopper"], ["U3", "Alan Turing"], ["U4", "Alan Tate"], ["U5", "Linus"]];
    for (const [u, n] of users) {
      await env.DB.prepare("INSERT INTO slack_users (user_id, real_name, updated_at) VALUES (?1, ?2, ?3)").bind(u, n, now).run();
    }
    for (const [u, status] of [["U1", "attending"], ["U2", "attending"], ["U3", "attending"], ["U4", "attending"], ["U5", "not_attending"]]) {
      await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, ?3, ?4, ?4)").bind(id, u, status, now).run();
    }
    await recordCheckin(env, id, "U2", now, "qr");
    await recordCheckin(env, id, "U5", now + 1000, "qr"); // said no, came anyway
    const sid = await seedSession(env, "google", "admin@team3467.org");
    const headers = { cookie: `att_dash=${sid}` };

    const body: any = await (await app.request(`/api/qr/${id}/token`, { headers }, env)).json();
    // Two Alan T.s get their full names; the rest are first name + last initial.
    expect(body.expected.map((p: any) => p.name)).toEqual(["Ada L.", "Alan Tate", "Alan Turing"]);
    expect(body.checkedIn.map((p: any) => [p.id, p.name])).toEqual([["U5", "Linus"], ["U2", "Grace H."]]);
    expect(body.checkedInCount).toBe(2);
  });

  it("adds Slack pictures only when qr.show_photos is on", async () => {
    const id = await insertEvent(env);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO slack_users (user_id, real_name, avatar_url, updated_at) VALUES ('U1', 'Ada Lovelace', 'https://avatars.slack-edge.com/ada_72.png', ?1), ('U2', 'Grace Hopper', NULL, ?1)").bind(now).run();
    await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U2', 'attending', ?2, ?2)").bind(id, now).run();
    await recordCheckin(env, id, "U1", now, "qr");
    const sid = await seedSession(env, "google", "admin@team3467.org");
    const headers = { cookie: `att_dash=${sid}` };

    let body: any = await (await app.request(`/api/qr/${id}/token`, { headers }, env)).json();
    expect(body.checkedIn[0]).not.toHaveProperty("photo");

    await seedConfig(env, `${TEST_CONFIG_YAML}\nqr: { show_photos: true }\n`);
    body = await (await app.request(`/api/qr/${id}/token`, { headers }, env)).json();
    expect(body.checkedIn[0]).toMatchObject({ name: "Ada L.", photo: "https://avatars.slack-edge.com/ada_72.png" });
    expect(body.expected[0]).toMatchObject({ name: "Grace H.", photo: null });
  });

  it("leaves the names out when qr.show_names is off", async () => {
    await seedConfig(env, `${TEST_CONFIG_YAML}\nqr: { show_names: false }\n`);
    const id = await insertEvent(env);
    await recordCheckin(env, id, "U1", Date.now(), "qr");
    const sid = await seedSession(env, "google", "admin@team3467.org");
    const body: any = await (await app.request(`/api/qr/${id}/token`, { headers: { cookie: `att_dash=${sid}` } }, env)).json();
    expect(body.expected).toBeNull();
    expect(body.checkedIn).toBeNull();
    expect(body.checkedInCount).toBe(1);
  });

  it("404s for unknown events and 400s for cancelled ones", async () => {
    const sid = await seedSession(env, "google", "admin@team3467.org");
    const headers = { cookie: `att_dash=${sid}` };
    expect((await app.request(`/api/qr/nope/start`, { method: "POST", headers }, env)).status).toBe(404);
    const id = await insertEvent(env, { status: "cancelled" });
    expect((await app.request(`/api/qr/${id}/start`, { method: "POST", headers }, env)).status).toBe(400);
  });
});

describe("QR display names", () => {
  it("shortens to first name and last initial", async () => {
    const { shortName } = await import("../src/checkin/board");
    expect(shortName("Ada Lovelace")).toBe("Ada L.");
    expect(shortName("  Mary Jo van dyke ")).toBe("Mary D.");
    expect(shortName("Linus")).toBe("Linus");
    expect(shortName("")).toBe("");
  });
});
