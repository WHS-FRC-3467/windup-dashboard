/**
 * No-login parent page: GET /p/:token (docs/HUB_PLAN.md §4a). The token is a random secret;
 * only its SHA-256 is stored. One active link per event; invalid, revoked or expired -> 404.
 *
 * Shows the event, each open bus/car (label, chaperone/driver, phone, departure times, riders with
 * slip ✔/✖), daily shuttles by day (riders' names only) and students driving themselves or dropped
 * off. Places link to maps. Never shows students without an answer, waiting lists, roll call, Slack
 * ids, hours, or slip files. Student drivers' phones only with parent_view.show_student_driver_phone.
 */
import { Hono } from "hono";
import { DateTime } from "luxon";
import type { AppEnv, Env } from "../../env";
import type { AppConfig } from "../../config/schema";
import { getConfig } from "../../config/load";
import { esc } from "../../checkin/html";
import { randomId, sha256Hex } from "../../lib/crypto";
import { formatWhen } from "../../lib/time";
import { MODE_LABELS, type Leg, type SlipState } from "./types";
import { getTEvent, legCovers, mapUrlFor, parentLinkExpiry, type ParentLinkRow } from "./db";
import { loadEventData, person, seatedOn, type EventData } from "./board";

export function parentUrl(env: Env, token: string): string {
  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/p/${token}`;
}

/** Create (or rotate) the event's parent link. Returns the raw token (shown once). */
export async function createParentLink(env: Env, teventId: string, createdBy: string, now = Date.now()): Promise<string> {
  const token = randomId(24); // 192 bits
  await env.DB.batch([
    env.DB.prepare("UPDATE parent_links SET revoked_at = ?2 WHERE tevent_id = ?1 AND revoked_at IS NULL").bind(teventId, now),
    env.DB.prepare("INSERT INTO parent_links (token_hash, tevent_id, created_by, created_at, view_count) VALUES (?1, ?2, ?3, ?4, 0)").bind(
      await sha256Hex(token),
      teventId,
      createdBy,
      now,
    ),
  ]);
  return token;
}

export async function revokeParentLinks(env: Env, teventId: string, now = Date.now()): Promise<number> {
  const r = await env.DB.prepare("UPDATE parent_links SET revoked_at = ?2 WHERE tevent_id = ?1 AND revoked_at IS NULL").bind(teventId, now).run();
  return r.meta.changes;
}

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0}
:root{color-scheme:dark}
body{font-family:Roboto,system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;background:#121212;color:#eaeaea;line-height:1.45;padding:16px}
main{max-width:640px;margin:0 auto}
header{text-align:center;margin-bottom:16px}
.logo{width:72px;height:72px;object-fit:contain}
h1{font-size:1.5rem;font-weight:900;font-style:italic;color:#ffd700;margin:6px 0}
h2{font-size:1.15rem;font-weight:900;font-style:italic;color:#ffd700;margin:0 0 6px}
p{margin:4px 0}
.muted{color:#b3b3b3;font-size:.95rem}
.note{background:#3d2f10;color:#ffd27a;border-radius:10px;padding:10px 12px;margin:12px 0;font-weight:500}
.cancel{background:#3d1414;color:#ff9e9e;border-radius:10px;padding:10px 12px;margin:12px 0;font-weight:700}
.card{background:#262626;border-radius:14px;border-top:4px solid #ffc000;padding:16px;margin:14px 0}
.leg{margin-top:10px}
.leg h3{font-size:.95rem;margin:0 0 4px;color:#fff}
ul{margin:4px 0 0;padding-left:20px}
li{margin:2px 0}
a{color:#ffc000}
.ok{color:#7ddc7d}.bad{color:#ff8080}
.team{margin-top:22px;color:#9e9e9e;font-size:.8rem;text-align:center}
`;

function shell(title: string, body: string, refresh: boolean): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#121212">
${refresh ? '<meta http-equiv="refresh" content="300">' : ""}
<title>${esc(title)}</title><link rel="icon" type="image/jpeg" href="/favicon.jpg">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Roboto:ital,wght@0,400;0,500;0,700;0,900;1,900&display=swap">
<style>${CSS}</style></head>
<body><main>${body}<div class="team">Windup Transport · Team 3467</div></main></body></html>`;
}

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function notFoundPage(): Response {
  const body = `<header><img class="logo" src="/logo.png" alt="Windham Windup, FRC Team 3467" width="72" height="72"><h1>Link not found</h1></header>
<div class="card"><p>This transport link isn't valid any more. It may have been replaced with a new one, or the event is over.</p>
<p class="muted">Ask a team mentor for the current link.</p></div>`;
  return new Response(shell("Link not found", body, false), { status: 404, headers: HEADERS });
}

function tel(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, "");
  return digits ? `<a href="tel:${esc(digits)}">${esc(phone)}</a>` : esc(phone);
}

function slipMark(s: SlipState): string {
  if (s === "verified") return ` <span class="ok" title="Permission slip verified">✔</span>`;
  if (s === "missing" || s === "rejected" || s === "submitted") return ` <span class="bad" title="Permission slip not verified yet">✖</span>`;
  return "";
}

/** A place name linked to maps (opens the maps app on phones). */
function place(cfg: AppConfig, name: string): string {
  const url = mapUrlFor(cfg, name);
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(name)}</a>` : esc(name);
}

const time = (cfg: AppConfig, ms: number) => DateTime.fromMillis(ms, { zone: cfg.timezone }).toFormat("ccc, LLL d · h:mm a");

export function renderParentPage(cfg: AppConfig, d: EventData, now = Date.now(), refresh = false): string {
  const { ev } = d;
  const when = formatWhen(cfg.timezone, ev.start_at, ev.end_at, !!ev.all_day);
  const parts: string[] = [];
  parts.push(`<header><img class="logo" src="/logo.png" alt="Windham Windup, FRC Team 3467" width="72" height="72">
<h1>${esc(ev.title)}</h1><p>${esc(when)}</p>${ev.location ? `<p class="muted">${place(cfg, ev.location)}</p>` : ""}</header>`);
  if (ev.status === "cancelled") parts.push(`<div class="cancel">This event has been cancelled.</div>`);
  if (ev.change_note) parts.push(`<div class="note">Updated: ${esc(ev.change_note)}</div>`);

  const showStudentPhone = cfg.transport.parent_view.show_student_driver_phone;
  const vehicles = d.vehicles.filter((v) => v.status === "open" && v.kind !== "shuttle");
  const shuttles = d.vehicles
    .filter((v) => v.status === "open" && v.kind === "shuttle")
    .sort((a, b) => (a.service_date ?? "").localeCompare(b.service_date ?? "") || a.id - b.id);
  if (!vehicles.length && !shuttles.length) parts.push(`<div class="card"><p class="muted">No buses or cars are set up yet.</p></div>`);
  for (const v of vehicles) {
    const lines: string[] = [`<h2>${esc(v.label)}</h2>`];
    if (v.kind === "bus") {
      const ch = d.chaperones.filter((c) => c.vehicle_id === v.id);
      if (ch.length) {
        for (const c of ch) {
          const p = d.profiles.get(c.person.toLowerCase());
          const name = c.name ?? p?.name ?? "Chaperone";
          const phone = c.phone ?? p?.phone;
          lines.push(`<p>Chaperone: <strong>${esc(name)}</strong>${phone ? ` · ${tel(phone)}` : ""}</p>`);
        }
      } else lines.push(`<p class="muted">Chaperone: not assigned yet</p>`);
    } else {
      const name = v.driver_name ?? (v.driver_user_id ? d.user(v.driver_user_id).name : "Driver");
      const isStudent = v.driver_kind === "student";
      const phone = v.driver_phone && (!isStudent || showStudentPhone) ? ` · ${tel(v.driver_phone)}` : "";
      lines.push(`<p>Driver: <strong>${esc(name)}</strong>${isStudent ? " (student)" : ""}${phone}</p>`);
    }
    if (v.notes) lines.push(`<p class="muted">${esc(v.notes)}</p>`);
    for (const leg of ["to", "from"] as Leg[]) {
      if (!legCovers(v.leg, leg)) continue;
      const at = leg === "to" ? v.depart_at : v.return_at;
      const head =
        leg === "to"
          ? `Getting there${at ? `: leaves ${esc(time(cfg, at))}` : ""}${v.depart_location ? ` from ${place(cfg, v.depart_location)}` : ""}`
          : `Getting home${at ? `: leaves ${esc(time(cfg, at))}` : ""}${ev.location ? ` from ${place(cfg, ev.location)}` : ""}`;
      const riders = seatedOn(d.signups, v.id, leg)
        .filter((s) => s.user_id !== v.driver_user_id)
        .map((s) => person(d, s.user_id))
        .sort((a, b) => a.name.localeCompare(b.name));
      lines.push(
        `<div class="leg"><h3>${head}</h3>${
          riders.length ? `<ul>${riders.map((r) => `<li>${esc(r.name)}${slipMark(r.slip)}</li>`).join("")}</ul>` : `<p class="muted">No riders yet</p>`
        }</div>`,
      );
    }
    parts.push(`<section class="card">${lines.join("")}</section>`);
  }

  // Daily shuttles, one card per day: times, pickup place and riders' names only.
  for (const v of shuttles) {
    const lines: string[] = [`<h2>${esc(v.label)}</h2>`];
    if (v.depart_at) lines.push(`<p>Leaves${v.depart_location ? ` ${place(cfg, v.depart_location)}` : ""} at ${esc(time(cfg, v.depart_at))}</p>`);
    if (v.return_at) lines.push(`<p>Heads back${ev.location ? ` from ${place(cfg, ev.location)}` : ""} at ${esc(time(cfg, v.return_at))}</p>`);
    const riders = d.shuttleRiders
      .filter((r) => r.vehicle_id === v.id)
      .map((r) => person(d, r.user_id).name)
      .sort((a, b) => a.localeCompare(b));
    lines.push(riders.length ? `<ul>${riders.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : `<p class="muted">No riders yet</p>`);
    parts.push(`<section class="card">${lines.join("")}</section>`);
  }

  // Students not in a vehicle (driving themselves, dropped off, other), by name only.
  const own = ["drive_self", "parent_dropoff", "other", "student_driver"] as const;
  const groups: string[] = [];
  for (const leg of ["to", "from"] as Leg[]) {
    for (const mode of own) {
      const people = d.signups
        .filter((s) => s.leg === leg && s.mode === mode && s.vehicle_id === null)
        .map((s) => person(d, s.user_id))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!people.length) continue;
      groups.push(
        `<div class="leg"><h3>${leg === "to" ? "Getting there" : "Getting home"}: ${esc(MODE_LABELS[mode])}</h3><ul>${people
          .map((p) => `<li>${esc(p.name)}${slipMark(p.slip)}</li>`)
          .join("")}</ul></div>`,
      );
    }
  }
  if (groups.length) parts.push(`<section class="card"><h2>Other arrangements</h2>${groups.join("")}</section>`);
  parts.push(`<p class="muted" style="text-align:center">✔ = permission slip verified · ✖ = not verified yet. Updated ${esc(time(cfg, now))}.</p>`);
  return shell(`${ev.title}: transport`, parts.join("\n"), refresh);
}

export const parentPages = new Hono<AppEnv>();

parentPages.get("/:token", async (c) => {
  const token = c.req.param("token");
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return notFoundPage();
  const hash = await sha256Hex(token);
  const link = await c.env.DB.prepare("SELECT * FROM parent_links WHERE token_hash = ?1").bind(hash).first<ParentLinkRow>();
  if (!link || link.revoked_at !== null) return notFoundPage();
  const ev = await getTEvent(c.env, link.tevent_id);
  // Transport switched off for the event: students were told it isn't being organized, so the
  // parent page stops showing names and phone numbers too (it works again if it is switched on).
  if (!ev || !ev.enabled) return notFoundPage();
  const cfg = await getConfig(c.env);
  const now = Date.now();
  if (now > parentLinkExpiry(cfg, ev)) return notFoundPage();
  await c.env.DB.prepare("UPDATE parent_links SET view_count = view_count + 1, last_viewed_at = ?2 WHERE token_hash = ?1").bind(hash, now).run();
  const d = await loadEventData(c.env, cfg, ev);
  // Refresh every 5 minutes on event day (from 12 h before start until the end).
  const html = renderParentPage(cfg, d, now, now >= ev.start_at - 12 * 3_600_000 && now <= ev.end_at);
  return new Response(html, { status: 200, headers: HEADERS });
});
