/**
 * Configuration schema. Shared by the Worker, the dashboard (Settings page) and
 * the CI config validator. Keep this file free of Worker-only imports.
 */
import { z } from "zod";
import YAML from "yaml";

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
  /** Responses close this long before start. Omit to never lock. "0m" = lock at start. */
  response_lock: z.object({ before_start: Duration }).optional(),
  permission_slip: z
    .object({
      required: z.boolean().default(true),
      /** Slips are due this long before the event. */
      deadline_before: Duration.default("7d"),
      /** DM attendees without a slip at these offsets before the deadline. */
      reminders: z.array(Reminder).default([{ before: "3d" }, { before: "1d" }]),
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
    .default({}),
  /** Count checked-in events toward hours / attendance rate. */
  counts_for_hours: z.boolean().default(true),
  /** Hours credited per day for all-day events (scheduled duration is used for timed events). */
  all_day_hours_per_day: z.number().min(0).max(24).default(8),
  /**
   * Calendar entries whose title contains any of these (case-insensitive) are never posted themselves;
   * instead they cancel this type's events on the same local date(s), e.g. "NO 3467 Meeting (Elections)".
   */
  blackout: z.object({ title_contains: z.array(z.string().min(1)).min(1) }).optional(),
});
export type EventType = z.infer<typeof EventType>;

export const AppConfig = z
  .object({
    timezone: z.string().default("America/New_York"),
    /** Google Calendar ids to read. */
    calendars: z.array(z.string().min(1)).min(1),
    access: z.object({
      admins: z.array(z.string().email()).min(1),
      viewers: z.array(z.string().email()).default([]),
    }),
    roster: z
      .object({
        default_usergroups: z.array(z.string()).default([]),
        exclude_slack_users: z.array(z.string()).default([]),
      })
      .default({}),
    slips: z
      .object({
        /** Drive folder (in a Shared Drive) under which per-event folders are created. */
        drive_parent_folder: z.string().min(1),
      })
      .optional(),
    /** Check-in QR codes shown by admins. */
    qr: z
      .object({
        /** The displayed code changes this often. Shorter = harder to share; longer = more forgiving on slow phones. */
        rotation_seconds: z.number().int().min(10).max(600).default(30),
      })
      .default({}),
    /** First matching type wins. */
    event_types: z.array(EventType).min(1),
  })
  .superRefine((cfg, ctx) => {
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
  const r = AppConfig.safeParse(raw);
  if (!r.success) {
    return { ok: false, errors: r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  return { ok: true, config: r.data };
}

export function eventTypeById(cfg: AppConfig, id: string): EventType | undefined {
  return cfg.event_types.find((t) => t.id === id);
}

export type Role = "admin" | "viewer";
export function roleForEmail(cfg: AppConfig, email: string): Role | null {
  const e = email.trim().toLowerCase();
  if (cfg.access.admins.some((a) => a.toLowerCase() === e)) return "admin";
  if (cfg.access.viewers.some((a) => a.toLowerCase() === e)) return "viewer";
  return null;
}

/** User groups whose members are expected to respond to events of this type. */
export function audienceFor(cfg: AppConfig, type: EventType): string[] {
  return type.audience?.usergroups ?? cfg.roster.default_usergroups;
}
