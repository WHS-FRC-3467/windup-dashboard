import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "../env";
import { eventTypeById } from "../config/schema";
import { getConfig } from "../config/load";
import { getEvent, recordRsvp } from "../db/rsvp";
import type { RsvpStatus } from "../db/types";
import { formatWhen } from "../lib/time";
import { SLIP_MODAL_CALLBACK, SLIP_UPLOAD_ACTION, handleSlipSubmission, openSlipModal, promptForSlip } from "../slips/index";
import { SlackClient } from "./api";
import { ACTION_ATTEND, ACTION_DECLINE, LOCKED_TEXT, answerText, buildDmBlocks, cancelledText } from "./blocks";
import { refreshEventMessage, slipDeadlineFor } from "./publish";
import { ensureSlackUser } from "./users";
import { verifySlackSignature } from "./verify";

/** Mounted at /slack. Must handle POST /slack/interactions (Slack interactivity request URL). */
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

      if (action.action_id === ACTION_ATTEND || action.action_id === ACTION_DECLINE) {
        const status: RsvpStatus = action.action_id === ACTION_ATTEND ? "attending" : "not_attending";
        defer(c, handleRsvpClick(c.env, payload, String(action.value), userId, status), "RSVP click");
      } else if (action.action_id === SLIP_UPLOAD_ACTION) {
        // trigger_id expires in 3s: start the call now, let it finish after the ack.
        defer(c, openSlipModal(c.env, payload.trigger_id, String(action.value), userId), "openSlipModal");
      }
      return c.body(null, 200);
    }

    if (payload?.type === "view_submission" && payload.view?.callback_id === SLIP_MODAL_CALLBACK) {
      const body = await handleSlipSubmission(c.env, c.executionCtx as unknown as ExecutionContext, payload);
      return body ? c.json(body) : c.body(null, 200);
    }
  } catch (e) {
    console.error("Slack interaction failed", e);
  }
  return c.body(null, 200);
});

/** Record an RSVP button click, refresh the post and tell the clicker what happened. */
export async function handleRsvpClick(env: Env, payload: any, eventId: string, userId: string, status: RsvpStatus): Promise<void> {
  const channelId: string | undefined = payload.channel?.id ?? payload.container?.channel_id;
  const fromDm = !!channelId && channelId.startsWith("D");
  const responseUrl: string | undefined = payload.response_url;
  const cfg = await getConfig(env);
  const client = SlackClient.fromEnv(env);

  await ensureSlackUser(env, client, userId);
  const result = await recordRsvp(env, cfg, eventId, userId, status, fromDm ? "reminder_dm" : "channel");
  const ev = await getEvent(env, eventId);

  let text: string;
  let keepButtons = false;
  switch (result.kind) {
    case "recorded":
      text = answerText(status, ev?.title ?? "this event");
      keepButtons = true;
      break;
    case "locked":
      text = LOCKED_TEXT;
      break;
    case "cancelled":
      text = ev ? cancelledText(ev.title, formatWhen(cfg.timezone, ev.start_at, ev.end_at, !!ev.all_day)) : "❌ This event has been cancelled.";
      break;
    default:
      text = "This event no longer exists.";
  }

  // Private feedback first (fastest visible confirmation).
  try {
    if (fromDm && responseUrl && ev) {
      const intro = keepButtons ? `${text} You can change your answer below.` : text;
      const msg = buildDmBlocks({ event: ev, timezone: cfg.timezone, intro, buttons: keepButtons, slipDeadline: slipDeadlineFor(cfg, ev) });
      await client.respond(responseUrl, { replace_original: true, text: msg.text, blocks: msg.blocks });
    } else if (channelId) {
      await client.postEphemeral(channelId, userId, text);
    }
  } catch (e) {
    console.error("RSVP feedback failed", e);
  }

  if (result.kind !== "recorded") return;

  if (result.changed) {
    try {
      await refreshEventMessage(env, eventId);
    } catch (e) {
      console.error(`refreshEventMessage(${eventId}) failed`, e);
    }
  }

  if (status === "attending" && result.changed && ev && eventTypeById(cfg, ev.type_id)?.permission_slip?.required) {
    try {
      await promptForSlip(env, eventId, userId);
    } catch (e) {
      console.error(`promptForSlip(${eventId}, ${userId}) failed`, e);
    }
  }
}
