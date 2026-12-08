/**
 * Windup Transport cron jobs (run every 5-minute tick when the app is on; each dedupes itself
 * with job_runs) and the RSVP hook.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { parseDuration } from "../../config/schema";
import { getConfig } from "../../config/load";
import { jobRan, recordJob } from "../../jobs/jobRuns";
import { esc } from "../../slack/blocks";
import { formatShort } from "../../lib/time";
import { loadUsers } from "../../api/data";
import type { AppJob, RsvpChange } from "../types";
import { MODE_LABELS, type Leg } from "./types";
import {
  chaperoneLimits,
  type VehicleRow,
  deadlineOf,
  eventContexts,
  groupRows,
  isClosed,
  LEGS,
  managerEmailsWithGroups,
  noAnswerFor,
  ruleOf,
  requireSlipOf,
  selectIn,
  slackIdForEmail,
  type SignupRow,
  type TEventRow,
} from "./db";
import { isSeated, loadEventsData, person, seatedOn, type EventData } from "./board";
import { cancelVehicle, notifyPromoted, removeShuttleRides, removeSignups } from "./ops";
import { syncTransport } from "./sync";
import { ACTION_CHAPERONE, dm, dmMany, eventLine, legName, signupPrompt } from "./notify";

const SYNC_EVERY_MS = 15 * 60_000;

async function upcoming(env: Env, now: number, extra = ""): Promise<TEventRow[]> {
  return (
    await env.DB.prepare(`SELECT * FROM transport_events WHERE enabled = 1 AND status = 'scheduled' AND start_at > ?1 ${extra} ORDER BY start_at`)
      .bind(now)
      .all<TEventRow>()
  ).results;
}

/**
 * Per event: roster students who haven't declined and have no answer for at least one leg.
 * A fixed number of statements however many events there are.
 */
async function unansweredByEvent(env: Env, cfg: AppConfig, evs: TEventRow[]): Promise<Map<string, string[]>> {
  if (!evs.length) return new Map();
  const [contexts, signups] = await Promise.all([
    eventContexts(env, cfg, evs),
    selectIn<SignupRow>(
      env,
      evs.map((e) => e.id),
      (ph) => `SELECT * FROM transport_signups WHERE tevent_id IN (${ph})`,
    ),
  ]);
  const signupsBy = groupRows(signups, (s) => s.tevent_id);
  return new Map(evs.map((ev) => [ev.id, [...new Set(LEGS.flatMap((l) => noAnswerFor(contexts.get(ev.id)!, signupsBy.get(ev.id) ?? [], l)))]]));
}

/** DM roster students once when an event's sign-ups are open. */
export async function runAnnounce(env: Env, cfg: AppConfig, now: number): Promise<number> {
  let sent = 0;
  const open = (await upcoming(env, now, "AND announced_at IS NULL")).filter((ev) => !isClosed(cfg, ev, now));
  const unanswered = await unansweredByEvent(env, cfg, open);
  for (const ev of open) {
    const r = await env.DB.prepare("UPDATE transport_events SET announced_at = ?2 WHERE id = ?1 AND announced_at IS NULL").bind(ev.id, now).run();
    if (!r.meta.changes) continue;
    const msg = signupPrompt(env, cfg, ev, `Transport sign-ups are open (until ${formatShort(cfg.timezone, deadlineOf(cfg, ev))}).`);
    for (const u of unanswered.get(ev.id) ?? []) if (await dm(env, u, msg.text, msg.blocks)) sent++;
  }
  return sent;
}

/** Reminders at rule.reminders offsets before the deadline, to roster students without an answer. Each fires once. */
export async function runReminders(env: Env, cfg: AppConfig, now: number): Promise<number> {
  let sent = 0;
  // First find the events with a reminder that hasn't gone out, then read who hasn't answered for all of them at once.
  const fresh: { ev: TEventRow; deadline: number; keys: string[] }[] = [];
  for (const ev of await upcoming(env, now)) {
    const rule = ruleOf(cfg, ev);
    if (!rule || !rule.reminders.length || isClosed(cfg, ev, now)) continue;
    const deadline = deadlineOf(cfg, ev);
    // All reminders that are due; only the latest one is sent (no burst when an event is tracked late).
    const due = rule.reminders.filter((r) => now >= deadline - parseDuration(r.before));
    const keys: string[] = [];
    for (const r of due) {
      const key = `transport_reminder:${ev.id}:${r.before}`;
      if (!(await jobRan(env, "transport-reminders", key))) keys.push(key);
    }
    if (keys.length) fresh.push({ ev, deadline, keys });
  }
  const unanswered = await unansweredByEvent(
    env,
    cfg,
    fresh.map((f) => f.ev),
  );
  for (const { ev, deadline, keys } of fresh) {
    for (const key of keys) await recordJob(env, "transport-reminders", key, now);
    const msg = signupPrompt(env, cfg, ev, `⏰ Reminder: transport sign-ups close ${formatShort(cfg.timezone, deadline)}.`);
    for (const u of unanswered.get(ev.id) ?? []) if (await dm(env, u, msg.text, msg.blocks)) sent++;
  }
  return sent;
}

function rideLines(cfg: AppConfig, d: EventData, userId: string): string[] {
  const lines: string[] = [];
  for (const leg of LEGS) {
    const s = d.signups.find((x) => x.user_id === userId && x.leg === leg);
    if (!s) {
      lines.push(`• ${cap(legName(leg))}: _no answer yet_`);
      continue;
    }
    const v = s.vehicle_id ? d.vehicles.find((x) => x.id === s.vehicle_id) : undefined;
    if (v && !isSeated(s)) {
      lines.push(`• ${cap(legName(leg))}: _on the waiting list for *${esc(v.label)}*_ (no seat yet)`);
      continue;
    }
    if (!v) {
      lines.push(`• ${cap(legName(leg))}: ${MODE_LABELS[s.mode]}${s.note ? ` (${esc(s.note)})` : ""}`);
      continue;
    }
    lines.push(`• ${cap(legName(leg))}: ${rideText(cfg, d, v.id, leg, userId)}`);
  }
  return lines;
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);

function rideText(cfg: AppConfig, d: EventData, vehicleId: number, leg: Leg, userId: string): string {
  const v = d.vehicles.find((x) => x.id === vehicleId)!;
  const at = leg === "to" ? v.depart_at : v.return_at;
  const parts = [`*${esc(v.label)}*`];
  if (at) parts.push(`leaves ${formatShort(cfg.timezone, at)}`);
  if (leg === "to" && v.depart_location) parts.push(`from ${esc(v.depart_location)}`);
  if (v.kind === "bus") {
    const ch = d.chaperones.filter((c) => c.vehicle_id === v.id);
    for (const c of ch) {
      const p = d.profiles.get(c.person.toLowerCase());
      const phone = c.phone ?? p?.phone;
      parts.push(`chaperone ${esc(c.name ?? p?.name ?? c.person)}${phone ? ` ${esc(phone)}` : ""}`);
    }
  } else if (v.driver_user_id !== userId) {
    const name = v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : "driver");
    parts.push(`driver ${esc(name)}${v.driver_phone ? ` ${esc(v.driver_phone)}` : ""}`);
  }
  const others = seatedOn(d.signups, v.id, leg)
    .filter((s) => s.user_id !== userId && s.user_id !== v.driver_user_id)
    .map((s) => esc(person(d, s.user_id).name));
  if (others.length) parts.push(`with ${others.join(", ")}`);
  return parts.join(", ");
}

/** ~18:00 local the evening before: each rider/driver gets their ride summary; chaperones get theirs. */
export async function runTomorrow(env: Env, cfg: AppConfig, now: number): Promise<number> {
  const local = DateTime.fromMillis(now, { zone: cfg.timezone });
  if (local.hour < 18) return 0;
  const tomorrow = local.plus({ days: 1 }).toISODate();
  let sent = 0;
  const due: TEventRow[] = [];
  for (const ev of await upcoming(env, now, `AND start_at < ${Math.floor(now + 2 * 86_400_000)}`)) {
    if (DateTime.fromMillis(ev.start_at, { zone: cfg.timezone }).toISODate() !== tomorrow) continue;
    if (!(await jobRan(env, "transport-tomorrow", `transport_tomorrow:${ev.id}`))) due.push(ev);
  }
  for (const d of await loadEventsData(env, cfg, due)) {
    const { ev } = d;
    await recordJob(env, "transport-tomorrow", `transport_tomorrow:${ev.id}`, now);
    const users = new Set(d.signups.map((s) => s.user_id));
    for (const v of d.vehicles) if (v.status !== "cancelled" && v.offered_by) users.add(v.offered_by);
    const slipWarn = requireSlipOf(cfg, ev);
    for (const u of users) {
      const slip = d.ctx.slipFor(u);
      const warn = slipWarn && slip !== "verified" && slip !== "not_required" ? "\n⚠️ Your permission slip hasn't been verified yet. Bring a signed paper copy or upload it today." : "";
      if (await dm(env, u, `🚌 Your ride for ${eventLine(cfg, ev)} tomorrow:\n${rideLines(cfg, d, u).join("\n")}${warn}`)) sent++;
    }
    // Chaperones: the bus manifest.
    for (const c of d.chaperones) {
      const v = d.vehicles.find((x) => x.id === c.vehicle_id);
      if (!v || v.status !== "open") continue;
      const sid = await slackIdForEmail(env, c.person);
      if (!sid) continue;
      const legs = LEGS.map((leg) => {
        const riders = seatedOn(d.signups, v.id, leg).map((s) => {
          const p = person(d, s.user_id);
          return `${esc(p.name)}${p.slip === "verified" || p.slip === "not_required" ? "" : " (slip not verified)"}`;
        });
        const at = leg === "to" ? v.depart_at : v.return_at;
        return `• ${cap(legName(leg))}${at ? ` (leaves ${formatShort(cfg.timezone, at)})` : ""}: ${riders.length ? riders.join(", ") : "no riders"}`;
      });
      if (await dm(env, sid, `🧭 You're chaperoning *${esc(v.label)}* for ${eventLine(cfg, ev)} tomorrow.\n${legs.join("\n")}`)) sent++;
    }
  }
  sent += await runShuttleTomorrow(env, cfg, tomorrow!);
  return sent;
}

/** Each daily shuttle's riders get a DM the evening before its day (once per shuttle). */
async function runShuttleTomorrow(env: Env, cfg: AppConfig, tomorrow: string): Promise<number> {
  let sent = 0;
  const shuttles = (
    await env.DB.prepare(
      `SELECT v.* FROM transport_vehicles v JOIN transport_events e ON e.id = v.tevent_id
       WHERE v.kind = 'shuttle' AND v.status = 'open' AND v.service_date = ?1 AND e.enabled = 1 AND e.status = 'scheduled' ORDER BY v.id`,
    )
      .bind(tomorrow)
      .all<VehicleRow>()
  ).results;
  for (const v of shuttles) {
    const key = `transport_shuttle_tomorrow:${v.id}`;
    if (await jobRan(env, "transport-tomorrow", key)) continue;
    await recordJob(env, "transport-tomorrow", key, Date.now());
    const ev = (await env.DB.prepare("SELECT * FROM transport_events WHERE id = ?1").bind(v.tevent_id).first<TEventRow>())!;
    const riders = (await env.DB.prepare("SELECT user_id FROM transport_shuttle_riders WHERE vehicle_id = ?1").bind(v.id).all<{ user_id: string }>()).results;
    const parts = [`*${esc(v.label)}*`];
    if (v.depart_at) parts.push(`leaves ${v.depart_location ? `${esc(v.depart_location)} ` : ""}at ${formatShort(cfg.timezone, v.depart_at)}`);
    if (v.return_at) parts.push(`heads back at ${formatShort(cfg.timezone, v.return_at)}`);
    for (const r of riders) if (await dm(env, r.user_id, `🚐 Your shuttle tomorrow for ${eventLine(cfg, ev)}: ${parts.join(", ")}.`)) sent++;
  }
  return sent;
}

/** ~3 days before: DM admins + coordinators about buses below chaperones.min, with a Chaperone button. */
export async function runChaperoneCheck(env: Env, cfg: AppConfig, now: number): Promise<number> {
  let sent = 0;
  const due: TEventRow[] = [];
  for (const ev of await upcoming(env, now, `AND start_at <= ${Math.floor(now + 3 * 86_400_000)}`)) {
    if (!(await jobRan(env, "transport-chaperone-check", `transport_chaperones:${ev.id}`))) due.push(ev);
  }
  // Looked up once, and only when a bus is short: admins through Google Groups can cost Google calls.
  let managers: string[] | null = null;
  for (const d of await loadEventsData(env, cfg, due)) {
    const { ev } = d;
    await recordJob(env, "transport-chaperone-check", `transport_chaperones:${ev.id}`, now);
    const short = d.vehicles.filter(
      (v) => v.kind === "bus" && v.status === "open" && d.chaperones.filter((c) => c.vehicle_id === v.id).length < chaperoneLimits(cfg, v).min,
    );
    if (!short.length) continue;
    const text = `🧭 ${eventLine(cfg, ev)} needs chaperones: ${short.map((v) => `*${esc(v.label)}*`).join(", ")}.`;
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text } },
      {
        type: "actions",
        elements: short.slice(0, 20).map((v) => ({
          type: "button",
          action_id: ACTION_CHAPERONE,
          value: String(v.id),
          text: { type: "plain_text", text: `Chaperone ${v.label}`.slice(0, 75), emoji: true },
        })),
      },
    ];
    managers ??= await managerEmailsWithGroups(env, cfg);
    for (const e of managers) {
      const sid = await slackIdForEmail(env, e);
      if (sid && (await dm(env, sid, text, blocks))) sent++;
    }
  }
  return sent;
}

export const transportJobs: AppJob[] = [
  {
    name: "transport-sync",
    needsConfig: true,
    async run({ env, cfg, now }) {
      const key = String(Math.floor(now.getTime() / SYNC_EVERY_MS));
      if (await jobRan(env, "transport-sync", key)) return;
      await recordJob(env, "transport-sync", key, now.getTime());
      await syncTransport(env, cfg!, now.getTime());
    },
  },
  // Message jobs are skipped entirely while transport.send_messages is off, so nothing is marked as
  // sent and announcements / reminders still go out once messages are switched on.
  { name: "transport-announce", needsConfig: true, run: async ({ env, cfg, now }) => void (cfg!.transport.send_messages && (await runAnnounce(env, cfg!, now.getTime()))) },
  { name: "transport-reminders", needsConfig: true, run: async ({ env, cfg, now }) => void (cfg!.transport.send_messages && (await runReminders(env, cfg!, now.getTime()))) },
  { name: "transport-tomorrow", needsConfig: true, run: async ({ env, cfg, now }) => void (cfg!.transport.send_messages && (await runTomorrow(env, cfg!, now.getTime()))) },
  { name: "transport-chaperone-check", needsConfig: true, run: async ({ env, cfg, now }) => void (cfg!.transport.send_messages && (await runChaperoneCheck(env, cfg!, now.getTime()))) },
];

/** RSVP changed in Windup Attendance. */
export async function onRsvpChange(env: Env, change: RsvpChange): Promise<void> {
  const cfg = await getConfig(env);
  const events = (await env.DB.prepare("SELECT * FROM transport_events WHERE event_id = ?1 AND enabled = 1 AND status = 'scheduled'").bind(change.eventId).all<TEventRow>())
    .results;
  let name: string | null = null;
  for (const ev of events) {
    if (change.status === "not_attending") {
      const system = { id: "system", staff: true };
      // Cars this student offered are cancelled; their riders are told (nobody is promoted into a cancelled car).
      const cars = (
        await env.DB.prepare("SELECT * FROM transport_vehicles WHERE tevent_id = ?1 AND offered_by = ?2 AND status != 'cancelled'").bind(ev.id, change.userId).all<VehicleRow>()
      ).results;
      for (const car of cars) {
        const riders = (await cancelVehicle(env, car, system)).filter((u) => u !== change.userId);
        await dmMany(env, riders, `❌ *${esc(car.label)}* for ${eventLine(cfg, ev)} was cancelled because the student who offered it isn't going. Please pick another ride.`);
      }
      const { rows: removed, promoted } = await removeSignups(env, ev, change.userId, system);
      await removeShuttleRides(env, ev, change.userId, system);
      const vids = [...new Set(removed.filter((r) => isSeated(r)).map((r) => r.vehicle_id).filter((x): x is number => x !== null))];
      name ??= (await loadUsers(env, [change.userId]))(change.userId).name;
      for (const vid of vids) {
        const v = await env.DB.prepare("SELECT * FROM transport_vehicles WHERE id = ?1").bind(vid).first<VehicleRow>();
        if (!v || v.kind !== "car" || v.status === "cancelled") continue;
        const driver = v.driver_user_id ?? v.offered_by;
        if (driver && driver !== change.userId) await dm(env, driver, `🚗 ${esc(name)} won't be at ${eventLine(cfg, ev)}, so they've been taken off *${esc(v.label)}*. A seat is free again.`);
      }
      await notifyPromoted(env, cfg, ev, promoted);
    } else if (change.status === "attending" && !isClosed(cfg, ev)) {
      // Already has a ride (e.g. picking it is what marked them attending): no prompt.
      const has = await env.DB.prepare(
        `SELECT 1 AS x FROM transport_signups WHERE tevent_id = ?1 AND user_id = ?2
         UNION ALL SELECT 1 FROM transport_shuttle_riders r JOIN transport_vehicles v ON v.id = r.vehicle_id WHERE v.tevent_id = ?1 AND r.user_id = ?2
         LIMIT 1`,
      )
        .bind(ev.id, change.userId)
        .first();
      if (has) continue;
      const msg = signupPrompt(env, cfg, ev);
      await dm(env, change.userId, msg.text, msg.blocks);
    }
  }
}

