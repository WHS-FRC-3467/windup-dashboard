/**
 * Pure Block Kit builders for event posts and DMs. No I/O here so it is easy to unit-test.
 */
import { DateTime } from "luxon";
import type { Block } from "./api";
import type { EventRow, RsvpStatus } from "../db/types";
import { formatWhen } from "../lib/time";

export const ACTION_ATTEND = "rsvp_attend";
export const ACTION_DECLINE = "rsvp_decline";

/** Team gold (team3467.org) for the bar beside event posts; red when cancelled. */
export const PANEL_COLOR = "#FFC000";
export const PANEL_COLOR_CANCELLED = "#C62828";

/** Slack limits. */
export const SECTION_TEXT_LIMIT = 3000;
const HEADER_LIMIT = 150;
const DESCRIPTION_LIMIT = 300;

export type EventForRender = Pick<
  EventRow,
  "id" | "title" | "description" | "location" | "start_at" | "end_at" | "all_day" | "html_link" | "status" | "change_note"
>;

export interface EventRenderInput {
  event: EventForRender;
  timezone: string;
  /** Event type label, e.g. "Team meeting". */
  typeName: string;
  /** Optional emoji shown before the title, e.g. "🏆" (event type setting). */
  emoji?: string;
  /** User ids, in response order. */
  attending: string[];
  notAttending: string[];
  /** Expected responders who haven't answered. */
  noResponse: number;
  locked: boolean;
  /** An admin reopened responses after the scheduled deadline. */
  reopened?: boolean;
  /** Which hours total the event credits (event type setting); bonus and volunteer events get a line saying they're optional. */
  hoursCategory?: "core" | "bonus" | "volunteer" | null;
  /** Permission slip deadline (ms) or null when no slip is required. */
  slipDeadline: number | null;
}

/** Escape text for Slack mrkdwn. */
export function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function truncate(s: string, max: number): string {
  const chars = Array.from(s);
  return chars.length <= max ? s : chars.slice(0, max - 1).join("").trimEnd() + "…";
}

/** Turn a Google Calendar description (may contain HTML) into plain text. */
export function plainDescription(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Short date used for slip deadlines: "Tue, Nov 11". */
export function formatDate(tz: string, ms: number): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("ccc, LLL d");
}

function calendarLink(url: string | null): string | null {
  if (!url) return null;
  return `<${url.replace(/[|<>]/g, "")}|View in Google Calendar>`;
}

function strike(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.trim() ? `~${l}~` : l))
    .join("\n");
}

/** "*When:* …\n*Where:* …" lines (mrkdwn). */
function detailLines(ev: EventForRender, tz: string): string[] {
  const lines = [`📅 *When:* ${formatWhen(tz, ev.start_at, ev.end_at, !!ev.all_day)}`];
  if (ev.location) lines.push(`📍 *Where:* ${esc(ev.location)}`);
  return lines;
}

/**
 * "✅ *Attending (n):* <@U1>, <@U2>, +N more" kept under `max` characters.
 */
export function formatNameList(label: string, ids: string[], max = SECTION_TEXT_LIMIT): string {
  const head = `${label} (${ids.length}):*`;
  if (ids.length === 0) return `${head} —`;
  const reserve = `, +${ids.length} more`.length;
  const parts: string[] = [];
  let len = head.length + 1;
  for (const id of ids) {
    const m = `<@${id}>`;
    const add = (parts.length ? 2 : 0) + m.length;
    if (len + add + reserve > max) break;
    parts.push(m);
    len += add;
  }
  const rest = ids.length - parts.length;
  let s = `${head} ${parts.join(", ")}`;
  if (rest > 0) s += parts.length ? `, +${rest} more` : `+${rest} more`;
  return s;
}

export function rsvpButtons(eventId: string): Block {
  return {
    type: "actions",
    block_id: `rsvp:${eventId}`,
    elements: [
      { type: "button", action_id: ACTION_ATTEND, style: "primary", value: eventId, text: { type: "plain_text", text: "I will attend", emoji: true } },
      { type: "button", action_id: ACTION_DECLINE, style: "danger", value: eventId, text: { type: "plain_text", text: "I will not make it", emoji: true } },
    ],
  };
}

const section = (text: string): Block => ({ type: "section", text: { type: "mrkdwn", text: truncate(text, SECTION_TEXT_LIMIT) } });
const context = (text: string): Block => ({ type: "context", elements: [{ type: "mrkdwn", text }] });

/** The channel post for an event. */
export function buildEventBlocks(input: EventRenderInput): { text: string; blocks: Block[] } {
  const { event: ev, timezone: tz } = input;
  const cancelled = ev.status === "cancelled";
  const when = formatWhen(tz, ev.start_at, ev.end_at, !!ev.all_day);
  const blocks: Block[] = [];

  blocks.push({
    type: "header",
    text: {
      type: "plain_text",
      text: truncate(cancelled ? `❌ CANCELLED: ${ev.title}` : input.emoji ? `${input.emoji} ${ev.title}` : ev.title, HEADER_LIMIT),
      emoji: true,
    },
  });

  const details = detailLines(ev, tz);
  const link = calendarLink(ev.html_link);
  if (cancelled) {
    blocks.push(section([strike(details.join("\n")), link].filter(Boolean).join("\n")));
  } else {
    blocks.push(section([...details, link].filter(Boolean).join("\n")));
    const desc = plainDescription(ev.description);
    if (desc) blocks.push(section(esc(truncate(desc, DESCRIPTION_LIMIT))));
  }

  if (!cancelled && ev.change_note) blocks.push(section(`⚠️ *Updated:* ${esc(ev.change_note)}`));
  if (!cancelled && input.slipDeadline !== null) {
    blocks.push(section(`📝 *Permission slip required* — due ${formatDate(tz, input.slipDeadline)}`));
  }
  if (!cancelled && input.hoursCategory === "bonus") {
    blocks.push(section("⭐ *Bonus hours*: optional. Your hours count as extra, and missing it never counts against you."));
  } else if (!cancelled && input.hoursCategory === "volunteer") {
    blocks.push(section("🤝 *Volunteer hours*: optional. Your hours count toward volunteer hours, and missing it never counts against you."));
  }
  blocks.push(context(esc(input.typeName)));

  if (cancelled) {
    const reason = ev.change_note ? ` (${esc(ev.change_note)})` : "";
    blocks.push(context(`❌ This event has been cancelled${reason}. Responses are closed.`));
    return { text: `CANCELLED: ${ev.title} (${when})`, blocks };
  }

  if (input.locked) blocks.push(context("🔒 Responses closed"));
  else {
    if (input.reopened) blocks.push(context("🔓 Responses reopened"));
    blocks.push(rsvpButtons(ev.id));
  }

  blocks.push({ type: "divider" });
  blocks.push(section(formatNameList("✅ *Attending", input.attending)));
  blocks.push(section(formatNameList("🚫 *Not attending", input.notAttending)));
  blocks.push(context(`⏳ No response yet: ${input.noResponse}`));

  return { text: `${ev.title}: ${when}${ev.location ? ` at ${ev.location}` : ""}. Will you attend?`, blocks };
}

/** Old message after a repost. */
export function buildRepostedBlocks(title: string): { text: string; blocks: Block[] } {
  return { text: `${title}: reposted below ⬇️`, blocks: [section(`*${esc(title)}*: Reposted below ⬇️`)] };
}

/**
 * A DM about one event: intro line, event summary, and (optionally) the RSVP buttons.
 * Used for reminders and for updating a reminder after the student answers.
 */
export function buildDmBlocks(opts: {
  event: EventForRender;
  timezone: string;
  intro: string;
  buttons: boolean;
  slipDeadline?: number | null;
}): { text: string; blocks: Block[] } {
  const { event: ev, timezone: tz } = opts;
  const link = calendarLink(ev.html_link);
  const summary = [`*${esc(ev.title)}*`, ...detailLines(ev, tz), link].filter(Boolean).join("\n");
  const blocks: Block[] = [section(opts.intro), section(summary)];
  if (opts.slipDeadline != null) blocks.push(context(`📝 Permission slip required — due ${formatDate(tz, opts.slipDeadline)}`));
  if (opts.buttons) blocks.push(rsvpButtons(ev.id));
  return { text: opts.intro.replace(/\*/g, ""), blocks };
}

export function reminderIntro(title: string): string {
  return `👋 Reminder: you haven't said whether you're coming to *${esc(title)}*. Can you make it?`;
}

export function answerText(status: RsvpStatus, title: string): string {
  return status === "attending" ? `✅ You're marked as attending *${esc(title)}*.` : `👍 Marked as not attending *${esc(title)}*.`;
}

export const LOCKED_TEXT = "🔒 Responses for this event are closed.";

export function cancelledText(title: string, when: string): string {
  return `❌ *${esc(title)}* on ${when} has been cancelled.`;
}

/**
 * Present an event post as a "panel": the title header stays a normal block on top, and the
 * rest goes inside a message attachment, which Slack draws with a colored bar down the left
 * (team gold; red when cancelled). Attachments are Slack's only way to frame a message.
 */
export function toPanelMessage(
  msg: { text: string; blocks: Block[] },
  opts: { cancelled?: boolean } = {},
): { text: string; blocks: Block[]; attachments: Record<string, unknown>[] } {
  const [first, ...rest] = msg.blocks;
  const hasHeader = first?.type === "header";
  const top = hasHeader ? [first] : [];
  const body = hasHeader ? rest : msg.blocks;
  return {
    text: msg.text,
    blocks: top,
    attachments: [{ color: opts.cancelled ? PANEL_COLOR_CANCELLED : PANEL_COLOR, fallback: msg.text, blocks: body }],
  };
}
