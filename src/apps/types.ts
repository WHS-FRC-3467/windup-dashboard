/**
 * The app contract for Windup Dashboard. Each app (Windup Attendance, Windup Transport, ...)
 * is a folder under src/apps/<id>/ exporting one HubApp. The Worker wires up its Slack
 * handlers, scheduled jobs and API from the registry in src/apps/index.ts.
 * See docs/HUB_PLAN.md.
 */
import type { Context, Hono } from "hono";
import type { AppEnv, Env } from "../env";
import type { AppConfig } from "../config/schema";
import type { SyncSummary } from "../jobs/sync";
import type { PublishSummary } from "../jobs/publish";
import type { McpTool } from "../mcp/types";

/** A Slack block_actions click. Runs after the 200 ack (Slack's 3-second limit). */
export type SlackActionHandler = (args: {
  c: Context<AppEnv>;
  env: Env;
  payload: any;
  action: any;
  userId: string;
}) => Promise<unknown>;

/** A modal view_submission. Awaited before the ack; may return a response body (e.g. errors). */
export type SlackViewHandler = (args: { env: Env; ctx: ExecutionContext; payload: any }) => Promise<object | null | undefined | void>;

/**
 * A slash command (POST /slack/commands, form-encoded). Awaited before the ack, so it must
 * answer within Slack's 3 seconds: open modals with trigger_id right away and defer slow work
 * (c.executionCtx.waitUntil). Return a string (plain text reply, only the caller sees it), an
 * object (JSON response body, e.g. {response_type, text, blocks}) or nothing (empty 200).
 */
export type SlackCommandHandler = (args: { c: Context<AppEnv>; env: Env; form: URLSearchParams }) => Promise<string | object | null | undefined | void>;

/** A global shortcut (payload.type "shortcut"). Started at once (trigger_id), finished after the 200 ack. */
export type SlackShortcutHandler = (args: { c: Context<AppEnv>; env: Env; payload: any; userId: string }) => Promise<unknown>;

/**
 * Options for an external select (block_suggestion, POST /slack/options). Awaited: must answer
 * within 3 seconds with {options: [...]} or {option_groups: [...]}.
 */
export type SlackOptionsHandler = (args: { c: Context<AppEnv>; env: Env; cfg: AppConfig; payload: any }) => Promise<{ options: object[] } | { option_groups: object[] }>;

/** Result of one cron run. Apps record their own results in the fields they own. */
export interface JobSummary {
  sync: SyncSummary | null;
  publish: PublishSummary | null;
  /** Posts re-rendered because their response lock passed. */
  locksRefreshed: number;
  rosterRefreshed: boolean;
  sessionsPurged: boolean;
  /** Names of steps that threw. */
  errors: string[];
}

export interface JobContext {
  env: Env;
  /** Undefined when the config failed to load; only jobs without `needsConfig` run then. */
  cfg: AppConfig | undefined;
  now: Date;
  summary: JobSummary;
}

export interface AppJob {
  /** Step name, reported in JobSummary.errors when it throws. Unique across all apps. */
  name: string;
  /** Skip this job when the config could not be loaded. */
  needsConfig?: boolean;
  run(ctx: JobContext): Promise<void>;
}

/** A student's RSVP to a Windup Attendance event changed (from Slack or the dashboard). */
export interface RsvpChange {
  /** Windup Attendance event id (events.id). */
  eventId: string;
  userId: string;
  status: "attending" | "not_attending";
  previous: "attending" | "not_attending" | null;
}

export interface HubApp {
  /** Lowercase id, also the URL segment for its API (/api/<id>) and its Slack id prefix ("<id>:"). */
  id: string;
  /** Display name, e.g. "Windup Attendance". */
  name: string;
  /** Mounted at /api/<id> when present. */
  api?: Hono<AppEnv>;
  /** Pages served outside /api (e.g. the no-login parent page at /p/*). Also listed in wrangler.toml run_worker_first. */
  pages?: { mount: string; routes: Hono<AppEnv> };
  slack?: {
    /** action_id -> handler. New apps prefix ids with "<id>:"; attendance keeps its original ids. */
    actions?: Record<string, SlackActionHandler>;
    /** Modal callback_id -> handler. Same prefix rule. */
    views?: Record<string, SlackViewHandler>;
    /** Slash command ("/purchase") -> handler. Each command must also be added in the Slack app config. */
    commands?: Record<string, SlackCommandHandler>;
    /** Global shortcut callback_id -> handler. Same prefix rule as actions. */
    shortcuts?: Record<string, SlackShortcutHandler>;
    /** External select action_id -> options handler (block_suggestion). Same prefix rule. */
    options?: Record<string, SlackOptionsHandler>;
  };
  /** Run every cron tick, in order, after the shared calendar sync and roster bootstrap. */
  jobs?: AppJob[];
  /** Called after an RSVP changes. Errors are logged, never thrown to the caller. */
  onRsvpChange?(env: Env, change: RsvpChange): Promise<void>;
  /**
   * An admin cancelled a Windup Attendance event (events.id) from the dashboard. Calendar
   * cancellations don't call this; apps see those in their own sync. Errors are logged, never thrown.
   */
  onEventCancelled?(env: Env, cfg: AppConfig, eventId: string): Promise<void>;
  /**
   * Tools offered to Claude through the connector at /mcp (src/mcp/, docs/MCP_PLAN.md). Every app
   * should have them. Names start with "<id>_"; rules are in src/mcp/types.ts.
   */
  mcpTools?: McpTool[];
}
