import { Hono, type Context } from "hono";
import type { AppEnv } from "../env";
import { slackActionHandler, slackCommandHandler, slackOptionsHandler, slackShortcutHandler, slackViewHandler } from "../apps/index";
import { getConfig } from "../config/load";
import { verifySlackSignature } from "./verify";

export { handleRsvpClick } from "./rsvpClick";

/**
 * Mounted at /slack. Handles:
 *   POST /slack/interactions  Slack interactivity request URL (buttons, modals, shortcuts)
 *   POST /slack/options       "Select Menus → Options Load URL" (external select typeahead)
 *   POST /slack/commands      slash command request URL (e.g. /purchase)
 * Every request is signature-checked, then dispatched to the app that registered the
 * action_id / callback_id / command (src/apps/index.ts). Switched-off apps are skipped.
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

/** The raw body when the Slack signature checks out, else null. */
async function verifiedBody(c: Context<AppEnv>): Promise<string | null> {
  const raw = await c.req.text();
  const ok = await verifySlackSignature(
    c.env.SLACK_SIGNING_SECRET,
    c.req.header("x-slack-request-timestamp"),
    c.req.header("x-slack-signature"),
    raw,
  );
  return ok ? raw : null;
}

/** Interactivity payloads are form-encoded with one JSON field, `payload`. */
function parsePayload(raw: string): any {
  try {
    return JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
  } catch {
    return undefined;
  }
}

/** Answer a block_suggestion (external select typeahead). Slack waits at most 3 s. */
async function answerOptions(c: Context<AppEnv>, payload: any): Promise<Response> {
  try {
    const cfg = await getConfig(c.env);
    const handler = slackOptionsHandler(String(payload?.action_id), cfg);
    if (handler) return c.json(await handler({ c, env: c.env, cfg, payload }));
  } catch (e) {
    console.error(`Slack options ${payload?.action_id} failed`, e);
  }
  return c.json({ options: [] });
}

slackRoutes.post("/options", async (c) => {
  const raw = await verifiedBody(c);
  if (raw === null) return c.text("invalid signature", 401);
  const payload = parsePayload(raw);
  if (!payload) return c.text("bad payload", 400);
  if (payload.type !== "block_suggestion") return c.json({ options: [] });
  return answerOptions(c, payload);
});

slackRoutes.post("/commands", async (c) => {
  const raw = await verifiedBody(c);
  if (raw === null) return c.text("invalid signature", 401);
  const form = new URLSearchParams(raw);
  const command = form.get("command") ?? "";
  try {
    const handler = slackCommandHandler(command, await getConfig(c.env));
    if (!handler) return c.text("That command isn't available.");
    const body = await handler({ c, env: c.env, form });
    if (typeof body === "string") return c.text(body);
    return body ? c.json(body) : c.body(null, 200);
  } catch (e) {
    console.error(`Slack command ${command} failed`, e);
    return c.text("Something went wrong. Please try again.");
  }
});

slackRoutes.post("/interactions", async (c) => {
  const raw = await verifiedBody(c);
  if (raw === null) return c.text("invalid signature", 401);
  const payload = parsePayload(raw);
  if (payload === undefined) return c.text("bad payload", 400);

  try {
    if (payload?.type === "block_suggestion") return answerOptions(c, payload);

    if (payload?.type === "shortcut") {
      const userId: string | undefined = payload.user?.id;
      const id = String(payload.callback_id);
      const handler = userId ? slackShortcutHandler(id, await getConfig(c.env)) : undefined;
      // Start now (views.open needs the trigger_id within 3 s), finish after the ack.
      if (handler && userId) defer(c, Promise.resolve().then(() => handler({ c, env: c.env, payload, userId })), id);
      return c.body(null, 200);
    }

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
