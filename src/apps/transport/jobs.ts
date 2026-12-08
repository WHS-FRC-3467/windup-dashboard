/**
 * Windup Transport cron jobs (run every 5-minute tick when the app is on; each dedupes itself
 * with job_runs) and the RSVP hook.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { parseDuration } from "../../config/schema";
import { getConfig } from "../../config/load";
import { jobRan, jobsRan, recordJob, recordJobs } from "../../jobs/jobRuns";
import { esc } from "../../slack/blocks";
import { formatShort } from "../../lib/time";
import { loadUsers } from "../../api/data";
import type { AppJob, RsvpChange } from "../types";
import { MODE_LABELS, type Leg } from "./types";
import {
  chaperoneLimits,
  type VehicleRow,
  deadlineOf,
  eventContext,
  eventContexts,
  groupRows,
  isClosed,
  LEGS,
  managerEmailsWithGroups,
  noAnswerFor,
  ruleOf,
  requireSlipOf,
  selectIn,
  slackIdsForEmails,
  type SignupRow,
  type TEventRow,
} from "./db";
import { isSeated, loadEventsData, person, seatedOn, type EventData } from "./board";
import { cancelVehicle, notifyPromoted, removeShuttleRides, removeSignups } from "./ops";
import { syncTransport } from "./sync";
import { ACTION_CHAPERONE, dm, dmMany, dmQueue, eventLine, legName, signupPrompt, type TransportDm } from "./notify";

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
  const open = (await upcoming(env, now, "AND announced_at IS NULL")).filter((ev) => !isClosed(cfg, ev, now));
  if (!open.length) return 0;
  const unanswered = await unansweredByEvent(env, cfg, open);
  // Claimed first, in one batch; an event another run claimed meanwhile is skipped.
  const claimed = await env.DB.batch(open.map((ev) => env.DB.prepare("UPDATE transport_events SET announced_at = ?2 WHERE id = ?1 AND announced_at IS NULL").bind(ev.id, now)));
  const dms: TransportDm[] = [];
  open.forEach((ev, i) => {
    if (!claimed[i]?.meta?.changes) return;
    const msg = signupPrompt(env, cfg, ev, `Transport sign-ups are open (until ${formatShort(cfg.timezone, deadlineOf(cfg, ev))}).`);
    for (const userId of unanswered.get(ev.id) ?? []) dms.push({ userId, ...msg });
  });
  return dmQueue(env, dms);
}

/** Reminders at rule.reminders offsets before the deadline, to roster students without an answer. Each fires once. */
export async function runReminders(env: Env, cfg: AppConfig, now: number): Promise<number> {
  // First find the events with a reminder that hasn't gone out, then read who hasn't answered for all of them at once.
  const candidates: { ev: TEventRow; deadline: number; keys: string[] }[] = [];
  for (const ev of await upcoming(env, now)) {
    const rule = ruleOf(cfg, ev);
    if (!rule || !rule.reminders.length || isClosed(cfg, ev, now)) continue;
    const deadline = deadlineOf(cfg, ev);
    // All reminders that are due; only the latest one is sent (no burst when an event is tracked late).
    const due = rule.reminders.filter((r) => now >= deadline - parseDuration(r.before));
    if (due.length) candidates.push({ ev, deadline, keys: due.map((r) => `transport_reminder:${ev.id}:${r.before}`) });
  }
  const ran = await jobsRan(
    env,
    "transport-reminders",
    candidates.flatMap((c) => c.keys),
  );
  const fresh = candidates.map((c) => ({ ...c, keys: c.keys.filter((k) => !ran.has(k)) })).filter((c) => c.keys.length);
  if (!fresh.length) return 0;
  const unanswered = await unansweredByEvent(
    env,
    cfg,
    fresh.map((f) => f.ev),
  );
  await recordJobs(
    env,
    "transport-reminders",
    fresh.flatMap((f) => f.keys),
    now,
  );
  const dms: TransportDm[] = [];
  for (const { ev, deadline } of fresh) {
    const msg = signupPrompt(env, cfg, ev, `⏰ Reminder: transport sign-ups close ${formatShort(cfg.timezone, deadline)}.`);
    for (const userId of unanswered.get(ev.id) ?? []) dms.push({ userId, ...msg });
  }
  return dmQueue(env, dms);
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
  const key = (ev: TEventRow) => `transport_tomorrow:${ev.id}`;
  const forTomorrow = (await upcoming(env, now, `AND start_at < ${Math.floor(now + 2 * 86_400_000)}`)).filter(
    (ev) => DateTime.fromMillis(ev.start_at, { zone: cfg.timezone }).toISODate() === tomorrow,
  );
  const ran = await jobsRan(env, "transport-tomorrow", forTomorrow.map(key));
  const due = forTomorrow.filter((ev) => !ran.has(key(ev)));
  const data = await loadEventsData(env, cfg, due);
  await recordJobs(env, "transport-tomorrow", due.map(key), now);
  const chaperoneIds = await slackIdsForEmails(
    env,
    data.flatMap((d) => d.chaperones.map((c) => c.person)),
  );
  const dms: TransportDm[] = [];
  for (const d of data) {
    const { ev } = d;
    const users = new Set(d.signups.map((s) => s.user_id));
    for (const v of d.vehicles) if (v.status !== "cancelled" && v.offered_by) users.add(v.offered_by);
    const slipWarn = requireSlipOf(cfg, ev);
    for (const u of users) {
      const slip = d.ctx.slipFor(u);
      const warn = slipWarn && slip !== "verified" && slip !== "not_required" ? "\n⚠️ Your permission slip hasn't been verified yet. Bring a signed paper copy or upload it today." : "";
      dms.push({ userId: u, text: `🚌 Your ride for ${eventLine(cfg, ev)} tomorrow:\n${rideLines(cfg, d, u).join("\n")}${warn}` });
    }
    // Chaperones: the bus manifest.
    for (const c of d.chaperones) {
      const v = d.vehicles.find((x) => x.id === c.vehicle_id);
      if (!v || v.status !== "open") continue;
      const sid = chaperoneIds.get(c.person.toLowerCase());
      if (!sid) continue;
      const legs = LEGS.map((leg) => {
        const riders = seatedOn(d.signups, v.id, leg).map((s) => {
          const p = person(d, s.user_id);
          return `${esc(p.name)}${p.slip === "verified" || p.slip === "not_required" ? "" : " (slip not verified)"}`;
        });
        const at = leg === "to" ? v.depart_at : v.return_at;
        return `• ${cap(legName(leg))}${at ? ` (leaves ${formatShort(cfg.timezone, at)})` : ""}: ${riders.length ? riders.join(", ") : "no riders"}`;
      });
      dms.push({ userId: sid, text: `🧭 You're chaperoning *${esc(v.label)}* for ${eventLine(cfg, ev)} tomorrow.\n${legs.join("\n")}` });
    }
  }
  return (await dmQueue(env, dms)) + (await runShuttleTomorrow(env, cfg, tomorrow!, now));
}

/** Each daily shuttle's riders get a DM the evening before its day (once per shuttle). A fixed number of statements (#36). */
async function runShuttleTomorrow(env: Env, cfg: AppConfig, tomorrow: string, now: number): Promise<number> {
  const key = (v: VehicleRow) => `transport_shuttle_tomorrow:${v.id}`;
  const all = (
    await env.DB.prepare(
      `SELECT v.* FROM transport_vehicles v JOIN transport_events e ON e.id = v.tevent_id
       WHERE v.kind = 'shuttle' AND v.status = 'open' AND v.service_date = ?1 AND e.enabled = 1 AND e.status = 'scheduled' ORDER BY v.id`,
    )
      .bind(tomorrow)
      .all<VehicleRow>()
  ).results;
  const ran = await jobsRan(env, "transport-tomorrow", all.map(key));
  const shuttles = all.filter((v) => !ran.has(key(v)));
  if (!shuttles.length) return 0;
  const [events, riders] = await Promise.all([
    selectIn<TEventRow>(
      env,
      shuttles.map((v) => v.tevent_id),
      (ph) => `SELECT * FROM transport_events WHERE id IN (${ph})`,
    ),
    selectIn<{ vehicle_id: number; user_id: string }>(
      env,
      shuttles.map((v) => v.id),
      (ph) => `SELECT vehicle_id, user_id FROM transport_shuttle_riders WHERE vehicle_id IN (${ph}) ORDER BY rowid`,
    ),
  ]);
  await recordJobs(env, "transport-tomorrow", shuttles.map(key), now);
  const eventBy = new Map(events.map((e) => [e.id, e]));
  const ridersBy = groupRows(riders, (r) => r.vehicle_id);
  const dms: TransportDm[] = [];
  for (const v of shuttles) {
    const ev = eventBy.get(v.tevent_id);
    if (!ev) continue;
    const parts = [`*${esc(v.label)}*`];
    if (v.depart_at) parts.push(`leaves ${v.depart_location ? `${esc(v.depart_location)} ` : ""}at ${formatShort(cfg.timezone, v.depart_at)}`);
    if (v.return_at) parts.push(`heads back at ${formatShort(cfg.timezone, v.return_at)}`);
    for (const r of ridersBy.get(v.id) ?? []) dms.push({ userId: r.user_id, text: `🚐 Your shuttle tomorrow for ${eventLine(cfg, ev)}: ${parts.join(", ")}.` });
  }
  return dmQueue(env, dms);
}

const CHAPERONE_JOB = "transport-chaperone-check";

/**
 * From 3 days before: DM admins + coordinators when a bus is below chaperones.min, with a Chaperone
 * button. Checked on every tick; each bus alerts once per shortage (job key per bus), and a bus that
 * gets enough chaperones is re-armed (its key is deleted), so losing one again alerts again.
 * A fixed number of D1 round trips however many events and buses (#36).
 */
export async function runChaperoneCheck(env: Env, cfg: AppConfig, now: number): Promise<number> {
  const soon = await upcoming(env, now, `AND start_at <= ${Math.floor(now + 3 * 86_400_000)}`);
  if (!soon.length) return 0;
  const buses = await selectIn<VehicleRow & { chaperone_count: number }>(
    env,
    soon.map((e) => e.id),
    (ph) =>
      `SELECT v.*, (SELECT COUNT(*) FROM transport_chaperones c WHERE c.vehicle_id = v.id) AS chaperone_count
       FROM transport_vehicles v WHERE v.kind = 'bus' AND v.status = 'open' AND v.tevent_id IN (${ph}) ORDER BY v.id`,
  );
  const key = (v: VehicleRow) => `transport_chaperones:${v.tevent_id}:${v.id}`;
  const ran = await jobsRan(env, CHAPERONE_JOB, buses.map(key));
  const isShort = (v: VehicleRow & { chaperone_count: number }) => v.chaperone_count < chaperoneLimits(cfg, v).min;
  const fresh = buses.filter((v) => isShort(v) && !ran.has(key(v)));
  const rearm = buses.filter((v) => !isShort(v) && ran.has(key(v))).map(key);
  if (rearm.length) {
    await env.DB.prepare(`DELETE FROM job_runs WHERE job = ?1 AND run_key IN (SELECT value FROM json_each(?2))`).bind(CHAPERONE_JOB, JSON.stringify(rearm)).run();
  }
  if (!fresh.length) return 0;
  await recordJobs(env, CHAPERONE_JOB, fresh.map(key), now);
  const freshEvents = new Set(fresh.map((v) => v.tevent_id));
  // Looked up once, and only when a bus is short: admins through Google Groups can cost Google calls.
  let managers: string[] | null = null;
  const dms: TransportDm[] = [];
  for (const ev of soon) {
    if (!freshEvents.has(ev.id)) continue;
    // Every bus of the event that is short now (a new shortage on one bus lists the others too).
    const short = buses.filter((v) => v.tevent_id === ev.id && isShort(v));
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
    managers ??= [...new Set((await slackIdsForEmails(env, await managerEmailsWithGroups(env, cfg))).values())];
    for (const userId of managers) dms.push({ userId, text, blocks });
  }
  return dmQueue(env, dms);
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
      // Already prompted: once an event is announced, roster students got the announcement (and the
      // reminders) unless they had declined; only someone coming back from "not attending" (whose
      // rides were removed then) or off the roster is prompted here.
      if (ev.announced_at !== null && change.previous !== "not_attending" && (await eventContext(env, cfg, ev)).roster.has(change.userId)) continue;
      const msg = signupPrompt(env, cfg, ev);
      await dm(env, change.userId, msg.text, msg.blocks);
    }
  }
}

