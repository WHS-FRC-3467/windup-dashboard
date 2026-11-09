/**
 * Windup Transport: row types (migrations 0004/0005), config lookups and the small read helpers
 * every other module shares (rule, modes, deadline, roster, slip state).
 */
import type { Env } from "../../env";
import type { AppConfig, TransportMode, TransportRule } from "../../config/schema";
import { audienceFor, eventTypeById, parseDuration, roleForEmail, canManageTransport } from "../../config/schema";
import type { EventRow, SlipRow, SlackUserRow } from "../../db/types";
import { slipRequiredFor } from "../../slack/roster";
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

export function isStaff(cfg: AppConfig, email: string): boolean {
  return roleForEmail(cfg, email) !== null;
}

/** Emails of admins + coordinators. */
export function managerEmails(cfg: AppConfig): string[] {
  const set = new Map<string, string>();
  for (const e of [...cfg.access.admins, ...cfg.transport.coordinators]) set.set(e.toLowerCase(), e);
  return [...set.values()].filter((e) => canManageTransport(cfg, e));
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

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

export async function eventContext(env: Env, cfg: AppConfig, ev: TEventRow): Promise<EventContext> {
  const linked = await linkedEvent(env, ev);
  const type = linked ? eventTypeById(cfg, linked.type_id) : undefined;
  const groups = type ? audienceFor(cfg, type) : cfg.roster.default_usergroups;
  const roster = new Set(await groupMembers(env, cfg, groups));
  const rsvp = new Map<string, "attending" | "not_attending">();
  const slips = new Map<string, SlipRow["status"]>();
  if (linked) {
    const [r, s] = await Promise.all([
      env.DB.prepare("SELECT user_id, status FROM responses WHERE event_id = ?1").bind(linked.id).all<{ user_id: string; status: "attending" | "not_attending" }>(),
      env.DB.prepare("SELECT user_id, status FROM slips WHERE event_id = ?1").bind(linked.id).all<{ user_id: string; status: SlipRow["status"] }>(),
    ]);
    for (const x of r.results) rsvp.set(x.user_id, x.status);
    for (const x of s.results) slips.set(x.user_id, x.status);
  }
  const slipNeeded = !!type?.permission_slip?.required;
  return {
    linked,
    roster,
    rsvp,
    slipFor(userId) {
      if (!linked || !slipNeeded || !slipRequiredFor(roster, userId)) return "not_required";
      return slips.get(userId) ?? "missing";
    },
  };
}

/** Roster students still expected (not declined in attendance) with no signup for `leg`. */
export function noAnswerFor(ctx: EventContext, signups: SignupRow[], leg: Leg): string[] {
  const answered = new Set(signups.filter((s) => s.leg === leg).map((s) => s.user_id));
  return [...ctx.roster].filter((u) => !answered.has(u) && ctx.rsvp.get(u) !== "not_attending");
}

export async function slackUserRow(env: Env, userId: string): Promise<SlackUserRow | null> {
  return env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(userId).first<SlackUserRow>();
}

export async function slackIdForEmail(env: Env, email: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT user_id FROM slack_users WHERE lower(email) = lower(?1) AND deleted = 0 LIMIT 1")
    .bind(email)
    .first<{ user_id: string }>();
  return r?.user_id ?? null;
}

export async function logTransport(env: Env, teventId: string, userId: string | null, action: string, actor: string, detail?: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO transport_log (tevent_id, user_id, action, detail, actor, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(teventId, userId, action, detail === undefined ? null : JSON.stringify(detail), actor, Date.now())
    .run();
}
