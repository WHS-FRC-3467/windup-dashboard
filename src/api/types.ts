/**
 * Response shapes of the dashboard API. Pure types (no Worker imports) so the
 * dashboard (dashboard/src) can import them too.
 */

export type Role = "admin" | "viewer";
export type Rsvp = "attending" | "not_attending";
export type SlipStatusValue = "submitted" | "verified" | "rejected";

export interface ApiErrorBody {
  error: string;
  message: string;
  errors?: string[];
}

export interface MeResponse {
  email: string;
  name: string | null;
  role: Role;
  timezone: string;
  types: { id: string; name: string }[];
}

export interface EventCounts {
  attending: number;
  notAttending: number;
  noResponse: number;
  checkedIn: number;
  /** Attending people without a submitted/verified slip; null when the type doesn't require slips. */
  slipsMissing: number | null;
}

export interface EventSummary {
  id: string;
  title: string;
  typeId: string;
  typeName: string;
  location: string | null;
  startAt: number;
  endAt: number;
  allDay: boolean;
  status: "scheduled" | "cancelled";
  published: boolean;
  publishedAt: number | null;
  locked: boolean;
  channelId: string | null;
  htmlLink: string | null;
  changeNote: string | null;
  counts: EventCounts;
}

export interface CheckinInfo {
  at: number;
  late: boolean;
  method: "qr" | "manual";
  byEmail: string | null;
}

export interface SlipInfo {
  status: SlipStatusValue;
  fileIds: string[];
  submittedAt: number | null;
  verifiedBy: string | null;
  verifiedAt: number | null;
  note: string | null;
}

export interface EventPerson {
  userId: string;
  name: string;
  avatar: string | null;
  usergroups: string[];
  expected: boolean;
  /** This person must hand in a permission slip (slip-required event and on the student roster). */
  slipNeeded: boolean;
  rsvp: Rsvp | null;
  respondedAt: number | null;
  firstRespondedAt: number | null;
  changes: number;
  checkin: CheckinInfo | null;
  slip: SlipInfo | null;
}

export interface EventDetail extends EventSummary {
  description: string | null;
  slipRequired: boolean;
  slipDeadline: number | null;
  checkinEnabled: boolean;
  /** Scheduled lock time from the event type (ignores admin overrides). */
  lockAt: number | null;
  /** Admin override of the lock, if any. */
  responsesOverride: { state: "open" | "closed"; by: string | null; at: number | null } | null;
  /** Reopened by an admin after the scheduled lock passed. */
  reopened: boolean;
  window: { opensAt: number; closesAt: number; lateAfter: number } | null;
  people: EventPerson[];
}

export type ActivityKind =
  | "first"
  | "changed"
  | "rejected_late"
  | "slip_submitted"
  | "slip_verified"
  | "slip_paper"
  | "slip_rejected"
  | "slip_cleared";

export interface ActivityItem {
  /** Unique across both logs, e.g. "r12" (RSVP) or "s5" (permission slip). */
  key: string;
  id: number;
  at: number;
  kind: ActivityKind;
  /** RSVP answer; null for permission slip items. */
  action: Rsvp | null;
  previous: Rsvp | null;
  source: string;
  late: boolean;
  userId: string;
  userName: string;
  avatar: string | null;
  eventId: string;
  eventTitle: string;
  eventStart: number;
  /** Permission slip details (slip_* kinds only). by = admin email, null when the student uploaded. */
  slip: { files: number | null; note: string | null; by: string | null } | null;
}

export interface ActivityResponse {
  items: ActivityItem[];
  /** Pass as `before` to load the next page; null when there is nothing older. */
  nextBefore: string | null;
}

export interface PersonStats {
  userId: string;
  name: string;
  avatar: string | null;
  usergroups: string[];
  responses: number;
  attending: number;
  checkins: number;
  hours: number;
  eligibleEvents: number;
  attendedEligible: number;
  /** 0..1, or null when there are no eligible events yet. */
  attendanceRate: number | null;
  firstActivityAt: number | null;
}

export interface PersonTimelineItem {
  eventId: string;
  title: string;
  typeId: string;
  typeName: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
  status: "scheduled" | "cancelled";
  expected: boolean;
  eligible: boolean;
  rsvp: Rsvp | null;
  respondedAt: number | null;
  changes: number;
  checkin: CheckinInfo | null;
  slip: SlipInfo | null;
  slipRequired: boolean;
  hours: number;
}

export interface PersonDetail {
  stats: PersonStats;
  timeline: PersonTimelineItem[];
}

export interface ConfigHistoryItem {
  version: number;
  source: string;
  updatedBy: string | null;
  updatedAt: number;
  commitUrl: string | null;
}

export interface ConfigResponse {
  yaml: string;
  version: number;
  updatedBy: string | null;
  updatedAt: number;
  commitUrl: string | null;
  history: ConfigHistoryItem[];
}

export interface ConfigSaveResponse {
  saved: true;
  version: number;
  committed: boolean;
  commitUrl?: string | null;
  commitError?: string;
}

export interface PreviewItemDto {
  calendarId: string;
  gcalEventId: string;
  title: string;
  start: number;
  end: number;
  typeId: string | null;
  plannedPublishAt: number | null;
  alreadyPublished: boolean;
}

export interface SlackMeta {
  channels: { id: string; name: string; isPrivate?: boolean }[];
  usergroups: { id: string; handle: string; name: string }[];
  warning?: string;
}

/** Shape returned by /api/qr/:id/start and /api/qr/:id/token (owned by the check-in module). */
export interface QrTokenResponse {
  url: string;
  token: string;
  slotEndsAt: number;
  /** Config qr.rotation_seconds. */
  rotationSeconds: number;
  displayExpiresAt: number;
  event: { id: string; title: string; start_at: number; end_at: number; all_day: boolean };
  window: { opensAt: number; closesAt: number; lateAfter: number };
  checkedInCount: number;
}

export interface ResponsesOverrideResult {
  ok: true;
  override: "open" | "closed" | null;
  locked: boolean;
  notified: number;
  slackError: string | null;
}
