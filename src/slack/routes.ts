import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import { slackActionHandler, slackViewHandler } from "../apps/index";
import { getConfig } from "../config/load";
import { verifySlackSignature } from "./verify";

export { handleRsvpClick } from "./rsvpClick";

/**
 * Mounted at /slack. Must handle POST /slack/interactions (Slack interactivity request URL).
 * Verifies the signature, then dispatches to the app that registered the action_id / callback_id
 * (src/apps/index.ts).
 */
export const slackRoutes = new Hono<AppEnv>();

/** Run slow work after the 200 ack; errors are logged, never thrown. */
function defer(c: Context<AppEnv>, work: Promise<unknown>, what: string): void {
  const p = work.catch((e) => console.error(`Slack ${what} failed`, e));
  try {
    c.executionCtx.waitUntil(p);
  } catch {
    // No execution context (shouldn't happen in Workers); the promise still runs.
  }
}

slackRoutes.post("/interactions", async (c) => {
  const raw = await c.req.text();
  const ok = await verifySlackSignature(
    c.env.SLACK_SIGNING_SECRET,
    c.req.header("x-slack-request-timestamp"),
    c.req.header("x-slack-signature"),
    raw,
  );
  if (!ok) return c.text("invalid signature", 401);

  let payload: any;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
  } catch {
    return c.text("bad payload", 400);
  }

  try {
    if (payload?.type === "block_actions") {
      const action = payload.actions?.[0];
      const userId: string | undefined = payload.user?.id;
      if (!action || !userId) return c.body(null, 200);

      const handler = slackActionHandler(String(action.action_id), await getConfig(c.env));
      // Handlers start immediately (e.g. views.open must use trigger_id within 3 s) and finish after the ack.
      if (handler) defer(c, Promise.resolve().then(() => handler({ c, env: c.env, payload, action, userId })), String(action.action_id));
      return c.body(null, 200);
    }

    if (payload?.type === "view_submission") {
      const handler = slackViewHandler(String(payload.view?.callback_id), await getConfig(c.env));
      if (handler) {
        const body = await handler({ env: c.env, ctx: c.executionCtx as unknown as ExecutionContext, payload });
        return body ? c.json(body) : c.body(null, 200);
      }
    }
  } catch (e) {
    console.error("Slack interaction failed", e);
  }
  return c.body(null, 200);
});
