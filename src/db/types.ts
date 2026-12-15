/** Row types for migrations/0001_init.sql. Timestamps are ms since epoch. */

export type EventStatus = "scheduled" | "cancelled";
export type RsvpStatus = "attending" | "not_attending";
export type ResponseSource = "channel" | "reminder_dm" | "dashboard" | "checkin";
export type SlipStatus = "submitted" | "verified" | "rejected";
export type ResponsesOverride = "open" | "closed";

export interface EventRow {
  id: string;
  calendar_id: string;
  gcal_event_id: string;
  type_id: string;
  title: string;
  description: string | null;
  location: string | null;
  start_at: number;
  end_at: number;
  all_day: number;
  html_link: string | null;
  status: EventStatus;
  channel_id: string | null;
  message_ts: string | null;
  published_at: number | null;
  fingerprint: string | null;
  change_note: string | null;
  slip_folder_id: string | null;
  /** Admin override of the response lock (migration 0002). */
  responses_override?: ResponsesOverride | null;
  responses_override_by?: string | null;
  responses_override_at?: number | null;
  /** Set when an admin cancelled the event from the dashboard (migration 0007); calendar sync leaves it alone. */
  cancelled_by?: string | null;
  cancelled_at?: number | null;
  /** Admin wording for the permission form's description box (migration 0028); null = automatic (src/slips/form.ts). */
  slip_form_text?: string | null;
  created_at: number;
  updated_at: number;
}

export interface ResponseRow {
  event_id: string;
  user_id: string;
  status: RsvpStatus;
  first_responded_at: number;
  responded_at: number;
}

export interface ResponseLogRow {
  id: number;
  event_id: string;
  user_id: string;
  action: RsvpStatus;
  previous: RsvpStatus | null;
  at: number;
  source: ResponseSource;
  late: number;
  rejected: number;
}

export interface SlackUserRow {
  user_id: string;
  name: string | null;
  real_name: string | null;
  display_name: string | null;
  email: string | null;
  avatar_url: string | null;
  is_bot: number;
  deleted: number;
  updated_at: number;
}

export interface CheckinRow {
  event_id: string;
  user_id: string;
  checked_in_at: number;
  method: "qr" | "manual";
  late: number;
  by_email: string | null;
  /** Admin who marked this check-in "Not Productive" (no hours for the event); null/absent = not marked. */
  not_productive_by?: string | null;
  not_productive_at?: number | null;
}

export interface SlipRow {
  event_id: string;
  user_id: string;
  status: SlipStatus;
  drive_file_ids: string | null; // JSON array of Drive file ids
  submitted_at: number | null;
  verified_by: string | null;
  verified_at: number | null;
  note: string | null;
  updated_at: number;
}

/** Best display name for a Slack user row. */
export function displayName(u: Pick<SlackUserRow, "display_name" | "real_name" | "name" | "user_id"> | null | undefined, fallbackId = ""): string {
  if (!u) return fallbackId;
  return u.display_name || u.real_name || u.name || u.user_id;
}
