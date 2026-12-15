/**
 * Student API (Sign in with Slack), mounted at /api/student. Every route reads only the
 * signed-in student's own data (c.get("slackUser").userId).
 *   GET  /api/student/overview          my upcoming and recent events, RSVPs, slips, check-ins, hours
 *   POST /api/student/events/:id/rsvp   { status } answer from the dashboard (same rules as Slack)
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, Env } from "../env";
import type { AppConfig } from "../config/schema";
import { eventTypeById } from "../config/schema";
import { getConfig } from "../config/load";
import { requireStudent } from "../auth/session";
import { effectiveLockTime, getEvent, isLocked, recordRsvp } from "../db/rsvp";
import type { CheckinRow, EventRow, ResponseRow, SlipRow } from "../db/types";
import { getExpectedResponders, slipRequiredFor } from "../slack/roster";
import { slipDeadline } from "../slips/index";
import { slipFormFor, slipFormUrl } from "../slips/form";
import { afterRsvpChange } from "../slack/rsvpClick";
import { hoursCategory } from "../lib/hours";
import { checkinInfo, DAY_MS, loadUsers, typeName } from "./data";
import { personWithProgress } from "./review";
import { jsonBody, jsonErrorHandler, notFound, sameOriginOnly } from "./http";
import type { StudentEvent, StudentOverview, StudentRsvpResult } from "./types";

export const studentRoutes = new Hono<AppEnv>();
studentRoutes.onError(jsonErrorHandler);
studentRoutes.use("*", sameOriginOnly);
studentRoutes.use("*", requireStudent);
studentRoutes.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

const UPCOMING_DAYS = 90;
const PAST_LIMIT = 10;

/**
 * A student's own check-in, without the staff-only "Not Productive" mark (their hours total still
 * leaves it out) and without the email of the mentor who entered a manual check-in.
 */
function studentCheckin(r: CheckinRow | undefined) {
  const info = checkinInfo(r);
  return info && { ...info, byEmail: null, notProductive: null };
}

async function toStudentEvents(env: Env, cfg: AppConfig, userId: string, events: EventRow[], now: number): Promise<StudentEvent[]> {
  if (!events.length) return [];
  const ids = events.map((e) => e.id);
  const ph = ids.map((_, i) => `?${i + 2}`).join(",");
  const [resp, checks, slips] = await Promise.all([
    env.DB.prepare(`SELECT * FROM responses WHERE user_id = ?1 AND event_id IN (${ph})`).bind(userId, ...ids).all<ResponseRow>(),
    env.DB.prepare(`SELECT * FROM checkins WHERE user_id = ?1 AND event_id IN (${ph})`).bind(userId, ...ids).all<CheckinRow>(),
    env.DB.prepare(`SELECT * FROM slips WHERE user_id = ?1 AND event_id IN (${ph})`).bind(userId, ...ids).all<SlipRow>(),
  ]);
  const byEvent = <T extends { event_id: string }>(rows: T[]) => new Map(rows.map((r) => [r.event_id, r]));
  const r = byEvent(resp.results);
  const ch = byEvent(checks.results);
  const sl = byEvent(slips.results);
  const expected = new Map<string, Set<string>>();
  const out: StudentEvent[] = [];
  for (const ev of events) {
    const t = eventTypeById(cfg, ev.type_id);
    let required = false;
    if (t?.permission_slip?.required) {
      if (!expected.has(ev.type_id)) expected.set(ev.type_id, new Set(await getExpectedResponders(env, cfg, ev.type_id)));
      required = slipRequiredFor(expected.get(ev.type_id)!, userId);
    }
    const slip = sl.get(ev.id);
    out.push({
      id: ev.id,
      title: ev.title,
      typeName: typeName(cfg, ev.type_id),
      emoji: t?.emoji ?? null,
      hoursCategory: hoursCategory(t),
      location: ev.location,
      startAt: ev.start_at,
      endAt: ev.end_at,
      allDay: !!ev.all_day,
      status: ev.status === "cancelled" ? "cancelled" : "scheduled",
      changeNote: ev.change_note,
      htmlLink: ev.html_link,
      rsvp: r.get(ev.id)?.status ?? null,
      locked: isLocked(cfg, ev, now),
      lockAt: effectiveLockTime(cfg, ev),
      slip: {
        required,
        status: (slip?.status as StudentEvent["slip"]["status"]) ?? null,
        deadline: required ? slipDeadline(cfg, ev) : null,
        formUrl: required && ev.status !== "cancelled" && ev.end_at > now && slipFormFor(cfg, ev) ? await slipFormUrl(env, ev.id, userId) : null,
      },
      checkin: studentCheckin(ch.get(ev.id)),
    });
  }
  return out;
}

studentRoutes.get("/overview", async (c) => {
  const userId = c.get("slackUser")!.userId;
  const cfg = await getConfig(c.env);
  const now = Date.now();
  const upcomingRows = (
    await c.env.DB.prepare(
      // Not finished yet (includes events happening now), starting within UPCOMING_DAYS.
      `SELECT * FROM events WHERE published_at IS NOT NULL AND end_at >= ?1 AND start_at < ?2 ORDER BY start_at`,
    )
      .bind(now, now + UPCOMING_DAYS * DAY_MS)
      .all<EventRow>()
  ).results;
  // Past: events I answered or checked in to.
  const pastRows = (
    await c.env.DB.prepare(
      `SELECT * FROM events WHERE end_at < ?1 AND id IN (SELECT event_id FROM responses WHERE user_id = ?2 UNION SELECT event_id FROM checkins WHERE user_id = ?2)
       ORDER BY start_at DESC LIMIT ?3`,
    )
      .bind(now, userId, PAST_LIMIT)
      .all<EventRow>()
  ).results;
  const [{ stats: s, progress }, users] = await Promise.all([personWithProgress(c.env, cfg, userId, now), loadUsers(c.env, [userId])]);
  const body: StudentOverview = {
    name: users(userId).name,
    stats: {
      hours: s?.hours ?? 0,
      coreHours: s?.coreHours ?? 0,
      bonusHours: s?.bonusHours ?? 0,
      volunteerHours: s?.volunteerHours ?? 0,
      checkins: s?.checkins ?? 0,
      attendanceRate: s?.attendanceRate ?? null,
      eligibleEvents: s?.eligibleEvents ?? 0,
      attendedEligible: s?.attendedEligible ?? 0,
    },
    progress,
    upcoming: await toStudentEvents(c.env, cfg, userId, upcomingRows, now),
    past: await toStudentEvents(c.env, cfg, userId, pastRows, now),
  };
  return c.json(body);
});

const RsvpBody = z.object({ status: z.enum(["attending", "not_attending"]) });

studentRoutes.post("/events/:id/rsvp", async (c) => {
  const userId = c.get("slackUser")!.userId;
  const { status } = await jsonBody(c, RsvpBody);
  const cfg = await getConfig(c.env);
  const ev = await getEvent(c.env, c.req.param("id"));
  // Only events posted to Slack can be answered, same as the buttons.
  if (!ev || ev.published_at === null) throw notFound("Event not found.");
  const r = await recordRsvp(c.env, cfg, ev.id, userId, status, "dashboard");
  if (r.kind === "recorded" && r.changed) {
    const work = afterRsvpChange(c.env, cfg, ev, userId, status, r.previous);
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      await work; // no execution context (tests)
    }
  }
  const [fresh] = await toStudentEvents(c.env, cfg, userId, [(await getEvent(c.env, ev.id)) ?? ev], Date.now());
  const body: StudentRsvpResult = { result: r.kind, event: fresh ?? null };
  return c.json(body);
});
