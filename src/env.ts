/** Worker bindings and secrets. Secrets are set with `wrangler secret put` (see docs/SETUP.md). */
export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** OAuth grants and tokens for the Claude connector (src/mcp/oauth.ts), stored hashed by the library. */
  OAUTH_KV: KVNamespace;
  /**
   * Windup CAM (src/apps/cam). Both are optional so the dashboard deploys and runs without
   * them; the CAM app reports "not set up" until they exist (docs/CAM_PLAN.md).
   * CAM: service binding to the windup-cam Python Worker (stateless G-code generation).
   * CAM_FILES: KV namespace for DXF, G-code and render bodies.
   */
  CAM?: Fetcher;
  CAM_FILES?: KVNamespace;

  /** Public origin of this Worker, e.g. https://attendance.example.workers.dev (no trailing slash). */
  PUBLIC_BASE_URL: string;
  /** "owner/repo" that holds config/config.yaml, e.g. WHS-FRC-3467/windup-dashboard */
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;

  // --- secrets ---
  SLACK_BOT_TOKEN: string;
  SLACK_SIGNING_SECRET: string;
  /** Slack app OAuth client (used for "Sign in with Slack" at check-in). */
  SLACK_CLIENT_ID: string;
  SLACK_CLIENT_SECRET: string;
  /** Full JSON key of the Google service account (Calendar read + Drive upload). */
  GOOGLE_SERVICE_ACCOUNT_JSON: string;
  /** Google OAuth web client (dashboard sign-in). */
  GOOGLE_OAUTH_CLIENT_ID: string;
  GOOGLE_OAUTH_CLIENT_SECRET: string;
  /** Random 32+ byte string; signs QR tokens. */
  SESSION_SECRET: string;
  /** Fine-grained PAT with contents:write on GITHUB_REPO (dashboard config commits). */
  GITHUB_TOKEN: string;
  /**
   * Optional: the Onshape OAuth application for Windup CAM's "Import from Onshape"
   * (src/apps/cam/onshape.ts). Without both, the Onshape features are hidden.
   */
  ONSHAPE_CLIENT_ID?: string;
  ONSHAPE_CLIENT_SECRET?: string;
  /** Optional: 17TRACK API key for automatic shipment tracking in Windup Purchases. */
  SEVENTEENTRACK_API_KEY?: string;
}

/** Variables stored on the Hono context by auth middleware. */
export interface AppVariables {
  /** Dashboard user (Google). Set by requireMentor / requireAdmin. */
  user?: { email: string; name: string | null; role: "admin" | "mentor" };
  /** Student (Slack). Set by the check-in flow. */
  slackUser?: { userId: string; name: string | null };
}

export type AppEnv = { Bindings: Env; Variables: AppVariables };
