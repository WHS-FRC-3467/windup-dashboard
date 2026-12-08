/**
 * Settings → "Slack test messages": an admin sends sample DMs to one Slack account to confirm the
 * bot can message people, without switching any app's messages on.
 *
 * The recipient is one Slack user id kept in the D1 table `private_settings` (migration 0026). It is
 * not part of the config YAML, so it is never committed to the public repo.
 *
 * `sendTestDms` does two things, so both ways the bot sends are checked:
 *   1. one DM sent now through SlackClient.postDm: Slack's answer (or its error) comes straight back;
 *   2. samples of the DMs apps send, queued in the DM outbox and delivered by its every-minute run.
 * Every one starts with a "test message" line and is logged with the DM kind `test`.
 *
 * This is the only place that messages someone while an app's `send_messages` is off, and it only
 * ever messages the saved test recipient. The samples carry no buttons.
 */
import type { Env } from "../env";
import { SlackApiError, SlackClient, type Block } from "./api";
import { queueDms, type QueuedDm } from "./outbox";
import { requesterText, type RequesterNews } from "../apps/purchases/notify";
import type { TestDmResult } from "../api/types";

const KEY = "test_dm_user";
/** A Slack member id: U or W, then letters and digits. */
export const SLACK_USER_ID = /^[UW][A-Z0-9]{5,20}$/;

export interface TestRecipient {
  userId: string;
  /** Name from the roster, when that account is on it. */
  name: string | null;
}

export async function getTestRecipient(env: Env): Promise<TestRecipient | null> {
  const row = await env.DB.prepare(
    "SELECT s.value AS userId, COALESCE(NULLIF(u.real_name, ''), u.name) AS name FROM private_settings s LEFT JOIN slack_users u ON u.user_id = s.value WHERE s.key = ?1",
  )
    .bind(KEY)
    .first<TestRecipient>();
  return row ?? null;
}

/** Save the test recipient, or clear it with null. */
export async function setTestRecipient(env: Env, userId: string | null, by: string, now = Date.now()): Promise<void> {
  if (userId === null) {
    await env.DB.prepare("DELETE FROM private_settings WHERE key = ?1").bind(KEY).run();
    return;
  }
  await env.DB.prepare(
    "INSERT INTO private_settings (key, value, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
  )
    .bind(KEY, userId, by, now)
    .run();
}

const HINTS: Record<string, string> = {
  user_not_found: "Slack doesn't know that user id. Copy it from the person's Slack profile (⋮ → Copy member ID).",
  users_not_found: "Slack doesn't know that user id. Copy it from the person's Slack profile (⋮ → Copy member ID).",
  user_disabled: "That Slack account is deactivated.",
  cannot_dm_bot: "That id belongs to a bot. Slack doesn't let one bot DM another; use a person's account.",
  invalid_auth: "Slack refused the bot token (SLACK_BOT_TOKEN).",
  not_authed: "Slack refused the bot token (SLACK_BOT_TOKEN).",
  token_revoked: "The bot token was revoked. Reinstall the Slack app and set SLACK_BOT_TOKEN again.",
  account_inactive: "The Slack app was removed from the workspace.",
  missing_scope: "The Slack app is missing a permission (im:write and chat:write are needed to DM).",
};

const section = (text: string): Block[] => [{ type: "section", text: { type: "mrkdwn", text } }];
const plain = (text: string) => text.replace(/\*/g, "");

/** Samples of the DMs apps send, with made-up parts. No buttons. */
export function sampleDms(env: Env, userId: string): QueuedDm[] {
  const link = `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/purchases/my`;
  const items = [
    { name: "Sample part: 1/4-20 bolts", qty: 4, requested_qty: 10, decision_note: "Sample note: we have these in the shop" },
    { name: "Sample part: zip ties", qty: 100, requested_qty: null, decision_note: null },
  ];
  const news: RequesterNews[] = ["approved", "denied", "shipped", "received"];
  return news.map((n) => {
    const text = `🧪 *Test message* (Windup Purchases sample, nothing was really ${n}; no action needed)\n${requesterText(n, items, link)}`;
    return { userId, text: plain(text), blocks: section(text), meta: { kind: "test" as const } };
  });
}


/** Send one DM now and queue the samples. Never throws: a Slack refusal is the result. */
export async function sendTestDms(env: Env): Promise<TestDmResult> {
  const to = await getTestRecipient(env);
  if (!to) return { ok: false, error: "no_recipient", hint: "Save a Slack user id first.", queued: 0 };
  const text = `🧪 *Test message* from the team dashboard. The bot can DM this account. A few sample messages follow within a minute or two; none needs an answer.`;
  try {
    await SlackClient.fromEnv(env).postDm(to.userId, plain(text), section(text), { kind: "test" });
  } catch (e) {
    const code = e instanceof SlackApiError ? e.code : (e as Error).message;
    return { ok: false, error: code, hint: HINTS[code], queued: 0 };
  }
  try {
    return { ok: true, queued: await queueDms(env, sampleDms(env, to.userId)) };
  } catch (e) {
    return { ok: true, queued: 0, error: "queue_failed", hint: `The first DM arrived, but the samples could not be queued: ${(e as Error).message}` };
  }
}
