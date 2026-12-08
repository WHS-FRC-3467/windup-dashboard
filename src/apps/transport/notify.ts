/** Slack DMs for Windup Transport. Every send is best-effort: failures are logged, never thrown. */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { getConfig } from "../../config/load";
import { SlackClient, type Block } from "../../slack/api";
import { esc } from "../../slack/blocks";
import { formatShort, formatWhen } from "../../lib/time";
import { MODE_LABELS, type Leg } from "./types";
import { queueDms } from "../../slack/outbox";
import { managerEmailsWithGroups, modesOf, slackIdsForEmails, type TEventRow, type VehicleRow } from "./db";

export const ACTION_MODE_PREFIX = "transport:mode:";
export const ACTION_OFFER_PARENT = "transport:offer:parent";
export const ACTION_OFFER_STUDENT = "transport:offer:student";
export const ACTION_CHAPERONE = "transport:chaperone";
export const VIEW_PICK = "transport:pick";
export const VIEW_OFFER = "transport:offer";
export const VIEW_SIMPLE = "transport:simple";

/** Whether Transport may message people (transport.send_messages). */
export async function messagingOn(env: Env): Promise<boolean> {
  return (await getConfig(env)).transport.send_messages;
}

/**
 * Transport's send path, with dmQueue below: nothing else in Transport sends a Slack message, and
 * both do nothing while transport.send_messages is off. This one sends now, for a single DM in
 * answer to something one person did.
 */
export async function dm(env: Env, userId: string, text: string, blocks?: Block[]): Promise<boolean> {
  if (!(await messagingOn(env))) {
    console.log(`transport: send_messages is off; not DMing ${userId}`);
    return false;
  }
  try {
    await SlackClient.fromEnv(env).postDm(userId, text.replace(/\*/g, ""), blocks ?? [{ type: "section", text: { type: "mrkdwn", text } }], { kind: "transport" });
    return true;
  } catch (e) {
    console.error(`transport DM to ${userId} failed`, e);
    return false;
  }
}

export interface TransportDm {
  userId: string;
  text: string;
  blocks?: Block[];
}

/**
 * Queue DMs in the DM outbox (src/slack/outbox.ts), which sends them within a minute or two. For
 * anything that may message several people: one D1 batch here instead of three subrequests per DM
 * (#36). Does nothing while transport.send_messages is off. Returns how many were queued.
 */
export async function dmQueue(env: Env, dms: TransportDm[]): Promise<number> {
  if (!dms.length) return 0;
  if (!(await messagingOn(env))) {
    console.log(`transport: send_messages is off; not DMing ${dms.length} people`);
    return 0;
  }
  try {
    return await queueDms(
      env,
      dms.map((d) => ({
        userId: d.userId,
        text: d.text.replace(/\*/g, ""),
        blocks: d.blocks ?? [{ type: "section", text: { type: "mrkdwn", text: d.text } }],
        meta: { kind: "transport" },
      })),
    );
  } catch (e) {
    console.error(`transport: could not queue ${dms.length} DMs`, e);
    return 0;
  }
}

/** The same DM to many users, each once, through the outbox. */
export async function dmMany(env: Env, userIds: Iterable<string>, text: string, blocks?: Block[]): Promise<number> {
  return dmQueue(
    env,
    [...new Set(userIds)].map((userId) => ({ userId, text, blocks })),
  );
}

/** DM admins (on the list or through a Google Group) + coordinators who have a Slack account with the same email. */
export async function dmManagers(env: Env, cfg: AppConfig, text: string, blocks?: Block[]): Promise<number> {
  if (!(await messagingOn(env))) return 0; // before the lookups: admins through Google Groups can cost Google calls
  const ids = await slackIdsForEmails(env, await managerEmailsWithGroups(env, cfg));
  return dmMany(env, ids.values(), text, blocks);
}

export const legName = (leg: Leg) => (leg === "to" ? "getting there" : "getting home");

export function eventLine(cfg: AppConfig, ev: TEventRow): string {
  return `*${esc(ev.title)}* (${formatWhen(cfg.timezone, ev.start_at, ev.end_at, !!ev.all_day)})`;
}

export function dashboardUrl(env: Env): string {
  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/transport/my`;
}

/** "How are you getting to X?" with one button per allowed mode. */
export function signupPrompt(env: Env, cfg: AppConfig, ev: TEventRow, intro?: string): { text: string; blocks: Block[] } {
  const modes = modesOf(cfg, ev);
  const text = `${intro ? intro + "\n" : ""}🚌 How are you getting to and from ${eventLine(cfg, ev)}? Pick one below (you can choose differently for the way home).`;
  const btn = (action_id: string, label: string, primary = false) => ({
    type: "button",
    action_id,
    value: ev.id,
    text: { type: "plain_text", text: label, emoji: true },
    ...(primary ? { style: "primary" } : {}),
  });
  const els: Record<string, unknown>[] = [];
  if (modes.includes("team_bus")) els.push(btn(`${ACTION_MODE_PREFIX}team_bus`, "Team bus", true));
  if (modes.includes("carpool")) {
    els.push(btn(`${ACTION_MODE_PREFIX}carpool`, "Join a carpool"));
    els.push(btn(ACTION_OFFER_PARENT, "My family can drive"));
  }
  if (modes.includes("student_driver")) els.push(btn(ACTION_OFFER_STUDENT, "I'm driving others"));
  if (modes.includes("drive_self")) els.push(btn(`${ACTION_MODE_PREFIX}drive_self`, MODE_LABELS.drive_self));
  if (modes.includes("parent_dropoff")) els.push(btn(`${ACTION_MODE_PREFIX}parent_dropoff`, "Dropped off"));
  if (modes.includes("other")) els.push(btn(`${ACTION_MODE_PREFIX}other`, MODE_LABELS.other));
  const blocks: Block[] = [{ type: "section", text: { type: "mrkdwn", text } }];
  // Slack allows up to 25 elements per actions block; we have at most 7.
  if (els.length) blocks.push({ type: "actions", block_id: "transport_modes", elements: els });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `Or use <${dashboardUrl(env)}|My transport> on the dashboard.` }] });
  return { text, blocks };
}

export function vehicleLine(cfg: AppConfig, v: VehicleRow, leg: Leg): string {
  const at = leg === "to" ? v.depart_at : v.return_at;
  const parts = [`*${esc(v.label)}*`];
  if (at) parts.push(`leaves ${formatShort(cfg.timezone, at)}`);
  if (leg === "to" && v.depart_location) parts.push(`from ${esc(v.depart_location)}`);
  return parts.join(", ");
}
