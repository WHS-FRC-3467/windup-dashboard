/** "Sign in with Slack" (OpenID Connect) helpers for the check-in flow. */
import type { Env } from "../env";
import { base64urlDecodeToString } from "../lib/crypto";
import { SlackClient } from "../slack/api";

export const SLACK_AUTHORIZE_URL = "https://slack.com/openid/connect/authorize";
export const SLACK_TOKEN_URL = "https://slack.com/api/openid.connect.token";

export function slackRedirectUri(env: Env): string {
  return `${env.PUBLIC_BASE_URL}/checkin/auth/slack/callback`;
}

export function slackAuthorizeUrl(env: Env, state: string, nonce: string): string {
  const qs = new URLSearchParams({
    response_type: "code",
    scope: "openid profile",
    client_id: env.SLACK_CLIENT_ID,
    state,
    nonce,
    redirect_uri: slackRedirectUri(env),
  });
  // URLSearchParams encodes spaces as "+"; use %20 as Slack documents.
  return `${SLACK_AUTHORIZE_URL}?${qs.toString().replace(/\+/g, "%20")}`;
}

let botTeamCache: string | null = null;

/** The workspace (team id) of the bot token; cached per isolate. */
export async function botTeamId(env: Env): Promise<string> {
  if (botTeamCache) return botTeamCache;
  const r = await SlackClient.fromEnv(env).call<{ team_id: string }>("auth.test");
  botTeamCache = r.team_id;
  return botTeamCache;
}

/** Test hook. */
export function _resetBotTeamCache(): void {
  botTeamCache = null;
}

export interface SlackIdentity {
  userId: string;
  teamId: string;
  name: string | null;
}

export class SlackSignInError extends Error {}

/** Exchange the code and validate the id_token claims (nonce, audience, workspace). */
export async function exchangeSlackCode(env: Env, code: string, expectedNonce: string | null): Promise<SlackIdentity> {
  const res = await fetch(SLACK_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.SLACK_CLIENT_ID,
      client_secret: env.SLACK_CLIENT_SECRET,
      code,
      redirect_uri: slackRedirectUri(env),
    }).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; id_token?: string };
  if (!body.ok || !body.id_token) throw new SlackSignInError(`Slack token exchange failed: ${body.error ?? `http_${res.status}`}`);

  // The id_token came straight from Slack over TLS, so we read its claims without verifying the JWS.
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(base64urlDecodeToString(body.id_token.split(".")[1] ?? ""));
  } catch {
    throw new SlackSignInError("Malformed id_token");
  }
  if (!expectedNonce || claims.nonce !== expectedNonce) throw new SlackSignInError("Nonce mismatch");
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(env.SLACK_CLIENT_ID) : aud === env.SLACK_CLIENT_ID;
  if (!audOk) throw new SlackSignInError("Audience mismatch");
  if (typeof claims.exp === "number" && claims.exp * 1000 < Date.now() - 60_000) throw new SlackSignInError("id_token expired");
  const teamId = claims["https://slack.com/team_id"];
  const userId = claims["https://slack.com/user_id"] ?? claims.sub;
  if (typeof teamId !== "string" || typeof userId !== "string") throw new SlackSignInError("Missing Slack claims");
  if (teamId !== (await botTeamId(env))) throw new SlackSignInError("Wrong Slack workspace");
  const name = typeof claims.name === "string" ? claims.name : typeof claims.given_name === "string" ? claims.given_name : null;
  return { userId, teamId, name };
}
