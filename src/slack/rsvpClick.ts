/** Windup Attendance: RSVP button clicks (I will attend / I will not make it). */
import type { Env } from "../env";
import { eventTypeById } from "../config/schema";
import { getConfig } from "../config/load";
import { getEvent, recordRsvp } from "../db/rsvp";
import type { EventRow, RsvpStatus } from "../db/types";
import type { AppConfig } from "../config/schema";
import { formatWhen } from "../lib/time";
import { promptForSlip } from "../slips/index";
import { SlackClient } from "./api";
import { LOCKED_TEXT, answerText, buildDmBlocks, cancelledText } from "./blocks";
import { refreshEventMessage, slipDeadlineFor } from "./publish";
import { ensureSlackUser } from "./users";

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

  if (result.kind !== "recorded" || !result.changed || !ev) return;
  await afterRsvpChange(env, cfg, ev, userId, status, result.previous);
}

/**
 * Side effects of a changed RSVP, shared by Slack clicks and the student dashboard:
 * refresh the Slack post, ask for a permission slip, and tell other hub apps (e.g. transport).
 * Never throws.
 */
export async function afterRsvpChange(
  env: Env,
  cfg: AppConfig,
  ev: EventRow,
  userId: string,
  status: RsvpStatus,
  previous: RsvpStatus | null,
): Promise<void> {
  try {
    await refreshEventMessage(env, ev.id);
  } catch (e) {
    console.error(`refreshEventMessage(${ev.id}) failed`, e);
  }

  if (status === "attending" && eventTypeById(cfg, ev.type_id)?.permission_slip?.required) {
    try {
      await promptForSlip(env, ev.id, userId);
    } catch (e) {
      console.error(`promptForSlip(${ev.id}, ${userId}) failed`, e);
    }
  }

  try {
    // Imported lazily: src/apps/index imports this module through the attendance manifest.
    const { notifyRsvpChange } = await import("../apps/index");
    await notifyRsvpChange(env, cfg, { eventId: ev.id, userId, status, previous });
  } catch (e) {
    console.error("notifyRsvpChange failed", e);
  }
}
