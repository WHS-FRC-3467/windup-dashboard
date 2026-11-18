/**
 * "Checking in implies attending": when a student checks in (QR scan or a mentor's manual
 * check-in) and their answer for that event isn't "attending" (no answer, or "I will not make it"),
 * record "attending" with source "checkin". The check-in proves they came, so this is accepted even
 * after responses lock (logged as late).
 *
 * The side effects (Slack post refresh, slip prompt, hub hooks) run in afterRsvpChange; this returns
 * them as follow-up work so the caller can answer first and run them with waitUntil.
 */
import type { Env } from "../env";
import { getConfig } from "../config/load";
import { getEvent, recordRsvp } from "../db/rsvp";
import { afterRsvpChange } from "../slack/rsvpClick";

/** Run follow-up work after the response is sent (awaited when there's no execution context, e.g. tests). */
export async function runAfterResponse(ctx: { waitUntil(p: Promise<unknown>): void } | (() => { waitUntil(p: Promise<unknown>): void }), work: () => Promise<void>): Promise<void> {
  const p = work().catch((e) => console.error("check-in follow-up failed", e));
  try {
    (typeof ctx === "function" ? ctx() : ctx).waitUntil(p);
  } catch {
    await p;
  }
}

export async function attendFromCheckin(env: Env, eventId: string, userId: string, at: number): Promise<(() => Promise<void>) | null> {
  const cfg = await getConfig(env);
  const r = await recordRsvp(env, cfg, eventId, userId, "attending", "checkin", at, { ignoreLock: true });
  if (r.kind !== "recorded" || !r.changed) return null;
  const ev = await getEvent(env, eventId);
  if (!ev) return null;
  return () => afterRsvpChange(env, cfg, ev, userId, "attending", r.previous);
}
