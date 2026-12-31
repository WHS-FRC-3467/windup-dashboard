/** Rules and database work for Windup Pit. The dashboard, the pit computer and the Claude connector all go through here. */
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { ApiError, notFound } from "../../api/http";
import { audit } from "../../auth/session";
import { shortNames } from "../../checkin/board";
import { randomId, sha256Hex } from "../../lib/crypto";
import { SlackApiError, SlackClient } from "../../slack/api";
import { pitStatusSchema, type PitStatus, type SyncResponse } from "../../../pit/shared/online";
import type { MyShift, NewDevice, PitCall, PitDevice, PitOverview, PitPerson, PitSetup, PitShift, ShiftInput } from "./types";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The pit keeps a copy of this window, so it still has shifts after a day without internet. */
const SYNC_BACK = 12 * HOUR;
const SYNC_AHEAD = 5 * DAY;
const MAX_SHIFT = 24 * HOUR;
/** One person isn't called twice within this, so a double press or a retry can't ping them again. */
export const CALL_AGAIN_MS = 2 * 60_000;
/** More than this in 10 minutes is a stuck key, not a pit. */
const MAX_CALLS = 20;
/** Slack's own errors that can come after the message was posted. Any other error from Slack means it wasn't. */
const MAYBE_POSTED = new Set(["internal_error", "fatal_error", "service_unavailable", "request_timeout"]);

interface NameRow {
  user_id: string;
  name: string | null;
  real_name: string | null;
  display_name: string | null;
  avatar_url: string | null;
}
const NAME_COLUMNS = "u.user_id, u.name, u.real_name, u.display_name, u.avatar_url";
const fullName = (r: Omit<NameRow, "avatar_url">) => r.real_name || r.display_name || r.name || r.user_id;
const person = (r: NameRow): PitPerson => ({ userId: r.user_id, name: fullName(r), avatar: r.avatar_url });

export const callsOn = (cfg: AppConfig) => cfg.pit.send_messages && !!cfg.pit.channel;

// ------------------------------------------------------------------ people

/** Who can be put on a shift or called: pit.usergroups, or the roster's groups if that is empty. */
function peopleStatement(env: Env, cfg: AppConfig): D1PreparedStatement {
  const groups = cfg.pit.usergroups.length ? cfg.pit.usergroups : cfg.roster.default_usergroups;
  const ph = groups.map((_, i) => `?${i + 1}`).join(",") || "NULL";
  // With no groups set up, everyone in Slack can be picked.
  const where = groups.length ? `u.user_id IN (SELECT user_id FROM usergroup_members WHERE usergroup_id IN (${ph}))` : "1 = 1";
  return env.DB.prepare(`SELECT ${NAME_COLUMNS} FROM slack_users u WHERE u.is_bot = 0 AND u.deleted = 0 AND ${where} LIMIT 500`).bind(...groups);
}

const allowed = (cfg: AppConfig, rows: NameRow[]) =>
  rows.filter((r) => !cfg.roster.exclude_slack_users.includes(r.user_id)).sort((a, b) => fullName(a).localeCompare(fullName(b)));

export async function listPeople(env: Env, cfg: AppConfig): Promise<PitPerson[]> {
  return allowed(cfg, (await peopleStatement(env, cfg).all<NameRow>()).results).map(person);
}

// ------------------------------------------------------------------ shifts

type ShiftRow = NameRow & { id: string; label: string; start_at: number; end_at: number };

function shiftsStatement(env: Env, from: number, to: number): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT s.id, s.label, s.start_at, s.end_at, p.user_id, u.name, u.real_name, u.display_name, u.avatar_url
     FROM pit_shifts s LEFT JOIN pit_shift_people p ON p.shift_id = s.id LEFT JOIN slack_users u ON u.user_id = p.user_id
     WHERE s.end_at > ?1 AND s.start_at < ?2 ORDER BY s.start_at, s.end_at, s.id LIMIT 3000`,
  ).bind(from, to);
}

function toShifts(rows: ShiftRow[]): PitShift[] {
  const shifts = new Map<string, PitShift>();
  for (const r of rows) {
    let s = shifts.get(r.id);
    if (!s) shifts.set(r.id, (s = { id: r.id, label: r.label, startAt: r.start_at, endAt: r.end_at, people: [] }));
    if (r.user_id) s.people.push(person(r));
  }
  for (const s of shifts.values()) s.people.sort((a, b) => a.name.localeCompare(b.name));
  return [...shifts.values()];
}

export async function listShifts(env: Env, from: number, to: number): Promise<PitShift[]> {
  return toShifts((await shiftsStatement(env, from, to).all<ShiftRow>()).results);
}

/** Adds a shift, or replaces the one with this id. */
export async function saveShift(env: Env, cfg: AppConfig, actor: string, input: ShiftInput, id?: string): Promise<PitShift> {
  if (input.endAt <= input.startAt) throw new ApiError(400, "bad_time", "The shift has to end after it starts.");
  if (input.endAt - input.startAt > MAX_SHIFT) throw new ApiError(400, "bad_time", "A shift can be at most 24 hours. Check the dates.");
  const userIds = [...new Set(input.userIds)];
  const known = new Set((await listPeople(env, cfg)).map((p) => p.userId));
  const before = id ? await getShift(env, id) : null;
  if (id && !before) throw notFound("That shift was deleted. Reload the page.");
  // Someone already on the shift may stay on it after leaving the group.
  for (const p of before?.people ?? []) known.add(p.userId);
  if (userIds.some((u) => !known.has(u))) throw new ApiError(400, "unknown_person", "Someone on this shift isn't on the pit roster.");

  const now = Date.now();
  const shiftId = id ?? randomId(9);
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO pit_shifts (id, label, start_at, end_at, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (id) DO UPDATE SET label = ?2, start_at = ?3, end_at = ?4, updated_by = ?5, updated_at = ?6`,
    ).bind(shiftId, input.label?.trim() ?? "", input.startAt, input.endAt, actor, now),
    env.DB.prepare("DELETE FROM pit_shift_people WHERE shift_id = ?1").bind(shiftId),
    ...(userIds.length
      ? [env.DB.prepare(`INSERT INTO pit_shift_people (shift_id, user_id) VALUES ${userIds.map((_, i) => `(?1, ?${i + 2})`).join(",")}`).bind(shiftId, ...userIds)]
      : []),
  ]);
  await audit(env, actor, id ? "pit.shift_change" : "pit.shift_add", { id: shiftId, startAt: input.startAt, endAt: input.endAt, people: userIds.length });
  return (await getShift(env, shiftId))!;
}

async function getShift(env: Env, id: string): Promise<PitShift | null> {
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.label, s.start_at, s.end_at, p.user_id, u.name, u.real_name, u.display_name, u.avatar_url
     FROM pit_shifts s LEFT JOIN pit_shift_people p ON p.shift_id = s.id LEFT JOIN slack_users u ON u.user_id = p.user_id WHERE s.id = ?1`,
  )
    .bind(id)
    .all<ShiftRow>();
  return toShifts(results)[0] ?? null;
}

export async function deleteShift(env: Env, actor: string, id: string): Promise<void> {
  const r = await env.DB.prepare("DELETE FROM pit_shifts WHERE id = ?1").bind(id).run();
  if (!r.meta.changes) throw notFound("That shift was already deleted.");
  await audit(env, actor, "pit.shift_delete", { id });
}

/** A student's own shifts that haven't ended. Nothing about who else is on them. */
export async function myShifts(env: Env, userId: string, now = Date.now()): Promise<MyShift[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.label, s.start_at AS startAt, s.end_at AS endAt FROM pit_shifts s JOIN pit_shift_people p ON p.shift_id = s.id
     WHERE p.user_id = ?1 AND s.end_at > ?2 ORDER BY s.start_at LIMIT 50`,
  )
    .bind(userId, now)
    .all<MyShift>();
  return results;
}

// ------------------------------------------------------------------ overview and setup

const readStatus = (json: string | null | undefined): PitStatus | null => {
  if (!json) return null;
  const r = pitStatusSchema.safeParse(JSON.parse(json));
  return r.success ? r.data : null;
};

const LATEST_DEVICE = "SELECT status, last_seen_at FROM pit_devices WHERE last_seen_at IS NOT NULL ORDER BY last_seen_at DESC LIMIT 1";

export async function overview(env: Env, now = Date.now()): Promise<PitOverview> {
  const [device, shifts, calls] = await env.DB.batch<any>([
    env.DB.prepare(LATEST_DEVICE),
    shiftsStatement(env, now, now + SYNC_AHEAD),
    env.DB.prepare(`SELECT c.id, c.at, c.ok, ${NAME_COLUMNS} FROM pit_calls c LEFT JOIN slack_users u ON u.user_id = c.user_id WHERE c.at > ?1 ORDER BY c.id DESC LIMIT 10`).bind(now - DAY),
  ]);
  const d = device.results[0] as { status: string | null; last_seen_at: number } | undefined;
  return {
    status: readStatus(d?.status),
    seenAt: d?.last_seen_at ?? null,
    shifts: toShifts(shifts.results as ShiftRow[]),
    calls: (calls.results as (NameRow & { id: number; at: number; ok: number | null })[]).map(
      (c): PitCall => ({ id: c.id, at: c.at, ok: c.ok === null ? null : c.ok === 1, name: c.user_id ? fullName(c) : "Someone" }),
    ),
  };
}

const DEVICES = "SELECT id, name, created_at AS createdAt, last_seen_at AS lastSeenAt FROM pit_devices WHERE revoked_at IS NULL ORDER BY created_at";

export async function getSetup(env: Env, cfg: AppConfig): Promise<PitSetup> {
  const [devices, checklist, latest] = await env.DB.batch<any>([
    env.DB.prepare(DEVICES),
    env.DB.prepare("SELECT source FROM pit_checklist WHERE id = 1"),
    env.DB.prepare(LATEST_DEVICE),
  ]);
  return {
    devices: devices.results as PitDevice[],
    checklist: (checklist.results[0]?.source as string | undefined) ?? null,
    pitChecklist: readStatus(latest.results[0]?.status)?.checklistItems ?? null,
    callsOn: callsOn(cfg),
  };
}

/** One item per line; a line ending in ":" is a heading. The same rules as the pit (pit/shared/crew.ts). */
export async function saveChecklist(env: Env, actor: string, source: string): Promise<void> {
  const clean = source.replace(/\r/g, "").trim();
  if (!clean.split("\n").some((l) => l.trim() && !l.trim().endsWith(":"))) throw new ApiError(400, "empty", "The list needs at least one item.");
  await env.DB.prepare(
    `INSERT INTO pit_checklist (id, source, updated_by, updated_at) VALUES (1, ?1, ?2, ?3)
     ON CONFLICT (id) DO UPDATE SET source = ?1, updated_by = ?2, updated_at = ?3`,
  )
    .bind(clean, actor, Date.now())
    .run();
  await audit(env, actor, "pit.checklist", { lines: clean.split("\n").length });
}

export async function addDevice(env: Env, actor: string, name: string): Promise<NewDevice> {
  const key = `wpit_${randomId(32)}`;
  const device: PitDevice = { id: randomId(9), name: name.trim(), createdAt: Date.now(), lastSeenAt: null };
  await env.DB.prepare("INSERT INTO pit_devices (id, name, key_hash, created_by, created_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(device.id, device.name, await sha256Hex(key), actor, device.createdAt)
    .run();
  await audit(env, actor, "pit.device_add", { id: device.id, name: device.name });
  return { device, key };
}

export async function removeDevice(env: Env, actor: string, id: string): Promise<void> {
  const r = await env.DB.prepare("UPDATE pit_devices SET revoked_at = ?2 WHERE id = ?1 AND revoked_at IS NULL").bind(id, Date.now()).run();
  if (!r.meta.changes) throw notFound("That pit computer was already disconnected.");
  await audit(env, actor, "pit.device_remove", { id });
}

// ------------------------------------------------------------------ the pit computer

const badKey = () => new ApiError(401, "bad_key", "This key isn't valid any more. Ask an admin for a new one.");

export async function checkKey(env: Env, key: string): Promise<void> {
  const row = await env.DB.prepare("SELECT 1 AS x FROM pit_devices WHERE key_hash = ?1 AND revoked_at IS NULL").bind(await sha256Hex(key)).first();
  if (!row) throw badKey();
}

/** Saves the pit's summary and answers with what admins have set. Three database calls, whatever the roster's size. */
export async function sync(env: Env, cfg: AppConfig, key: string, status: PitStatus, now = Date.now()): Promise<SyncResponse> {
  const r = await env.DB.prepare("UPDATE pit_devices SET last_seen_at = ?2, status = ?3 WHERE key_hash = ?1 AND revoked_at IS NULL")
    .bind(await sha256Hex(key), now, JSON.stringify(status))
    .run();
  if (!r.meta.changes) throw badKey();
  const [people, shifts, checklist] = await env.DB.batch<any>([
    peopleStatement(env, cfg),
    shiftsStatement(env, now - SYNC_BACK, now + SYNC_AHEAD),
    env.DB.prepare("SELECT source FROM pit_checklist WHERE id = 1"),
  ]);
  const rows = allowed(cfg, people.results as NameRow[]);
  const shiftRows = shifts.results as ShiftRow[];
  // Shortened together, so two people who would look the same get their full names everywhere.
  const names = shortNames([...new Map([...rows, ...shiftRows.filter((s) => s.user_id)].map((x) => [x.user_id, x])).values()]);
  const short = (id: string) => ({ id, name: names.get(id) ?? "Team member" });
  return {
    checklist: (checklist.results[0]?.source as string | undefined) ?? null,
    shifts: toShifts(shiftRows).map((s) => ({ id: s.id, label: s.label, startAt: s.startAt, endAt: s.endAt, people: s.people.map((p) => short(p.userId)) })),
    people: rows.map((p) => short(p.user_id)),
    callsOn: callsOn(cfg),
  };
}

/**
 * Posts in the pit channel and mentions one person. The only place Windup Pit sends a Slack message, and only
 * while pit.send_messages is on. The mention has to be in a new message: an edit wouldn't notify them.
 */
export async function callToPit(env: Env, cfg: AppConfig, userId: string, now = Date.now()): Promise<{ name: string }> {
  if (!callsOn(cfg)) throw new ApiError(409, "calls_off", "Calls are off. An admin can turn them on in Windup Dashboard's settings.");
  const who = (await listPeople(env, cfg)).find((p) => p.userId === userId);
  if (!who) throw new ApiError(404, "unknown_person", "That person isn't on the pit roster any more.");
  // Checked and recorded in one statement, so two presses at once can't both get through.
  const row = await env.DB.prepare(
    `INSERT INTO pit_calls (user_id, at) SELECT ?1, ?2
     WHERE NOT EXISTS (SELECT 1 FROM pit_calls WHERE user_id = ?1 AND at > ?3 AND ok IS NOT 0)
       AND (SELECT COUNT(*) FROM pit_calls WHERE at > ?4) < ?5 RETURNING id`,
  )
    .bind(userId, now, now - CALL_AGAIN_MS, now - 10 * 60_000, MAX_CALLS)
    .first<{ id: number }>();
  if (!row) throw new ApiError(429, "just_called", `${who.name} was just called. Wait a couple of minutes to call again.`);
  const finish = (ok: 0 | 1) => env.DB.prepare("UPDATE pit_calls SET ok = ?2 WHERE id = ?1").bind(row.id, ok).run();
  try {
    await SlackClient.fromEnv(env).postMessage(cfg.pit.channel!, `<@${userId}> you're needed in the pit.`);
  } catch (e) {
    console.error("pit call failed", e);
    // Without a clear no from Slack, they may have been pinged. `ok` stays NULL, so the wait before another call still holds.
    if (!(e instanceof SlackApiError) || MAYBE_POSTED.has(e.code))
      throw new ApiError(502, "slack_unsure", `Slack didn't answer, so ${who.name} may not have been called. Check Slack.`);
    await finish(0);
    throw new ApiError(502, "slack_failed", "Slack didn't accept the message. Check that the bot is in the pit channel.");
  }
  await finish(1);
  return { name: who.name };
}
