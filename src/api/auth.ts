/**
 * Dashboard sign-in with Google (OAuth 2.0 / OpenID Connect authorization code flow).
 * Mounted at /auth.
 *   GET  /auth/google/login?redirect=/path
 *   GET  /auth/google/callback
 *   POST /auth/logout
 *   GET  /auth/slack/link?redirect=/path   staff: connect your Slack account (Sign in with Slack)
 *   POST /auth/slack/unlink                staff: disconnect it
 */
import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "../env";
import { getConfig } from "../config/load";
import { resolveRole } from "../auth/roles";
import { audit, consumeOAuthState, createOAuthState, createSession, destroySession, getSession, safeRedirect, type OAuthState } from "../auth/session";
import { linkStaffSlack, staffSlackFor, unlinkStaffSlack } from "../auth/staffSlack";
import { base64urlDecodeToString, randomId } from "../lib/crypto";
import { sameOriginOnly } from "./http";
import { slackAuthorizeUrl, type SlackIdentity } from "../checkin/slackOidc";

export const authRoutes = new Hono<AppEnv>();

const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export function googleRedirectUri(env: Env): string {
  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/auth/google/callback`;
}

export interface IdTokenClaims {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  nonce?: string;
  sub?: string;
}

/**
 * Decode the id_token payload. The token comes straight from Google's token endpoint over TLS
 * (authenticated with our client secret), so per OIDC Core 3.1.3.7 the signature check may be skipped;
 * the claims are still validated.
 */
export function decodeIdToken(idToken: string): IdTokenClaims | null {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(base64urlDecodeToString(parts[1])) as IdTokenClaims;
  } catch {
    return null;
  }
}

export function validateClaims(claims: IdTokenClaims | null, env: Env, nonce: string | null, now = Date.now()): string | null {
  if (!claims) return "Invalid ID token.";
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(env.GOOGLE_OAUTH_CLIENT_ID)) return "ID token audience mismatch.";
  if (!claims.iss || !GOOGLE_ISSUERS.has(claims.iss)) return "ID token issuer mismatch.";
  if (!nonce || claims.nonce !== nonce) return "Sign-in nonce mismatch.";
  if (typeof claims.exp === "number" && claims.exp * 1000 < now - 60_000) return "ID token expired.";
  if (!claims.email) return "Google didn't share an email address.";
  if (claims.email_verified !== true && claims.email_verified !== "true") return "Your Google email address isn't verified.";
  return null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Windup Dashboard</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1d2330;--card:#fff;--muted:#5b6475;--accent:#1f5fbf}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--fg:#e6e9ef;--card:#1b2029;--muted:#9aa3b2;--accent:#6ea2ff}}
body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);display:grid;place-items:center;min-height:100vh;padding:16px;box-sizing:border-box}
main{background:var(--card);border-radius:12px;padding:28px 32px;max-width:460px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
h1{font-size:1.3rem;margin:0 0 12px}p{color:var(--muted)}a{color:var(--accent)}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

authRoutes.get("/google/login", async (c) => {
  const redirect = safeRedirect(c.req.query("redirect"));
  const nonce = randomId(16);
  const state = await createOAuthState(c.env, "google", redirect, nonce);
  const u = new URL(GOOGLE_AUTH);
  u.searchParams.set("client_id", c.env.GOOGLE_OAUTH_CLIENT_ID);
  u.searchParams.set("redirect_uri", googleRedirectUri(c.env));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid email profile");
  u.searchParams.set("state", state);
  u.searchParams.set("nonce", nonce);
  u.searchParams.set("prompt", "select_account");
  return c.redirect(u.toString(), 302);
});

authRoutes.get("/google/callback", async (c) => {
  const fail = (msg: string, status: 400 | 403 | 502 = 400) =>
    c.html(page("Sign-in failed", `<p>${esc(msg)}</p><p><a href="/auth/google/login">Try again</a></p>`), status);

  const err = c.req.query("error");
  if (err) return fail(err === "access_denied" ? "Sign-in was cancelled." : `Google returned an error: ${err}`);
  const code = c.req.query("code");
  const stateParam = c.req.query("state");
  if (!code || !stateParam) return fail("Missing sign-in parameters.");
  const state = await consumeOAuthState(c.env, stateParam, "google");
  if (!state) return fail("This sign-in link expired or was already used. Please try again.");

  let idToken: string | undefined;
  try {
    const res = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: c.env.GOOGLE_OAUTH_CLIENT_ID,
        client_secret: c.env.GOOGLE_OAUTH_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(c.env),
        grant_type: "authorization_code",
      }).toString(),
    });
    const body = (await res.json()) as { id_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.id_token) return fail(`Google sign-in failed: ${body.error_description ?? body.error ?? res.status}`, 502);
    idToken = body.id_token;
  } catch (e) {
    return fail(`Couldn't reach Google: ${(e as Error).message}`, 502);
  }

  const claims = decodeIdToken(idToken);
  const invalid = validateClaims(claims, c.env, state.nonce);
  if (invalid) return fail(invalid);
  const email = claims!.email!.trim().toLowerCase();
  const name = claims!.name ?? null;

  const role = await resolveRole(c.env, await getConfig(c.env), email);
  if (!role) {
    await audit(c.env, email, "signin_denied");
    return c.html(
      page(
        "No access",
        `<p>Your account (<strong>${esc(email)}</strong>) isn't on the Windup Dashboard access list — ask an admin to add you.</p>
         <p><a href="/auth/google/login">Use a different account</a></p>`,
      ),
      403,
    );
  }
  await createSession(c, "google", email, name);
  await audit(c.env, email, "signin", { role });
  return c.redirect(safeRedirect(state.redirect), 302);
});

/** Students: Sign in with Slack. Reuses the check-in callback URL, which redirects to `redirect`. */
authRoutes.get("/slack/login", async (c) => {
  const redirect = safeRedirect(c.req.query("redirect"));
  const nonce = randomId(16);
  const state = await createOAuthState(c.env, "slack", redirect, nonce);
  return c.redirect(slackAuthorizeUrl(c.env, state, nonce), 302);
});

/** Signs out of both the mentor (Google) and the student (Slack) session. */
authRoutes.post("/logout", sameOriginOnly, async (c) => {
  await destroySession(c, "google");
  await destroySession(c, "slack");
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Staff: connect your Slack account (src/auth/staffSlack.ts)
// ---------------------------------------------------------------------------

/** OAuth state kind of the "Connect Slack" flow. It shares Slack's one registered callback with check-in. */
export const SLACK_LINK_STATE = "slack_link";

/** The signed-in staff member (Google session on the access list), or null. */
async function signedInStaff(c: Context<AppEnv>): Promise<{ email: string } | null> {
  const s = await getSession(c, "google");
  if (!s) return null;
  const role = await resolveRole(c.env, await getConfig(c.env), s.subject);
  return role ? { email: s.subject.toLowerCase() } : null;
}

/**
 * Start "Connect Slack": Sign in with Slack while signed in with Google. The state remembers who
 * started it, and the callback only links for that same Google session, so a callback link opened
 * in someone else's browser can't attach the wrong Slack account to them.
 */
authRoutes.get("/slack/link", async (c) => {
  const redirect = safeRedirect(c.req.query("redirect"));
  const staff = await signedInStaff(c);
  if (!staff) return c.redirect(`/auth/google/login?redirect=${encodeURIComponent(redirect)}`, 302);
  const nonce = randomId(16);
  const state = await createOAuthState(c.env, SLACK_LINK_STATE, redirect, nonce, staff.email);
  return c.redirect(slackAuthorizeUrl(c.env, state, nonce), 302);
});

/** Called by the Slack callback (/checkin/auth/slack/callback) for a "Connect Slack" state. */
export async function completeSlackLink(c: Context<AppEnv>, state: OAuthState, ident: SlackIdentity): Promise<Response> {
  const staff = await signedInStaff(c);
  if (!staff || !state.subject || staff.email !== state.subject.toLowerCase()) {
    return c.html(
      page(
        "Slack not connected",
        `<p>This link was started by a different dashboard sign-in, or you've been signed out since. Sign in to the dashboard, then use <strong>Connect Slack</strong> in the account menu again.</p><p><a href="/">Open the dashboard</a></p>`,
      ),
      403,
    );
  }
  const { replaced } = await linkStaffSlack(c.env, staff.email, ident.userId, "slack_signin", staff.email);
  await audit(c.env, staff.email, "staff_slack_link", { method: "slack_signin", movedFromOther: replaced !== null });
  return c.redirect(safeRedirect(state.redirect), 302);
}

/** Disconnect your own link. The roster email match, if any, applies again. */
authRoutes.post("/slack/unlink", sameOriginOnly, async (c) => {
  const staff = await signedInStaff(c);
  if (!staff) return c.json({ error: "unauthenticated" }, 401);
  const removed = await unlinkStaffSlack(c.env, staff.email);
  if (removed) await audit(c.env, staff.email, "staff_slack_unlink", { by: "self" });
  const now = await staffSlackFor(c.env, staff.email);
  return c.json({ ok: true, slack: now });
});
