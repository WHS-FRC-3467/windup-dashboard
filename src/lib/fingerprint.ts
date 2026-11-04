import type { EventRow } from "../db/types";

/**
 * Stable fingerprint of the event details shown in a Slack post. The scheduler compares it
 * with events.fingerprint (set when the post was last rendered) to detect calendar changes.
 */
export function eventFingerprint(ev: Pick<EventRow, "title" | "start_at" | "end_at" | "location" | "description" | "all_day">): string {
  return JSON.stringify([ev.title, ev.start_at, ev.end_at, ev.location ?? "", (ev.description ?? "").slice(0, 500), ev.all_day]);
}
