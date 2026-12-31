/**
 * Windup Pit, the online half: pit shifts, the checklist's items, call to pit, and a summary of the pit for
 * people who aren't there. The other half runs on the Mac mini in the pit (pit/). See docs/PIT_PLAN.md.
 */
import type { HubApp } from "../types";
import { pitApi } from "./api";
import { pitMcpTools } from "./mcp";

export const pitApp: HubApp = { id: "pit", name: "Windup Pit", api: pitApi, mcpTools: pitMcpTools };
