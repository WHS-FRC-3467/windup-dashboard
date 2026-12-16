/**
 * Response shapes of the dashboard API. Pure types (no Worker imports) so the
 * dashboard (dashboard/src) can import them too.
 */

/** admin / mentor: staff signed in with Google. student: anyone in the team Slack, signed in with Slack. */
export type Role = "admin" | "mentor" | "student";
export type Rsvp = "attending" | "not_attending";
export type SlipStatusValue = "submitted" | "verified" | "rejected";
/** Which hours total an event type credits (same values as HoursCategory in src/config/schema.ts). */
export type HoursCategory = "core" | "bonus" | "volunteer";

export interface ApiErrorBody {
  error: string;
  message: string;
  errors?: string[];
}

export interface MeResponse {
  /** staff = Google sign-in on the access list; student = Sign in with Slack. */
  kind: "staff" | "student";
  /** Google email (staff only). */
  email: string | null;
  name: string | null;
  role: Role;
  /** Slack user id: the student's own, or a staff member's linked or email-matched account (may be null). */
  slackUserId: string | null;
  /** Staff only: their Slack account and how it was found (null for students and staff with none). */
  slack: StaffSlackAccount | null;
  timezone: string;
  types: { id: string; name: string }[];
  /** Ids of hub apps switched on in hub.apps. */
  apps: string[];
  /** Staff who may manage transport (admins and transport.coordinators). */
  transportManager: boolean;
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
  /** Which total a check-in credits; only "core" events count toward attendance rate (null: no hours). */
  hoursCategory: HoursCategory | null;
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
  /** Marked "Not Productive" by an admin: still checked in, but the event credits no hours.
   *  Staff API only; the student API always sends null (students never see the mark). */
  notProductive: { by: string | null; at: number | null } | null;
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

export interface SlipFormDetail {
  /** e.g. "4-H Activity Youth Permission and Release Form" */
  title: string;
  /** The "Name & Date(s) of Event" line. */
  eventLine: string;
  /** The description box as printed. */
  description: string;
  /** What the box says without an admin's wording. */
  automatic: string;
  /** An admin's wording is in use. */
  custom: boolean;
}

export interface EventDetail extends EventSummary {
  description: string | null;
  slipRequired: boolean;
  slipDeadline: number | null;
  /** The pre-filled permission form (config slips.form); null when the event has none. */
  slipForm: SlipFormDetail | null;
  checkinEnabled: boolean;
  /** Scheduled lock time from the event type (ignores admin overrides). */
  lockAt: number | null;
  /** Admin override of the lock, if any. */
  responsesOverride: { state: "open" | "closed"; by: string | null; at: number | null } | null;
  /** Reopened by an admin after the scheduled lock passed. */
  reopened: boolean;
  /** Email of the admin who cancelled it on the dashboard (null if not cancelled, or cancelled on the calendar). */
  cancelledBy: string | null;
  cancelledAt: number | null;
  /** Cancelling also marks the Google Calendar event (config calendar_edits). */
  calendarEdits: boolean;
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
  | "slip_cleared"
  | "dm";

export interface ActivityItem {
  /** Unique across the logs, e.g. "r12" (RSVP), "s5" (permission slip) or "d3" (bot DM). */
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
  /** null for bot DMs that aren't about an attendance event (e.g. Transport). */
  eventId: string | null;
  eventTitle: string | null;
  eventStart: number;
  /** Permission slip details (slip_* kinds only). by = admin email, null when the student uploaded. */
  slip: { files: number | null; note: string | null; by: string | null } | null;
  /** Bot DM details (kind "dm" only): what it was for, the message, and whether Slack accepted it. */
  dm: { kind: string; label: string; text: string; ok: boolean; error: string | null } | null;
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
  /** All credited hours: coreHours + bonusHours + volunteerHours. */
  hours: number;
  /** Hours from core events (regular meetings, competitions), the only ones in attendance rate. */
  coreHours: number;
  /** Hours from optional bonus events (extra credit; missing one costs nothing). */
  bonusHours: number;
  /** Hours from volunteer events (outreach), tracked for lettering. */
  volunteerHours: number;
  /** Check-ins (non-cancelled events) an admin marked "Not Productive"; they credit no hours. */
  notProductive: number;
  eligibleEvents: number;
  attendedEligible: number;
  /** 0..1, or null when there are no eligible events yet. */
  attendanceRate: number | null;
  firstActivityAt: number | null;
  /** Expected at a core event type now (a member of its roster user groups). */
  rostered: boolean;
  /** Only when computePeopleStats was given `buckets`: the same counts per bucket key (e.g. "m:2026-11"). */
  buckets?: Record<string, BucketStats>;
}

/** Counts for one bucket of events (a month, a season), the same rules as PersonStats. */
export interface BucketStats {
  eligibleEvents: number;
  attendedEligible: number;
  checkins: number;
  hours: number;
  coreHours: number;
  bonusHours: number;
  volunteerHours: number;
  /** Check-ins (not cancelled, not marked Not productive) at events whose type has kind district_event / fundraiser / outreach. */
  districtEvents: number;
  fundraisers: number;
  outreach: number;
}

/** One line of the varsity letter or membership checklist. */
export interface ProgressRequirement {
  id: string;
  label: string;
  have: number;
  need: number;
  done: boolean;
  unit?: "hours";
  /** Ticked by an admin (leadership), not counted from check-ins. */
  manual?: boolean;
  hint?: string | null;
}

export interface ProgressChecklist {
  requirements: ProgressRequirement[];
  met: number;
  total: number;
}

/** Varsity letter and membership progress for one season (Sep–Aug by default; letter hours Sep–May). */
export interface SeasonProgress {
  /** The calendar year the season starts in. */
  season: number;
  /** "2026–27". */
  label: string;
  from: number;
  to: number;
  ended: boolean;
  /** null when roster_review.varsity.enabled is off. */
  varsity: (ProgressChecklist & { hoursCategories: HoursCategory[]; /** "September to May" */ hoursWindow: string }) | null;
  membership: ProgressChecklist;
}

/** One month (or the whole season) of a person's core attendance. */
export interface ReviewCell {
  eligible: number;
  attended: number;
  /** null when there were no eligible events. */
  rate: number | null;
  coreHours: number;
  /** Below the threshold (only for months that have ended, and the season so far). */
  flagged: boolean;
}

export interface RosterReviewNote {
  userId: string;
  month: string;
  note: string;
  updatedBy: string;
  updatedAt: number;
}

export interface RosterReviewPerson {
  userId: string;
  name: string;
  avatar: string | null;
  usergroups: string[];
  /** Keyed by "YYYY-MM". */
  months: Record<string, ReviewCell>;
  year: ReviewCell;
  flaggedMonths: number;
  varsity: { met: number; total: number } | null;
  membership: { met: number; total: number };
}

export interface RosterReviewResponse {
  season: number;
  label: string;
  /** Seasons with any events, newest first, for the picker. */
  seasons: { season: number; label: string }[];
  threshold: number;
  months: { key: string; label: string; ended: boolean; started: boolean }[];
  people: RosterReviewPerson[];
  notes: RosterReviewNote[];
  /** The requirement wording from the active config, for the column help popups. */
  requirements: { membership: string[]; varsity: string[] | null; letterHoursWindow: string | null };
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
  /** Which total this event's hours go to (null: the type credits no hours). */
  hoursCategory: HoursCategory | null;
}

export interface PersonDetail {
  stats: PersonStats;
  timeline: PersonTimelineItem[];
  /** This season's varsity letter and membership progress. */
  progress: SeasonProgress;
  /** Seasons before Windup, entered by an admin (count toward the seasons requirement). */
  priorSeasons: number;
  /** Roster review notes about this person, newest month first (staff only). */
  reviewNotes: RosterReviewNote[];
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

/** GET/PUT /api/config/test-dm: who receives Settings → "Send test DMs" (kept in D1 only). */
export interface TestDmSettings {
  recipient: { userId: string; name: string | null } | null;
}
/** POST /api/config/test-dm. */
export interface TestDmResult {
  /** The DM sent right away arrived. */
  ok: boolean;
  /** Slack's error code when it didn't, with a hint when we know what it means. */
  error?: string;
  hint?: string;
  /** Sample DMs queued in the outbox (0 when the first DM failed). */
  queued: number;
}

/** POST /api/config/groups/test: what Google says about one email and each configured group. */
export interface GroupTestResult {
  email: string;
  /** The account the bot reads groups as (null = none set). */
  actAs: string | null;
  /** Role from the email lists alone. */
  listed: "admin" | "mentor" | null;
  /** Role they'd get now, from the lists and these answers. */
  role: "admin" | "mentor" | null;
  groups: {
    group: string;
    grants: "admin" | "mentor";
    status: "member" | "not_member" | "group_not_found" | "error";
    error?: string;
    hint?: string;
  }[];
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
  /** Said "I will attend" and not checked in yet, alphabetical. Null when `qr.show_names` is off. */
  expected: QrBoardPerson[] | null;
  /** Checked in, newest first. Null when `qr.show_names` is off. */
  checkedIn: QrBoardPerson[] | null;
}

/** One name on the QR display: first name + last initial (full name if two would look the same). */
export interface QrBoardPerson {
  id: string;
  name: string;
  /** Slack profile picture URL, null if they have none. Only sent when `qr.show_photos` is on. */
  photo?: string | null;
  /** Check-in time (checkedIn only). */
  at?: number;
  late?: boolean;
}

export interface ResponsesOverrideResult {
  ok: true;
  override: "open" | "closed" | null;
  locked: boolean;
  notified: number;
  slackError: string | null;
}

// ---------------------------------------------------------------------------
// Student view of Windup Attendance (GET /api/student/overview)
// ---------------------------------------------------------------------------

export interface StudentEvent {
  id: string;
  title: string;
  typeName: string;
  emoji: string | null;
  /** Which total a check-in credits; bonus and volunteer events never count against attendance (null: no hours). */
  hoursCategory: HoursCategory | null;
  location: string | null;
  startAt: number;
  endAt: number;
  allDay: boolean;
  status: "scheduled" | "cancelled";
  changeNote: string | null;
  htmlLink: string | null;
  rsvp: Rsvp | null;
  /** Answers can't change any more (response lock passed). */
  locked: boolean;
  /** When answers close, if they do. */
  lockAt: number | null;
  /** formUrl: the student's pre-filled permission form (config slips.form), while one is still needed. */
  slip: { required: boolean; status: SlipStatusValue | null; deadline: number | null; formUrl: string | null };
  checkin: CheckinInfo | null;
}

export interface StudentOverview {
  name: string;
  stats: { hours: number; coreHours: number; bonusHours: number; volunteerHours: number; checkins: number; attendanceRate: number | null; eligibleEvents: number; attendedEligible: number };
  /** This season's varsity letter and membership progress. */
  progress: SeasonProgress;
  upcoming: StudentEvent[];
  /** Most recent past events first. */
  past: StudentEvent[];
}

export interface StudentRsvpResult {
  result: "recorded" | "locked" | "cancelled" | "not_found";
  event: StudentEvent | null;
}

export interface CancelEventResult {
  ok: true;
  /** The event had a Slack post (only then are attendees DMed). */
  published: boolean;
  notified: number;
  /** People who said they'd attend; notified < attending means some DMs failed. */
  attending: number;
  /** DMs were skipped because the event already ended. */
  dmsSkipped: boolean;
  slackError: string | null;
  calendar: CalendarEditOutcome;
}

/** Result of editing the Google Calendar event (config calendar_edits); "off" when switched off. */
export type CalendarEditOutcome = { state: "off" } | { state: "updated" } | { state: "failed"; error: string };

export interface ReinstateEventResult {
  ok: true;
  slackError: string | null;
  calendar: CalendarEditOutcome;
}

/**
 * A staff member's Slack account (src/auth/staffSlack.ts): linked by them with Sign in with Slack
 * ("slack_signin"), linked by an admin ("admin"), or the one roster account with their email ("email").
 */
export interface StaffSlackAccount {
  userId: string;
  source: "slack_signin" | "admin" | "email";
  name: string | null;
}

/** GET /api/config/staff-slack: staff the dashboard knows and their Slack accounts (admin, D1 only). */
export interface StaffSlackSettings {
  staff: { email: string; slack: StaffSlackAccount | null; linkedBy: string | null; linkedAt: number | null }[];
}

/** POST /api/config/staff-slack/bulk. */
export interface StaffSlackBulkResult extends StaffSlackSettings {
  linked: number;
  /** Lines without both an email and a Slack member id. */
  skipped: string[];
}
