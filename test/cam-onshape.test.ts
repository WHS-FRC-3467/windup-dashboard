/** Windup CAM and Onshape (src/apps/cam/onshape.ts): connecting an account, token storage, importing parts, the panel page. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam } from "./helpers/cam";
import { camApp } from "../src/apps/cam/index";
import { accessTokenFor, cleanOnshapeLink, panelHtml, seal, unseal } from "../src/apps/cam/onshape";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const YAML = `${TEST_CONFIG_YAML}\nhub:\n  apps:\n    cam: { enabled: true }\n`;
const DID = "a".repeat(24);
const WID = "b".repeat(24);
const EID = "c".repeat(24);
const LINK = `https://cad.onshape.com/documents/${DID}/w/${WID}/e/${EID}`;

describe("Windup CAM: Onshape", () => {
  let env: any;
  let cam: ReturnType<typeof fakeCam>;
  let tokenCalls: { body: URLSearchParams; auth: string }[];
  let tokenAnswer: () => Response;
  const app = new Hono();
  app.route("/api/cam", camApp.api as any);
  app.route(camApp.pages!.mount, camApp.pages!.routes as any);
  const who = (email: string) => ({ email, name: "Vic Viewer", role: "mentor" as const });

  async function session(subject: string, name: string) {
    const id = `google-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, ?3, ?4, ?5)").bind(id, subject, name, Date.now(), Date.now() + 86_400_000).run();
    return `att_dash=${id}`;
  }

  async function call(method: string, path: string, cookie: string | null, body?: unknown) {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* html or a redirect */
    }
    return { status: res.status, data, headers: res.headers };
  }

  /** Run the connect flow for a signed-in person; returns where the callback sent them. */
  async function connect(cookie: string, redirect = "/cam/new") {
    const start = await call("GET", `/cam/x/onshape/connect?redirect=${encodeURIComponent(redirect)}`, cookie);
    expect(start.status).toBe(302);
    const to = new URL(start.headers.get("location")!);
    const done = await call("GET", `/cam/x/onshape/callback?code=the-code&state=${to.searchParams.get("state")}`, cookie);
    return { authorize: to, location: done.headers.get("location")! };
  }

  let admin: string, viewer: string;

  beforeEach(async () => {
    cam = fakeCam();
    env = makeEnv({ CAM: cam, CAM_FILES: new TestKV(), ONSHAPE_CLIENT_ID: "client-id", ONSHAPE_CLIENT_SECRET: "client-secret" });
    await seedConfig(env, YAML);
    admin = await session(ADMIN, "Ada Admin");
    viewer = await session(VIEWER, "Vic Viewer");
    tokenCalls = [];
    tokenAnswer = () => new Response(JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        expect(String(url)).toBe("https://oauth.onshape.com/oauth/token");
        tokenCalls.push({ body: new URLSearchParams(String(init!.body)), auth: (init!.headers as Record<string, string>).authorization });
        return tokenAnswer();
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  describe("links", () => {
    it("accepts Part Studio links on cad.onshape.com and drops the rest of the address", () => {
      expect(cleanOnshapeLink(`${LINK}?renderMode=0&uiState=abc#frag`)).toBe(LINK);
      expect(cleanOnshapeLink(` ${LINK.replace("/w/", "/v/")} `)).toBe(LINK.replace("/w/", "/v/"));
      expect(cleanOnshapeLink(LINK.replace("/documents/", "/documents/d/"))).toBe(LINK);
    });

    it("refuses anything else", () => {
      for (const bad of ["", "nope", LINK.replace("https:", "http:"), LINK.replace("cad.onshape.com", "cad.onshape.com.evil.example"), LINK.replace("cad.onshape.com", "evil.example"), `https://cad.onshape.com/documents/${DID}`, `https://user:pw@evil.example/documents/${DID}/w/${WID}/e/${EID}`]) {
        expect(() => cleanOnshapeLink(bad), bad).toThrow();
      }
    });
  });

  describe("connecting", () => {
    it("is hidden until the OAuth application is configured", async () => {
      env.ONSHAPE_CLIENT_ID = undefined;
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data).toEqual({ configured: false, connected: false, connectedAt: null });
      const start = await call("GET", "/cam/x/onshape/connect", viewer);
      expect(start.headers.get("location")).toBe("/cam/new?onshape_result=not_set_up");
      expect((await call("POST", "/api/cam/onshape/parts", viewer, { link: LINK })).status).toBe(503);
    });

    it("sends the person to Onshape with read-only scope, then stores encrypted tokens", async () => {
      const { authorize, location } = await connect(viewer, `/cam/new?onshape=${encodeURIComponent(LINK)}`);
      expect(authorize.origin + authorize.pathname).toBe("https://oauth.onshape.com/oauth/authorize");
      expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ response_type: "code", client_id: "client-id", redirect_uri: "https://ww.test/cam/x/onshape/callback", scope: "OAuth2Read" });
      expect(location).toBe(`/cam/new?onshape=${encodeURIComponent(LINK)}&onshape_result=connected`);
      expect(tokenCalls).toHaveLength(1);
      expect(Object.fromEntries(tokenCalls[0].body)).toEqual({ grant_type: "authorization_code", code: "the-code", redirect_uri: "https://ww.test/cam/x/onshape/callback" });
      expect(tokenCalls[0].auth).toBe(`Basic ${btoa("client-id:client-secret")}`);

      const row = await env.DB.prepare("SELECT * FROM cam_onshape_tokens").first();
      expect(row.email).toBe(VIEWER);
      expect(JSON.stringify(row)).not.toContain("access-1");
      expect(JSON.stringify(row)).not.toContain("refresh-1");
      expect(await unseal(env, row.access_enc)).toBe("access-1");
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data.connected).toBe(true);
      expect((await call("GET", "/api/cam/onshape/status", admin)).data.connected).toBe(false); // per person
      const log = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'cam.onshape_connect'").all();
      expect(log.results).toEqual([{ actor: VIEWER }]);
    });

    it("a different key cannot read the stored tokens", async () => {
      const sealed = await seal(env, "secret-token");
      expect(await unseal(env, sealed)).toBe("secret-token");
      await expect(unseal({ ...env, SESSION_SECRET: "another-secret-0123456789abcdef" }, sealed)).rejects.toThrow();
    });

    it("refuses a callback with a bad, reused or someone else's state", async () => {
      const start = await call("GET", "/cam/x/onshape/connect", viewer);
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      // Another signed-in person can't finish the viewer's sign-in.
      expect((await call("GET", `/cam/x/onshape/callback?code=x&state=${state}`, admin)).headers.get("location")).toBe("/cam/new?onshape_result=expired");
      // The state was consumed by that attempt.
      expect((await call("GET", `/cam/x/onshape/callback?code=x&state=${state}`, viewer)).headers.get("location")).toBe("/cam/new?onshape_result=expired");
      expect((await call("GET", "/cam/x/onshape/callback?code=x&state=made-up", viewer)).headers.get("location")).toBe("/cam/new?onshape_result=expired");
      expect(tokenCalls).toHaveLength(0);
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data.connected).toBe(false);
    });

    it("handles a declined or refused sign-in, and only returns to pages of this app", async () => {
      let start = await call("GET", "/cam/x/onshape/connect?redirect=https://evil.example/", viewer);
      let state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      expect((await call("GET", `/cam/x/onshape/callback?error=access_denied&state=${state}`, viewer)).headers.get("location")).toBe("/cam/new?onshape_result=declined");
      start = await call("GET", "/cam/x/onshape/connect?redirect=/settings", viewer);
      state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      tokenAnswer = () => new Response("invalid_grant", { status: 400 });
      expect((await call("GET", `/cam/x/onshape/callback?code=bad&state=${state}`, viewer)).headers.get("location")).toBe("/cam/new?onshape_result=failed");
    });

    it("needs a staff session, and sends a signed-out person to sign in", async () => {
      const start = await call("GET", "/cam/x/onshape/connect", null);
      expect(start.headers.get("location")).toBe("/auth/google/login?redirect=%2Fcam%2Fnew");
      expect((await call("POST", "/api/cam/onshape/import", null, { link: LINK })).status).toBe(401);
    });

    it("disconnect forgets the tokens", async () => {
      await connect(viewer);
      expect((await call("POST", "/api/cam/onshape/disconnect", viewer)).status).toBe(200);
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM cam_onshape_tokens").first()).toEqual({ n: 0 });
      expect((await call("POST", "/api/cam/onshape/parts", viewer, { link: LINK })).data.error).toBe("onshape_reconnect");
    });
  });

  describe("tokens", () => {
    it("refreshes an expiring token and keeps the refresh token when Onshape doesn't send a new one", async () => {
      await connect(viewer);
      await env.DB.prepare("UPDATE cam_onshape_tokens SET expires_at = ?1").bind(Date.now() + 60_000).run();
      tokenAnswer = () => new Response(JSON.stringify({ access_token: "access-2", expires_in: 3600 }), { status: 200 });
      expect(await accessTokenFor(env, who(VIEWER))).toBe("access-2");
      expect(Object.fromEntries(tokenCalls.at(-1)!.body)).toEqual({ grant_type: "refresh_token", refresh_token: "refresh-1" });
      const row = await env.DB.prepare("SELECT * FROM cam_onshape_tokens").first();
      expect(await unseal(env, row.refresh_enc)).toBe("refresh-1");
      // A fresh token is used as is.
      const before = tokenCalls.length;
      expect(await accessTokenFor(env, who(VIEWER))).toBe("access-2");
      expect(tokenCalls.length).toBe(before);
    });

    it("a refused refresh removes the tokens and asks to reconnect", async () => {
      await connect(viewer);
      await env.DB.prepare("UPDATE cam_onshape_tokens SET expires_at = 1").run();
      tokenAnswer = () => new Response("invalid_grant", { status: 400 });
      await expect(accessTokenFor(env, who(VIEWER))).rejects.toMatchObject({ status: 401, code: "onshape_reconnect" });
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data.connected).toBe(false);
    });

    it("an outage keeps the tokens", async () => {
      await connect(viewer);
      await env.DB.prepare("UPDATE cam_onshape_tokens SET expires_at = 1").run();
      vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
      await expect(accessTokenFor(env, who(VIEWER))).rejects.toMatchObject({ status: 502 });
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data.connected).toBe(true);
    });
  });

  describe("importing", () => {
    beforeEach(async () => {
      await connect(viewer);
    });

    it("lists the parts in a Part Studio", async () => {
      const r = await call("POST", "/api/cam/onshape/parts", viewer, { link: `${LINK}?renderMode=0` });
      expect(r.status).toBe(200);
      expect(r.data).toEqual({ link: LINK, parts: [{ bodyId: "JHD", name: "Side plate", flatFaces: 6 }, { bodyId: "JHH", name: "Spacer", flatFaces: 0 }] });
      const sent = cam.calls.at(-1)!;
      expect(sent.path).toBe("/v1/onshape/parts");
      expect(sent.body).toEqual({ url: LINK, access_token: "access-1" });
    });

    it("imports a part, stores it with its Onshape link, and reports the model's thickness", async () => {
      const r = await call("POST", "/api/cam/onshape/import", viewer, { link: LINK, bodyId: "JHD" });
      expect(r.status).toBe(201);
      expect(r.data.thickness).toBe(0.25);
      expect(r.data.part).toMatchObject({ name: "Side plate", source: "onshape", sourceRef: LINK, width: 10, height: 6, numHoles: 5, numPockets: 1, hasFile: true });
      expect(JSON.stringify(r.data)).not.toContain("access-1");
      expect((await call("GET", `/api/cam/parts/${r.data.part.id}/dxf`, viewer)).data).toBe(DXF);
      expect(cam.calls.at(-1)!.body).toMatchObject({ url: LINK, body_id: "JHD", access_token: "access-1" });
      // The wizard can open with it.
      await call("GET", `/cam/x/wizard?part=${r.data.part.id}`, viewer);
      expect(cam.calls.at(-1)!.body.preload_parts).toEqual([{ name: "Side plate", url: `/api/cam/parts/${r.data.part.id}/dxf` }]);
      const log = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'cam.onshape_import'").all();
      expect(log.results).toEqual([{ actor: VIEWER }]);
    });

    it("passes on the generator's reason when a part can't be imported", async () => {
      const r = await call("POST", "/api/cam/onshape/import", viewer, { link: LINK, bodyId: "JHH" });
      expect(r.status).toBe(400);
      expect(r.data.error).toBe("no_face");
      expect(r.data.message).toMatch(/flat face/);
    });

    it("rejects bad links before using the token", async () => {
      const before = cam.calls.length;
      const r = await call("POST", "/api/cam/onshape/import", viewer, { link: "https://evil.example/documents/x" });
      expect(r.status).toBe(400);
      expect(r.data.error).toBe("bad_link");
      expect(cam.calls.length).toBe(before);
    });

    it("when Onshape refuses the token, the connection is dropped", async () => {
      cam.onshapeRefuses = true;
      const r = await call("POST", "/api/cam/onshape/parts", viewer, { link: LINK });
      expect(r.status).toBe(401);
      expect(r.data.error).toBe("onshape_reconnect");
      expect((await call("GET", "/api/cam/onshape/status", viewer)).data.connected).toBe(false);
    });

    it("someone who hasn't connected is asked to", async () => {
      const r = await call("POST", "/api/cam/onshape/import", admin, { link: LINK });
      expect(r.status).toBe(401);
      expect(r.data.error).toBe("onshape_reconnect");
    });
  });

  describe("the panel inside Onshape", () => {
    it("needs no sign-in, may only be framed by Onshape, and links to the dashboard with the tab's address", async () => {
      const r = await call("GET", `/cam/x/onshape/panel?documentId=${DID}&workspaceId=${WID}&elementId=${EID}`, null);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-security-policy")).toContain("frame-ancestors https://cad.onshape.com");
      expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(r.data).toContain(`href="https://ww.test/cam/new?onshape=${encodeURIComponent(LINK)}"`);
      expect(r.data).toContain('target="_blank"');
      expect(r.data).not.toContain("<script");
    });

    it("uses the version when Onshape leaves the workspace placeholder unfilled", () => {
      const html = panelHtml(env, { documentId: DID, workspaceId: "{$workspaceId}", versionId: WID, elementId: EID });
      expect(html).toContain(encodeURIComponent(`https://cad.onshape.com/documents/${DID}/v/${WID}/e/${EID}`));
    });

    it("never echoes unexpected values into the page", () => {
      const html = panelHtml(env, { documentId: '"><script>alert(1)</script>', workspaceId: WID, elementId: EID });
      expect(html).not.toContain("<script");
      expect(html).toContain('href="https://ww.test/cam/new"');
    });
  });
});
