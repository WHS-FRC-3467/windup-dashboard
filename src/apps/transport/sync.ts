/**
 * Calendar -> transport_events. Lists every configured calendar over [now - 1d, now + transport.lookahead],
 * keeps events matching a transport rule (first rule wins), creates template buses for new ones,
 * moves template bus times when an event moves, and cancels events that vanish or are cancelled.
 * A cancelled event that comes back keeps its sign-ups: template bus times are recomputed if its
 * times changed meanwhile, and everyone signed up is told it is back on.
 * Events tracked by hand (rule_id NULL, POST /events) are kept even though no rule matches them.
 * Daily shuttles (rule.daily_shuttle) are kept in step with the event's days on every sync, except
 * what staff changed by hand: a shuttle they cancelled stays cancelled, fields they edited stay.
 */
import { DateTime } from "luxon";
import type { Env } from "../../env";
import type { AppConfig, TransportRule } from "../../config/schema";
import { parseDuration } from "../../config/schema";
import { listCalendarEvents, type CalendarEvent } from "../../google/calendar";
import { ruleMatches } from "../../google/matching";
import { isBlackoutEntry } from "../../jobs/blackout";
import { esc } from "../../slack/blocks";
import { formatShort, formatWhen } from "../../lib/time";
import { DAY, logTransport, ruleOf, type TEventRow, type VehicleRow } from "./db";
import { cancelVehicle, insertVehicle, staffEditedFields } from "./ops";
import { dmMany, dmQueue, eventLine } from "./notify";

export interface TransportSyncSummary {
  created: number;
  updated: number;
  moved: number;
  cancelled: number;
  failedCalendars: string[];
}

export function matchRule(cfg: AppConfig, ev: Pick<CalendarEvent, "calendarId" | "title" | "description">): TransportRule | null {
  return cfg.transport.rules.find((r) => ruleMatches(r.match, ev)) ?? null;
}

export function transportWindow(cfg: AppConfig, now: number): { timeMin: number; timeMax: number } {
  return { timeMin: now - DAY, timeMax: now + parseDuration(cfg.transport.lookahead) };
}

/** Upcoming calendar events in the transport window (all calendars, blackout entries skipped). Throws if a calendar fails. */
export async function listTransportCandidates(env: Env, cfg: AppConfig, now: number): Promise<CalendarEvent[]> {
  const { timeMin, timeMax } = transportWindow(cfg, now);
  const out: CalendarEvent[] = [];
  for (const cal of cfg.calendars) out.push(...(await listCalendarEvents(env, cal, timeMin, timeMax, cfg.timezone)));
  return out.filter((e) => e.status !== "cancelled" && !isBlackoutEntry(cfg, e));
}

/**
 * Departure / return times for a template bus. Timed events: start − before_start / end + after_end.
 * All-day events (start = local midnight, exclusive end): depart.all_day_at on the first day and
 * return.all_day_at on the last day, in cfg.timezone.
 */
export function templateTimes(
  cfg: AppConfig,
  templateId: string,
  ev: { start_at: number; end_at: number; all_day: number | boolean },
): { depart_at: number; return_at: number } | null {
  const t = cfg.transport.bus_templates.find((b) => b.id === templateId);
  if (!t) return null;
  if (ev.all_day) {
    const at = (ms: number, hhmm: string) => {
      const [h, m] = hhmm.split(":").map(Number);
      return DateTime.fromMillis(ms, { zone: cfg.timezone }).startOf("day").set({ hour: h, minute: m }).toMillis();
    };
    return { depart_at: at(ev.start_at, t.depart.all_day_at), return_at: at(ev.end_at - 1, t.return.all_day_at) };
  }
  return { depart_at: ev.start_at - parseDuration(t.depart.before_start), return_at: ev.end_at + parseDuration(t.return.after_end) };
}

/** Everyone with a ride or a car for the event: signups (seated or waiting), live offered cars, shuttle riders. */
export async function riderIds(env: Env, teventId: string): Promise<string[]> {
  const r = await env.DB.prepare(
    `SELECT user_id FROM transport_signups WHERE tevent_id = ?1
     UNION SELECT offered_by AS user_id FROM transport_vehicles WHERE tevent_id = ?1 AND offered_by IS NOT NULL AND status != 'cancelled'
     UNION SELECT r.user_id FROM transport_shuttle_riders r JOIN transport_vehicles v ON v.id = r.vehicle_id WHERE v.tevent_id = ?1 AND v.status != 'cancelled'`,
  )
    .bind(teventId)
    .all<{ user_id: string }>();
  return r.results.map((x) => x.user_id);
}

export async function cancelTEvent(env: Env, cfg: AppConfig, ev: TEventRow, now: number): Promise<void> {
  const r = await env.DB.prepare("UPDATE transport_events SET status = 'cancelled', updated_at = ?2 WHERE id = ?1 AND status != 'cancelled'").bind(ev.id, now).run();
  if (!r.meta.changes) return; // already cancelled: DM only once
  await logTransport(env, ev.id, null, "event_cancelled", "system");
  if (!ev.enabled) return;
  const users = await riderIds(env, ev.id);
  await dmMany(env, users, `❌ ${eventLine(cfg, ev)} has been cancelled, so your transport sign-up is cancelled too.`);
}

/**
 * An admin cancelled the linked attendance event: cancel its transport plan now rather than on the
 * next sync (which would do the same, see linked?.status above). Reinstating the attendance event
 * reinstates the plan on the next sync. DMs go through dm(), so none are sent while messages are off.
 */
export async function cancelLinkedTEvents(env: Env, cfg: AppConfig, eventId: string, now = Date.now()): Promise<number> {
  const rows = (await env.DB.prepare("SELECT * FROM transport_events WHERE event_id = ?1 AND status != 'cancelled'").bind(eventId).all<TEventRow>()).results;
  for (const r of rows) await cancelTEvent(env, cfg, r, now);
  return rows.length;
}

/** Create buses from templates (unknown template ids are skipped). */
export async function createTemplateBuses(env: Env, cfg: AppConfig, ev: TEventRow, templateIds: string[], now: number): Promise<void> {
  for (const tplId of templateIds) {
    const tpl = cfg.transport.bus_templates.find((b) => b.id === tplId);
    const times = templateTimes(cfg, tplId, ev);
    if (!tpl || !times) continue;
    const loc = cfg.transport.pickup_locations.find((l) => l.id === tpl.depart.location);
    await insertVehicle(
      env,
      ev,
      {
        kind: "bus",
        label: tpl.label,
        leg: "both",
        capacity: tpl.capacity,
        depart_at: times.depart_at,
        return_at: times.return_at,
        depart_location: loc?.name ?? null,
        notes: null,
        template_id: tpl.id,
        driver_kind: null,
        driver_user_id: null,
        driver_name: null,
        driver_phone: null,
        offered_by: null,
        status: "open",
        approved_by: "system",
        approved_at: now,
        created_by: "system",
      },
      now,
    );
  }
}

type BusTimes = Map<number, { depart_at: number; return_at: number }>;

/** Recompute the departure / return times of an event's template buses from its (new) times. */
async function moveTemplateBuses(env: Env, cfg: AppConfig, after: TEventRow, now: number): Promise<{ buses: VehicleRow[]; newTimes: BusTimes }> {
  const buses = (
    await env.DB.prepare("SELECT * FROM transport_vehicles WHERE tevent_id = ?1 AND template_id IS NOT NULL AND status != 'cancelled'").bind(after.id).all<VehicleRow>()
  ).results;
  const newTimes: BusTimes = new Map();
  const writes: D1PreparedStatement[] = [];
  for (const b of buses) {
    const t = templateTimes(cfg, b.template_id!, after);
    if (!t) continue;
    newTimes.set(b.id, t);
    writes.push(env.DB.prepare("UPDATE transport_vehicles SET depart_at = ?2, return_at = ?3, updated_at = ?4 WHERE id = ?1").bind(b.id, t.depart_at, t.return_at, now));
  }
  if (writes.length) await env.DB.batch(writes); // one subrequest however many buses (#36)
  return { buses, newTimes };
}

/** Per rider (signed up, or on an open shuttle): the "now leaves at" lines for their template buses (none = no bus of theirs moved). */
async function movedRideLines(env: Env, cfg: AppConfig, after: TEventRow, buses: VehicleRow[], newTimes: BusTimes): Promise<Map<string, string[]>> {
  const signups = (await env.DB.prepare("SELECT user_id, leg, vehicle_id FROM transport_signups WHERE tevent_id = ?1").bind(after.id).all<{
    user_id: string;
    leg: "to" | "from";
    vehicle_id: number | null;
  }>()).results;
  const byUser = new Map<string, string[]>();
  const shuttleRiders = (
    await env.DB.prepare(
      "SELECT DISTINCT r.user_id FROM transport_shuttle_riders r JOIN transport_vehicles v ON v.id = r.vehicle_id WHERE v.tevent_id = ?1 AND v.status = 'open'",
    )
      .bind(after.id)
      .all<{ user_id: string }>()
  ).results;
  for (const r of shuttleRiders) byUser.set(r.user_id, []);
  for (const s of signups) {
    const lines = byUser.get(s.user_id) ?? [];
    const t = s.vehicle_id ? newTimes.get(s.vehicle_id) : undefined;
    const bus = s.vehicle_id ? buses.find((b) => b.id === s.vehicle_id) : undefined;
    if (t && bus) {
      lines.push(
        s.leg === "to"
          ? `• Getting there: *${esc(bus.label)}* now leaves at ${formatShort(cfg.timezone, t.depart_at)}${bus.depart_location ? ` from ${esc(bus.depart_location)}` : ""}.`
          : `• Getting home: *${esc(bus.label)}* now leaves at ${formatShort(cfg.timezone, t.return_at)}.`,
      );
    }
    byUser.set(s.user_id, lines);
  }
  return byUser;
}

/** Event times moved: move template buses and tell everyone signed up. */
async function handleMove(env: Env, cfg: AppConfig, before: TEventRow, after: TEventRow, now: number): Promise<void> {
  const { buses, newTimes } = await moveTemplateBuses(env, cfg, after, now);
  await logTransport(env, after.id, null, "event_moved", "system", { from: [before.start_at, before.end_at], to: [after.start_at, after.end_at] });
  if (!after.enabled) return;
  const byUser = await movedRideLines(env, cfg, after, buses, newTimes);
  await dmQueue(
    env,
    [...byUser].map(([userId, lines]) => {
      const extra = lines.length ? `\n${lines.join("\n")}` : "\nCheck that your ride still works with the new time.";
      return { userId, text: `⏰ ${eventLine(cfg, after)} has moved (was ${formatWhen(cfg.timezone, before.start_at, before.end_at, !!before.all_day)}).${extra}` };
    }),
  );
}

/**
 * A cancelled event is back on. Its sign-ups and vehicles were kept, and riders were told their
 * sign-up was cancelled, so: if the event's times changed while it was cancelled, template buses
 * move exactly as in handleMove; then everyone signed up is told it is back on and their sign-up
 * still stands (with the new bus times when it moved). DMs go through dm(), so none while messages are off.
 */
async function handleReinstate(env: Env, cfg: AppConfig, before: TEventRow, after: TEventRow, moved: boolean, now: number): Promise<void> {
  let lines = new Map<string, string[]>();
  if (moved) {
    const { buses, newTimes } = await moveTemplateBuses(env, cfg, after, now);
    await logTransport(env, after.id, null, "event_moved", "system", { from: [before.start_at, before.end_at], to: [after.start_at, after.end_at] });
    if (after.enabled) lines = await movedRideLines(env, cfg, after, buses, newTimes);
  }
  await logTransport(env, after.id, null, "event_reinstated", "system", { moved });
  if (!after.enabled) return;
  // The same people cancelTEvent told.
  const users = new Set([...(await riderIds(env, after.id)), ...lines.keys()]);
  const back = `✅ ${eventLine(cfg, after)} is back on, and your transport sign-up still stands.`;
  await dmQueue(
    env,
    [...users].map((userId) => {
      if (!moved) return { userId, text: back };
      const mine = lines.get(userId) ?? [];
      const extra = mine.length ? `\n${mine.join("\n")}` : "\nCheck that your ride still works with the new time.";
      return { userId, text: `${back} It has moved (was ${formatWhen(cfg.timezone, before.start_at, before.end_at, !!before.all_day)}).${extra}` };
    }),
  );
}

export async function syncTransport(env: Env, cfg: AppConfig, now: number): Promise<TransportSyncSummary> {
  const summary: TransportSyncSummary = { created: 0, updated: 0, moved: 0, cancelled: 0, failedCalendars: [] };
  const { timeMin, timeMax } = transportWindow(cfg, now);
  for (const cal of cfg.calendars) {
    let events: CalendarEvent[];
    try {
      events = await listCalendarEvents(env, cal, timeMin, timeMax, cfg.timezone);
    } catch (e) {
      console.error(`transport sync: calendar ${cal} failed`, e);
      summary.failedCalendars.push(cal);
      continue;
    }
    const seen = new Set<string>();
    // One read per table for the whole calendar, not one per calendar event: every D1 call
    // counts toward the 50 subrequests a run may make, and a calendar has dozens of entries.
    const [trackedRows, linkedRows, shuttleRows] = await Promise.all([
      env.DB.prepare("SELECT * FROM transport_events WHERE calendar_id = ?1").bind(cal).all<TEventRow>(),
      env.DB.prepare("SELECT id, status, gcal_event_id FROM events WHERE calendar_id = ?1").bind(cal).all<{ id: string; status: string; gcal_event_id: string }>(),
      env.DB.prepare(
        "SELECT DISTINCT v.tevent_id FROM transport_vehicles v JOIN transport_events t ON t.id = v.tevent_id WHERE t.calendar_id = ?1 AND v.kind = 'shuttle'",
      )
        .bind(cal)
        .all<{ tevent_id: string }>(),
    ]);
    const trackedByGcal = new Map(trackedRows.results.map((r) => [r.gcal_event_id, r]));
    const linkedByGcal = new Map(linkedRows.results.map((r) => [r.gcal_event_id, { id: r.id, status: r.status }]));
    const hasShuttles = new Set(shuttleRows.results.map((r) => r.tevent_id));
    for (const ce of events) {
      if (isBlackoutEntry(cfg, ce)) continue;
      const existing = trackedByGcal.get(ce.id) ?? null;
      if (ce.status === "cancelled") {
        if (existing && existing.status !== "cancelled") {
          await cancelTEvent(env, cfg, existing, now);
          summary.cancelled++;
        }
        if (existing) seen.add(existing.id);
        continue;
      }
      const rule = matchRule(cfg, ce);
      if (!rule && !existing) continue;
      const linked = linkedByGcal.get(ce.id) ?? null;

      if (!existing) {
        const row = await insertTEvent(env, ce, rule!.id, linked, now);
        await createTemplateBuses(env, cfg, row, rule!.buses, now);
        await syncShuttles(env, cfg, row, now);
        await logTransport(env, row.id, null, "event_tracked", "system", { ruleId: rule!.id });
        seen.add(row.id);
        summary.created++;
        continue;
      }

      seen.add(existing.id);
      // Admin overrides (enabled, modes, deadline_at, locked) are kept.
      const moved = existing.start_at !== ce.start || existing.end_at !== ce.end;
      const after: TEventRow = {
        ...existing,
        // Tracked by hand: stays manual (no rule) even if a rule matches later.
        rule_id: existing.rule_id === null ? null : (rule?.id ?? existing.rule_id),
        event_id: linked?.id ?? existing.event_id,
        title: ce.title,
        location: ce.location,
        start_at: ce.start,
        end_at: ce.end,
        all_day: ce.allDay ? 1 : 0,
        change_note: moved ? `Times changed (was ${formatWhen(cfg.timezone, existing.start_at, existing.end_at, !!existing.all_day)})` : (existing.change_note ?? null),
      };
      const changed =
        moved ||
        after.rule_id !== existing.rule_id ||
        after.event_id !== existing.event_id ||
        after.title !== existing.title ||
        after.location !== existing.location ||
        after.all_day !== existing.all_day ||
        existing.status === "cancelled";
      if (linked?.status === "cancelled") {
        if (existing.status !== "cancelled") {
          await cancelTEvent(env, cfg, existing, now);
          summary.cancelled++;
        }
        continue;
      }
      if (!changed) {
        // Nothing changed: the shuttles need a look only if the rule runs one or the event has any.
        const shuttleRule = !!ruleOf(cfg, existing)?.daily_shuttle?.enabled;
        if (existing.status !== "cancelled" && (shuttleRule || hasShuttles.has(existing.id))) await syncShuttles(env, cfg, existing, now);
        continue;
      }
      await env.DB.prepare(
        `UPDATE transport_events SET rule_id = ?2, event_id = ?3, title = ?4, location = ?5, start_at = ?6, end_at = ?7, all_day = ?8,
           change_note = ?9, status = 'scheduled', updated_at = ?10 WHERE id = ?1`,
      )
        .bind(existing.id, after.rule_id, after.event_id, after.title, after.location, after.start_at, after.end_at, after.all_day, after.change_note, now)
        .run();
      summary.updated++;
      await syncShuttles(env, cfg, { ...after, status: "scheduled" }, now);
      if (existing.status === "cancelled") {
        await handleReinstate(env, cfg, existing, { ...after, status: "scheduled" }, moved, now);
        if (moved) summary.moved++;
      } else if (moved) {
        await handleMove(env, cfg, existing, { ...after, status: "scheduled" }, now);
        summary.moved++;
      }
    }
    // Tracked events in the window that vanished from the calendar.
    const tracked = (
      await env.DB.prepare("SELECT * FROM transport_events WHERE calendar_id = ?1 AND status = 'scheduled' AND start_at >= ?2 AND start_at < ?3")
        .bind(cal, timeMin, timeMax)
        .all<TEventRow>()
    ).results;
    for (const t of tracked) {
      if (seen.has(t.id)) continue;
      await cancelTEvent(env, cfg, t, now);
      summary.cancelled++;
    }
  }
  return summary;
}

/** Insert a transport_events row for a calendar event (ruleId null = tracked by hand). */
export async function insertTEvent(
  env: Env,
  ce: CalendarEvent,
  ruleId: string | null,
  linked: { id: string; status: string } | null,
  now: number,
): Promise<TEventRow> {
  const row: TEventRow = {
    id: crypto.randomUUID(),
    calendar_id: ce.calendarId,
    gcal_event_id: ce.id,
    rule_id: ruleId,
    event_id: linked?.id ?? null,
    title: ce.title,
    location: ce.location,
    start_at: ce.start,
    end_at: ce.end,
    all_day: ce.allDay ? 1 : 0,
    status: linked?.status === "cancelled" ? "cancelled" : "scheduled",
    enabled: 1,
    modes: null,
    deadline_at: null,
    locked: 0,
    announced_at: null,
    change_note: null,
    created_at: now,
    updated_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO transport_events (id, calendar_id, gcal_event_id, rule_id, event_id, title, location, start_at, end_at, all_day, status,
       enabled, modes, deadline_at, locked, announced_at, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 1, NULL, NULL, 0, NULL, ?12, ?12)`,
  )
    .bind(row.id, row.calendar_id, row.gcal_event_id, row.rule_id, row.event_id, row.title, row.location, row.start_at, row.end_at, row.all_day, row.status, now)
    .run();
  return row;
}

// ---------------------------------------------------------------------------
// Daily shuttles
// ---------------------------------------------------------------------------

/**
 * The local dates (YYYY-MM-DD, cfg.timezone) an event covers, when it spans two or more:
 * all-day events from the start date up to the day before the exclusive end; timed events every
 * local date they touch. Single-day events: [].
 */
export function shuttleDays(cfg: AppConfig, ev: Pick<TEventRow, "start_at" | "end_at">): string[] {
  const first = DateTime.fromMillis(ev.start_at, { zone: cfg.timezone }).startOf("day");
  const last = DateTime.fromMillis(Math.max(ev.start_at, ev.end_at - 1), { zone: cfg.timezone }).startOf("day");
  const days: string[] = [];
  for (let d = first; d <= last && days.length < 62; d = d.plus({ days: 1 })) days.push(d.toISODate()!);
  return days.length >= 2 ? days : [];
}

function atLocal(cfg: AppConfig, date: string, hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return DateTime.fromISO(date, { zone: cfg.timezone }).set({ hour: h, minute: m, second: 0, millisecond: 0 }).toMillis();
}

export function shuttleLabel(cfg: AppConfig, label: string, date: string): string {
  return `${label} · ${DateTime.fromISO(date, { zone: cfg.timezone }).toFormat("ccc LLL d")}`;
}

/**
 * Keep an event's daily shuttles in step with its days and rule.daily_shuttle: add missing days,
 * shift times / label / capacity, and cancel days no longer covered (their riders are told).
 * What staff did by hand is kept: a day's shuttle a staff member cancelled is not created again,
 * and the fields a staff member edited (staff_edited) are not overwritten from the rule.
 */
export async function syncShuttles(env: Env, cfg: AppConfig, ev: TEventRow, now: number): Promise<{ added: number; cancelled: number }> {
  const ds = ruleOf(cfg, ev)?.daily_shuttle;
  const want = ds?.enabled && ev.status === "scheduled" ? shuttleDays(cfg, ev) : [];
  const all = (await env.DB.prepare("SELECT * FROM transport_vehicles WHERE tevent_id = ?1 AND kind = 'shuttle' ORDER BY id").bind(ev.id).all<VehicleRow>()).results;
  const existing = all.filter((v) => v.status !== "cancelled");
  // Days whose shuttle a staff member cancelled (cancelled_by is an email; the sync cancels as "system").
  const staffCancelled = new Set(all.filter((v) => v.status === "cancelled" && v.cancelled_by && v.cancelled_by !== "system").map((v) => v.service_date ?? ""));
  let added = 0;
  let cancelled = 0;
  const have = new Set<string>();
  for (const v of existing) {
    const date = v.service_date ?? "";
    if (!ds || !want.includes(date) || have.has(date)) {
      const riders = await cancelVehicle(env, v, { id: "system", staff: true }, now);
      cancelled++;
      if (ev.enabled) await dmMany(env, riders, `❌ *${esc(v.label)}* for ${eventLine(cfg, ev)} is cancelled: the event no longer runs that day.`);
      continue;
    }
    have.add(date);
    const keep = staffEditedFields(v);
    const next = {
      label: keep.includes("label") ? v.label : shuttleLabel(cfg, ds.label, date),
      capacity: keep.includes("capacity") ? v.capacity : ds.capacity,
      depart_at: keep.includes("depart_at") ? v.depart_at : atLocal(cfg, date, ds.depart_at),
      return_at: keep.includes("return_at") ? v.return_at : atLocal(cfg, date, ds.return_at),
      depart_location: keep.includes("depart_location") ? v.depart_location : ds.from,
    };
    if (
      next.label !== v.label ||
      next.capacity !== v.capacity ||
      next.depart_at !== v.depart_at ||
      next.return_at !== v.return_at ||
      next.depart_location !== v.depart_location
    ) {
      await env.DB.prepare("UPDATE transport_vehicles SET label = ?2, capacity = ?3, depart_at = ?4, return_at = ?5, depart_location = ?6, updated_at = ?7 WHERE id = ?1")
        .bind(v.id, next.label, next.capacity, next.depart_at, next.return_at, next.depart_location, now)
        .run();
    }
  }
  if (ds) {
    for (const date of want) {
      if (have.has(date) || staffCancelled.has(date)) continue;
      await insertVehicle(
        env,
        ev,
        {
          kind: "shuttle",
          label: shuttleLabel(cfg, ds.label, date),
          leg: "both",
          capacity: ds.capacity,
          depart_at: atLocal(cfg, date, ds.depart_at),
          return_at: atLocal(cfg, date, ds.return_at),
          depart_location: ds.from,
          notes: null,
          template_id: null,
          driver_kind: null,
          driver_user_id: null,
          driver_name: null,
          driver_phone: null,
          offered_by: null,
          status: "open",
          approved_by: "system",
          approved_at: now,
          created_by: "system",
          service_date: date,
        },
        now,
      );
      added++;
    }
  }
  if (added || cancelled) await logTransport(env, ev.id, null, "shuttles_synced", "system", { added, cancelled });
  return { added, cancelled };
}
