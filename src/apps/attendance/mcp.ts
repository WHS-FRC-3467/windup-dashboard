/**
 * Windup Attendance tools for the Claude connector (docs/MCP_PLAN.md §7). All read-only.
 *
 * They reuse the dashboard's read functions (src/api/data.ts, src/api/activity.ts), so the same
 * rules apply: cancelled events count for nothing, all-day events credit all_day_hours_per_day,
 * locks honor admin overrides (effectiveLockTime), slips are counted for the roster only, and
 * check-ins an admin marked "Not Productive" count as check-ins but credit no hours.
 *
 * Privacy (§9): people are identified by name and Slack id only. No emails (manual check-in
 * "by", slip verifier, slip_log by_email), no phone numbers, no slip file/Drive ids, no avatars,
 * no bot DMs. Nothing here sends Slack messages or records RSVPs or check-ins.
 */
import { z } from "zod";
import { DateTime } from "luxon";
import { defineTool, type McpTool, type McpToolContext } from "../../mcp/types";
import type { AppConfig } from "../../config/schema";
import type { EventRow, SlackUserRow } from "../../db/types";
import { displayName } from "../../db/types";
import { effectiveLockTime, getEvent } from "../../db/rsvp";
import { DAY_MS, computePeopleStats, getEventDetail, listEventSummaries } from "../../api/data";
import { queryActivity } from "../../api/activity";
import { personWithProgress, rosterReview } from "../../api/review";
import type { EventDetail, EventSummary, SlipInfo } from "../../api/types";

const MAX_ROWS = 100;
const MAX_TIMELINE = 50;
const MAX_UPCOMING = 5;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** ISO time in the team timezone (null for null). */
function iso(cfg: AppConfig, ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  return DateTime.fromMillis(ms, { zone: cfg.timezone }).toISO();
}

const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Start of a YYYY-MM-DD day in the team timezone, in ms. */
function dayStart(cfg: AppConfig, d: string, field: string): number {
  const dt = DateTime.fromISO(d, { zone: cfg.timezone }).startOf("day");
  if (!dt.isValid) throw new Error(`${field}: "${d}" is not a valid date (use YYYY-MM-DD).`);
  return dt.toMillis();
}

/** Exclusive end of a YYYY-MM-DD day (start of the next day) in the team timezone. */
function dayEnd(cfg: AppConfig, d: string, field: string): number {
  return DateTime.fromMillis(dayStart(cfg, d, field), { zone: cfg.timezone }).plus({ days: 1 }).toMillis();
}

const pct = (r: number | null) => (r === null ? null : Math.round(r * 1000) / 10);

function eventOut(cfg: AppConfig, e: EventSummary) {
  return {
    id: e.id,
    title: e.title,
    typeId: e.typeId,
    typeName: e.typeName,
    location: e.location,
    start: iso(cfg, e.startAt),
    end: iso(cfg, e.endAt),
    startMs: e.startAt,
    endMs: e.endAt,
    allDay: e.allDay,
    status: e.status,
    published: e.published,
    responsesLocked: e.locked,
    counts: {
      yes: e.counts.attending,
      no: e.counts.notAttending,
      noAnswer: e.counts.noResponse,
      checkedIn: e.counts.checkedIn,
      slipsMissing: e.counts.slipsMissing,
    },
  };
}

const slipDone = (s: SlipInfo | null) => s?.status === "submitted" || s?.status === "verified";

/** Slip status without file ids, notes' authors or verifier emails. */
function slipOut(cfg: AppConfig, s: SlipInfo | null) {
  if (!s) return null;
  return { status: s.status, submittedAt: iso(cfg, s.submittedAt), verified: s.status === "verified" };
}

function cap<T>(rows: T[], n = MAX_ROWS): { rows: T[]; total: number; truncated: boolean } {
  return { rows: rows.slice(0, n), total: rows.length, truncated: rows.length > n };
}

/** Event detail for Claude: RSVPs, check-ins (late marked), missing slips (roster only). */
function detailOut(cfg: AppConfig, ev: EventRow, d: EventDetail) {
  const rsvps = cap(
    d.people
      .filter((p) => p.rsvp !== null)
      .map((p) => ({
        userId: p.userId,
        name: p.name,
        rsvp: p.rsvp === "attending" ? "yes" : "no",
        respondedAt: iso(cfg, p.respondedAt),
        changes: p.changes,
        onRoster: p.expected,
      })),
  );
  const noAnswer = cap(d.people.filter((p) => p.rsvp === null && p.expected).map((p) => ({ userId: p.userId, name: p.name })));
  const checkins = cap(
    d.people
      .filter((p) => p.checkin)
      .sort((a, b) => a.checkin!.at - b.checkin!.at)
      .map((p) => ({
        userId: p.userId,
        name: p.name,
        at: iso(cfg, p.checkin!.at),
        atMs: p.checkin!.at,
        late: p.checkin!.late,
        method: p.checkin!.method,
        notProductive: !!p.checkin!.notProductive,
        rsvp: p.rsvp === "attending" ? "yes" : p.rsvp === "not_attending" ? "no" : null,
      })),
  );
  const missingSlips = d.slipRequired
    ? cap(
        d.people
          .filter((p) => p.rsvp === "attending" && p.slipNeeded && !slipDone(p.slip))
          .map((p) => ({ userId: p.userId, name: p.name, slipStatus: p.slip?.status ?? "missing" })),
      )
    : null;
  return {
    ...eventOut(cfg, d),
    cancelled: d.status === "cancelled",
    responsesCloseAt: iso(cfg, effectiveLockTime(cfg, ev)),
    reopenedByAdmin: d.reopened,
    slipRequired: d.slipRequired,
    slipDeadline: iso(cfg, d.slipDeadline),
    checkinEnabled: d.checkinEnabled,
    checkinWindow: d.window
      ? { opens: iso(cfg, d.window.opensAt), lateAfter: iso(cfg, d.window.lateAfter), closes: iso(cfg, d.window.closesAt) }
      : null,
    rsvps: rsvps.rows,
    noAnswer: noAnswer.rows,
    checkins: checkins.rows,
    missingSlips: missingSlips?.rows ?? null,
    truncated: rsvps.truncated || noAnswer.truncated || checkins.truncated || !!missingSlips?.truncated,
  };
}

interface PersonMatch {
  userId: string;
  name: string;
  realName: string | null;
}

/**
 * Find people by name in slack_users (case-insensitive), exact matches first. An exact match settles it
 * only for a full name ("Sam Smith"): a one-word name like "Jake" can be one account's whole name and
 * another's first name, so then every match comes back and the caller asks which one.
 */
async function findPeople(ctx: McpToolContext, name: string): Promise<PersonMatch[]> {
  const q = name.trim().replace(/^@/, "").toLowerCase();
  if (!q) return [];
  const rows = (
    await ctx.env.DB.prepare(
      `SELECT user_id, name, real_name, display_name FROM slack_users
       WHERE COALESCE(is_bot, 0) = 0 AND (
         instr(lower(COALESCE(display_name, '')), ?1) > 0 OR instr(lower(COALESCE(real_name, '')), ?1) > 0 OR instr(lower(COALESCE(name, '')), ?1) > 0
       ) ORDER BY COALESCE(deleted, 0), user_id LIMIT 200`,
    )
      .bind(q)
      .all<Pick<SlackUserRow, "user_id" | "name" | "real_name" | "display_name">>()
  ).results;
  const isExact = (r: (typeof rows)[number]) => [r.display_name, r.real_name, r.name].some((v) => v?.toLowerCase() === q);
  const exact = rows.filter(isExact);
  const pick = exact.length && /\s/.test(q) ? exact : [...exact, ...rows.filter((r) => !isExact(r))];
  return pick.map((r) => ({ userId: r.user_id, name: displayName(r, r.user_id), realName: r.real_name }));
}

function normGroup(s: string) {
  return s.trim().replace(/^@/, "").toLowerCase();
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const listEvents = defineTool({
  name: "attendance_list_events",
  title: "List events",
  description:
    "List team calendar events (meetings, competitions, outreach…) between two dates, with RSVP and check-in counts: yes, no, " +
    "no answer (roster members who haven't answered), checked in, and missing permission slips. Use it to see what's coming up, " +
    "what happened on given days, or to find an event id for attendance_get_event. Cancelled events are left out unless asked for. " +
    "Times are ISO strings in the team's timezone. Returns at most 100 events.",
  access: "read",
  input: z.object({
    from: DateStr.describe("First day to include, YYYY-MM-DD in the team's timezone (events starting on or after this day)."),
    to: DateStr.describe("Last day to include, YYYY-MM-DD in the team's timezone (inclusive)."),
    typeId: z.string().optional().describe("Only this event type id (e.g. \"meeting\" or \"competition\"). Leave out for all types."),
    includeCancelled: z.boolean().default(false).describe("Also list cancelled events (default false)."),
  }),
  async run(ctx, input) {
    const { cfg } = ctx;
    const from = dayStart(cfg, input.from, "from");
    const to = dayEnd(cfg, input.to, "to");
    if (to <= from) throw new Error("to must be on or after from.");
    const all = await listEventSummaries(ctx.env, cfg, { from, to, type: input.typeId });
    const kept = input.includeCancelled ? all : all.filter((e) => e.status !== "cancelled");
    const { rows, total, truncated } = cap(kept);
    return {
      timezone: cfg.timezone,
      from: iso(cfg, from),
      to: iso(cfg, to),
      total,
      truncated,
      eventTypes: cfg.event_types.map((t) => ({ id: t.id, name: t.name ?? t.id })),
      events: rows.map((e) => eventOut(cfg, e)),
    };
  },
});

const getEventTool = defineTool({
  name: "attendance_get_event",
  title: "Get event attendance",
  description:
    "Full attendance for one event: who answered yes or no (and when), roster members with no answer, who checked in (late " +
    "check-ins marked), and who is still missing a permission slip (only roster students who said yes, on events that need slips). " +
    "Also the response deadline (including admin reopen/close) and check-in window. Get the event id from attendance_list_events " +
    "or attendance_here_now.",
  access: "read",
  input: z.object({
    eventId: z.string().min(1).describe("The event id, as returned by attendance_list_events (e.g. \"ev_…\")."),
  }),
  async run(ctx, input) {
    const ev = await getEvent(ctx.env, input.eventId);
    if (!ev) throw new Error(`No event with id "${input.eventId}". Use attendance_list_events to find it.`);
    const d = await getEventDetail(ctx.env, ctx.cfg, ev);
    return { timezone: ctx.cfg.timezone, event: detailOut(ctx.cfg, ev, d) };
  },
});

const hereNow = defineTool({
  name: "attendance_here_now",
  title: "Who's here now",
  description:
    "The event(s) happening right now (started and not yet ended, not cancelled) and who has checked in so far, plus who said " +
    "they'd come but hasn't checked in. Use it for questions like \"who's at the shop right now?\" or \"is anyone missing tonight?\". " +
    "If nothing is happening, it says so and gives the next event starting in the next 24 hours, if any.",
  access: "read",
  input: z.object({}),
  async run(ctx) {
    const { cfg, env } = ctx;
    const now = Date.now();
    const rows = (
      await env.DB.prepare("SELECT * FROM events WHERE start_at <= ?1 AND end_at > ?1 AND status != 'cancelled' ORDER BY start_at, title")
        .bind(now)
        .all<EventRow>()
    ).results;
    const events = [];
    for (const ev of rows.slice(0, 10)) {
      const d = await getEventDetail(env, cfg, ev, now);
      const out = detailOut(cfg, ev, d);
      events.push({
        id: out.id,
        title: out.title,
        typeName: out.typeName,
        location: out.location,
        start: out.start,
        end: out.end,
        allDay: out.allDay,
        counts: out.counts,
        checkedIn: out.checkins,
        saidYesNotCheckedIn: d.people
          .filter((p) => p.rsvp === "attending" && !p.checkin)
          .slice(0, MAX_ROWS)
          .map((p) => ({ userId: p.userId, name: p.name })),
      });
    }
    let next = null;
    if (events.length === 0) {
      const n = await env.DB.prepare("SELECT * FROM events WHERE start_at > ?1 AND start_at < ?2 AND status != 'cancelled' ORDER BY start_at LIMIT 1")
        .bind(now, now + DAY_MS)
        .first<EventRow>();
      if (n) next = { id: n.id, title: n.title, start: iso(cfg, n.start_at), end: iso(cfg, n.end_at), allDay: !!n.all_day };
    }
    return {
      now: iso(cfg, now),
      timezone: cfg.timezone,
      happeningNow: events.length > 0,
      events,
      nextEvent: next,
    };
  },
});

const person = defineTool({
  name: "attendance_person",
  title: "Person's attendance",
  description:
    "One person's attendance record: hours, check-ins, RSVPs, attendance rate (attended ÷ eligible events) and a timeline of " +
    "events that have started (newest first, at most 50) with their answer, check-in (late or not), slip status and hours credited, " +
    "plus the next few upcoming events and their answers. " +
    "Give a name (matched case-insensitively against Slack names; partial names work) or a Slack user id. If several people " +
    "match the name, it returns the candidates instead of guessing: ask the user which one, then call again with slackUserId. " +
    "Cancelled events never count. A check-in an admin marked \"Not Productive\" still counts as attended but credits no hours. " +
    "Hours is split into core, bonus and volunteer hours by event type; only core events count toward attendance rate.",
  access: "read",
  input: z.object({
    name: z.string().min(1).max(100).optional().describe("The person's name or part of it, e.g. \"Sam\" or \"Sam Smith\". Use this or slackUserId."),
    slackUserId: z
      .string()
      .regex(/^[UW][A-Z0-9]+$/, "Slack user ids look like U01ABC…")
      .optional()
      .describe("The person's Slack user id (e.g. \"U01ABC23\"), from an earlier result. Preferred when known."),
  }),
  async run(ctx, input) {
    const { cfg, env } = ctx;
    let userId = input.slackUserId;
    if (!userId) {
      if (!input.name) throw new Error("Give a name or a slackUserId.");
      const matches = await findPeople(ctx, input.name);
      if (matches.length === 0) return { found: false, message: `Nobody in Slack matches "${input.name}".` };
      if (matches.length > 1) {
        return {
          found: false,
          ambiguous: true,
          message: `${matches.length} people match "${input.name}". Ask which one, then call again with slackUserId.`,
          candidates: matches.slice(0, 25),
        };
      }
      userId = matches[0]!.userId;
    }
    const { stats, timeline } = await computePeopleStats(env, cfg, { userId });
    const s = stats[0];
    const known = s && (s.responses || s.checkins || s.eligibleEvents || (timeline?.length ?? 0) > 0);
    if (!known) {
      const u = await env.DB.prepare("SELECT user_id FROM slack_users WHERE user_id = ?1").bind(userId).first();
      if (!u) return { found: false, message: `No person with Slack id ${userId}.` };
    }
    // The timeline holds every published event, future ones included; keep those out of the history
    // so they don't crowd out what already happened, and show only the next few.
    const now = Date.now();
    const all = timeline ?? [];
    const tl = all.filter((t) => t.startAt <= now);
    const upcoming = all.filter((t) => t.startAt > now).sort((a, b) => a.startAt - b.startAt).slice(0, MAX_UPCOMING);
    const row = (t: (typeof all)[number]) => ({
      eventId: t.eventId,
      title: t.title,
      typeName: t.typeName,
      start: iso(cfg, t.startAt),
      allDay: t.allDay,
      status: t.status,
      onRoster: t.expected,
      countsForRate: t.eligible,
      rsvp: t.rsvp === "attending" ? "yes" : t.rsvp === "not_attending" ? "no" : null,
      answerChanges: t.changes,
      checkedInAt: iso(cfg, t.checkin?.at),
      late: t.checkin ? t.checkin.late : null,
      notProductive: t.checkin ? !!t.checkin.notProductive : null,
      slip: t.slipRequired ? (slipOut(cfg, t.slip) ?? { status: "missing" }) : null,
      hours: t.hours,
      hoursCategory: t.hoursCategory,
    });
    return {
      found: true,
      timezone: cfg.timezone,
      person: { userId: s!.userId, name: s!.name, usergroups: s!.usergroups },
      stats: {
        hours: s!.hours,
        coreHours: s!.coreHours,
        bonusHours: s!.bonusHours,
        volunteerHours: s!.volunteerHours,
        checkins: s!.checkins,
        notProductive: s!.notProductive,
        responses: s!.responses,
        saidYes: s!.attending,
        eligibleEvents: s!.eligibleEvents,
        attendedEligible: s!.attendedEligible,
        attendanceRatePercent: pct(s!.attendanceRate),
        firstActivity: iso(cfg, s!.firstActivityAt),
      },
      timelineTotal: tl.length,
      timelineTruncated: tl.length > MAX_TIMELINE,
      timeline: tl.slice(0, MAX_TIMELINE).map(row),
      upcoming: upcoming.map(row),
    };
  },
});

const hoursReport = defineTool({
  name: "attendance_hours_report",
  title: "Hours report",
  description:
    "Hours and attendance for everyone (the same numbers as the dashboard's hours.csv export): hours, check-ins, eligible events, " +
    "attendance rate, RSVPs. Filter by date range, by a Slack user group, or to people below an hours threshold (e.g. who is short " +
    "of the hours needed for a letter). Hours come from check-ins at non-cancelled events whose type counts for hours; all-day " +
    "events credit the configured hours per day. Check-ins an admin marked \"Not Productive\" count as check-ins but credit no " +
    "hours (notProductive is how many). Hours is the total, split into coreHours (regular meetings and competitions, the only " +
    "events in attendance rate), bonusHours (optional extra meetings: extra credit, never a penalty) and volunteerHours " +
    "(outreach, tracked for lettering); belowHours compares the total. Returns at most 100 people, sorted by hours.",
  access: "read",
  input: z.object({
    from: DateStr.optional().describe("Only events starting on or after this day, YYYY-MM-DD in the team's timezone. Leave out for all time."),
    to: DateStr.optional().describe("Only events starting on or before this day (inclusive), YYYY-MM-DD. Leave out for no end."),
    belowHours: z.number().min(0).optional().describe("Only people with fewer than this many hours."),
    usergroup: z
      .string()
      .min(1)
      .optional()
      .describe("Only members of this Slack user group, by handle (e.g. \"students\" or \"@students\") or id."),
    order: z.enum(["most", "least"]).optional().describe("Sort by hours: \"most\" first (default) or \"least\" first (default when belowHours is set)."),
  }),
  async run(ctx, input) {
    const { cfg, env } = ctx;
    const from = input.from ? dayStart(cfg, input.from, "from") : undefined;
    const to = input.to ? dayEnd(cfg, input.to, "to") : undefined;
    const { stats } = await computePeopleStats(env, cfg, { from, to });
    let rows = stats;
    if (input.belowHours !== undefined) rows = rows.filter((s) => s.hours < input.belowHours!);
    if (input.usergroup) {
      const want = normGroup(input.usergroup);
      const g = await env.DB.prepare("SELECT id FROM usergroups WHERE lower(id) = ?1 OR lower(handle) = ?1 OR lower(name) = ?1")
        .bind(want)
        .all<{ id: string }>();
      const gids = g.results.map((r) => r.id);
      if (gids.length) {
        const ph = gids.map((_, i) => `?${i + 1}`).join(",");
        const m = await env.DB.prepare(`SELECT user_id FROM usergroup_members WHERE usergroup_id IN (${ph})`).bind(...gids).all<{ user_id: string }>();
        const ids = new Set(m.results.map((r) => r.user_id));
        rows = rows.filter((s) => ids.has(s.userId));
      } else {
        rows = rows.filter((s) => s.usergroups.some((u) => normGroup(u) === want));
      }
    }
    const order = input.order ?? (input.belowHours !== undefined ? "least" : "most");
    rows = [...rows].sort((a, b) => (order === "most" ? b.hours - a.hours : a.hours - b.hours) || a.name.localeCompare(b.name));
    const c = cap(rows);
    return {
      timezone: cfg.timezone,
      from: iso(cfg, from),
      to: iso(cfg, to),
      order,
      total: c.total,
      truncated: c.truncated,
      people: c.rows.map((s) => ({
        name: s.name,
        userId: s.userId,
        usergroups: s.usergroups,
        hours: s.hours,
        coreHours: s.coreHours,
        bonusHours: s.bonusHours,
        volunteerHours: s.volunteerHours,
        checkins: s.checkins,
        notProductive: s.notProductive,
        eligibleEvents: s.eligibleEvents,
        attendedEligible: s.attendedEligible,
        attendanceRatePercent: pct(s.attendanceRate),
        responses: s.responses,
        saidYes: s.attending,
      })),
    };
  },
});

const activity = defineTool({
  name: "attendance_activity",
  title: "Recent activity",
  description:
    "Recent RSVP changes (first answers, changed answers, late or rejected-after-lock answers) and permission slip actions " +
    "(uploaded, verified, paper, rejected, cleared), newest first. Use it for \"who changed their answer for Saturday?\" or " +
    "\"what happened with slips this week?\". Filter by date range, event or person. Never includes the bot's DMs. At most 100 items.",
  access: "read",
  input: z.object({
    from: DateStr.optional().describe("Only activity on or after this day, YYYY-MM-DD in the team's timezone."),
    to: DateStr.optional().describe("Only activity on or before this day (inclusive), YYYY-MM-DD."),
    eventId: z.string().min(1).optional().describe("Only activity for this event id (from attendance_list_events)."),
    slackUserId: z.string().min(1).optional().describe("Only activity by this person (Slack user id, e.g. from attendance_person)."),
    limit: z.number().int().min(1).max(MAX_ROWS).default(50).describe("How many items to return, newest first (1–100, default 50)."),
  }),
  async run(ctx, input) {
    const { cfg, env } = ctx;
    const from = input.from ? dayStart(cfg, input.from, "from") : undefined;
    const to = input.to ? dayEnd(cfg, input.to, "to") : undefined;
    const r = await queryActivity(env, { from, to, event: input.eventId, user: input.slackUserId, limit: input.limit, dms: false });
    const items = r.items
      .filter((i) => i.kind !== "dm")
      .map((i) => ({
        at: iso(cfg, i.at),
        kind: i.kind,
        userId: i.userId,
        name: i.userName,
        eventId: i.eventId,
        eventTitle: i.eventTitle,
        eventStart: i.eventStart ? iso(cfg, i.eventStart) : null,
        ...(i.slip
          ? { slip: { photos: i.slip.files, note: i.slip.note, byMentor: !!i.slip.by } }
          : { answer: i.action === "attending" ? "yes" : "no", previous: i.previous === null ? null : i.previous === "attending" ? "yes" : "no", source: i.source, late: i.late }),
      }));
    return { timezone: cfg.timezone, count: items.length, more: r.nextBefore !== null, items };
  },
});

const rosterReviewTool = defineTool({
  name: "attendance_roster_review",
  title: "Roster review and varsity progress",
  description:
    "The monthly roster review: each student's core attendance rate per month of a season (September to August by default), " +
    "flagged when below the team's threshold (50% by default; a month is flagged only once it has ended), the season so far, and " +
    "how many membership and varsity letter requirements they meet. With slackUserId, returns that student's full membership and " +
    "varsity letter checklist for the current season instead (hours, District Events, fundraiser, outreach, seasons, leadership). " +
    "Staff notes from the review are not included. Rates are percentages; null means no core events that month.",
  access: "read",
  input: z.object({
    season: z.number().int().min(2000).max(2100).optional().describe("The calendar year the season starts in, e.g. 2026 for 2026–27. Default: the current season."),
    flaggedOnly: z.boolean().default(true).describe("Only students with a flagged month or a flagged season so far (default true)."),
    slackUserId: z.string().regex(/^[UW][A-Z0-9]+$/, "Slack user ids look like U01ABC…").optional().describe("One student's full checklist (current season)."),
  }),
  async run(ctx, input) {
    const { cfg, env } = ctx;
    if (input.slackUserId) {
      const r = await personWithProgress(env, cfg, input.slackUserId);
      if (!r.stats) return { found: false, message: `No person with Slack id ${input.slackUserId}.` };
      const list = (c: { requirements: { label: string; have: number; need: number; done: boolean }[] }) =>
        c.requirements.map((x) => ({ requirement: x.label, have: x.have, need: x.need, done: x.done }));
      return {
        found: true,
        name: r.stats.name,
        season: r.progress.label,
        membership: list(r.progress.membership),
        varsityLetter: r.progress.varsity ? { hoursCount: r.progress.varsity.hoursCategories, hoursWindow: r.progress.varsity.hoursWindow, requirements: list(r.progress.varsity) } : null,
        note: "WHS Advisors also check academic and behavioral standing and disciplinary record, which Windup doesn't track.",
      };
    }
    const r = await rosterReview(env, cfg, input.season);
    const people = r.people.filter((p) => !input.flaggedOnly || p.flaggedMonths > 0 || p.year.flagged);
    return {
      season: r.label,
      threshold: pct(r.threshold),
      months: r.months.map((m) => ({ month: m.key, ended: m.ended })),
      count: people.length,
      truncated: people.length > MAX_ROWS,
      students: people.slice(0, MAX_ROWS).map((p) => ({
        userId: p.userId,
        name: p.name,
        months: Object.fromEntries(Object.entries(p.months).map(([k, c]) => [k, { rate: pct(c.rate), attended: c.attended, eligible: c.eligible, flagged: c.flagged }])),
        season: { rate: pct(p.year.rate), attended: p.year.attended, eligible: p.year.eligible, flagged: p.year.flagged },
        flaggedMonths: p.flaggedMonths,
        membership: `${p.membership.met} of ${p.membership.total}`,
        varsityLetter: p.varsity ? `${p.varsity.met} of ${p.varsity.total}` : null,
      })),
    };
  },
});

export const attendanceMcpTools: McpTool[] = [listEvents, getEventTool, hereNow, person, hoursReport, activity, rosterReviewTool];
