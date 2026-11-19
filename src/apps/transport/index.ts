/**
 * Windup Transport: how students get to and from events (team bus, carpools, driving, drop-off).
 * See docs/TRANSPORT_PLAN.md and the API contract in ./types.ts.
 *
 *   api      ./api.ts     (mounted at /api/transport)
 *   pages    ./parent.ts  (no-login parent page, /p/:token)
 *   slack    ./slack.ts   (transport:* buttons and modals)
 *   jobs     ./jobs.ts    (transport-sync, -announce, -reminders, -tomorrow, -chaperone-check)
 *   mcp      ./mcp.ts     (read-only transport_* tools for the Claude connector)
 */
import type { HubApp } from "../types";
import { transportApi } from "./api";
import { parentPages } from "./parent";
import { slackActions, slackViews } from "./slack";
import { onRsvpChange, transportJobs } from "./jobs";
import { cancelLinkedTEvents } from "./sync";
import { transportMcpTools } from "./mcp";

export const transportApp: HubApp = {
  id: "transport",
  name: "Windup Transport",
  api: transportApi,
  pages: { mount: "/p", routes: parentPages },
  slack: { actions: slackActions, views: slackViews },
  jobs: transportJobs,
  onRsvpChange,
  onEventCancelled: async (env, cfg, eventId) => {
    await cancelLinkedTEvents(env, cfg, eventId);
  },
  mcpTools: transportMcpTools,
};
