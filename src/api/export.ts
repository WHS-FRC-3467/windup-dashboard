/** CSV exports (viewer). Mounted at /api/export (requireViewer is applied by the parent router). */
import { Hono } from "hono";
import { z } from "zod";
import { DateTime } from "luxon";
import type { AppEnv } from "../env";
import { getConfig } from "../config/load";
import { getEvent } from "../db/rsvp";
import { DAY_MS, computePeopleStats, getEventDetail, listEventSummaries } from "./data";
import { queryActivity } from "./activity";
import { csvResponse, type Cell } from "./csv";
import { OptString, TimeParam, notFound, queryParams } from "./http";
import { isoDate } from "../lib/time";

export const exportRoutes = new Hono<AppEnv>();

const fmt = (tz: string, ms: number | null | undefined) => (ms ? DateTime.fromMillis(ms, { zone: tz }).toFormat("yyyy-MM-dd HH:mm") : "");
const rsvpLabel = (s: string | null) => (s === "attending" ? "Attending" : s === "not_attending" ? "Not attending" : "No response");

exportRoutes.get("/events.csv", async (c) => {
  const q = queryParams(c, z.object({ from: TimeParam, to: TimeParam, type: OptString }));
  const cfg = await getConfig(c.env);
  const now = Date.now();
  const events = await listEventSummaries(c.env, cfg, { from: q.from ?? now - 30 * DAY_MS, to: q.to ?? now + 90 * DAY_MS, type: q.type });
  const tz = cfg.timezone;
  const rows: Cell[][] = events.map((e) => [
    fmt(tz, e.startAt),
    fmt(tz, e.endAt),
    e.title,
    e.typeName,
    e.location,
    e.status,
    e.published,
    e.counts.attending,
    e.counts.notAttending,
    e.counts.noResponse,
    e.counts.checkedIn,
    e.counts.slipsMissing,
    e.id,
  ]);
  return csvResponse(
    "events.csv",
    ["Start", "End", "Title", "Type", "Location", "Status", "Published", "Attending", "Not attending", "No response", "Checked in", "Slips missing", "Event id"],
    rows,
  );
});

exportRoutes.get("/events/:file", async (c) => {
  const file = c.req.param("file");
  if (!file.endsWith(".csv")) throw notFound();
  const ev = await getEvent(c.env, file.slice(0, -4));
  if (!ev) throw notFound("Event not found.");
  const cfg = await getConfig(c.env);
  const d = await getEventDetail(c.env, cfg, ev);
  const tz = cfg.timezone;
  const rows: Cell[][] = d.people.map((p) => [
    p.name,
    p.userId,
    p.usergroups.join(" "),
    rsvpLabel(p.rsvp),
    fmt(tz, p.firstRespondedAt),
    fmt(tz, p.respondedAt),
    p.changes,
    p.checkin ? fmt(tz, p.checkin.at) : "",
    p.checkin ? p.checkin.late : "",
    p.checkin?.method ?? "",
    d.slipRequired ? (p.slip?.status ?? "missing") : "",
    p.slip?.fileIds.map((f) => `https://drive.google.com/file/d/${f}/view`).join(" ") ?? "",
  ]);
  return csvResponse(
    `${isoDate(tz, ev.start_at)}-${ev.title}.csv`,
    ["Name", "Slack id", "Groups", "RSVP", "First responded", "Last responded", "Changes", "Checked in", "Late", "Check-in method", "Slip", "Slip files"],
    rows,
  );
});

exportRoutes.get("/activity.csv", async (c) => {
  const q = queryParams(c, z.object({ from: TimeParam, to: TimeParam, user: OptString, event: OptString }));
  const cfg = await getConfig(c.env);
  const tz = cfg.timezone;
  const rows: Cell[][] = [];
  let before: number | undefined;
  // Page through everything in the range (capped to keep the Worker within limits).
  for (let i = 0; i < 50; i++) {
    const page = await queryActivity(c.env, { ...q, limit: 500, before });
    for (const a of page.items) {
      rows.push([
        fmt(tz, a.at),
        a.userName,
        a.userId,
        a.eventTitle,
        fmt(tz, a.eventStart),
        a.kind === "first" ? "First response" : a.kind === "changed" ? "Changed" : "Rejected (responses closed)",
        a.previous ? rsvpLabel(a.previous) : "",
        rsvpLabel(a.action),
        a.source,
      ]);
    }
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  return csvResponse("activity.csv", ["Time", "Name", "Slack id", "Event", "Event start", "Kind", "From", "To", "Source"], rows);
});

exportRoutes.get("/hours.csv", async (c) => {
  const q = queryParams(c, z.object({ from: TimeParam, to: TimeParam }));
  const cfg = await getConfig(c.env);
  const { stats } = await computePeopleStats(c.env, cfg, { from: q.from, to: q.to });
  const rows: Cell[][] = stats.map((s) => [
    s.name,
    s.userId,
    s.usergroups.join(" "),
    s.hours,
    s.checkins,
    s.eligibleEvents,
    s.attendanceRate === null ? "" : Math.round(s.attendanceRate * 1000) / 10,
    s.responses,
    s.attending,
  ]);
  const range = `${q.from ? isoDate(cfg.timezone, q.from) : "start"}_to_${q.to ? isoDate(cfg.timezone, q.to) : "now"}`;
  return csvResponse(
    `hours_${range}.csv`,
    ["Name", "Slack id", "Groups", "Hours", "Check-ins", "Eligible events", "Attendance rate %", "Responses", "Attending"],
    rows,
  );
});
