/**
 * Check-in routes.
 *   checkinRoutes (mounted at /checkin): student scan flow + Sign in with Slack. Server-rendered HTML.
 *   qrApiRoutes   (mounted at /api/qr):  admin QR display (start / heartbeat-token / stop).
 */
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { DateTime } from "luxon";
import type { AppEnv } from "../env";
import type { EventRow } from "../db/types";
import { getConfig } from "../config/load";
import { eventTypeById } from "../config/schema";
import {
  audit,
  consumeOAuthState,
  createOAuthState,
  createSession,
  destroySession,
  getSession,
  requireAdmin,
  safeRedirect,
  type SessionRow,
} from "../auth/session";
import { randomId } from "../lib/crypto";
import { sameOriginOnly } from "../api/http";
import { formatShort } from "../lib/time";
import { SCAN_COOKIE, TICKET_TTL_MS, makeQrToken, makeScanTicket, verifyQrToken, verifyScanTicket, type ScanTicket } from "./qr";
import { checkinWindow, ensureSlackUser, recordCheckin } from "./record";
import { attendFromCheckin, runAfterResponse } from "./attend";
import { loadBoard } from "./board";
import { esc, LOGOUT_FORM, messagePage, page } from "./html";
import { exchangeSlackCode, slackAuthorizeUrl, SlackSignInError } from "./slackOidc";
import { completeSlackLink, SLACK_LINK_STATE } from "../api/auth";

/** Display heartbeat: a display row stays live this long after the last start/token call. */
export const QR_DISPLAY_TTL_MS = 90_000;

async function loadEvent(env: AppEnv["Bindings"], id: string): Promise<EventRow | null> {
  return env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first<EventRow>();
}

function timeOfDay(tz: string, ms: number): string {
  return DateTime.fromMillis(ms, { zone: tz }).toFormat("h:mm a");
}

function sameDay(tz: string, a: number, b: number): boolean {
  return DateTime.fromMillis(a, { zone: tz }).hasSame(DateTime.fromMillis(b, { zone: tz }), "day");
}

function nice(tz: string, ms: number, now: number): string {
  return sameDay(tz, ms, now) ? timeOfDay(tz, ms) : formatShort(tz, ms);
}

// ---------------------------------------------------------------------------
// Student flow
// ---------------------------------------------------------------------------

export const checkinRoutes = new Hono<AppEnv>();

function htmlResp(c: Context<AppEnv>, html: string, status = 200) {
  c.header("cache-control", "no-store");
  return c.html(html, status as 200);
}

function loginPath(ticket: string | null): string {
  return `/checkin/auth/slack/login${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ""}`;
}

/** Scan landing: GET /checkin?t=TOKEN */
checkinRoutes.get("/", async (c) => {
  const now = Date.now();
  const rotationMs = (await getConfig(c.env)).qr.rotation_seconds * 1000;
  const v = await verifyQrToken(c.env, c.req.query("t"), now, rotationMs);
  if (!v) {
    return htmlResp(c, messagePage("⏱️", "This code expired", ["Scan the code on screen again."]), 400);
  }
  const ev = await loadEvent(c.env, v.eventId);
  if (!ev) return htmlResp(c, messagePage("❓", "Event not found", ["This event no longer exists."]), 404);
  const cfg = await getConfig(c.env);
  const tz = cfg.timezone;
  if (ev.status === "cancelled") return htmlResp(c, messagePage("🚫", "Event cancelled", [`${ev.title} was cancelled.`]), 400);
  const type = eventTypeById(cfg, ev.type_id);
  if (!type || !type.checkin.enabled) {
    return htmlResp(c, messagePage("🚫", "No check-in for this event", [`${ev.title} doesn't use check-in.`]), 400);
  }
  const win = checkinWindow(cfg, ev);
  if (now < win.opensAt) {
    return htmlResp(c, messagePage("🕒", "Check-in isn't open yet", [ev.title, `Check-in opens at ${nice(tz, win.opensAt, now)}.`]), 400);
  }
  if (now > win.closesAt) {
    return htmlResp(c, messagePage("🔒", "Check-in is closed", [ev.title, `Check-in closed at ${nice(tz, win.closesAt, now)}.`]), 400);
  }
  const display = await c.env.DB.prepare("SELECT expires_at FROM qr_displays WHERE event_id = ?1 AND expires_at > ?2")
    .bind(ev.id, now)
    .first();
  if (!display) {
    return htmlResp(
      c,
      messagePage("📵", "Code not being displayed", [ev.title, "The check-in code isn't on screen right now. Ask a mentor to show it, then scan again."]),
      400,
    );
  }

  const session = await getSession(c, "slack");
  if (session) return completeCheckin(c, session, { eventId: ev.id, scannedAt: now, exp: now }, ev);
  // Not signed in yet: hand this browser a ticket that keeps the scan valid through Slack sign-in.
  // The ticket only works together with the cookie set here, so its link can't be passed on.
  const browser = randomId(16);
  setCookie(c, SCAN_COOKIE, browser, { httpOnly: true, secure: true, sameSite: "Lax", path: "/checkin", maxAge: Math.floor(TICKET_TTL_MS / 1000) });
  return c.redirect(loginPath(await makeScanTicket(c.env, ev.id, now, browser)), 302);
});

/** After sign-in: GET /checkin/complete?ticket=... */
checkinRoutes.get("/complete", async (c) => {
  const ticketStr = c.req.query("ticket") ?? null;
  const session = await getSession(c, "slack");
  if (!session) return c.redirect(loginPath(ticketStr), 302);
  if (!ticketStr) {
    return htmlResp(
      c,
      messagePage("👋", "You're signed in", [`Signed in as ${session.name ?? session.subject}.`, "Scan the code on screen to check in."], LOGOUT_FORM),
    );
  }
  const ticket = await verifyScanTicket(c.env, ticketStr, Date.now(), getCookie(c, SCAN_COOKIE));
  if (!ticket) {
    return htmlResp(c, messagePage("⏱️", "This check-in link expired", ["It only works for a few minutes, in the browser that scanned the code.", "Scan the code on screen again."]), 400);
  }
  deleteCookie(c, SCAN_COOKIE, { path: "/checkin" });
  const ev = await loadEvent(c.env, ticket.eventId);
  if (!ev) return htmlResp(c, messagePage("❓", "Event not found", ["This event no longer exists."]), 404);
  if (ev.status === "cancelled") return htmlResp(c, messagePage("🚫", "Event cancelled", [`${ev.title} was cancelled.`]), 400);
  return completeCheckin(c, session, ticket, ev);
});

async function completeCheckin(c: Context<AppEnv>, session: SessionRow, ticket: ScanTicket, ev: EventRow) {
  c.set("slackUser", { userId: session.subject, name: session.name });
  const tz = (await getConfig(c.env)).timezone;
  const r = await recordCheckin(c.env, ev.id, session.subject, ticket.scannedAt, "qr");
  if (r.kind === "not_found") return htmlResp(c, messagePage("❓", "Event not found", ["This event no longer exists."]), 404);
  await ensureSlackUser(c.env, session.subject, session.name);
  if (r.kind === "recorded") {
    const followUp = await attendFromCheckin(c.env, ev.id, session.subject, r.at);
    if (followUp) await runAfterResponse(() => c.executionCtx, followUp);
  }
  const who = session.name ?? session.subject;
  if (r.kind === "already") {
    return htmlResp(
      c,
      page(
        "Already checked in",
        `<div class="icon">✅</div><h1>Already checked in</h1><p><strong>${esc(ev.title)}</strong></p>` +
          `<p>Already checked in at ${esc(timeOfDay(tz, r.at))}.</p><p class="muted">Checked in as ${esc(who)}</p>${LOGOUT_FORM}`,
      ),
    );
  }
  const lateHtml = r.late ? `<div class="late">You checked in late. That's OK, it's noted for the mentors.</div>` : "";
  return htmlResp(
    c,
    page(
      "Checked in",
      `<div class="icon">✅</div><h1>Checked in!</h1><p><strong>${esc(ev.title)}</strong></p>` +
        `<p>${esc(timeOfDay(tz, r.at))}</p><p class="muted">Checked in as ${esc(who)}</p>${lateHtml}${LOGOUT_FORM}`,
    ),
  );
}

/** GET /checkin/auth/slack/login?ticket=... */
checkinRoutes.get("/auth/slack/login", async (c) => {
  const ticket = c.req.query("ticket");
  const redirect = ticket ? `/checkin/complete?ticket=${encodeURIComponent(ticket)}` : "/checkin/complete";
  const nonce = randomId(16);
  const state = await createOAuthState(c.env, "slack", redirect, nonce);
  return c.redirect(slackAuthorizeUrl(c.env, state, nonce), 302);
});

/** GET /checkin/auth/slack/callback?code=...&state=... */
checkinRoutes.get("/auth/slack/callback", async (c) => {
  const err = c.req.query("error");
  const code = c.req.query("code");
  const stateParam = c.req.query("state");
  if (err) {
    const st = stateParam ? await consumeOAuthState(c.env, stateParam, ["slack", SLACK_LINK_STATE]) : null;
    if (st?.kind === SLACK_LINK_STATE) return c.redirect(safeRedirect(st.redirect), 302);
    return htmlResp(c, messagePage("⚠️", "Slack sign-in was cancelled", ["Scan the code on screen to try again."]), 400);
  }
  if (!code || !stateParam) return htmlResp(c, messagePage("⚠️", "Sign-in failed", ["Missing sign-in details. Scan the code again."]), 400);
  const state = await consumeOAuthState(c.env, stateParam, ["slack", SLACK_LINK_STATE]);
  if (!state) return htmlResp(c, messagePage("⏱️", "Sign-in expired", ["That sign-in link expired. Scan the code on screen again."]), 400);
  const linking = state.kind === SLACK_LINK_STATE;
  let ident;
  try {
    ident = await exchangeSlackCode(c.env, code, state.nonce);
  } catch (e) {
    console.error("Slack sign-in failed", e);
    const wrongTeam = e instanceof SlackSignInError && e.message === "Wrong Slack workspace";
    return htmlResp(
      c,
      messagePage(
        "⚠️",
        "Sign-in failed",
        [
          linking
            ? wrongTeam
              ? "Use the team's Slack workspace, then try Connect Slack again."
              : "Something went wrong connecting Slack. Try Connect Slack again from the account menu."
            : wrongTeam
              ? "Sign in with the team's Slack workspace, then scan the code again."
              : "Something went wrong signing in with Slack. Scan the code again.",
        ],
      ),
      wrongTeam ? 403 : 400,
    );
  }
  // A mentor connecting their Slack account (account menu → Connect Slack): link it, no student session.
  if (linking) return completeSlackLink(c, state, ident);
  await createSession(c, "slack", ident.userId, ident.name);
  return c.redirect(safeRedirect(state.redirect, "/checkin/complete"), 302);
});

/** POST /checkin/auth/logout */
checkinRoutes.post("/auth/logout", sameOriginOnly, async (c) => {
  await destroySession(c, "slack");
  return htmlResp(c, messagePage("👋", "Signed out", ["Scan the code on screen to sign in as yourself."]));
});

// ---------------------------------------------------------------------------
// Admin QR display API
// ---------------------------------------------------------------------------

/**
 * Mounted at /api/qr (admin only).
 *   POST /api/qr/:eventId/start  -> starts/extends display
 *   GET  /api/qr/:eventId/token  -> heartbeat + current token (same shape)
 *   POST /api/qr/:eventId/stop   -> ends display
 * Response: { url, token, slotEndsAt, displayExpiresAt, event: {id,title,start_at,end_at},
 *             window: {opensAt, closesAt, lateAfter}, checkedInCount,
 *             expected, checkedIn }  (name lists; null when qr.show_names is off)
 */
export const qrApiRoutes = new Hono<AppEnv>();
qrApiRoutes.use("*", sameOriginOnly);
qrApiRoutes.use("*", requireAdmin);

async function displayResponse(c: Context<AppEnv>, isStart: boolean) {
  const eventId = c.req.param("eventId")!;
  const ev = await loadEvent(c.env, eventId);
  if (!ev) return c.json({ error: "not_found", message: "Event not found." }, 404);
  if (ev.status === "cancelled") return c.json({ error: "cancelled", message: "This event was cancelled." }, 400);
  const cfg = await getConfig(c.env);
  const type = eventTypeById(cfg, ev.type_id);
  if (!type || !type.checkin.enabled) return c.json({ error: "checkin_disabled", message: "Check-in is turned off for this event type." }, 400);

  const now = Date.now();
  const user = c.get("user")!;
  const displayExpiresAt = now + QR_DISPLAY_TTL_MS;
  await c.env.DB.prepare(
    `INSERT INTO qr_displays (event_id, admin_email, started_at, expires_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(event_id) DO UPDATE SET admin_email = ?2, expires_at = ?4,
       started_at = CASE WHEN qr_displays.expires_at < ?3 THEN ?3 ELSE qr_displays.started_at END`,
  )
    .bind(ev.id, user.email, now, displayExpiresAt)
    .run();
  if (isStart) await audit(c.env, user.email, "qr.start", { eventId: ev.id, title: ev.title });

  const { token, slotEndsAt, rotationMs } = await makeQrToken(c.env, ev.id, now, cfg.qr.rotation_seconds * 1000);
  const board = cfg.qr.show_names ? await loadBoard(c.env, ev.id, cfg.qr.show_photos) : null;
  const count = board
    ? board.checkedIn.length
    : await c.env.DB.prepare("SELECT COUNT(*) AS n FROM checkins WHERE event_id = ?1").bind(ev.id).first<number>("n");
  return c.json({
    url: `${c.env.PUBLIC_BASE_URL}/checkin?t=${token}`,
    token,
    slotEndsAt,
    rotationSeconds: rotationMs / 1000,
    displayExpiresAt,
    event: { id: ev.id, title: ev.title, start_at: ev.start_at, end_at: ev.end_at, all_day: !!ev.all_day },
    window: checkinWindow(cfg, ev),
    checkedInCount: count ?? 0,
    expected: board?.expected ?? null,
    checkedIn: board?.checkedIn ?? null,
  });
}

qrApiRoutes.post("/:eventId/start", (c) => displayResponse(c, true));
qrApiRoutes.get("/:eventId/token", (c) => displayResponse(c, false));
qrApiRoutes.post("/:eventId/stop", async (c) => {
  const eventId = c.req.param("eventId");
  const user = c.get("user")!;
  await c.env.DB.prepare("DELETE FROM qr_displays WHERE event_id = ?1").bind(eventId).run();
  await audit(c.env, user.email, "qr.stop", { eventId });
  return c.json({ ok: true });
});
