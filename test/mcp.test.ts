/**
 * Claude connector (src/mcp/): OAuth sign-in through the dashboard's Google session, the /mcp
 * JSON-RPC endpoint, which tools each person sees, and the Settings connections API.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { app } from "../src/index";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { parseConfigYaml } from "../src/config/schema";
import { mcpAppAccess } from "../src/config/schema";
import { visibleTools, CALLS_PER_MINUTE } from "../src/mcp/server";
import { toJsonSchema } from "../src/mcp/jsonSchema";
import { defineTool } from "../src/mcp/types";
import { APPS, checkRegistry } from "../src/apps/index";
import type { HubApp } from "../src/apps/types";

const BASE = "https://ww.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const ON_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    purchases: { enabled: true }
mcp:
  enabled: true
`;

let env: any;

async function session(email: string, name = "Ada Admin"): Promise<string> {
  const id = `s_${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, ?3, ?4, ?5)")
    .bind(id, email, name, now, now + 3_600_000)
    .run();
  return `att_dash=${id}`;
}

const req = (path: string, init: RequestInit = {}) => app.fetch(new Request(`${BASE}${path}`, init), env);

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes as ArrayBuffer).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Cookies from Set-Cookie headers, as a Cookie header value. */
function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** Run the whole connect flow as `email`; returns the access token. */
async function connect(email = "admin@team3467.org"): Promise<string> {
  const reg = await req("/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  expect(reg.status).toBe(201);
  const client = (await reg.json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st8",
    scope: "windup",
    resource: `${BASE}/mcp`,
  });
  const dash = await session(email);
  const page = await req(`/authorize?${q}`, { headers: { cookie: dash } });
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Allow Claude to use Windup Dashboard?");
  const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
  // The consent page is a raw Response; the dashboard session (1 h left, so renewed) still gets its
  // fresh cookie, once, next to the library's own consent cookie.
  const set = page.headers.getSetCookie();
  expect(set.filter((c) => c === `${dash}; Max-Age=${14 * 86_400}; Path=/; HttpOnly; Secure; SameSite=Lax`)).toHaveLength(1);
  expect(set.filter((c) => c.startsWith("att_dash="))).toHaveLength(1);
  expect(set.length).toBeGreaterThan(1);

  const form = new URLSearchParams({ handle, decision: "approve" });
  const approved = await req("/authorize", {
    method: "POST",
    headers: { cookie: `${dash}; ${cookiesFrom(page)}`, "content-type": "application/x-www-form-urlencoded", origin: BASE },
    body: form.toString(),
  });
  expect(approved.status).toBe(302);
  const back = new URL(approved.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("state")).toBe("st8");
  const code = back.searchParams.get("code")!;

  const tok = await req("/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }).toString(),
  });
  expect(tok.status).toBe(200);
  return ((await tok.json()) as { access_token: string }).access_token;
}

const rpc = (token: string, body: unknown) =>
  req("/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env, ON_YAML);
  vi.unstubAllGlobals();
});

describe("connector switch", () => {
  it("answers 404 on every connector path while mcp.enabled is off", async () => {
    await seedConfig(env, TEST_CONFIG_YAML);
    for (const p of ["/mcp", "/authorize", "/oauth/token", "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource/mcp"]) {
      expect((await req(p)).status, p).toBe(404);
    }
  });

  it("publishes OAuth metadata when on", async () => {
    const as = await req("/.well-known/oauth-authorization-server");
    expect(as.status).toBe(200);
    const meta = (await as.json()) as any;
    expect(meta.issuer).toBe(BASE);
    expect(meta.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(meta.registration_endpoint).toBe(`${BASE}/oauth/register`);
    const pr = await req("/.well-known/oauth-protected-resource/mcp");
    expect(pr.status).toBe(200);
    expect(((await pr.json()) as any).resource).toBe(`${BASE}/mcp`);
  });
});

describe("sign-in", () => {
  it("/mcp without a token is 401 pointing at the resource metadata", async () => {
    const res = await req("/mcp", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata");
  });

  it("/authorize without a dashboard session goes to Google sign-in and comes back", async () => {
    const reg = await req("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = (await reg.json()) as any;
    const q = `response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256&state=x`;
    const res = await req(`/authorize?${q}`);
    expect(res.status).toBe(302);
    const loc = res.headers.get("location")!;
    expect(loc.startsWith("/auth/google/login?redirect=")).toBe(true);
    expect(decodeURIComponent(loc.split("redirect=")[1])).toBe(`/authorize?${q}`);
  });

  it("refuses someone not on the access list", async () => {
    const reg = await req("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    });
    const { client_id } = (await reg.json()) as any;
    const q = `response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${"a".repeat(43)}&code_challenge_method=S256&state=x`;
    const res = await req(`/authorize?${q}`, { headers: { cookie: await session("stranger@example.com") } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("isn&#39;t on the Windup Dashboard access list");
  });

  it("connects, initializes and lists tools; a removed person loses access on the next call", async () => {
    const token = await connect();
    const init = await rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(init.status).toBe(200);
    const ib = (await init.json()) as any;
    expect(ib.result.protocolVersion).toBe("2025-06-18");
    expect(ib.result.serverInfo.name).toBe("windup-dashboard");
    expect((await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

    const list = (await (await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as any;
    expect(Array.isArray(list.result.tools)).toBe(true);
    for (const t of list.result.tools) expect(t.inputSchema.type).toBe("object");

    const unknown = (await (await rpc(token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope_tool", arguments: {} } })).json()) as any;
    expect(unknown.result.isError).toBe(true);

    expect(((await (await rpc(token, { jsonrpc: "2.0", id: 4, method: "bogus" })).json()) as any).error.code).toBe(-32601);

    // Take admin@ off the access list: the same token now gets 403.
    await seedConfig(env, ON_YAML.replace("admins: [admin@team3467.org]", "admins: [other@team3467.org]"));
    expect((await rpc(token, { jsonrpc: "2.0", id: 5, method: "tools/list" })).status).toBe(403);
  });

  it("lists and revokes connections from Settings", async () => {
    const token = await connect();
    const cookie = await session("admin@team3467.org");
    const res = await req("/api/mcp/connections", { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.url).toBe(`${BASE}/mcp`);
    expect(body.connections).toHaveLength(1);
    expect(body.connections[0].clientName).toBe("Claude");
    // Times are ms (the library stores seconds): within a minute of now.
    expect(Math.abs(body.connections[0].createdAt - Date.now())).toBeLessThan(60_000);

    const viewer = await session("viewer@team3467.org", "Vic");
    const forbidden = await req(`/api/mcp/connections/${encodeURIComponent("admin@team3467.org")}/${body.connections[0].id}`, { method: "DELETE", headers: { cookie: viewer, origin: BASE } });
    expect(forbidden.status).toBe(403);

    const del = await req(`/api/mcp/connections/${encodeURIComponent("admin@team3467.org")}/${body.connections[0].id}`, { method: "DELETE", headers: { cookie, origin: BASE } });
    expect(del.status).toBe(200);
    expect((await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);

    // Gone now, so removing it again is a 404, as is an id nobody holds.
    const again = await req(`/api/mcp/connections/${encodeURIComponent("admin@team3467.org")}/${body.connections[0].id}`, { method: "DELETE", headers: { cookie, origin: BASE } });
    expect(again.status).toBe(404);
  });

  it("answers 404, not 500, for ids and emails with a literal %", async () => {
    const cookie = await session("admin@team3467.org");
    const del = (email: string, id: string, c = cookie) => req(`/api/mcp/connections/${encodeURIComponent(email)}/${encodeURIComponent(id)}`, { method: "DELETE", headers: { cookie: c, origin: BASE } });
    for (const [email, id] of [
      ["admin@team3467.org", "50%off"],
      ["admin@team3467.org", "%E0%A4%A"],
      ["a%b@team3467.org", "abc"],
      ["%zz@team3467.org", "%"],
    ]) {
      const res = await del(email, id);
      expect(res.status, `${email} ${id}`).toBe(404);
      expect(((await res.json()) as any).error).toBe("not_found");
    }
    // A mentor still can't touch someone else's, % or not.
    expect((await del("a%b@team3467.org", "abc", await session("viewer@team3467.org", "Vic"))).status).toBe(403);
  });
});

describe("which tools a person sees", () => {
  const read = defineTool({ name: "demo_read", title: "Read", description: "r", input: z.object({}), access: "read", run: async () => ({ ok: 1 }) });
  const write = defineTool({ name: "demo_write", title: "Write", description: "w", input: z.object({}), access: "write", run: async () => ({ ok: 2 }) });
  const demo: HubApp = { id: "demo", name: "Demo", mcpTools: [read, write] };
  const cfgWith = (yaml: string) => {
    const r = parseConfigYaml(`${TEST_CONFIG_YAML}\n${yaml}`);
    if (!r.ok) throw new Error(r.errors.join("\n"));
    return r.config;
  };
  const admin = { email: "a@x", name: null, role: "admin" as const };
  const viewer = { email: "v@x", name: null, role: "mentor" as const };

  it("hides an app's tools unless the connector and the app's switch are on", () => {
    expect(visibleTools(testConfig(), admin, [demo])).toHaveLength(0);
    expect(visibleTools(cfgWith("mcp: { enabled: true }"), admin, [demo])).toHaveLength(0);
    const on = cfgWith("mcp: { enabled: true, apps: { demo: { enabled: true } } }");
    expect(visibleTools(on, admin, [demo]).map((t) => t.tool.name)).toEqual(["demo_read"]);
  });

  it("gives write tools only to admins with write on", () => {
    const on = cfgWith("mcp: { enabled: true, apps: { demo: { enabled: true, write: true } } }");
    expect(visibleTools(on, admin, [demo]).map((t) => t.tool.name)).toEqual(["demo_read", "demo_write"]);
    expect(visibleTools(on, viewer, [demo]).map((t) => t.tool.name)).toEqual(["demo_read"]);
  });

  it("an app switched off in hub.apps offers nothing", () => {
    const cfg = cfgWith("hub: { apps: { demo: { enabled: false } } }\nmcp: { enabled: true, apps: { demo: { enabled: true, write: true } } }");
    expect(visibleTools(cfg, admin, [demo])).toHaveLength(0);
  });

  it("Purchases is on by default, apps with student data are off", () => {
    const cfg = cfgWith("hub: { apps: { purchases: { enabled: true }, transport: { enabled: true } } }\nmcp: { enabled: true }");
    expect(mcpAppAccess(cfg, "purchases")).toEqual({ enabled: true, write: true });
    expect(mcpAppAccess(cfg, "attendance")).toEqual({ enabled: false, write: false });
    expect(mcpAppAccess(cfg, "transport")).toEqual({ enabled: false, write: false });
  });

  it("every hub app offers tools, and the defaults give an admin only Purchases", () => {
    for (const a of APPS) expect(a.mcpTools?.length, `${a.id} has no Claude connector tools`).toBeGreaterThan(0);
    const cfg = cfgWith("hub: { apps: { purchases: { enabled: true }, transport: { enabled: true } } }\nmcp: { enabled: true }");
    const names = visibleTools(cfg, admin).map((t) => t.tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.startsWith("purchases_"))).toBe(true);
    expect(names).toContain("purchases_record_order");
    const viewerNames = visibleTools(cfg, viewer).map((t) => t.tool.name);
    expect(viewerNames).not.toContain("purchases_record_order");
    const all = cfgWith("hub: { apps: { purchases: { enabled: true }, transport: { enabled: true } } }\nmcp: { enabled: true, apps: { attendance: { enabled: true }, transport: { enabled: true } } }");
    const prefixes = new Set(visibleTools(all, viewer).map((t) => t.tool.name.split("_")[0]));
    expect([...prefixes].sort()).toEqual(["attendance", "purchases", "transport"]);
  });

  it("checkRegistry wants tool names prefixed with the app id and unique", () => {
    expect(() => checkRegistry([{ id: "demo", name: "D", mcpTools: [{ ...read, name: "other_read" }] }])).toThrow(/start with "demo_"/);
    expect(() => checkRegistry([{ id: "demo", name: "D", mcpTools: [read, read] }])).toThrow(/Duplicate MCP tool/);
  });
});

describe("tool calls", () => {
  it("rate-limits each person", async () => {
    const token = await connect();
    // Use a tool that exists for admins with Purchases on, or the unknown-tool path still counts nothing;
    // so fill the counter directly and check the next call is refused.
    const now = Date.now();
    await env.DB.prepare("INSERT INTO mcp_calls (email, window_start, count) VALUES (?1, ?2, ?3)").bind("admin@team3467.org", now - (now % 60_000), CALLS_PER_MINUTE).run();
    const list = (await (await rpc(token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any;
    const name = list.result.tools[0]?.name;
    if (!name) return; // no app tools registered yet
    const res = (await (await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: {} } })).json()) as any;
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toContain("Too many calls");
  });
});

describe("JSON Schema from zod", () => {
  it("covers the types tool inputs use", () => {
    const s = toJsonSchema(
      z.object({
        id: z.string().min(1).max(20).describe("The id"),
        n: z.number().int().min(1).max(9).optional(),
        when: z.string().regex(/^\d{4}$/).nullable().optional(),
        kind: z.enum(["a", "b"]).default("a"),
        tags: z.array(z.string()).max(3),
        flag: z.boolean(),
      }),
    );
    expect(s).toMatchObject({
      type: "object",
      required: ["id", "tags", "flag"],
      properties: {
        id: { type: "string", minLength: 1, maxLength: 20, description: "The id" },
        n: { type: "integer", minimum: 1, maximum: 9 },
        when: { type: ["string", "null"], pattern: "^\\d{4}$" },
        kind: { type: "string", enum: ["a", "b"], default: "a" },
        tags: { type: "array", items: { type: "string" }, maxItems: 3 },
        flag: { type: "boolean" },
      },
    });
  });
});
