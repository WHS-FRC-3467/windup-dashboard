/**
 * The contract for Claude connector (MCP) tools. Every hub app offers its own tools through
 * `HubApp.mcpTools` (src/apps/types.ts); the server in src/mcp/server.ts lists and runs them.
 * See docs/MCP_PLAN.md.
 *
 * Rules for a tool:
 * - Its name starts with "<app id>_" (checked by checkRegistry in src/apps/index.ts).
 * - It calls the same functions the app's dashboard API calls, so every rule lives in one place.
 * - It never sends a Slack message or DM.
 * - "read" tools may be used by any staff member; "write" tools only by admins, and only while
 *   mcp.apps.<id>.write is on (see mcpAppAccess in src/config/schema.ts).
 * - It returns plain JSON (no Response objects), capped at about 100 rows.
 */
import type { z } from "zod";
import type { Env } from "../env";
import type { AppConfig, Role } from "../config/schema";

/** The signed-in mentor a tool runs as (role re-read from config on every call). */
export interface McpCaller {
  email: string;
  name: string | null;
  role: Role;
}

export interface McpToolContext {
  env: Env;
  cfg: AppConfig;
  caller: McpCaller;
  /** For work after the response; may be missing in tests. */
  waitUntil(p: Promise<unknown>): void;
}

export interface McpTool<I extends z.AnyZodObject = z.AnyZodObject> {
  /** "<app id>_<verb>_<noun>", e.g. "purchases_find_orders". */
  name: string;
  /** Short human title, e.g. "Find orders". */
  title: string;
  /** What it does and when to use it, written for the model. */
  description: string;
  /** Input schema; its .describe() texts become the JSON Schema descriptions. */
  input: I;
  /** "read" changes nothing; "write" adds or changes data. */
  access: "read" | "write";
  run(ctx: McpToolContext, input: z.infer<I>): Promise<unknown>;
}

/** Declare a tool with its input type inferred from the schema. */
export function defineTool<I extends z.AnyZodObject>(tool: McpTool<I>): McpTool {
  return tool as unknown as McpTool;
}

/** Props stored with each OAuth grant (src/mcp/oauth.ts). */
export interface McpGrantProps {
  email: string;
  name: string | null;
}
