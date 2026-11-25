/**
 * Google service-account access tokens (JWT bearer flow) using WebCrypto.
 * Used for Calendar (read) and Drive (upload to the Shared Drive slip folder).
 */
import type { Env } from "../env";
import { base64urlEncode } from "../lib/crypto";

export const SCOPES = {
  calendarRead: "https://www.googleapis.com/auth/calendar.readonly",
  /** Edit events. Used only with domain-wide delegation (acting as calendar_edits.act_as). */
  calendarEvents: "https://www.googleapis.com/auth/calendar.events",
  drive: "https://www.googleapis.com/auth/drive",
  /** Read group members (Admin SDK). Domain-wide delegation, acting as access.groups_act_as. */
  groupMembersRead: "https://www.googleapis.com/auth/admin.directory.group.member.readonly",
} as const;

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const tokenCache = new Map<string, { token: string; exp: number }>();

function pemToPkcs8(pem: string): ArrayBuffer {
  const b64 = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

export function serviceAccountEmail(env: Env): string {
  return (JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) as ServiceAccountKey).client_email;
}

/**
 * Get (and cache per isolate) an access token for the given scopes. With `subject`, the service
 * account acts as that Workspace user (domain-wide delegation, granted in the Admin console).
 */
export async function getGoogleAccessToken(env: Env, scopes: string[], subject?: string): Promise<string> {
  const scope = scopes.slice().sort().join(" ");
  const key = subject ? `${scope}\u0000${subject}` : scope;
  const cached = tokenCache.get(key);
  if (cached && cached.exp - 60_000 > Date.now()) return cached.token;

  const sa = JSON.parse(env.GOOGLE_SERVICE_ACCOUNT_JSON) as ServiceAccountKey;
  const tokenUri = sa.token_uri ?? "https://oauth2.googleapis.com/token";
  const now = Math.floor(Date.now() / 1000);
  const header = base64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64urlEncode(
    JSON.stringify({ iss: sa.client_email, ...(subject ? { sub: subject } : {}), scope, aud: tokenUri, iat: now, exp: now + 3600 }),
  );
  const signingInput = `${header}.${claims}`;
  const pk = await crypto.subtle.importKey("pkcs8", pemToPkcs8(sa.private_key), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pk, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${base64urlEncode(sig)}`;

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (!res.ok) throw new Error(`Google token error ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache.set(key, { token: body.access_token, exp: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

/** fetch() wrapper for Google APIs with service-account auth and JSON errors. */
export async function googleFetch(env: Env, scopes: string[], url: string, init: RequestInit = {}, opts: { subject?: string } = {}): Promise<Response> {
  const token = await getGoogleAccessToken(env, scopes, opts.subject);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers });
  return res;
}
