/**
 * Windup Purchases: part requests (dashboard or Slack), approvals, per-vendor carts, order
 * tracking, history, spending and reimbursements. See docs/PURCHASES_PLAN.md and the API
 * contract in ./types.ts.
 *
 *   api      ./api.ts       (mounted at /api/purchases)
 *   slack    ./slack.ts     (purchases:* modal, part/tag typeahead)
 *   jobs     ./jobs.ts      (purchases-tracking, -recheck, -cleanup)
 *   mcp      ./mcp.ts       (purchases_* tools for the Claude connector)
 *   vendors  ./vendors/     (Shopify stores, REV feed, other stores; polite fetcher + cache)
 */
import type { HubApp } from "../types";
import { purchasesApi } from "./api";
import { purchasesJobs } from "./jobs";
import { purchasesMcpTools } from "./mcp";
import { slackActions, slackCommands, slackOptions, slackShortcuts, slackViews } from "./slack";

export const purchasesApp: HubApp = {
  id: "purchases",
  name: "Windup Purchases",
  api: purchasesApi as any,
  jobs: purchasesJobs,
  mcpTools: purchasesMcpTools,
  slack: { actions: slackActions, views: slackViews, commands: slackCommands, shortcuts: slackShortcuts, options: slackOptions },
};
