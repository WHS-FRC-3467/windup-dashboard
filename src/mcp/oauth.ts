/**
 * Sign-in for the Claude connector. This Worker is both the OAuth authorization server (issuer =
 * PUBLIC_BASE_URL) and the protected resource (<base>/mcp), using @cloudflare/workers-oauth-provider.
 * Grants and tokens live in the OAUTH_KV namespace (hashed; props encrypted by the library).
 *
 *   GET  /.well-known/oauth-authorization-server     library (RFC 8414 metadata)
 *   GET  /.well-known/oauth-protected-resource/mcp   library (RFC 9728 metadata)
 *   POST /oauth/register                             library (dynamic client registration)
 *   POST /oauth/token                                library (codes, refresh, revocation)
 *   GET  /authorize                                  ours: Google sign-in, access list, consent page
 *   POST /authorize                                  ours: Allow / Cancel
 *   POST /mcp                                        library checks the token, then src/mcp/server.ts
 *
 * The login step is the dashboard's own Google sign-in (/auth/google/login?redirect=…), so the
 * person's role comes from the same access list. See docs/MCP_PLAN.md §5.
 */
import { Hono, type Context } from "hono";
import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  type ConsentDescription,
  type GrantSummary,
} from "@cloudflare/workers-oauth-provider";
import type { AppEnv, Env } from "../env";
import { getConfig } from "../config/load";
import type { AppConfig, Role } from "../config/schema";
import { resolveRole } from "../auth/roles";
import { audit, getSession } from "../auth/session";
import { esc, page } from "../checkin/html";
import type { McpGrantProps } from "./types";
import { handleMcp, visibleTools } from "./server";

/** The one scope a grant carries; what a person may do comes from their dashboard role. */
export const MCP_SCOPE = "windup";
const FOOTER = "Windup Dashboard · Team 3467";

const baseUrl = (env: Env) => env.PUBLIC_BASE_URL.replace(/\/+$/, "");
export const mcpResource = (env: Env) => `${baseUrl(env)}/mcp`;

const servers = new Map<string, { auth: OAuthAuthorizationServer<Env>; resource: OAuthResourceServer<Env, McpGrantProps> }>();

/** The authorization and resource servers for this deployment's base URL (built once per isolate). */
export function oauthServers(env: Env) {
  const base = baseUrl(env);
  let s = servers.get(base);
  if (!s) {
    const auth = new OAuthAuthorizationServer<Env>({
      issuer: base,
      resources: [`${base}/mcp`],
      clientRegistrationEndpoint: "/oauth/register",
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [MCP_SCOPE],
      // A grant stays while it's used: each refresh pushes expiry 30 days out.
      refreshTokenIdleTTL: 30 * 86_400,
      // Claude's connector is a confidential web client; public clients (Claude Code, desktop) use PKCE.
    });
    const resource = new OAuthResourceServer<Env, McpGrantProps>({
      resourceMetadata: { resource: `${base}/mcp`, authorization_servers: [base], resource_name: "Windup Dashboard" },
      validateToken: (env) => (res, token) => auth.validateToken<McpGrantProps>(res, token, env),
      handler: {
        fetch: (request, env, ctx) => handleMcp(request, env, ctx.props, (p) => ctx.waitUntil(p)),
      },
    });
    s = { auth, resource };
    servers.set(base, s);
  }
  return s;
}

/** Hono gives no ExecutionContext in tests; the library needs one. */
function execCtx(c: Context<AppEnv>): ExecutionContext {
  try {
    return c.executionCtx as unknown as ExecutionContext;
  } catch {
    return { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
  }
}

const html = (body: string, status = 200, headers?: Headers) => {
  const h = headers ?? new Headers();
  h.set("content-type", "text/html; charset=utf-8");
  h.set("cache-control", "no-store");
  return new Response(body, { status, headers: h });
};

const problemPage = (title: string, lines: string[], status = 400, icon = "⚠️") => html(page(title, `<div class="icon">${icon}</div><h1>${esc(title)}</h1>${lines.map((l) => `<p class="muted">${esc(l)}</p>`).join("")}`, FOOTER), status);

/** What the consent page lists: one line per app whose tools this person would get. */
function abilities(cfg: AppConfig, email: string, role: Role): string[] {
  const byApp = new Map<string, { name: string; read: number; write: number }>();
  for (const { app, tool } of visibleTools(cfg, { email, name: null, role })) {
    const e = byApp.get(app.id) ?? { name: app.name, read: 0, write: 0 };
    e[tool.access === "write" ? "write" : "read"]++;
    byApp.set(app.id, e);
  }
  return [...byApp.values()].map((a) => (a.write ? `${a.name}: read and add data` : `${a.name}: read only`));
}

function consentHtml(d: ConsentDescription, handle: string, who: { email: string; name: string | null; role: string }, can: string[]): string {
  const origin = d.clientDomain
    ? `Published by <strong>${esc(d.clientDomain)}</strong>.`
    : `This app registered itself, so its name isn't verified.`;
  const local = d.redirectIsLoopback
    ? `<p class="late">This sends access to an app on your computer. Continue only if you just started connecting from it.</p>`
    : "";
  const list = can.length
    ? `<ul style="text-align:left;margin:10px auto;max-width:320px;padding-left:20px">${can.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
    : `<p class="muted">No apps are switched on for the connector yet, so it can't do anything until an admin turns some on in Settings.</p>`;
  return page(
    `Connect ${d.clientName}`,
    `<h1>Allow ${esc(d.clientName)} to use Windup Dashboard?</h1>
<p class="muted">${origin} Access goes to <strong>${esc(d.redirectHost)}</strong>.</p>
${local}
<p>It will act as <strong>${esc(who.name || who.email)}</strong> (${esc(who.role)}) and can use:</p>
${list}
<p class="muted">It never sends Slack messages. You can disconnect it any time in Settings.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${esc(handle)}">
  <button class="btn" name="decision" value="approve" type="submit">Allow</button>
  <div><button class="link" name="decision" value="deny" type="submit">Cancel</button></div>
</form>`,
    FOOTER,
  );
}

function authorizeFailure(e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
  if (e instanceof AuthorizationError) return problemPage("Can't connect", [e.description, "Start connecting again from Claude."]);
  if (e instanceof CimdFetchError) return problemPage("Can't connect", ["This app could not be verified. Start connecting again from Claude."]);
  throw e;
}

/** Signed-in staff member for /authorize, or a Response to send instead. */
async function staffOrRedirect(c: Context<AppEnv>): Promise<{ email: string; name: string | null; role: Role; cfg: AppConfig } | Response> {
  const s = await getSession(c, "google");
  const url = new URL(c.req.url);
  if (!s) return c.redirect(`/auth/google/login?redirect=${encodeURIComponent(url.pathname + url.search)}`, 302);
  const cfg = await getConfig(c.env);
  const role = await resolveRole(c.env, cfg, s.subject);
  if (!role) {
    return problemPage("No access", [`${s.subject} isn't on the Windup Dashboard access list.`, "Ask a dashboard admin to add you, then connect again."], 403, "🔒");
  }
  return { email: s.subject, name: s.name, role, cfg };
}

export const mcpRoutes = new Hono<AppEnv>();

mcpRoutes.get("/authorize", async (c) => {
  const oauth = oauthServers(c.env).auth.getOAuthApi(c.env);
  let request;
  try {
    request = await oauth.parseAuthRequest(c.req.raw);
  } catch (e) {
    return authorizeFailure(e);
  }
  const who = await staffOrRedirect(c);
  if (who instanceof Response) return who;
  try {
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return html(consentHtml(details, consent.handle, who, abilities(who.cfg, who.email, who.role)), 200, consent.headers);
  } catch (e) {
    return authorizeFailure(e);
  }
});

mcpRoutes.post("/authorize", async (c) => {
  const oauth = oauthServers(c.env).auth.getOAuthApi(c.env);
  const who = await staffOrRedirect(c);
  if (who instanceof Response) return who;
  const form = await c.req.raw.clone().formData();
  const handle = String(form.get("handle") ?? "");
  try {
    if (form.get("decision") !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope: [MCP_SCOPE] });
    const client = await oauth.lookupClient(approved.request.clientId);
    const props: McpGrantProps = { email: who.email, name: who.name };
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: who.email.toLowerCase(),
      metadata: { clientName: client?.clientName ?? null, connectedAt: Date.now() },
      scope: [MCP_SCOPE],
      props,
    });
    await audit(c.env, who.email, "mcp.connect", { client: client?.clientName ?? approved.request.clientId });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (e) {
    return authorizeFailure(e);
  }
});

mcpRoutes.all("/mcp", (c) => oauthServers(c.env).resource.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.all("/mcp/*", (c) => oauthServers(c.env).resource.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.get("/.well-known/oauth-protected-resource", (c) => oauthServers(c.env).resource.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.get("/.well-known/oauth-protected-resource/*", (c) => oauthServers(c.env).resource.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.all("/.well-known/oauth-authorization-server", (c) => oauthServers(c.env).auth.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.all("/.well-known/oauth-authorization-server/*", (c) => oauthServers(c.env).auth.fetch(c.req.raw, c.env, execCtx(c)));
mcpRoutes.all("/oauth/*", (c) => oauthServers(c.env).auth.fetch(c.req.raw, c.env, execCtx(c)));

// ---------------------------------------------------------------------------
// Connections (grants), for the Settings page
// ---------------------------------------------------------------------------

export interface McpConnection {
  id: string;
  email: string;
  clientName: string | null;
  createdAt: number;
  expiresAt: number | null;
}

/** Seconds or ms since epoch → ms. */
const toMs = (t: number) => (t < 1e12 ? t * 1000 : t);

/** Every grant held by these people (lowercased emails). Times in ms. */
export async function listConnections(env: Env, emails: string[]): Promise<McpConnection[]> {
  const oauth = oauthServers(env).auth.getOAuthApi(env);
  const out: McpConnection[] = [];
  for (const email of [...new Set(emails.map((e) => e.toLowerCase()))]) {
    let cursor: string | undefined;
    do {
      const page = await oauth.listUserGrants(email, { cursor, limit: 100 });
      for (const g of page.items as GrantSummary[]) {
        // The library keeps grant times in seconds; the dashboard uses ms.
        out.push({ id: g.id, email, clientName: g.metadata?.clientName ?? null, createdAt: toMs(g.createdAt), expiresAt: g.expiresAt ? toMs(g.expiresAt) : null });
      }
      cursor = page.cursor;
    } while (cursor);
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** Whether this person holds a grant with this id. */
export async function connectionExists(env: Env, email: string, grantId: string): Promise<boolean> {
  const oauth = oauthServers(env).auth.getOAuthApi(env);
  let cursor: string | undefined;
  do {
    const page = await oauth.listUserGrants(email.toLowerCase(), { cursor, limit: 100 });
    if ((page.items as GrantSummary[]).some((g) => g.id === grantId)) return true;
    cursor = page.cursor;
  } while (cursor);
  return false;
}

export async function revokeConnection(env: Env, email: string, grantId: string): Promise<void> {
  await oauthServers(env).auth.getOAuthApi(env).revokeGrant(grantId, email.toLowerCase());
}
