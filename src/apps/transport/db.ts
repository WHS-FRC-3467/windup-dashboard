/**
 * Windup Transport: row types (migrations 0004/0005), config lookups and the small read helpers
 * every other module shares (rule, modes, deadline, roster, slip state).
 */
import type { Env } from "../../env";
import type { AppConfig, TransportMode, TransportRule } from "../../config/schema";
import { audienceFor, eventTypeById, groupsActAs, parseDuration, canManageTransport } from "../../config/schema";
import type { EventRow, SlipRow, SlackUserRow } from "../../db/types";
import { slipRequiredFor } from "../../slack/roster";
import { GROUP_CACHE_MS, resolveRole } from "../../auth/roles";
import type { Leg, SlipState, VehicleKind, VehicleLeg } from "./types";

export const DAY = 86_400_000;

export interface TEventRow {
  id: string;
  calendar_id: string;
  gcal_event_id: string;
  rule_id: string | null;
  event_id: string | null;
  title: string;
  location: string | null;
  start_at: number;
  end_at: number;
  all_day: number;
  status: "scheduled" | "cancelled";
  enabled: number;
  modes: string | null;
  deadline_at: number | null;
  locked: number;
  announced_at: number | null;
  change_note?: string | null;
  created_at: number;
  updated_at: number;
}

export interface VehicleRow {
  id: number;
  tevent_id: string;
  kind: VehicleKind;
  label: string;
  leg: VehicleLeg;
  capacity: number;
  depart_at: number | null;
  return_at: number | null;
  depart_location: string | null;
  notes: string | null;
  template_id: string | null;
  driver_kind: "parent" | "student" | null;
  driver_user_id: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  offered_by: string | null;
  status: "pending_approval" | "open" | "cancelled";
  approved_by: string | null;
  approved_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  /** Daily shuttles: YYYY-MM-DD in the team timezone (migration 0006). */
  service_date?: string | null;
  /** Cars: round-trip miles for the mileage log, and who entered them. */
  miles?: number | null;
  miles_by?: string | null;
  /** Who cancelled it: staff email, a student's Slack id or "system" (migration 0025; null on older rows). */
  cancelled_by?: string | null;
  /** Daily shuttles: JSON array of the columns staff edited by hand; the shuttle sync leaves them alone (migration 0021). */
  staff_edited?: string | null;
}

export interface SignupRow {
  tevent_id: string;
  user_id: string;
  leg: Leg;
  mode: TransportMode;
  vehicle_id: number | null;
  note: string | null;
  approved_by: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
  /** Set while waiting for a seat on vehicle_id (no seat taken). */
  waitlisted_at?: number | null;
}

export interface ShuttleRiderRow {
  vehicle_id: number;
  user_id: string;
  created_at: number;
}

export interface BoardingRow {
  vehicle_id: number;
  leg: string;
  user_id: string;
  boarded_at: number;
  boarded_by: string;
}

export interface ChaperoneRow {
  vehicle_id: number;
  person: string;
  name: string | null;
  phone: string | null;
  signed_up_at: number;
  assigned_by: string | null;
}

export interface ParentLinkRow {
  token_hash: string;
  tevent_id: string;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
  view_count: number;
  last_viewed_at: number | null;
}

export const LEGS: readonly Leg[] = ["to", "from"];
export const DEFAULT_MODES: TransportMode[] = ["team_bus", "carpool", "drive_self", "student_driver", "parent_dropoff"];

export const legCovers = (vleg: VehicleLeg, leg: Leg) => vleg === "both" || vleg === leg;
export const legsOf = (vleg: VehicleLeg): Leg[] => (vleg === "both" ? ["to", "from"] : [vleg]);

// ---------------------------------------------------------------------------
// Config lookups
// ---------------------------------------------------------------------------

export function ruleOf(cfg: AppConfig, ev: Pick<TEventRow, "rule_id">): TransportRule | undefined {
  return ev.rule_id ? cfg.transport.rules.find((r) => r.id === ev.rule_id) : undefined;
}

export function modesOf(cfg: AppConfig, ev: Pick<TEventRow, "rule_id" | "modes">): TransportMode[] {
  if (ev.modes) {
    try {
      const v = JSON.parse(ev.modes);
      if (Array.isArray(v) && v.length) return v as TransportMode[];
    } catch {
      /* fall back to the rule */
    }
  }
  return ruleOf(cfg, ev)?.modes ?? DEFAULT_MODES;
}

export function deadlineOf(cfg: AppConfig, ev: Pick<TEventRow, "rule_id" | "deadline_at" | "start_at">): number {
  if (ev.deadline_at !== null && ev.deadline_at !== undefined) return ev.deadline_at;
  const r = ruleOf(cfg, ev);
  return ev.start_at - (r ? parseDuration(r.deadline_before) : 0);
}

/** Students can't change their answers any more (staff still can). */
export function isClosed(cfg: AppConfig, ev: TEventRow, now = Date.now()): boolean {
  return !!ev.locked || ev.status === "cancelled" || !ev.enabled || now > deadlineOf(cfg, ev);
}

export function approvalOf(cfg: AppConfig, ev: Pick<TEventRow, "rule_id">) {
  return ruleOf(cfg, ev)?.approval ?? { drive_self: true, student_driver: true, carpool: true };
}

export function requireSlipOf(cfg: AppConfig, ev: Pick<TEventRow, "rule_id">): boolean {
  return ruleOf(cfg, ev)?.require_slip ?? true;
}

/** Chaperone limits: from the bus template; other buses 1/1; cars none. */
export function chaperoneLimits(cfg: AppConfig, v: Pick<VehicleRow, "kind" | "template_id">): { min: number; max: number } {
  if (v.kind !== "bus") return { min: 0, max: 0 };
  const t = v.template_id ? cfg.transport.bus_templates.find((b) => b.id === v.template_id) : undefined;
  return t ? { min: t.chaperones.min, max: t.chaperones.max } : { min: 1, max: 1 };
}

/** The configured pickup location whose name equals `place` (case and spacing ignored). */
export function pickupByName(cfg: AppConfig, place: string | null | undefined) {
  const p = (place ?? "").trim().toLowerCase();
  if (!p) return undefined;
  return cfg.transport.pickup_locations.find((l) => l.name.trim().toLowerCase() === p);
}

/** Map link for a place: the pickup location's map_url when it is a configured pickup spot, else a maps search. */
export function mapUrlFor(cfg: AppConfig, place: string | null | undefined): string | null {
  const p = (place ?? "").trim();
  if (!p) return null;
  const loc = pickupByName(cfg, p);
  if (loc?.map_url) return loc.map_url;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(p)}`;
}

export function parentLinkExpiry(cfg: AppConfig, ev: Pick<TEventRow, "end_at">): number {
  return ev.end_at + parseDuration(cfg.transport.parent_view.expires_after);
}

/** Emails of admins + coordinators on the config lists (no Google Groups: see managerEmailsWithGroups). */
export function managerEmails(cfg: AppConfig): string[] {
  const set = new Map<string, string>();
  for (const e of [...cfg.access.admins, ...cfg.transport.coordinators]) set.set(e.toLowerCase(), e);
  return [...set.values()].filter((e) => canManageTransport(cfg, e));
}

/**
 * How many people managerEmailsWithGroups() asks resolveRole() about in one call. Each of them can
 * cost a D1 read, a Google call and a D1 write per configured group, and the Workers free plan
 * allows 50 subrequests per invocation.
 */
export const MANAGER_GROUP_CHECK_CAP = 5;

/**
 * Emails of everyone who manages transport: managerEmails(cfg) plus people who are admins through a
 * Google Group (access.admin_groups). There is no "list the group's members" call here, so the
 * candidates are the staff the dashboard already knows: Google sessions, mentor profiles and people
 * the group cache last saw as members. One query reads the group cache for all of them; a fresh
 * answer (the same 15 minutes resolveRole uses) is taken as it is. Everyone else is a miss and goes
 * to resolveRole, the authority, for at most MANAGER_GROUP_CHECK_CAP people per call: those last
 * seen as admins first, then people never checked, then the rest, most recently active first.
 * People past the cap are left out of this call. Never throws: on an error the managers found so
 * far are returned.
 */
export async function managerEmailsWithGroups(env: Env, cfg: AppConfig, now = Date.now()): Promise<string[]> {
  const out = managerEmails(cfg);
  const adminGroups = [...new Set(cfg.access.admin_groups.map((g) => g.trim().toLowerCase()).filter(Boolean))];
  if (!adminGroups.length || !groupsActAs(cfg)) return out;
  try {
    const have = new Set(out.map((e) => e.toLowerCase()));
    const staff = (
      await env.DB.prepare(
        `SELECT email, MAX(seen) AS seen FROM (
           SELECT lower(email) AS email, updated_at AS seen FROM mentor_profiles
           UNION ALL
           SELECT lower(subject) AS email, created_at AS seen FROM sessions WHERE kind = 'google' AND expires_at > ?1
         ) GROUP BY email ORDER BY seen DESC LIMIT 500`,
      )
        .bind(now)
        .all<{ email: string; seen: number }>()
    ).results;
    const cached = await selectIn<{ group_email: string; member_email: string; is_member: number; checked_at: number }>(
      env,
      adminGroups,
      (ph) => `SELECT group_email, member_email, is_member, checked_at FROM group_member_cache WHERE group_email IN (${ph})`,
    );
    const byEmail = groupRows(cached, (r) => r.member_email.toLowerCase());
    const seen = new Map(staff.map((r) => [r.email, r.seen]));
    for (const [e, rows] of byEmail) if (!seen.has(e) && rows.some((r) => r.is_member === 1)) seen.set(e, 0);

    const fresh = (r: { checked_at: number }) => now - r.checked_at < GROUP_CACHE_MS;
    const toCheck: { email: string; rank: number; seen: number }[] = [];
    for (const [email, at] of seen) {
      if (!email || have.has(email)) continue;
      const rows = byEmail.get(email) ?? [];
      if (rows.some((r) => r.is_member === 1 && fresh(r))) {
        have.add(email);
        out.push(email);
      } else if (!adminGroups.every((g) => rows.some((r) => r.group_email === g && fresh(r)))) {
        // Not answered by the cache (a fresh "no" from every admin group needs no check).
        toCheck.push({ email, rank: rows.some((r) => r.is_member === 1) ? 0 : rows.length === 0 ? 1 : 2, seen: at });
      }
    }
    toCheck.sort((a, b) => a.rank - b.rank || b.seen - a.seen || a.email.localeCompare(b.email));
    for (const c of toCheck.slice(0, MANAGER_GROUP_CHECK_CAP)) {
      if ((await resolveRole(env, cfg, c.email)) === "admin") out.push(c.email);
    }
    if (toCheck.length > MANAGER_GROUP_CHECK_CAP) {
      console.log(`transport: checked ${MANAGER_GROUP_CHECK_CAP} of ${toCheck.length} possible group admins; the rest wait for a later call`);
    }
  } catch (e) {
    console.error("transport: could not look up group admins", e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** D1 allows 100 bound parameters per statement; IN (...) lists are split into chunks of this size. */
export const IN_CHUNK = 90;

/**
 * Rows of `sql(placeholders)` for every id: one statement per IN_CHUNK ids (so one statement for up
 * to 90 ids, none for no ids). Ids are de-duplicated; rows keep each statement's ORDER BY.
 */
export async function selectIn<T>(env: Env, ids: Iterable<string | number>, sql: (placeholders: string) => string): Promise<T[]> {
  const list = [...new Set(ids)];
  const out: T[] = [];
  for (let i = 0; i < list.length; i += IN_CHUNK) {
    const chunk = list.slice(i, i + IN_CHUNK);
    const ph = chunk.map((_, j) => `?${j + 1}`).join(",");
    out.push(...(await env.DB.prepare(sql(ph)).bind(...chunk).all<T>()).results);
  }
  return out;
}

/** Group rows by a key, keeping row order (rows whose key is undefined are dropped). */
export function groupRows<T, K>(rows: T[], key: (row: T) => K | undefined): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (k === undefined) continue;
    const list = out.get(k);
    if (list) list.push(r);
    else out.set(k, [r]);
  }
  return out;
}

export async function getTEvent(env: Env, id: string): Promise<TEventRow | null> {
  return env.DB.prepare("SELECT * FROM transport_events WHERE id = ?1").bind(id).first<TEventRow>();
}

export async function getVehicle(env: Env, id: number): Promise<VehicleRow | null> {
  return env.DB.prepare("SELECT * FROM transport_vehicles WHERE id = ?1").bind(id).first<VehicleRow>();
}

export async function vehiclesOf(env: Env, teventId: string): Promise<VehicleRow[]> {
  return (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE tevent_id = ?1 ORDER BY kind DESC, id").bind(teventId).all<VehicleRow>()).results;
}

export async function signupsOf(env: Env, teventId: string): Promise<SignupRow[]> {
  return (await env.DB.prepare("SELECT * FROM transport_signups WHERE tevent_id = ?1").bind(teventId).all<SignupRow>()).results;
}

export async function shuttleRidersOf(env: Env, teventId: string): Promise<ShuttleRiderRow[]> {
  return (
    await env.DB.prepare(
      "SELECT r.* FROM transport_shuttle_riders r JOIN transport_vehicles v ON v.id = r.vehicle_id WHERE v.tevent_id = ?1 ORDER BY r.created_at, r.user_id",
    )
      .bind(teventId)
      .all<ShuttleRiderRow>()
  ).results;
}

export async function boardingOf(env: Env, teventId: string): Promise<BoardingRow[]> {
  return (
    await env.DB.prepare("SELECT b.* FROM transport_boarding b JOIN transport_vehicles v ON v.id = b.vehicle_id WHERE v.tevent_id = ?1").bind(teventId).all<BoardingRow>()
  ).results;
}

/** Students' preferred pickup location ids. */
export async function pickupPrefs(env: Env): Promise<Map<string, string>> {
  const rows = (await env.DB.prepare("SELECT user_id, pickup_location_id FROM transport_prefs WHERE pickup_location_id IS NOT NULL").all<{ user_id: string; pickup_location_id: string }>())
    .results;
  return new Map(rows.map((r) => [r.user_id, r.pickup_location_id]));
}

export async function chaperonesOf(env: Env, teventId: string): Promise<ChaperoneRow[]> {
  return (
    await env.DB.prepare(
      "SELECT c.* FROM transport_chaperones c JOIN transport_vehicles v ON v.id = c.vehicle_id WHERE v.tevent_id = ?1 ORDER BY c.signed_up_at",
    )
      .bind(teventId)
      .all<ChaperoneRow>()
  ).results;
}

export async function linkedEvent(env: Env, ev: Pick<TEventRow, "event_id">): Promise<EventRow | null> {
  return ev.event_id ? env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(ev.event_id).first<EventRow>() : null;
}

/** Slack ids in these user groups, minus exclusions, bots and deleted users. */
export async function groupMembers(env: Env, cfg: AppConfig, groups: string[]): Promise<string[]> {
  if (groups.length === 0) return [];
  const ph = groups.map((_, i) => `?${i + 1}`).join(",");
  const r = await env.DB.prepare(
    `SELECT DISTINCT m.user_id AS user_id FROM usergroup_members m
     LEFT JOIN slack_users u ON u.user_id = m.user_id
     WHERE m.usergroup_id IN (${ph}) AND COALESCE(u.is_bot, 0) = 0 AND COALESCE(u.deleted, 0) = 0
     ORDER BY m.user_id`,
  )
    .bind(...groups)
    .all<{ user_id: string }>();
  const exclude = new Set(cfg.roster.exclude_slack_users);
  return r.results.map((x) => x.user_id).filter((u) => !exclude.has(u));
}

/** Context for slips / roster of one transport event. */
export interface EventContext {
  linked: EventRow | null;
  /** Roster students (attendance audience of the linked type, else roster.default_usergroups). */
  roster: Set<string>;
  /** Linked-event RSVPs. */
  rsvp: Map<string, "attending" | "not_attending">;
  slipFor(userId: string): SlipState;
}

/**
 * eventContext for many events, keyed by transport event id, with a fixed number of statements
 * however many events there are: linked events, roster groups, RSVPs and slips, one each (per
 * IN_CHUNK ids).
 */
export async function eventContexts(env: Env, cfg: AppConfig, evs: TEventRow[]): Promise<Map<string, EventContext>> {
  const linkedRows = await selectIn<EventRow>(
    env,
    evs.map((e) => e.event_id).filter((x): x is string => !!x),
    (ph) => `SELECT * FROM events WHERE id IN (${ph})`,
  );
  const linkedById = new Map(linkedRows.map((r) => [r.id, r]));
  const per = evs.map((ev) => {
    const linked = (ev.event_id ? linkedById.get(ev.event_id) : undefined) ?? null;
    const type = linked ? eventTypeById(cfg, linked.type_id) : undefined;
    return { ev, linked, type, groups: type ? audienceFor(cfg, type) : cfg.roster.default_usergroups };
  });
  const allGroups = [...new Set(per.flatMap((p) => p.groups))];
  const [members, responses, slipRows] = await Promise.all([
    // Same filter and order as groupMembers().
    selectIn<{ usergroup_id: string; user_id: string }>(
      env,
      allGroups,
      (ph) => `SELECT DISTINCT m.usergroup_id AS usergroup_id, m.user_id AS user_id FROM usergroup_members m
       LEFT JOIN slack_users u ON u.user_id = m.user_id
       WHERE m.usergroup_id IN (${ph}) AND COALESCE(u.is_bot, 0) = 0 AND COALESCE(u.deleted, 0) = 0
       ORDER BY m.user_id`,
    ),
    selectIn<{ event_id: string; user_id: string; status: "attending" | "not_attending" }>(
      env,
      linkedById.keys(),
      (ph) => `SELECT event_id, user_id, status FROM responses WHERE event_id IN (${ph})`,
    ),
    selectIn<{ event_id: string; user_id: string; status: SlipRow["status"] }>(
      env,
      linkedById.keys(),
      (ph) => `SELECT event_id, user_id, status FROM slips WHERE event_id IN (${ph})`,
    ),
  ]);
  // More groups than one statement holds: put the rows back in user id order.
  if (allGroups.length > IN_CHUNK) members.sort((a, b) => (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0));
  const exclude = new Set(cfg.roster.exclude_slack_users);
  const responsesBy = groupRows(responses, (r) => r.event_id);
  const slipsBy = groupRows(slipRows, (r) => r.event_id);
  const out = new Map<string, EventContext>();
  for (const { ev, linked, type, groups } of per) {
    const mine = new Set(groups);
    const roster = new Set<string>();
    for (const m of members) if (mine.has(m.usergroup_id) && !exclude.has(m.user_id)) roster.add(m.user_id);
    const rsvp = new Map<string, "attending" | "not_attending">();
    const slips = new Map<string, SlipRow["status"]>();
    if (linked) {
      for (const x of responsesBy.get(linked.id) ?? []) rsvp.set(x.user_id, x.status);
      for (const x of slipsBy.get(linked.id) ?? []) slips.set(x.user_id, x.status);
    }
    const slipNeeded = !!type?.permission_slip?.required;
    out.set(ev.id, {
      linked,
      roster,
      rsvp,
      slipFor(userId) {
        if (!linked || !slipNeeded || !slipRequiredFor(roster, userId)) return "not_required";
        return slips.get(userId) ?? "missing";
      },
    });
  }
  return out;
}

export async function eventContext(env: Env, cfg: AppConfig, ev: TEventRow): Promise<EventContext> {
  return (await eventContexts(env, cfg, [ev])).get(ev.id)!;
}

/** Roster students still expected (not declined in attendance) with no signup for `leg`. */
export function noAnswerFor(ctx: EventContext, signups: SignupRow[], leg: Leg): string[] {
  const answered = new Set(signups.filter((s) => s.leg === leg).map((s) => s.user_id));
  return [...ctx.roster].filter((u) => !answered.has(u) && ctx.rsvp.get(u) !== "not_attending");
}

export async function slackUserRow(env: Env, userId: string): Promise<SlackUserRow | null> {
  return env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(userId).first<SlackUserRow>();
}

/** The Slack account (not deleted) with each email, in one query however many emails (#36). Keys are lower-case emails. */
export async function slackIdsForEmails(env: Env, emails: Iterable<string>): Promise<Map<string, string>> {
  const list = [...new Set([...emails].map((e) => e.toLowerCase()))];
  const out = new Map<string, string>();
  if (!list.length) return out;
  const { results } = await env.DB.prepare(
    "SELECT lower(email) AS email, user_id FROM slack_users WHERE deleted = 0 AND lower(email) IN (SELECT value FROM json_each(?1)) ORDER BY rowid",
  )
    .bind(JSON.stringify(list))
    .all<{ email: string; user_id: string }>();
  for (const r of results) if (!out.has(r.email)) out.set(r.email, r.user_id);
  return out;
}

export async function logTransport(env: Env, teventId: string, userId: string | null, action: string, actor: string, detail?: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO transport_log (tevent_id, user_id, action, detail, actor, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(teventId, userId, action, detail === undefined ? null : JSON.stringify(detail), actor, Date.now())
    .run();
}
