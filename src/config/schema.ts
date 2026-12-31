/**
 * Configuration schema. Shared by the Worker, the dashboard (Settings page) and
 * the CI config validator. Keep this file free of Worker-only imports.
 */
import { z } from "zod";
import YAML from "yaml";

// Object (and object-list) defaults use .prefault(), which parses the default through the schema,
// so `{}` fills in every inner default. zod 4's .default() returns the value as is.

/** Duration strings like "30m", "24h", "21d", "1w", "0m". */
export const durationRe = /^(\d+)(m|h|d|w)$/;
export const Duration = z.string().regex(durationRe, 'Use a number followed by m, h, d or w (e.g. "30m", "24h", "21d")');

const MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
export function parseDuration(s: string): number {
  const m = durationRe.exec(s);
  if (!m) throw new Error(`Invalid duration: ${s}`);
  return Number(m[1]) * MS[m[2] as keyof typeof MS];
}

/** "HH:MM" 24h local time. */
export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use 24-hour "HH:MM"');

export const Weekday = z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
export type Weekday = z.infer<typeof Weekday>;

export const MatchRule = z
  .object({
    /** Case-insensitive; event matches if the title contains ANY of these. */
    title_contains: z.array(z.string().min(1)).default([]),
    /** Case-insensitive; event is skipped if the title contains ANY of these. */
    title_excludes: z.array(z.string().min(1)).default([]),
    /** Case-insensitive; matches if the description contains ANY of these (e.g. "#competition"). */
    description_contains: z.array(z.string().min(1)).default([]),
    /** Optional JS regex tested against the title (case-insensitive). */
    title_regex: z.string().optional(),
    /** Optional: restrict to one of the configured calendars. */
    calendar: z.string().optional(),
  })
  .refine((m) => m.title_contains.length > 0 || m.description_contains.length > 0 || !!m.title_regex, {
    message: "A match rule needs at least one of title_contains, description_contains or title_regex",
  });

export type MatchRuleT = z.infer<typeof MatchRule>;

export const WeeklyPublish = z.object({
  mode: z.literal("weekly"),
  day: Weekday,
  at: TimeOfDay,
  /** How far ahead the weekly run looks (from the run time). */
  horizon: Duration.default("7d"),
  /** Post events added after the weekly run (but inside the horizon) on the next cron tick. */
  publish_late_additions: z.boolean().default(true),
});

export const LeadTimePublish = z.object({
  mode: z.literal("lead_time"),
  /** Publish this long before the event starts... */
  lead: Duration,
  /** ...at this local time of day on that date. Events found later are posted on the next tick. */
  at: TimeOfDay,
});

export const Reminder = z.object({ before: Duration });

/** Which hours total an event type's check-ins credit. */
export const HoursCategory = z.enum(["core", "bonus", "volunteer"]);
export type HoursCategory = z.infer<typeof HoursCategory>;

/** What an event counts as for the varsity letter and membership requirements (see roster_review). */
export const EventKind = z.enum(["district_event", "fundraiser", "outreach"]);
export type EventKind = z.infer<typeof EventKind>;

export const EventType = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, "lowercase letters, digits, - and _ only"),
  /** Human label, e.g. "Team meeting". Defaults to id. */
  name: z.string().optional(),
  /** Emoji shown before the title in Slack posts, e.g. "🏆". */
  emoji: z.string().max(16).optional(),
  match: MatchRule,
  /** Slack channel id (C...). */
  channel: z.string().regex(/^[CG][A-Z0-9]+$/, "Slack channel id, e.g. C0123ABCD"),
  /** Overrides roster.default_usergroups for this type. Slack user group ids (S...). */
  audience: z.object({ usergroups: z.array(z.string()).min(1) }).optional(),
  publish: z.discriminatedUnion("mode", [WeeklyPublish, LeadTimePublish]),
  reminders: z.array(Reminder).default([]),
  /**
   * When responses close: `before_start` before the start ("0m" = at the start), or `after_start`
   * after it (a grace period, e.g. "15m" lets people change their answer early in a meeting).
   * Use one of them. Omit the whole block to never lock.
   */
  response_lock: z
    .object({ before_start: Duration.default("0m"), after_start: Duration.default("0m") })
    .refine((l) => parseDuration(l.before_start) === 0 || parseDuration(l.after_start) === 0, {
      message: "Set before_start or after_start, not both",
    })
    .optional(),
  permission_slip: z
    .object({
      required: z.boolean().default(true),
      /** Slips are due this long before the event. */
      deadline_before: Duration.default("7d"),
      /** DM attendees without a slip at these offsets before the deadline. */
      reminders: z.array(Reminder).prefault([{ before: "3d" }, { before: "1d" }]),
    })
    .optional(),
  checkin: z
    .object({
      enabled: z.boolean().default(true),
      /** Window opens this long before start and closes at the scheduled end. */
      opens_before: Duration.default("30m"),
      /** Check-ins later than start + late_after are flagged late. */
      late_after: Duration.default("10m"),
    })
    .prefault({}),
  /** Count checked-in events toward hours / attendance rate. */
  counts_for_hours: z.boolean().default(true),
  /**
   * Which hours total a check-in credits (only while counts_for_hours is on):
   * - core: regular meetings and competitions; the only events that count toward attendance rate.
   * - bonus: optional events (drive-team-only meetings, extra Sunday meetings). People sign up and check in,
   *   the hours add to their total as extra credit, and missing one never lowers attendance rate.
   * - volunteer: outreach and community service, tracked separately for lettering; also never counts
   *   toward attendance rate.
   */
  hours_category: HoursCategory.default("core"),
  /**
   * What a check-in at this type's events counts as for the varsity letter and membership
   * (Roster review): a District Event, a team fundraiser or an outreach event. Volunteering at an
   * event the team competes in is not outreach, so don't give a competition type "outreach".
   */
  kind: EventKind.optional(),
  /** Only events whose title contains one of these (case-insensitive) count as `kind`; empty = all of the type's events. */
  kind_title_contains: z.array(z.string().min(1)).default([]),
  /** Hours credited per day for all-day events (scheduled duration is used for timed events). */
  all_day_hours_per_day: z.number().min(0).max(24).default(8),
  /**
   * Calendar entries whose title contains any of these (case-insensitive) are never posted themselves;
   * instead they cancel this type's events on the same local date(s), e.g. "NO 3467 Meeting (Elections)".
   */
  blackout: z.object({ title_contains: z.array(z.string().min(1)).min(1) }).optional(),
});
export type EventType = z.infer<typeof EventType>;

/** How a student gets to / from an event (Windup Transport). */
export const TransportMode = z.enum(["team_bus", "carpool", "drive_self", "student_driver", "parent_dropoff", "other"]);
export type TransportMode = z.infer<typeof TransportMode>;

const Id = z.string().regex(/^[a-z0-9_-]+$/, "lowercase letters, digits, - and _ only");

export const BusTemplate = z.object({
  id: Id,
  label: z.string().min(1).default("Team bus"),
  capacity: z.number().int().min(1).max(200),
  /**
   * "To" leg: leaves this pickup location this long before the event starts. All-day events
   * (competitions) start at midnight, so they use `all_day_at` (local time on the first day) instead.
   */
  depart: z.object({ location: Id, before_start: Duration.default("90m"), all_day_at: TimeOfDay.default("06:00") }),
  /** "From" leg: leaves the venue this long after the event ends; all-day events use `all_day_at` on the last day. */
  return: z.object({ after_end: Duration.default("0m"), all_day_at: TimeOfDay.default("18:00") }).prefault({}),
  /** Mentors sign up to chaperone; at most `max`, flagged when fewer than `min`. */
  chaperones: z.object({ min: z.number().int().min(0).default(1), max: z.number().int().min(1).default(1) }).prefault({}),
});
export type BusTemplate = z.infer<typeof BusTemplate>;

export const TransportRule = z.object({
  id: Id,
  /** Same matching as event types, against every calendar event (first rule wins). */
  match: MatchRule,
  /** Modes students may pick. Admins can override per event. */
  modes: z.array(TransportMode).min(1).default(["team_bus", "carpool", "drive_self", "student_driver", "parent_dropoff"]),
  /** Bus templates created automatically for each matching event. */
  buses: z.array(Id).default([]),
  /** Sign-ups close this long before the event starts. */
  deadline_before: Duration.default("2d"),
  /** DM students who haven't answered at these offsets before the deadline. */
  reminders: z.array(Reminder).default([]),
  /** Show permission-slip status (from Windup Attendance) and flag riders without a verified slip. */
  require_slip: z.boolean().default(true),
  /**
   * Daily hotel to venue shuttles for multi-day events: one shuttle per event day, leaving `from`
   * at `depart_at` and heading back at `return_at` (local times). Off unless enabled.
   */
  daily_shuttle: z
    .object({
      enabled: z.boolean().default(false),
      label: z.string().min(1).default("Daily shuttle"),
      capacity: z.number().int().min(1).max(200).default(30),
      from: z.string().min(1).default("Team hotel"),
      depart_at: TimeOfDay.default("07:30"),
      return_at: TimeOfDay.default("18:30"),
    })
    .prefault({}),
  /** Which offers / choices need a mentor's approval. */
  approval: z
    .object({ drive_self: z.boolean().default(true), student_driver: z.boolean().default(true), carpool: z.boolean().default(true) })
    .prefault({}),
});
export type TransportRule = z.infer<typeof TransportRule>;

export const TransportConfig = z.object({
  /**
   * Send Slack DMs and messages (sign-up announcements, reminders, ride summaries, change and
   * cancellation notices). Off by default: with it off, Transport works on the dashboard but
   * never messages anyone, so it can be tested safely.
   */
  send_messages: z.boolean().default(false),
  /** Emails (Google sign-in) of people who may manage transport without being admins. */
  coordinators: z.array(z.string().email()).default([]),
  pickup_locations: z.array(z.object({ id: Id, name: z.string().min(1), map_url: z.string().url().regex(/^https?:\/\//i, "must be an http(s) link").optional() })).default([]),
  bus_templates: z.array(BusTemplate).default([]),
  parent_view: z
    .object({
      /** Student drivers' phone numbers on the no-login parent page. Off until the team decides. */
      show_student_driver_phone: z.boolean().default(false),
      /** Parent links stop working this long after the event ends. */
      expires_after: Duration.default("3d"),
    })
    .prefault({}),
  /** How far ahead to look in the calendar for events that need transport. */
  lookahead: Duration.default("90d"),
  rules: z.array(TransportRule).default([]),
});
export type TransportConfig = z.infer<typeof TransportConfig>;

/** The Treasurer's report categories (nonprofit/finances.md in the team knowledge base). */
export const DEFAULT_BUDGET_CATEGORIES = [
  "Parts (Robot)",
  "Tools: Tools",
  "Tools: Safety Gear",
  "Tools: Other",
  "Materials: Shop",
  "Materials: Field Build",
  "Materials: Field and Game Pieces",
  "Computers",
  "Software Licensing",
  "Registration Fees: Off-Season",
  "Registration Fees: Comp Season",
  "Registration Fees: DCMP",
  "Registration Fees: Championship",
  "Robot Transportation",
  "Team Gear: T-Shirts",
  "Team Gear: Collared Shirts",
  "Food: Off-Season",
  "Food: DCMP",
  "Food: Championship",
  "Travel: DCMP",
  "Travel: Championship",
  "Operational: Bank Fees",
  "Operational: Insurance",
  "Operational: Mailing/PO Box",
  "Operational: Marketing and Printing",
  "Operational: Office Supplies",
  "Operational: Food Supplies",
  "Operational: Tax Preparation",
  "Operational: Trailer",
  "Operational: Website",
] as const;

/** Windup Purchases (docs/PURCHASES_PLAN.md). Everything has a default so existing YAML stays valid. */
export const PurchasesConfig = z.object({
  /** DM requesters when their parts are approved, denied, shipped or arrive. The Slack request modal works either way. */
  send_messages: z.boolean().default(false),
  /**
   * Slack DMs to the people who approve and order parts (src/apps/purchases/reminders.ts). Separate
   * from send_messages. `people` are Google sign-in addresses and private (src/config/people.ts);
   * nobody is messaged while it is empty.
   */
  reminders: z
    .object({
      people: z.array(z.string().email()).default([]),
      /** DM them when a new part request is waiting for approval. */
      new_requests: z.boolean().default(true),
      /** DM them about items in Approvals or a cart for more than `stale_days` days without a change. */
      stale: z.boolean().default(false),
      stale_days: z.number().int().min(1).max(90).default(3),
    })
    .prefault({}),
  budget: z
    .object({
      /** Season budget in dollars. */
      season_total: z.number().min(0).max(10_000_000).default(5000),
      /** First day of a season, "MM-DD" in cfg.timezone. */
      season_start: z
        .string()
        .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "MM-DD")
        .default("06-01"),
    })
    .prefault({}),
  /** Starter tags offered to requesters. People can add more (stored in D1, not here). */
  tags: z
    .array(z.string().trim().min(1).max(40))
    .default(["Drivetrain", "Mechanisms", "Electrical", "Pneumatics", "Tools", "Raw stock", "Outreach", "Competition", "Shop supplies", "Other"]),
  /**
   * Financial accounts an order or reimbursement is paid from. Picked when an order is marked
   * ordered; reported under "By account" on the Spending page. Not tags: one per order.
   */
  accounts: z
    .array(z.string().trim().min(1).max(40))
    .max(50)
    .default(["ADI", "WHS", "4H", "FIRST", "Personal/Donation"]),
  /**
   * Budget categories of the Treasurer's monthly financial report, "Category" or
   * "Category: Subcategory". Each tag maps to one (Treasurer tab), and the month-end export groups
   * orders and reimbursements by account and category. Defaults follow Team 3467's report.
   */
  budget_categories: z.array(z.string().trim().min(1).max(60)).max(100).default([...DEFAULT_BUDGET_CATEGORIES]),
  /**
   * Windham Windup Boosters spending (bylaws): the President and the Treasurer both approve a
   * written request, and one outside the budget also needs a Board vote. `accounts` are the
   * purchases.accounts paid with Booster money. `presidents` / `treasurers` are the Google emails
   * that may sign for each office; they are private (src/config/people.ts). Empty = any admin may
   * record that office's approval.
   */
  boosters: z
    .object({
      accounts: z.array(z.string().trim().min(1).max(40)).max(20).default(["BOOSTERS"]),
      presidents: z.array(z.string().email()).default([]),
      treasurers: z.array(z.string().email()).default([]),
    })
    .prefault({}),
  /** Store names offered for "Other store" requests. */
  other_stores: z.array(z.string().trim().min(1).max(60)).default(["Amazon", "Home Depot", "Lowe's", "McMaster-Carr", "DigiKey", "Mouser"]),
  /** Shared Drive folder id for receipts. Empty = receipt uploads are off. */
  drive_folder_id: z.string().trim().default(""),
  /** Re-check price/stock of items in open carts once a day. */
  stock_recheck: z.boolean().default(true),
  /** Polite-client limits for vendor sites, per host. */
  vendor_limits: z
    .object({
      per_minute: z.number().int().min(1).max(120).default(20),
      per_day: z.number().int().min(10).max(10_000).default(500),
    })
    .prefault({}),
});
export type PurchasesConfig = z.infer<typeof PurchasesConfig>;

/** Windup CAM (docs/CAM_PLAN.md). Everything has a default so existing YAML stays valid. */
export const CamConfig = z.object({
  /**
   * Stored DXF, G-code and render bodies may add up to this much. After every save the oldest
   * bodies are deleted until the total fits (G-code and renders first, then part DXFs). The job
   * record stays. Workers KV's free allowance is 1 GB.
   */
  storage_limit_mb: z.number().int().min(10).max(900).default(500),
  /** Shared Drive folder id for "Save to Drive". Empty = saving to Drive is off. */
  drive_folder_id: z.string().trim().default(""),
  /** G-code longer than this is not returned to Claude in full; the tool gives a dashboard link instead. */
  claude_gcode_max_chars: z.number().int().min(1000).max(400_000).default(60_000),
});
export type CamConfig = z.infer<typeof CamConfig>;

/**
 * Monthly roster review and varsity letter / membership progress. Defaults follow the team handbook:
 * students attend at least 50% of core meetings, reviewed monthly; a varsity letter needs 400 qualified
 * meeting hours (September to May), two District Events, a fundraiser, an outreach event, a leadership role
 * and two seasons; staying a member needs an outreach event and fundraising help each season.
 */
export const RosterReviewConfig = z.object({
  /** Attendance rate (0..1) below which a month or the year is flagged. */
  threshold: z.number().min(0).max(1).default(0.5),
  /** First month (1-12) of a season; a season runs twelve months from here. */
  season_start_month: z.number().int().min(1).max(12).default(9),
  /**
   * Slack user groups (S...) whose members are reviewed: the students. Empty means the members of
   * roster.default_usergroups. Anyone outside them (mentors, parents, alumni) is left out of the review,
   * and so is anyone in roster.exclude_slack_users.
   */
  usergroups: z.array(z.string()).default([]),
  varsity: z
    .object({
      enabled: z.boolean().default(true),
      /** Last month (1-12) whose events count toward letter hours (the season itself still runs twelve months). */
      hours_end_month: z.number().int().min(1).max(12).default(5),
      hours_required: z.number().min(0).max(5000).default(400),
      /**
       * Which hours totals count as "qualified meeting hours". Default core and bonus (bonus events are extra
       * meetings); add volunteer to count outreach hours too. Check-ins marked Not productive never count.
       */
      hours_categories: z.array(HoursCategory).min(1).default(["core", "bonus"]),
      district_events: z.number().int().min(0).max(20).default(2),
      fundraisers: z.number().int().min(0).max(20).default(1),
      outreach: z.number().int().min(0).max(20).default(1),
      /** Seasons of participation, counting this one (seasons before Windup are entered per student). */
      seasons: z.number().int().min(0).max(8).default(2),
      /** Ask for a leadership role or project, ticked by an admin. */
      leadership: z.boolean().default(true),
    })
    .prefault({}),
  membership: z
    .object({
      /** Per season. */
      outreach: z.number().int().min(0).max(20).default(1),
      fundraisers: z.number().int().min(0).max(20).default(1),
    })
    .prefault({}),
});
export type RosterReviewConfig = z.infer<typeof RosterReviewConfig>;

/** Windup Pit (docs/PIT_PLAN.md). Shifts, the checklist and pit computers are in the database, not here. */
export const PitConfig = z.object({
  /** Call to pit posts in Slack. Off: nothing is ever sent. */
  send_messages: z.boolean().default(false),
  /** Channel id that calls are posted in. The bot must be in it. */
  channel: z.string().optional(),
  /** Slack user groups whose members can be on shifts and be called. Empty = roster.default_usergroups. */
  usergroups: z.array(z.string()).default([]),
});

export const AppConfig = z
  .object({
    timezone: z.string().default("America/New_York"),
    /** Google Calendar ids to read. */
    calendars: z.array(z.string().min(1)).min(1),
    /**
     * Dashboard sign-in (Google emails). `admins`, `viewers` (shown as "Mentors") and the group
     * lists are normally empty in config/config.yaml: the dashboard keeps them in a private D1 table
     * and merges them in (src/config/people.ts). The group lists hold Google Workspace group
     * addresses whose members get that role, checked through the Admin SDK (src/auth/roles.ts).
     */
    access: z
      .object({
        admins: z.array(z.string().email()).default([]),
        /** Mentors: everything read-only, plus part requests, tracking numbers and manual check-ins. */
        viewers: z.array(z.string().email()).default([]),
        admin_groups: z.array(z.string().email()).default([]),
        mentor_groups: z.array(z.string().email()).default([]),
        /** Workspace admin the service account acts as to read group members (default: calendar_edits.act_as). */
        groups_act_as: z.string().email().optional(),
      })
      .prefault({}),
    roster: z
      .object({
        default_usergroups: z.array(z.string()).default([]),
        exclude_slack_users: z.array(z.string()).default([]),
      })
      .prefault({}),
    slips: z
      .object({
        /** Drive folder (in a Shared Drive) under which per-event folders are created. */
        drive_parent_folder: z.string().min(1),
        /**
         * A pre-filled permission form per event (src/slips/form.ts): the blank fillable PDF with the
         * event's name, dates, address and transport plan filled in, linked from the slip prompt.
         * Omit it to send the prompt without a form.
         */
        form: z
          .object({
            /** The blank form, a fillable PDF shipped with the dashboard (dashboard/public). Its field names are in src/slips/form.ts. */
            template: z
              .string()
              .regex(/^\/forms\/[A-Za-z0-9._-]+\.pdf$/, "must be a PDF under /forms/ in dashboard/public")
              .default("/forms/4h-permission-release.pdf"),
            /** Shown on the form and in the slip prompt, e.g. "UNH 4-H Activity Youth Permission and Release Form". */
            title: z.string().min(1).default("4-H Activity Youth Permission and Release Form"),
            /** The club named on the form. */
            club: z.string().min(1).default("4-H Club"),
            /** First line of the description. {event} is the event's title, {club} the club above. */
            activity: z.string().min(1).default("{event} with the {club}."),
            /** Transport line when the event has no team transport in Windup Transport. */
            no_transport: z.string().min(1).default("No transportation provided to/from event. Families are responsible before/after event."),
          })
          .optional(),
      })
      .optional(),
    /** Check-in QR codes shown by admins. */
    qr: z
      .object({
        /** The displayed code changes this often. Shorter = harder to share; longer = more forgiving on slow phones. */
        rotation_seconds: z.number().int().min(10).max(600).default(30),
        /**
         * Show names beside the code: who said they'd come but hasn't checked in, and who has.
         * First name + last initial. Turn off for screens the public can see.
         */
        show_names: z.boolean().default(true),
        /** With show_names: a small Slack profile picture beside each name. */
        show_photos: z.boolean().default(false),
      })
      .prefault({}),
    /** First matching type wins. */
    event_types: z.array(EventType).min(1),
    /** Windup Dashboard hub settings. */
    hub: z
      .object({
        /** Per-app switches, e.g. { transport: { enabled: true } }. Unlisted apps are on, except APPS_OFF_BY_DEFAULT. */
        apps: z.record(z.string(), z.object({ enabled: z.boolean().default(true) })).prefault({}),
      })
      .prefault({}),
    /**
     * The Claude connector (MCP server at /mcp, docs/MCP_PLAN.md). Off by default. Each app's tools
     * are switched on in `apps.<id>.enabled`; its tools that change data also need `apps.<id>.write`
     * (and an admin). Unlisted apps use MCP_APP_DEFAULTS.
     */
    mcp: z
      .object({
        enabled: z.boolean().default(false),
        apps: z.record(z.string(), z.object({ enabled: z.boolean().optional(), write: z.boolean().optional() })).prefault({}),
      })
      .prefault({}),
    /** Monthly roster review, and varsity letter and membership progress (Windup Attendance). */
    roster_review: RosterReviewConfig.prefault({}),
    /** Windup Transport settings. */
    transport: TransportConfig.prefault({}),
    /** Windup Purchases settings. */
    purchases: PurchasesConfig.prefault({}),
    /** Windup CAM settings. */
    cam: CamConfig.prefault({}),
    /** Windup Pit settings. */
    pit: PitConfig.prefault({}),
    /**
     * Edit Google Calendar when an admin cancels or reinstates an event on the dashboard: the title
     * gets a "❌ CANCELLED: " prefix and the reason goes at the top of the description. Needs
     * domain-wide delegation of the calendar.events scope to the service account, acting as
     * `act_as` (a Workspace user who can edit the team calendar). Off by default.
     */
    calendar_edits: z
      .object({
        enabled: z.boolean().default(false),
        act_as: z.string().email().optional(),
      })
      .prefault({}),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.calendar_edits.enabled && !cfg.calendar_edits.act_as) {
      ctx.addIssue({ code: "custom", path: ["calendar_edits", "act_as"], message: "calendar_edits is on; set act_as to the Google account the bot edits the calendar as" });
    }
    if (hasAccessGroups(cfg) && !groupsActAs(cfg)) {
      ctx.addIssue({
        code: "custom",
        path: ["access", "groups_act_as"],
        message: "Google Groups are listed; set access.groups_act_as (or calendar_edits.act_as) to a Workspace admin the bot reads group members as",
      });
    }
    const ids = new Set<string>();
    cfg.event_types.forEach((t, i) => {
      if (ids.has(t.id)) ctx.addIssue({ code: "custom", path: ["event_types", i, "id"], message: `Duplicate id "${t.id}"` });
      ids.add(t.id);
      if (t.permission_slip?.required && !cfg.slips) {
        ctx.addIssue({ code: "custom", path: ["slips"], message: `event type "${t.id}" requires permission slips; set slips.drive_parent_folder` });
      }
      if (t.match.title_regex) {
        try {
          new RegExp(t.match.title_regex, "i");
        } catch {
          ctx.addIssue({ code: "custom", path: ["event_types", i, "match", "title_regex"], message: "Invalid regular expression" });
        }
      }
    });
    const tr = cfg.transport;
    const uniq = (list: { id: string }[], path: (string | number)[], what: string) => {
      const s = new Set<string>();
      list.forEach((x, i) => {
        if (s.has(x.id)) ctx.addIssue({ code: "custom", path: [...path, i, "id"], message: `Duplicate ${what} id "${x.id}"` });
        s.add(x.id);
      });
    };
    uniq(tr.pickup_locations, ["transport", "pickup_locations"], "pickup location");
    uniq(tr.bus_templates, ["transport", "bus_templates"], "bus template");
    uniq(tr.rules, ["transport", "rules"], "transport rule");
    // With groups we can't tell here whether a coordinator can sign in, so only lists are checked.
    const staff = new Set([...cfg.access.admins, ...cfg.access.viewers].map((e) => e.toLowerCase()));
    if (!hasAccessGroups(cfg))
      tr.coordinators.forEach((e, i) => {
        if (!staff.has(e.toLowerCase()))
          ctx.addIssue({ code: "custom", path: ["transport", "coordinators", i], message: `${e} must also be an admin or mentor to sign in` });
      });
    const locs = new Set(tr.pickup_locations.map((l) => l.id));
    const tpls = new Set(tr.bus_templates.map((b) => b.id));
    tr.bus_templates.forEach((b, i) => {
      if (!locs.has(b.depart.location))
        ctx.addIssue({ code: "custom", path: ["transport", "bus_templates", i, "depart", "location"], message: `Unknown pickup location "${b.depart.location}"` });
      if (b.chaperones.min > b.chaperones.max)
        ctx.addIssue({ code: "custom", path: ["transport", "bus_templates", i, "chaperones"], message: "min can't be more than max" });
    });
    tr.rules.forEach((r, i) => {
      r.buses.forEach((b, j) => {
        if (!tpls.has(b)) ctx.addIssue({ code: "custom", path: ["transport", "rules", i, "buses", j], message: `Unknown bus template "${b}"` });
      });
    });
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: cfg.timezone });
    } catch {
      ctx.addIssue({ code: "custom", path: ["timezone"], message: `Unknown timezone "${cfg.timezone}"` });
    }
  });
export type AppConfig = z.infer<typeof AppConfig>;

export type ParseResult = { ok: true; config: AppConfig } | { ok: false; errors: string[] };

/** Parse + validate YAML text. Never throws. */
export function parseConfigYaml(text: string): ParseResult {
  let raw: unknown;
  try {
    raw = YAML.parse(text);
  } catch (e) {
    return { ok: false, errors: [`YAML syntax error: ${(e as Error).message}`] };
  }
  return validateConfig(raw);
}

/** Validate an already-parsed config object (what parseConfigYaml does after YAML.parse). */
export function validateConfig(raw: unknown): ParseResult {
  const r = AppConfig.safeParse(raw);
  if (!r.success) {
    return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  return { ok: true, config: r.data };
}

export function eventTypeById(cfg: AppConfig, id: string): EventType | undefined {
  return cfg.event_types.find((t) => t.id === id);
}

/** Apps that stay off until switched on in hub.apps (so a deploy never starts DMing students by itself). */
export const APPS_OFF_BY_DEFAULT: ReadonlySet<string> = new Set(["transport", "purchases", "cam", "pit"]);

/** Whether a hub app is switched on. */
export function appEnabled(cfg: AppConfig, appId: string): boolean {
  return cfg.hub.apps[appId]?.enabled ?? !APPS_OFF_BY_DEFAULT.has(appId);
}

/**
 * Claude connector defaults per app, used when mcp.apps.<id> leaves a field out. Purchases' tools are
 * on (importing orders from email is the main use); apps whose tools read student data start off.
 */
export const MCP_APP_DEFAULTS: Readonly<Record<string, { enabled: boolean; write: boolean }>> = {
  purchases: { enabled: true, write: true },
  // G-code that runs a machine: off until an admin switches it on.
  cam: { enabled: false, write: false },
  // Student names and shifts.
  pit: { enabled: false, write: false },
};

/** Whether an app's tools are offered on the Claude connector (read) and may change data (write). */
export function mcpAppAccess(cfg: AppConfig, appId: string): { enabled: boolean; write: boolean } {
  const d = MCP_APP_DEFAULTS[appId] ?? { enabled: false, write: false };
  const s = cfg.mcp.apps[appId] ?? {};
  const enabled = cfg.mcp.enabled && appEnabled(cfg, appId) && (s.enabled ?? d.enabled);
  return { enabled, write: enabled && (s.write ?? d.write) };
}

/**
 * Admins, plus anyone listed in transport.coordinators, may manage transport. Pass the person's
 * resolved `role` (resolveRole, which includes Google Groups) when you have it; without it only
 * the email lists are checked.
 */
export function canManageTransport(cfg: AppConfig, email: string | null | undefined, role?: Role | null): boolean {
  if (!email) return false;
  if ((role === undefined ? roleForEmail(cfg, email) : role) === "admin") return true;
  const e = email.trim().toLowerCase();
  return cfg.transport.coordinators.some((x) => x.toLowerCase() === e);
}

/**
 * Dashboard roles for Google sign-in. "mentor" (config list `access.viewers`) reads everything and
 * may make part requests, add tracking numbers and record manual check-ins; "admin" does the rest.
 */
export type Role = "admin" | "mentor";

/**
 * Role from the email lists alone. Access checks must use `resolveRole` (src/auth/roles.ts), which
 * also checks Google Groups; this is for config validation and places that have no Env.
 */
export function roleForEmail(cfg: AppConfig, email: string): Role | null {
  const e = email.trim().toLowerCase();
  if (cfg.access.admins.some((a) => a.toLowerCase() === e)) return "admin";
  if (cfg.access.viewers.some((a) => a.toLowerCase() === e)) return "mentor";
  return null;
}

export function hasAccessGroups(cfg: Pick<AppConfig, "access">): boolean {
  return cfg.access.admin_groups.length > 0 || cfg.access.mentor_groups.length > 0;
}

/** The Workspace account the service account acts as to read group members. */
export function groupsActAs(cfg: Pick<AppConfig, "access" | "calendar_edits">): string | undefined {
  return cfg.access.groups_act_as ?? cfg.calendar_edits.act_as;
}

/** User groups whose members are expected to respond to events of this type. */
export function audienceFor(cfg: AppConfig, type: EventType): string[] {
  return type.audience?.usergroups ?? cfg.roster.default_usergroups;
}
