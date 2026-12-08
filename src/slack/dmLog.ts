/**
 * Log of every Slack DM the bot sends (table dm_log, migration 0008). SlackClient.postDm writes it,
 * so a new DM is logged as long as it goes through postDm; pass a DmMeta saying what it is for.
 * The Activity feed shows these rows only when "Show bot DMs" is ticked (?dms=1).
 */
import type { Env } from "../env";
import type { Block } from "./api";

export const DM_KINDS = {
  rsvp_reminder: "RSVP reminder",
  responses_reopened: "Responses reopened",
  event_cancelled: "Event cancelled",
  slip_prompt: "Permission slip request",
  slip_reminder: "Permission slip reminder",
  slip_received: "Permission slip received",
  slip_upload_failed: "Permission slip upload failed",
  slip_verified: "Permission slip verified",
  transport: "Transport",
  purchases: "Purchases",
  test: "Test message",
  other: "Other",
} as const;
export type DmKind = keyof typeof DM_KINDS;

export interface DmMeta {
  kind: DmKind;
  /** Windup Attendance event (events.id) the DM is about. */
  eventId?: string | null;
}

export interface DmLogEntry extends DmMeta {
  userId: string;
  text: string;
  ok: boolean;
  error?: string | null;
  at?: number;
}

const TEXT_MAX = 3000;

/** Readable plain text of a message: the text of its header/section/context blocks, else `text`. */
export function dmPlainText(text: string, blocks?: Block[]): string {
  const parts: string[] = [];
  for (const b of blocks ?? []) {
    const t = (b as any).text?.text;
    if (typeof t === "string" && t.trim()) parts.push(t);
    for (const f of ((b as any).fields ?? []) as any[]) if (typeof f?.text === "string") parts.push(f.text);
    if ((b as any).type === "context") for (const e of ((b as any).elements ?? []) as any[]) if (typeof e?.text === "string") parts.push(e.text);
  }
  const out = parts.length ? parts.join("\n") : text;
  return out.length > TEXT_MAX ? `${out.slice(0, TEXT_MAX - 1)}…` : out;
}

/** Insert a dm_log row. Never throws (a logging failure must not break the send). */
export async function logDm(env: Env, e: DmLogEntry): Promise<void> {
  try {
    await env.DB.prepare("INSERT INTO dm_log (user_id, kind, event_id, text, ok, error, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
      .bind(e.userId, e.kind, e.eventId ?? null, e.text, e.ok ? 1 : 0, e.error ?? null, e.at ?? Date.now())
      .run();
  } catch (err) {
    console.error("logDm failed", err);
  }
}
