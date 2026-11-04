/** Permission slip history (slip_log), shown on the Activity page. */
import type { Env } from "../env";

export type SlipLogAction = "submitted" | "verified" | "paper" | "rejected" | "cleared";

export async function logSlip(
  env: Env,
  e: { eventId: string; userId: string; action: SlipLogAction; files?: number | null; note?: string | null; byEmail?: string | null; at?: number },
): Promise<void> {
  await env.DB.prepare("INSERT INTO slip_log (event_id, user_id, action, files, note, by_email, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
    .bind(e.eventId, e.userId, e.action, e.files ?? null, e.note ?? null, e.byEmail ?? null, e.at ?? Date.now())
    .run();
}
