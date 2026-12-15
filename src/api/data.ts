/**
 * Read-side queries for the dashboard: event summaries with counts, event detail
 * (people union), and per-person stats (hours, attendance rate).
 */
import type { Env } from "../env";
import type { AppConfig, EventType } from "../config/schema";
import { eventTypeById, parseDuration } from "../config/schema";
import type { CheckinRow, EventRow, ResponseRow, SlipRow, SlackUserRow } from "../db/types";
import { displayName } from "../db/types";
import { isLocked, isReopened, lockTime } from "../db/rsvp";
import { slipFormFor, slipFormInfo } from "../slips/form";
import { getExpectedResponders, slipRequiredFor } from "../slack/roster";
import { creditedHours, hoursCategory } from "../lib/hours";
import { emptyBucket, eventKind } from "../lib/review";
import { calendarEditsOn } from "../google/calendarEdit";
import { checkinWindow } from "../checkin/record";
import type {
  BucketStats,
  CheckinInfo,
  EventDetail,
  EventPerson,
  EventSummary,
  PersonStats,
  PersonTimelineItem,
  SlipInfo,
} from "./types";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export function typeName(cfg: AppConfig, typeId: string): string {
  return eventTypeById(cfg, typeId)?.name ?? eventTypeById(cfg, typeId)?.id ?? typeId;
}

export function slipRequired(t: EventType | undefined): boolean {
  return !!t?.permission_slip?.required;
}

/** Expected responders per type (memoised per request). Never throws: a roster failure shouldn't break the dashboard. */
export class RosterCache {
  private byType = new Map<string, Promise<Set<string>>>();
  constructor(private env: Env, private cfg: AppConfig) {}
  get(typeId: string): Promise<Set<string>> {
    let p = this.byType.get(typeId);
    if (!p) {
      p = eventTypeById(this.cfg, typeId)
        ? getExpectedResponders(this.env, this.cfg, typeId).then(
            (ids) => new Set(ids),
            (e) => {
              console.error(`getExpectedResponders(${typeId}) failed`, e);
              return new Set<string>();
            },
          )
        : Promise.resolve(new Set<string>());
      this.byType.set(typeId, p);
    }
    return p;
  }
  async all(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const t of this.cfg.event_types) for (const u of await this.get(t.id)) out.add(u);
    return out;
  }
}

export interface UserInfo {
  name: string;
  avatar: string | null;
  usergroups: string[];
}

/** Slack profile + user group handles for the given users (or all users when ids is undefined). */
export async function loadUsers(env: Env, ids?: Iterable<string>): Promise<(id: string) => UserInfo> {
  const users = new Map<string, SlackUserRow>();
  const groups = new Map<string, string[]>();
  const idList = ids ? [...new Set(ids)] : undefined;
  if (idList && idList.length === 0) return (id) => ({ name: id, avatar: null, usergroups: [] });

  const ugRows = (
    await env.DB.prepare(
      "SELECT m.user_id AS user_id, COALESCE(g.handle, g.name, m.usergroup_id) AS label FROM usergroup_members m LEFT JOIN usergroups g ON g.id = m.usergroup_id ORDER BY label",
    ).all<{ user_id: string; label: string }>()
  ).results;
  for (const r of ugRows) {
    const list = groups.get(r.user_id) ?? [];
    list.push(r.label);
    groups.set(r.user_id, list);
  }

  if (idList && idList.length <= 90) {
    const ph = idList.map((_, i) => `?${i + 1}`).join(",");
    const rows = (await env.DB.prepare(`SELECT * FROM slack_users WHERE user_id IN (${ph})`).bind(...idList).all<SlackUserRow>()).results;
    for (const r of rows) users.set(r.user_id, r);
  } else {
    const rows = (await env.DB.prepare("SELECT * FROM slack_users").all<SlackUserRow>()).results;
    for (const r of rows) users.set(r.user_id, r);
  }
  return (id) => {
    const u = users.get(id);
    return { name: displayName(u, id), avatar: u?.avatar_url ?? null, usergroups: groups.get(id) ?? [] };
  };
}

export function checkinInfo(r: CheckinRow | undefined): CheckinInfo | null {
  if (!r) return null;
  return {
    at: r.checked_in_at,
    late: !!r.late,
    method: r.method,
    byEmail: r.by_email,
    notProductive: r.not_productive_by ? { by: r.not_productive_by, at: r.not_productive_at ?? null } : null,
  };
}

export function slipInfo(r: SlipRow | undefined): SlipInfo | null {
  if (!r) return null;
  let fileIds: string[] = [];
  if (r.drive_file_ids) {
    try {
      const v = JSON.parse(r.drive_file_ids);
      if (Array.isArray(v)) fileIds = v.filter((x) => typeof x === "string");
    } catch {
      /* ignore */
    }
  }
  return { status: r.status, fileIds, submittedAt: r.submitted_at, verifiedBy: r.verified_by, verifiedAt: r.verified_at, note: r.note };
}

const slipOk = (s: SlipRow | undefined) => s?.status === "submitted" || s?.status === "verified";

function summaryBase(cfg: AppConfig, ev: EventRow, now: number): Omit<EventSummary, "counts"> {
  return {
    id: ev.id,
    title: ev.title,
    typeId: ev.type_id,
    typeName: typeName(cfg, ev.type_id),
    hoursCategory: hoursCategory(eventTypeById(cfg, ev.type_id)),
    location: ev.location,
    startAt: ev.start_at,
    endAt: ev.end_at,
    allDay: !!ev.all_day,
    status: ev.status,
    published: ev.published_at !== null,
    publishedAt: ev.published_at,
    locked: isLocked(cfg, ev, now),
    channelId: ev.channel_id ?? eventTypeById(cfg, ev.type_id)?.channel ?? null,
    htmlLink: ev.html_link,
    changeNote: ev.change_note,
  };
}

export interface EventQuery {
  from: number;
  to: number;
  type?: string;
}

export async function listEventRows(env: Env, q: EventQuery): Promise<EventRow[]> {
  const sql = `SELECT * FROM events WHERE start_at >= ?1 AND start_at < ?2 ${q.type ? "AND type_id = ?3" : ""} ORDER BY start_at, title`;
  const stmt = q.type ? env.DB.prepare(sql).bind(q.from, q.to, q.type) : env.DB.prepare(sql).bind(q.from, q.to);
  return (await stmt.all<EventRow>()).results;
}

/** Events in a range with counts. */
export async function listEventSummaries(env: Env, cfg: AppConfig, q: EventQuery, now = Date.now()): Promise<EventSummary[]> {
  const events = await listEventRows(env, q);
  if (events.length === 0) return [];
  const range = "event_id IN (SELECT id FROM events WHERE start_at >= ?1 AND start_at < ?2)";
  const [resp, checks, slips] = await Promise.all([
    env.DB.prepare(`SELECT event_id, user_id, status FROM responses WHERE ${range}`).bind(q.from, q.to).all<Pick<ResponseRow, "event_id" | "user_id" | "status">>(),
    env.DB.prepare(`SELECT event_id, user_id FROM checkins WHERE ${range}`).bind(q.from, q.to).all<{ event_id: string; user_id: string }>(),
    env.DB.prepare(`SELECT event_id, user_id, status FROM slips WHERE ${range}`).bind(q.from, q.to).all<Pick<SlipRow, "event_id" | "user_id" | "status">>(),
  ]);
  const respBy = groupBy(resp.results, (r) => r.event_id);
  const checkCount = new Map<string, number>();
  for (const c of checks.results) checkCount.set(c.event_id, (checkCount.get(c.event_id) ?? 0) + 1);
  const slipBy = new Map<string, Map<string, SlipRow["status"]>>();
  for (const s of slips.results) {
    const m = slipBy.get(s.event_id) ?? new Map();
    m.set(s.user_id, s.status);
    slipBy.set(s.event_id, m);
  }

  const roster = new RosterCache(env, cfg);
  const out: EventSummary[] = [];
  for (const ev of events) {
    const rs = respBy.get(ev.id) ?? [];
    const responded = new Set(rs.map((r) => r.user_id));
    const expected = await roster.get(ev.type_id);
    let noResponse = 0;
    for (const u of expected) if (!responded.has(u)) noResponse++;
    const t = eventTypeById(cfg, ev.type_id);
    let slipsMissing: number | null = null;
    if (slipRequired(t)) {
      const sm = slipBy.get(ev.id);
      // Only roster members (students) need slips; other attendees are tracked but not counted.
      slipsMissing = rs.filter(
        (r) => r.status === "attending" && slipRequiredFor(expected, r.user_id) && !["submitted", "verified"].includes(sm?.get(r.user_id) ?? ""),
      ).length;
    }
    out.push({
      ...summaryBase(cfg, ev, now),
      counts: {
        attending: rs.filter((r) => r.status === "attending").length,
        notAttending: rs.filter((r) => r.status === "not_attending").length,
        noResponse,
        checkedIn: checkCount.get(ev.id) ?? 0,
        slipsMissing,
      },
    });
  }
  return out;
}

export async function getEventDetail(env: Env, cfg: AppConfig, ev: EventRow, now = Date.now()): Promise<EventDetail> {
  const t = eventTypeById(cfg, ev.type_id);
  const [resp, checks, slips, changes] = await Promise.all([
    env.DB.prepare("SELECT * FROM responses WHERE event_id = ?1").bind(ev.id).all<ResponseRow>(),
    env.DB.prepare("SELECT * FROM checkins WHERE event_id = ?1").bind(ev.id).all<CheckinRow>(),
    env.DB.prepare("SELECT * FROM slips WHERE event_id = ?1").bind(ev.id).all<SlipRow>(),
    env.DB.prepare("SELECT user_id, COUNT(*) AS n FROM response_log WHERE event_id = ?1 GROUP BY user_id").bind(ev.id).all<{ user_id: string; n: number }>(),
  ]);
  const expected = await new RosterCache(env, cfg).get(ev.type_id);
  const respBy = new Map(resp.results.map((r) => [r.user_id, r]));
  const checkBy = new Map(checks.results.map((r) => [r.user_id, r]));
  const slipBy = new Map(slips.results.map((r) => [r.user_id, r]));
  const changeBy = new Map(changes.results.map((r) => [r.user_id, Number(r.n)]));

  const ids = new Set<string>([...expected, ...respBy.keys(), ...checkBy.keys(), ...changeBy.keys()]);
  const user = await loadUsers(env, ids);
  const reqSlip = slipRequired(t);
  const people: EventPerson[] = [...ids].map((id) => {
    const u = user(id);
    const r = respBy.get(id);
    return {
      userId: id,
      name: u.name,
      avatar: u.avatar,
      usergroups: u.usergroups,
      expected: expected.has(id),
      slipNeeded: reqSlip && slipRequiredFor(expected, id),
      rsvp: r?.status ?? null,
      respondedAt: r?.responded_at ?? null,
      firstRespondedAt: r?.first_responded_at ?? null,
      changes: changeBy.get(id) ?? 0,
      checkin: checkinInfo(checkBy.get(id)),
      slip: slipInfo(slipBy.get(id)),
    };
  });
  people.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const attending = people.filter((p) => p.rsvp === "attending");
  const checkinEnabled = !!t?.checkin?.enabled;
  const form = slipFormFor(cfg, ev);
  const slipForm = form ? { title: form.title, ...(await slipFormInfo(env, cfg, ev, form)) } : null;
  return {
    ...summaryBase(cfg, ev, now),
    counts: {
      attending: attending.length,
      notAttending: people.filter((p) => p.rsvp === "not_attending").length,
      noResponse: people.filter((p) => p.rsvp === null && p.expected).length,
      checkedIn: checks.results.length,
      slipsMissing: reqSlip ? attending.filter((p) => p.slipNeeded && !slipOk(slipBy.get(p.userId))).length : null,
    },
    description: ev.description,
    slipRequired: reqSlip,
    slipDeadline: reqSlip && t?.permission_slip ? ev.start_at - parseDuration(t.permission_slip.deadline_before) : null,
    slipForm,
    checkinEnabled,
    lockAt: lockTime(cfg, ev),
    responsesOverride: ev.responses_override
      ? { state: ev.responses_override, by: ev.responses_override_by ?? null, at: ev.responses_override_at ?? null }
      : null,
    reopened: isReopened(cfg, ev),
    cancelledBy: ev.cancelled_by ?? null,
    cancelledAt: ev.cancelled_at ?? null,
    calendarEdits: calendarEditsOn(cfg),
    window: t?.checkin ? checkinWindow(cfg, ev) : null,
    people,
  };
}

// ---------------------------------------------------------------------------
// People stats
// ---------------------------------------------------------------------------

export interface StatsOptions {
  /** Only events starting in [from, to) count. */
  from?: number;
  to?: number;
  /** Compute only this user (still loads all events). */
  userId?: string;
  now?: number;
  /**
   * Also count each event into these bucket keys (PersonStats.buckets), e.g. one per month and season for the
   * roster review (reviewBuckets in src/lib/review.ts). Same rules as the totals.
   */
  buckets?: (ev: EventRow) => string[];
}

export interface PeopleStatsResult {
  stats: PersonStats[];
  /** Only when userId was given. */
  timeline?: PersonTimelineItem[];
}

/**
 * Hours = sum of scheduled length (end − start) of checked-in, non-cancelled events whose type counts_for_hours,
 * except check-ins an admin marked "Not Productive" (those still count as check-ins and as attended).
 * Hours is split by the type's hours_category into coreHours, bonusHours and volunteerHours (they add up to Hours).
 * Bonus and volunteer events are optional: they are never eligible for attendance rate, so missing one costs nothing.
 * Check-ins = check-ins at non-cancelled events.
 * Attendance rate = eligible events attended ÷ eligible events, where an event is eligible for a person if it is
 * published, not cancelled, already started, its type counts_for_hours with hours_category "core", the person is an expected responder of the
 * type now OR responded/checked in, and it started at/after the person's first activity (events they responded to
 * or checked in to always count).
 */
export async function computePeopleStats(env: Env, cfg: AppConfig, opts: StatsOptions = {}): Promise<PeopleStatsResult> {
  const now = opts.now ?? Date.now();
  const from = opts.from ?? -8.64e15;
  const to = opts.to ?? 8.64e15;
  const u = opts.userId;
  const userFilter = u ? " WHERE user_id = ?1" : "";
  const bindU = <T extends D1PreparedStatement>(s: T) => (u ? s.bind(u) : s);

  const [eventsR, respR, checksR, slipsR, logR, firstR] = await Promise.all([
    env.DB.prepare("SELECT * FROM events WHERE start_at >= ?1 AND start_at < ?2 ORDER BY start_at DESC").bind(from, to).all<EventRow>(),
    bindU(env.DB.prepare(`SELECT * FROM responses${userFilter}`)).all<ResponseRow>(),
    bindU(env.DB.prepare(`SELECT * FROM checkins${userFilter}`)).all<CheckinRow>(),
    bindU(env.DB.prepare(`SELECT * FROM slips${userFilter}`)).all<SlipRow>(),
    bindU(env.DB.prepare(`SELECT event_id, user_id, COUNT(*) AS n FROM response_log${userFilter} GROUP BY event_id, user_id`)).all<{
      event_id: string;
      user_id: string;
      n: number;
    }>(),
    bindU(
      env.DB.prepare(
        `SELECT user_id, MIN(t) AS first FROM (SELECT user_id, at AS t FROM response_log UNION ALL SELECT user_id, checked_in_at AS t FROM checkins)${userFilter} GROUP BY user_id`,
      ),
    ).all<{ user_id: string; first: number }>(),
  ]);
  const events = eventsR.results;
  const eventIds = new Set(events.map((e) => e.id));
  const key = (e: string, uid: string) => `${e}\u0000${uid}`;
  const resp = new Map(respR.results.filter((r) => eventIds.has(r.event_id)).map((r) => [key(r.event_id, r.user_id), r]));
  const checks = new Map(checksR.results.filter((r) => eventIds.has(r.event_id)).map((r) => [key(r.event_id, r.user_id), r]));
  const slips = new Map(slipsR.results.map((r) => [key(r.event_id, r.user_id), r]));
  const logN = new Map(logR.results.map((r) => [key(r.event_id, r.user_id), Number(r.n)]));
  const first = new Map(firstR.results.map((r) => [r.user_id, Number(r.first)]));
  const bucketKeys = new Map<string, string[]>(opts.buckets ? events.map((e) => [e.id, opts.buckets!(e)]) : []);

  const roster = new RosterCache(env, cfg);
  const expectedByType = new Map<string, Set<string>>();
  for (const t of cfg.event_types) expectedByType.set(t.id, await roster.get(t.id));

  let people: Set<string>;
  if (u) people = new Set([u]);
  else {
    people = new Set<string>();
    for (const s of expectedByType.values()) for (const id of s) people.add(id);
    for (const r of respR.results) people.add(r.user_id);
    for (const r of checksR.results) people.add(r.user_id);
    for (const r of logR.results) people.add(r.user_id);
  }
  const userInfo = await loadUsers(env, u ? [u] : undefined);

  const stats: PersonStats[] = [];
  let timeline: PersonTimelineItem[] | undefined;
  for (const pid of people) {
    const info = userInfo(pid);
    const firstAt = first.get(pid) ?? null;
    const s: PersonStats = {
      userId: pid,
      name: info.name,
      avatar: info.avatar,
      usergroups: info.usergroups,
      responses: 0,
      attending: 0,
      checkins: 0,
      hours: 0,
      coreHours: 0,
      bonusHours: 0,
      volunteerHours: 0,
      notProductive: 0,
      eligibleEvents: 0,
      attendedEligible: 0,
      attendanceRate: null,
      firstActivityAt: firstAt,
      rostered: cfg.event_types.some((t) => t.counts_for_hours && hoursCategory(t) === "core" && (expectedByType.get(t.id)?.has(pid) ?? false)),
    };
    const buckets: Record<string, BucketStats> | undefined = opts.buckets ? {} : undefined;
    const tl: PersonTimelineItem[] = [];
    for (const ev of events) {
      const k = key(ev.id, pid);
      const r = resp.get(k);
      const c = checks.get(k);
      const t = eventTypeById(cfg, ev.type_id);
      const expected = expectedByType.get(ev.type_id)?.has(pid) ?? false;
      const involved = !!r || !!c;
      if (r) {
        s.responses++;
        if (r.status === "attending") s.attending++;
      }
      const cancelled = ev.status === "cancelled";
      // Cancelled events keep their check-in rows (reinstating restores them) but count for nothing.
      if (c && !cancelled) s.checkins++;
      // "Not Productive" (admin mark): still checked in and attended, but no hours for this event.
      const notProductive = !!c?.not_productive_by;
      if (notProductive && !cancelled) s.notProductive++;
      const counts = !!t?.counts_for_hours && !cancelled;
      const hrs = c && counts && !notProductive ? creditedHours(cfg, ev) : 0;
      s.hours += hrs;
      const category = hoursCategory(t);
      if (category === "bonus") s.bonusHours += hrs;
      else if (category === "volunteer") s.volunteerHours += hrs;
      else s.coreHours += hrs;
      const eligible =
        counts &&
        category === "core" &&
        ev.published_at !== null &&
        ev.start_at <= now &&
        (expected || involved) &&
        (involved || (firstAt !== null && ev.start_at >= firstAt));
      if (eligible) {
        s.eligibleEvents++;
        if (c) s.attendedEligible++;
      }
      if (buckets && (eligible || (c && !cancelled))) {
        const kind = c && !cancelled && !notProductive ? eventKind(t, ev) : null;
        for (const bk of bucketKeys.get(ev.id) ?? []) {
          const b = (buckets[bk] ??= emptyBucket());
          if (eligible) {
            b.eligibleEvents++;
            if (c) b.attendedEligible++;
          }
          if (c && !cancelled) b.checkins++;
          b.hours += hrs;
          if (category === "bonus") b.bonusHours += hrs;
          else if (category === "volunteer") b.volunteerHours += hrs;
          else b.coreHours += hrs;
          if (kind === "district_event") b.districtEvents++;
          else if (kind === "fundraiser") b.fundraisers++;
          else if (kind === "outreach") b.outreach++;
        }
      }
      if (u && (expected || involved || logN.has(k) || slips.has(k))) {
        tl.push({
          eventId: ev.id,
          title: ev.title,
          typeId: ev.type_id,
          typeName: typeName(cfg, ev.type_id),
          startAt: ev.start_at,
          endAt: ev.end_at,
          allDay: !!ev.all_day,
          status: ev.status,
          expected,
          eligible,
          rsvp: r?.status ?? null,
          respondedAt: r?.responded_at ?? null,
          changes: logN.get(k) ?? 0,
          checkin: checkinInfo(c),
          slip: slipInfo(slips.get(k)),
          slipRequired: slipRequired(t),
          hours: hrs,
          hoursCategory: category,
        });
      }
    }
    s.hours = Math.round(s.hours * 100) / 100;
    s.coreHours = Math.round(s.coreHours * 100) / 100;
    s.bonusHours = Math.round(s.bonusHours * 100) / 100;
    s.volunteerHours = Math.round(s.volunteerHours * 100) / 100;
    s.attendanceRate = s.eligibleEvents > 0 ? s.attendedEligible / s.eligibleEvents : null;
    if (buckets) {
      for (const b of Object.values(buckets)) {
        b.hours = Math.round(b.hours * 100) / 100;
        b.coreHours = Math.round(b.coreHours * 100) / 100;
        b.bonusHours = Math.round(b.bonusHours * 100) / 100;
        b.volunteerHours = Math.round(b.volunteerHours * 100) / 100;
      }
      s.buckets = buckets;
    }
    stats.push(s);
    if (u) timeline = tl;
  }
  stats.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { stats, timeline };
}

function groupBy<T>(rows: T[], k: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const key = k(r);
    const list = m.get(key) ?? [];
    list.push(r);
    m.set(key, list);
  }
  return m;
}
