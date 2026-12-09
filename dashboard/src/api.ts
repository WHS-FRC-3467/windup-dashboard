/** fetch wrapper for the Worker API. 401/403 are broadcast so the app can show the sign-in screen. */

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const AUTH_EVENT = "ww:auth";
export type AuthProblem = "unauthenticated" | "forbidden";

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? "GET",
    credentials: "same-origin",
    signal: init.signal,
    headers: init.body !== undefined ? { "content-type": "application/json", accept: "application/json" } : { accept: "application/json" },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let body: any = null;
  const text = await res.text();
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = body?.error ?? `http_${res.status}`;
    const message = body?.message ?? (res.status >= 500 ? "The server had a problem. Try again." : `Request failed (${res.status}).`);
    // Only "not signed in" or "not on the access list" should flip the whole app; admin-only 403s are shown inline.
    // A 401 with another code (Windup CAM's "onshape_reconnect": the Onshape connection, not the
    // dashboard sign-in) is shown where it happened.
    if (res.status === 401 && (!body?.error || body.error === "unauthenticated")) window.dispatchEvent(new CustomEvent<AuthProblem>(AUTH_EVENT, { detail: "unauthenticated" }));
    if (res.status === 403 && /allowlist|access list/i.test(message)) window.dispatchEvent(new CustomEvent<AuthProblem>(AUTH_EVENT, { detail: "forbidden" }));
    throw new ApiError(res.status, code, message, body ?? {});
  }
  return body as T;
}

export const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function signInUrl(): string {
  return `/auth/google/login?redirect=${encodeURIComponent(location.pathname + location.search)}`;
}

/** Students sign in with Slack (same workspace check as QR check-in). */
export function slackSignInUrl(): string {
  return `/auth/slack/login?redirect=${encodeURIComponent(location.pathname + location.search)}`;
}

/** Staff: connect your Slack account (Sign in with Slack while signed in with Google), so the dashboard can DM you. */
export function slackLinkUrl(): string {
  return `/auth/slack/link?redirect=${encodeURIComponent(location.pathname + location.search)}`;
}

/** Staff: disconnect your linked Slack account. */
export async function unlinkSlack(): Promise<void> {
  await api("/auth/slack/unlink", { method: "POST", body: {} });
}

export async function signOut(): Promise<void> {
  try {
    await fetch("/auth/logout", { method: "POST", credentials: "same-origin" });
  } finally {
    location.href = "/";
  }
}

export const driveUrl = (fileId: string) => `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`;
