/**
 * Windup CAM: turn DXF parts into G-code for the shop's CNC router (the Omio X8). Staff only.
 * See docs/CAM_PLAN.md and the API contract in ./types.ts.
 *
 *   api      ./api.ts      (mounted at /api/cam)
 *   pages    ./pages.ts    (the wizard and its calls, at /cam/x)
 *   ops      ./ops.ts      (parts, jobs, storage cleanup, Drive, settings)
 *   service  ./service.ts  (client for the windup-cam Python Worker, which does the CAM work)
 *   mcp      ./mcp.ts      (cam_* tools for the Claude connector)
 *
 * The G-code itself is made by the windup-cam Worker (WHS-FRC-3467/PenguinCAM), reached
 * through a service binding. This app sends no Slack messages.
 */
import type { HubApp } from "../types";
import { camApi } from "./api";
import { camPages } from "./pages";
import { camMcpTools } from "./mcp";

export const camApp: HubApp = {
  id: "cam",
  name: "Windup CAM",
  api: camApi,
  pages: { mount: "/cam/x", routes: camPages },
  mcpTools: camMcpTools,
};
