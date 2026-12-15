import type { Env } from "../env";
import type { AppConfig } from "../config/schema";
import { eventTypeById, parseDuration } from "../config/schema";
import { getConfig } from "../config/load";
import type { EventRow } from "../db/types";
import { getEvent, isLocked, isReopened, listResponses } from "../db/rsvp";
import { eventFingerprint } from "../lib/fingerprint";
import { formatWhen } from "../lib/time";
import { SlackClient, type Block } from "./api";
import { buildEventBlocks, buildRepostedBlocks, cancelledText, esc, toPanelMessage } from "./blocks";
import { queueDms } from "./outbox";
import { getExpectedResponders } from "./roster";
import { hoursCategory } from "../lib/hours";

/** Permission slip deadline for an event, or null if its type doesn't require a slip. */
export function slipDeadlineFor(cfg: AppConfig, ev: Pick<EventRow, "type_id" | "start_at">): number | null {
  const ps = eventTypeById(cfg, ev.type_id)?.permission_slip;
  return ps?.required ? ev.start_at - parseDuration(ps.deadline_before) : null;
}

/** Load responses + roster and render the channel post for an event. */
export async function renderEventMessage(
  env: Env,
  cfg: AppConfig,
  ev: EventRow,
  now = Date.now(),
  opts: { omitNames?: boolean } = {},
): Promise<{ text: string; blocks: Block[]; attachments: Record<string, unknown>[] }> {
  const type = eventTypeById(cfg, ev.type_id);
  // omitNames: a *new* message containing <@U> mentions would notify everyone listed (reposts),
  // so post without names first and add them with chat.update, which doesn't notify.
  const responses = opts.omitNames ? [] : await listResponses(env, ev.id);
  const expected = await getExpectedResponders(env, cfg, ev.type_id);
  const responded = new Set(responses.map((r) => r.user_id));
  const msg = buildEventBlocks({
    event: ev,
    timezone: cfg.timezone,
    typeName: type?.name ?? type?.id ?? ev.type_id,
    emoji: type?.emoji,
    attending: responses.filter((r) => r.status === "attending").map((r) => r.user_id),
    notAttending: responses.filter((r) => r.status === "not_attending").map((r) => r.user_id),
    noResponse: expected.filter((u) => !responded.has(u)).length,
    locked: isLocked(cfg, ev, now),
    reopened: isReopened(cfg, ev, now),
    slipDeadline: slipDeadlineFor(cfg, ev),
    hoursCategory: hoursCategory(type),
  });
  // Gold bar down the left of the post (red when cancelled).
  return toPanelMessage(msg, { cancelled: ev.status === "cancelled" });
}

/**
 * Post the event to its type's channel and store channel_id/message_ts/published_at/fingerprint.
 * With repost=true and an existing message: post a fresh message and replace the stored ts
 * (old message is updated to say "Reposted below" with buttons removed).
 */
export async function publishEvent(env: Env, eventId: string, opts: { repost?: boolean } = {}): Promise<void> {
  const cfg = await getConfig(env);
  const ev = await getEvent(env, eventId);
  if (!ev || ev.status === "cancelled") return;
  if (ev.message_ts && !opts.repost) return;
  const type = eventTypeById(cfg, ev.type_id);
  if (!type) {
    console.error(`publishEvent: event ${eventId} has unknown type "${ev.type_id}"`);
    return;
  }

  const client = SlackClient.fromEnv(env);
  const now = Date.now();
  const hasResponses = (await listResponses(env, ev.id)).length > 0;
  const msg = await renderEventMessage(env, cfg, ev, now, { omitNames: hasResponses });
  const posted = await client.postMessage(type.channel, msg.text, msg.blocks, { attachments: msg.attachments });
  if (hasResponses) {
    const full = await renderEventMessage(env, cfg, ev, now);
    try {
      await client.updateMessage(posted.channel ?? type.channel, posted.ts, full.text, full.blocks, { attachments: full.attachments });
    } catch (e) {
      console.error(`publishEvent: could not fill names on repost of ${eventId}`, e);
    }
  }

  if (ev.message_ts && ev.channel_id) {
    const old = buildRepostedBlocks(ev.title);
    try {
      await client.updateMessage(ev.channel_id, ev.message_ts, old.text, old.blocks, { attachments: [] });
    } catch (e) {
      console.error(`publishEvent: could not update old message for ${eventId}`, e);
    }
  }

  // published_at keeps the first publish time so reminder timing stays stable across reposts.
  await env.DB.prepare(
    `UPDATE events SET channel_id = ?1, message_ts = ?2, published_at = COALESCE(published_at, ?3),
       fingerprint = ?4, change_note = NULL, updated_at = ?3 WHERE id = ?5`,
  )
    .bind(posted.channel ?? type.channel, posted.ts, now, eventFingerprint(ev), eventId)
    .run();
}

/** Re-render an already-published event message (names lists, lock state, change note). No-op if unpublished. */
export async function refreshEventMessage(env: Env, eventId: string): Promise<void> {
  const ev = await getEvent(env, eventId);
  if (!ev?.message_ts || !ev.channel_id) return;
  const cfg = await getConfig(env);
  const msg = await renderEventMessage(env, cfg, ev);
  await SlackClient.fromEnv(env).updateMessage(ev.channel_id, ev.message_ts, msg.text, msg.blocks, { attachments: msg.attachments });
  await env.DB.prepare("UPDATE events SET fingerprint = ?1 WHERE id = ?2").bind(eventFingerprint(ev), eventId).run();
}

/**
 * Mark the post CANCELLED (strike-through, buttons removed) and queue a DM to everyone who said
 * they'd attend (unless notify is false). The DMs are queued even if the post can't be updated,
 * and go out through the outbox (src/slack/outbox.ts) over the next minute or two.
 * Returns how many DMs were queued, how many people were attending, and the post-update error, if
 * any. No-op if unpublished.
 */
export async function announceCancellation(
  env: Env,
  eventId: string,
  opts: { notify?: boolean } = {},
): Promise<{ dmed: number; attending: number; postError: string | null }> {
  const ev = await getEvent(env, eventId);
  if (!ev?.message_ts || !ev.channel_id) return { dmed: 0, attending: 0, postError: null };
  const cfg = await getConfig(env);
  const client = SlackClient.fromEnv(env);
  const cancelled: EventRow = { ...ev, status: "cancelled" };
  let postError: string | null = null;
  try {
    const msg = await renderEventMessage(env, cfg, cancelled);
    await client.updateMessage(ev.channel_id, ev.message_ts, msg.text, msg.blocks, { attachments: msg.attachments });
  } catch (e) {
    postError = (e as Error).message;
    console.error(`announceCancellation: could not update the post for ${eventId}`, e);
  }
  const attending = (await listResponses(env, eventId)).filter((r) => r.status === "attending");
  if (opts.notify === false) return { dmed: 0, attending: attending.length, postError };

  let text = cancelledText(ev.title, formatWhen(cfg.timezone, ev.start_at, ev.end_at, !!ev.all_day));
  if (ev.change_note) text += ` Reason: ${esc(ev.change_note)}`;
  let dmed = 0;
  try {
    dmed = await queueDms(
      env,
      attending.map((r) => ({ userId: r.user_id, text, meta: { kind: "event_cancelled" as const, eventId } })),
    );
  } catch (e) {
    console.error(`announceCancellation: could not queue the DMs for ${eventId}`, e);
  }
  return { dmed, attending: attending.length, postError };
}
