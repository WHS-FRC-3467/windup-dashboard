/**
 * Settings page API for the Claude connector.
 *
 *   viewer  GET    /api/mcp/connections                 {connections, mine, url, enabled}   own, or everyone's for admins
 *   viewer  DELETE /api/mcp/connections/:email/:id      {ok}                                own; admins may remove anyone's
 */
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { audit, requireViewer } from "../auth/session";
import { getConfig } from "../config/load";
import { ApiError, jsonErrorHandler, sameOriginOnly } from "../api/http";
import { listConnections, mcpResource, revokeConnection } from "./oauth";

export const mcpApi = new Hono<AppEnv>();
mcpApi.onError(jsonErrorHandler);
mcpApi.use("*", sameOriginOnly);
mcpApi.use("*", requireViewer);
mcpApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

mcpApi.get("/connections", async (c) => {
  const user = c.get("user")!;
  const cfg = await getConfig(c.env);
  const emails = user.role === "admin" ? [...cfg.access.admins, ...cfg.access.viewers, user.email] : [user.email];
  const connections = await listConnections(c.env, emails);
  return c.json({ connections, mine: user.email.toLowerCase(), url: mcpResource(c.env), enabled: cfg.mcp.enabled });
});

mcpApi.delete("/connections/:email/:id", async (c) => {
  const user = c.get("user")!;
  const email = decodeURIComponent(c.req.param("email")).toLowerCase();
  if (email !== user.email.toLowerCase() && user.role !== "admin") throw new ApiError(403, "forbidden", "Admins only.");
  await revokeConnection(c.env, email, c.req.param("id"));
  await audit(c.env, user.email, "mcp.disconnect", { email, grant: c.req.param("id") });
  return c.json({ ok: true });
});
