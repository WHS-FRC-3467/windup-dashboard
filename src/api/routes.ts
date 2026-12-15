/**
 * Dashboard JSON API, mounted at /api. Everything requires a signed-in mentor;
 * actions that change data require an admin (mentors may record manual check-ins) and are
 * written to the audit log.
 * (/api/qr/* is served by src/checkin/routes.ts and mounted before this router.)
 */
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import { audit, requireAdmin, requireMentor } from "../auth/session";
import { getConfig } from "../config/load";
import { getEvent, isLocked, lockTime } from "../db/rsvp";
import { publishEvent, refreshEventMessage } from "../slack/publish";
import { notifyResponsesReopened } from "../slack/jobs";
import { CANCEL_REASON_MAX, cancelEvent, reinstateEvent } from "../slack/cancel";
import { notifySlipVerified, promptForSlip } from "../slips/index";
import { logSlip } from "../slips/log";
import { SLIP_FORM_TEXT_MAX, renderSlipForm, slipFormFor, slipFormInfo } from "../slips/form";
import { pdfResponse } from "../slips/routes";
import type { SlackUserRow } from "../db/types";
import { recordCheckin } from "../checkin/record";
import { attendFromCheckin, runAfterResponse } from "../checkin/attend";
import { ApiError, OptString, TimeParam, jsonBody, jsonErrorHandler, notFound, queryParams, sameOriginOnly } from "./http";
import { DAY_MS, computePeopleStats, getEventDetail, listEventSummaries } from "./data";
import { CURSOR_RE, queryActivity } from "./activity";
import { configRoutes } from "./config";
import { notesFor, personWithProgress, reviewRoutes } from "./review";
import { exportRoutes } from "./export";

export const apiRoutes = new Hono<AppEnv>();
apiRoutes.onError(jsonErrorHandler);
apiRoutes.use("*", sameOriginOnly);
apiRoutes.use("*", async (c, next) => {
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
});

// ---------------------------------------------------------------------------
// Admin-only routers first (each applies requireAdmin itself).
// ---------------------------------------------------------------------------
apiRoutes.route("/", configRoutes);

// Everything else: mentor or admin.
apiRoutes.use("*", requireMentor);
apiRoutes.route("/export", exportRoutes);


// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
export const EventsQuery = z.object({ from: TimeParam, to: TimeParam, type: OptString });

export function eventRange(q: { from?: number; to?: number }, now = Date.now()) {
  return { from: q.from ?? now - 30 * DAY_MS, to: q.to ?? now + 90 * DAY_MS };
}

apiRoutes.get("/events", async (c) => {
  const q = queryParams(c, EventsQuery);
  const cfg = await getConfig(c.env);
  const events = await listEventSummaries(c.env, cfg, { ...eventRange(q), type: q.type });
  return c.json({ events });
});

async function loadEvent(c: { env: AppEnv["Bindings"] }, id: string) {
  const ev = await getEvent(c.env, id);
  if (!ev) throw notFound("Event not found.");
  return ev;
}

apiRoutes.get("/events/:id", async (c) => {
  const ev = await loadEvent(c, c.req.param("id"));
  return c.json(await getEventDetail(c.env, await getConfig(c.env), ev));
});

apiRoutes.post("/events/:id/publish", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const { repost } = await jsonBody(c, z.object({ repost: z.boolean().optional() }));
  const ev = await loadEvent(c, id);
  if (ev.status === "cancelled") throw new ApiError(400, "cancelled", "This event is cancelled.");
  try {
    await publishEvent(c.env, id, { repost: !!repost });
  } catch (e) {
    await audit(c.env, user.email, "event_publish_failed", { eventId: id, repost: !!repost, error: (e as Error).message });
    throw new ApiError(502, "publish_failed", `Couldn't post to Slack: ${(e as Error).message}`);
  }
  await audit(c.env, user.email, repost ? "event_repost" : "event_publish", { eventId: id });
  const fresh = await getEvent(c.env, id);
  return c.json({ ok: true, publishedAt: fresh?.published_at ?? null });
});

/**
 * Admin override of the response lock.
 *   reopen: responses accepted again until the event starts, or until it ends if it already
 *           started (optionally DM non-responders). Works for every event type.
 *   close:  stop accepting responses now
 *   reset:  go back to the event type's schedule
 */
const ResponsesBody = z.object({ action: z.enum(["reopen", "close", "reset"]), notify: z.boolean().optional() });

apiRoutes.post("/events/:id/responses", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const { action, notify } = await jsonBody(c, ResponsesBody);
  const ev = await loadEvent(c, id);
  if (ev.status === "cancelled") throw new ApiError(400, "cancelled", "This event is cancelled.");
  const now = Date.now();
  if (action === "reopen" && ev.end_at <= now) throw new ApiError(400, "ended", "This event has already ended.");

  // Reopening before the scheduled deadline (e.g. after an early close) just returns to the schedule;
  // only a reopen after the deadline needs the 'open' override (see reopenedUntil in db/rsvp.ts).
  const cfgNow = await getConfig(c.env);
  const scheduled = lockTime(cfgNow, ev);
  const pastDeadline = scheduled !== null && now >= scheduled;
  const override = action === "reopen" ? (pastDeadline ? "open" : null) : action === "close" ? "closed" : null;
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE events SET responses_override = ?1, responses_override_by = ?2, responses_override_at = ?3, updated_at = ?4 WHERE id = ?5").bind(
      override,
      override ? user.email : null,
      override ? now : null,
      now,
      id,
    ),
    // Let the scheduler re-render the post again when the new lock time passes.
    c.env.DB.prepare("DELETE FROM job_runs WHERE job = 'lock' AND run_key = ?1").bind(id),
  ]);

  let slackError: string | null = null;
  let notified = 0;
  if (ev.message_ts) {
    try {
      await refreshEventMessage(c.env, id);
      if (action === "reopen" && notify) notified = await notifyResponsesReopened(c.env, id);
    } catch (e) {
      slackError = (e as Error).message;
    }
  }
  await audit(c.env, user.email, `responses_${action}`, { eventId: id, notify: !!notify, notified, slackError });
  const fresh = (await getEvent(c.env, id))!;
  return c.json({ ok: true, override, locked: isLocked(cfgNow, fresh, Date.now()), notified, slackError });
});

/**
 * Cancel an event from the dashboard: closes responses, marks the Slack post cancelled, DMs everyone
 * attending (only if the event hasn't ended), cancels linked transport, and drops the event from
 * hours / check-in stats. Calendar sync won't undo it; POST /reinstate does.
 */
const CancelBody = z.object({ reason: z.string().max(CANCEL_REASON_MAX).optional() });

apiRoutes.post("/events/:id/cancel", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const { reason } = await jsonBody(c, CancelBody);
  const ev = await loadEvent(c, id);
  if (ev.status === "cancelled") throw new ApiError(400, "cancelled", "This event is already cancelled.");
  const now = Date.now();
  const notify = ev.end_at > now;
  let r;
  try {
    r = await cancelEvent(c.env, ev, { by: user.email, reason, notify, now });
  } catch (e) {
    if ((e as Error).message === "already_cancelled") throw new ApiError(400, "cancelled", "This event is already cancelled.");
    throw e;
  }
  await audit(c.env, user.email, "event_cancel", {
    eventId: id,
    reason: reason?.trim() || null,
    notified: r.dmed,
    attending: r.attending,
    slackError: r.slackError,
    calendar: r.calendar,
  });
  return c.json({ ok: true, published: !!ev.message_ts, notified: r.dmed, attending: r.attending, dmsSkipped: !notify, slackError: r.slackError, calendar: r.calendar });
});

apiRoutes.post("/events/:id/reinstate", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const ev = await loadEvent(c, id);
  if (ev.status !== "cancelled") throw new ApiError(400, "not_cancelled", "This event isn't cancelled.");
  if (!ev.cancelled_by) {
    throw new ApiError(400, "calendar_cancelled", "This event was cancelled on Google Calendar. Restore it there and it will come back on the next sync.");
  }
  let r;
  try {
    r = await reinstateEvent(c.env, id);
  } catch (e) {
    if ((e as Error).message === "not_reinstatable") throw new ApiError(409, "not_reinstatable", "This event can't be reinstated.");
    throw e;
  }
  await audit(c.env, user.email, "event_reinstate", { eventId: id, slackError: r.slackError, calendar: r.calendar });
  return c.json({ ok: true, slackError: r.slackError, calendar: r.calendar });
});

const UserIdBody = z.object({ userId: z.string().regex(/^[A-Z0-9]+$/, "Slack user id, e.g. U0123ABCD") });

// Mentors and admins may check someone in by hand.
apiRoutes.post("/events/:id/checkins", async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const { userId } = await jsonBody(c, UserIdBody);
  const ev = await loadEvent(c, id);
  if (ev.status === "cancelled") throw new ApiError(400, "cancelled", "This event is cancelled.");
  const result = await recordCheckin(c.env, id, userId, Date.now(), "manual", user.email);
  if (result.kind === "not_found") throw notFound("Event not found.");
  if (result.kind === "recorded") {
    const followUp = await attendFromCheckin(c.env, id, userId, result.at);
    if (followUp) await runAfterResponse(() => c.executionCtx, followUp);
  }
  await audit(c.env, user.email, "checkin_manual", { eventId: id, userId, result: result.kind });
  return c.json({ ok: true, result });
});

// Admins may undo any check-in; mentors only a manual one they recorded themselves.
apiRoutes.delete("/events/:id/checkins/:userId", async (c) => {
  const user = c.get("user")!;
  const { id, userId } = c.req.param();
  await loadEvent(c, id);
  if (user.role !== "admin") {
    const row = await c.env.DB.prepare("SELECT method, by_email FROM checkins WHERE event_id = ?1 AND user_id = ?2")
      .bind(id, userId)
      .first<{ method: string; by_email: string | null }>();
    if (row && !(row.method === "manual" && row.by_email?.toLowerCase() === user.email.toLowerCase()))
      throw new ApiError(403, "forbidden", "Mentors can only undo check-ins they recorded. Ask an admin.");
  }
  const r = await c.env.DB.prepare("DELETE FROM checkins WHERE event_id = ?1 AND user_id = ?2").bind(id, userId).run();
  await audit(c.env, user.email, "checkin_delete", { eventId: id, userId, removed: r.meta.changes });
  return c.json({ ok: true, removed: r.meta.changes > 0 });
});

// Admins only: mark a check-in "Not Productive" (still checked in, but no hours for this event), or clear the mark.
const NotProductiveBody = z.object({ notProductive: z.boolean() });
apiRoutes.put("/events/:id/checkins/:userId/not-productive", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const { id, userId } = c.req.param();
  const { notProductive } = await jsonBody(c, NotProductiveBody);
  await loadEvent(c, id);
  const r = await c.env.DB.prepare("UPDATE checkins SET not_productive_by = ?3, not_productive_at = ?4 WHERE event_id = ?1 AND user_id = ?2")
    .bind(id, userId, notProductive ? user.email : null, notProductive ? Date.now() : null)
    .run();
  if (r.meta.changes === 0) throw new ApiError(400, "not_checked_in", "Only someone who checked in can be marked Not Productive.");
  await audit(c.env, user.email, notProductive ? "checkin_not_productive" : "checkin_not_productive_undo", { eventId: id, userId });
  return c.json({ ok: true, notProductive });
});

const SlipBody = z.object({
  status: z.enum(["submitted", "verified", "rejected"]),
  note: z.string().max(1000).optional(),
});

apiRoutes.put("/events/:id/slips/:userId", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const { id, userId } = c.req.param();
  if (!/^[A-Z0-9]+$/.test(userId)) throw new ApiError(400, "bad_request", "Invalid user id.");
  const { status, note } = await jsonBody(c, SlipBody);
  await loadEvent(c, id);
  const now = Date.now();
  const verified = status === "verified";
  // A verify with no prior upload = paper slip received (no Drive files).
  await c.env.DB.prepare(
    `INSERT INTO slips (event_id, user_id, status, drive_file_ids, submitted_at, verified_by, verified_at, note, updated_at)
     VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(event_id, user_id) DO UPDATE SET
       status = ?3,
       submitted_at = COALESCE(slips.submitted_at, ?4),
       verified_by = ?5, verified_at = ?6,
       note = COALESCE(?7, slips.note),
       updated_at = ?8`,
  )
    .bind(id, userId, status, status === "rejected" ? null : now, verified ? user.email : null, verified ? now : null, note ?? null, now)
    .run();
  await audit(c.env, user.email, `slip_${status}`, { eventId: id, userId, note: note ?? null });
  // History for the Activity page: a verify with no uploaded photos is a paper slip.
  const row = await c.env.DB.prepare("SELECT drive_file_ids FROM slips WHERE event_id = ?1 AND user_id = ?2").bind(id, userId).first<{ drive_file_ids: string | null }>();
  let photos = 0;
  try {
    photos = row?.drive_file_ids ? (JSON.parse(row.drive_file_ids) as string[]).length : 0;
  } catch {
    photos = 0;
  }
  await logSlip(c.env, {
    eventId: id,
    userId,
    action: status === "verified" ? (photos > 0 ? "verified" : "paper") : status,
    note: status === "rejected" ? (note ?? null) : null,
    byEmail: user.email,
    at: now,
  });
  let warning: string | undefined;
  if (status === "rejected") {
    try {
      await promptForSlip(c.env, id, userId);
    } catch (e) {
      warning = `Slip marked rejected, but the Slack DM asking for a new one failed: ${(e as Error).message}`;
    }
  } else if (verified) {
    // Let the student know they're all set. A failed DM never undoes the verification.
    try {
      await notifySlipVerified(c.env, id, userId);
    } catch (e) {
      warning = `Slip marked verified, but the Slack DM to the student failed: ${(e as Error).message}`;
    }
  }
  return c.json({ ok: true, ...(warning ? { warning } : {}) });
});

apiRoutes.delete("/events/:id/slips/:userId", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const { id, userId } = c.req.param();
  await loadEvent(c, id);
  const r = await c.env.DB.prepare("DELETE FROM slips WHERE event_id = ?1 AND user_id = ?2").bind(id, userId).run();
  await audit(c.env, user.email, "slip_clear", { eventId: id, userId });
  if (r.meta.changes > 0) await logSlip(c.env, { eventId: id, userId, action: "cleared", byEmail: user.email });
  return c.json({ ok: true, removed: r.meta.changes > 0 });
});

// ---------------------------------------------------------------------------
// Pre-filled permission form (src/slips/form.ts)
// ---------------------------------------------------------------------------

/** The event's form as a PDF. `?user=U...` fills in that student's name; without it the name lines are blank. */
apiRoutes.get("/events/:id/slip-form", async (c) => {
  const ev = await loadEvent(c, c.req.param("id"));
  const cfg = await getConfig(c.env);
  const form = slipFormFor(cfg, ev);
  if (!form) throw notFound("This event has no permission form.");
  const userId = c.req.query("user");
  let name: string | null = null;
  if (userId) {
    if (!/^[A-Z0-9]{1,32}$/.test(userId)) throw new ApiError(400, "bad_request", "Invalid user id.");
    const u = await c.env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(userId).first<SlackUserRow>();
    name = u?.real_name || u?.display_name || null;
  }
  const pdf = await renderSlipForm(c.env, cfg, ev, form, name);
  return pdfResponse(pdf.bytes, pdf.fileName);
});

/** Admin wording for the form's description box; `text: null` (or empty) goes back to the automatic text. */
apiRoutes.put("/events/:id/slip-form", requireAdmin, async (c) => {
  const user = c.get("user")!;
  const id = c.req.param("id");
  const { text } = await jsonBody(c, z.object({ text: z.string().max(SLIP_FORM_TEXT_MAX).nullable() }));
  const ev = await loadEvent(c, id);
  const cfg = await getConfig(c.env);
  const form = slipFormFor(cfg, ev);
  if (!form) throw notFound("This event has no permission form.");
  const value = text?.trim() ? text.trim() : null;
  await c.env.DB.prepare("UPDATE events SET slip_form_text = ?1, updated_at = ?2 WHERE id = ?3").bind(value, Date.now(), id).run();
  await audit(c.env, user.email, value ? "slip_form_text_set" : "slip_form_text_reset", { eventId: id });
  const info = await slipFormInfo(c.env, cfg, { ...ev, slip_form_text: value }, form);
  return c.json({ title: form.title, ...info });
});

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------
export const ActivityQuery = z.object({
  user: OptString,
  event: OptString,
  from: TimeParam,
  to: TimeParam,
  limit: z.coerce.number().int().min(1).max(500).default(100),
  before: z.string().regex(CURSOR_RE, "Invalid cursor").optional(),
  /** "1" includes the bot's DMs (hidden by default). */
  dms: z.enum(["0", "1"]).optional(),
});

apiRoutes.get("/activity", async (c) => {
  const { dms, ...q } = queryParams(c, ActivityQuery);
  return c.json(await queryActivity(c.env, { ...q, dms: dms === "1" }));
});

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------
apiRoutes.get("/people", async (c) => {
  const q = queryParams(c, z.object({ from: TimeParam, to: TimeParam }));
  const { stats } = await computePeopleStats(c.env, await getConfig(c.env), { from: q.from, to: q.to });
  return c.json({ people: stats });
});

apiRoutes.get("/people/:userId", async (c) => {
  const userId = c.req.param("userId");
  const [{ stats: s, timeline, progress, priorSeasons }, reviewNotes] = await Promise.all([
    personWithProgress(c.env, await getConfig(c.env), userId),
    notesFor(c.env, userId),
  ]);
  const known = s && (s.responses || s.checkins || s.eligibleEvents || (timeline?.length ?? 0) > 0);
  if (!known) {
    const u = await c.env.DB.prepare("SELECT user_id FROM slack_users WHERE user_id = ?1").bind(userId).first();
    if (!u) throw notFound("Person not found.");
  }
  if (s) delete s.buckets; // internal: progress is the summary
  return c.json({ stats: s, timeline: timeline ?? [], progress, priorSeasons, reviewNotes });
});

// Roster review and varsity progress (src/api/review.ts).
apiRoutes.route("/", reviewRoutes);

apiRoutes.all("*", (c) => c.json({ error: "not_found", message: "No such API endpoint." }, 404));
