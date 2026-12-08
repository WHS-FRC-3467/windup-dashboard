/**
 * Settings page API for the Claude connector.
 *
 *   mentor  GET    /api/mcp/connections                 {connections, mine, url, enabled}   own, or everyone's for admins
 *   mentor  DELETE /api/mcp/connections/:email/:id      {ok}                                own; admins may remove anyone's
 */
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { audit, requireMentor } from "../auth/session";
import { knownGroupMembers } from "../auth/roles";
import { getConfig } from "../config/load";
import { ApiError, jsonErrorHandler, sameOriginOnly } from "../api/http";
import { connectionExists, listConnections, mcpResource, revokeConnection } from "./oauth";

export const mcpApi = new Hono<AppEnv>();
mcpApi.onError(jsonErrorHandler);
mcpApi.use("*", sameOriginOnly);
mcpApi.use("*", requireMentor);
mcpApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

mcpApi.get("/connections", async (c) => {
  const user = c.get("user")!;
  const cfg = await getConfig(c.env);
  const emails = user.role === "admin" ? [...cfg.access.admins, ...cfg.access.viewers, ...(await knownGroupMembers(c.env, cfg)), user.email] : [user.email];
  const connections = await listConnections(c.env, emails);
  return c.json({ connections, mine: user.email.toLowerCase(), url: mcpResource(c.env), enabled: cfg.mcp.enabled });
});

mcpApi.delete("/connections/:email/:id", async (c) => {
  const user = c.get("user")!;
  // Hono has already decoded route parameters; decoding again breaks on a literal "%".
  const email = c.req.param("email").toLowerCase();
  if (email !== user.email.toLowerCase() && user.role !== "admin") throw new ApiError(403, "forbidden", "Admins only.");
  if (!(await connectionExists(c.env, email, c.req.param("id")))) throw new ApiError(404, "not_found", "No such connection.");
  await revokeConnection(c.env, email, c.req.param("id"));
  await audit(c.env, user.email, "mcp.disconnect", { email, grant: c.req.param("id") });
  return c.json({ ok: true });
});
