/**
 * Stands in for Nexus and The Blue Alliance, to try the live screens without keys or an event:
 *
 *     npm run fake-feeds -- --from quals        (practice, quals, selection, playoffs or finals)
 *     WINDUP_FAKE_FEEDS=http://localhost:3999 npm start
 *
 * Any key works. It sends the demo event in the services' own formats, with the habits their real data has. It is
 * written from their documentation, so it isn't proof that the real ones do the same.
 */
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { DEMO_LENGTH, DEMO_STARTS, demoEvent } from "../server/demo.ts";
import { localDay } from "../server/feeds/feed.ts";
import type { EventData, Match } from "../shared/event.ts";

const NEXUS_LEVEL = { practice: "Practice", qual: "Qualification", playoff: "Playoff", final: "Final" };
const label = (m: Match) => `${NEXUS_LEVEL[m.level]} ${m.number}`;
const orNull = (teams: string[]) => (teams.length ? teams : null);

/** What Nexus would say about this event right now. */
export function rawNexus(e: EventData) {
  const now = e.asOf;
  const active = e.matches.filter((m) => m.status === "deck" || m.status === "queuing");
  // An estimate never sits in the past: it is moved up to the time of the data.
  const est = (t: number | null) => (t === null ? null : Math.max(t, now));
  return {
    eventKey: e.key,
    dataAsOfTime: now,
    nowQueuing: active.length ? label(active.at(-1)!) : null,
    matches: e.matches.map((m) => {
      const past = m.status === "done" || m.status === "field";
      const queued = past || m.status === "deck" || m.status === "queuing";
      return {
        label: label(m),
        // Played matches are never moved on from "On field".
        status: past ? "On field" : m.status === "deck" ? "On deck" : m.status === "queuing" ? "Now queuing" : "Queuing soon",
        redTeams: orNull(m.red),
        blueTeams: orNull(m.blue),
        times: {
          scheduledStartTime: m.level === "qual" ? m.scheduledAt : null,
          estimatedQueueTime: queued ? m.queueAt : est(m.queueAt),
          estimatedStartTime: past ? m.startAt : est(m.startAt),
          actualQueueTime: queued ? m.queueAt : null,
          actualOnFieldTime: past ? m.startAt! - 60_000 : null,
          // Playoffs were never seen with these.
          actualStartTime: past && m.level === "practice" ? m.startAt : null,
        },
        breakAfter: m.breakAfter,
        replayOf: null,
      };
    }),
    announcements: e.messages.filter((m) => m.kind === "announcement").map((m) => ({ id: m.id, announcement: m.text, postedTime: m.at })),
    partsRequests: e.messages.filter((m) => m.kind === "parts").map((m) => ({ id: m.id, parts: m.text, requestedByTeam: m.team, postedTime: m.at })),
  };
}

export function rawNexusMap(e: EventData) {
  const el = (b: { x: number; y: number; w: number; h: number }) => ({ position: { x: b.x + b.w / 2, y: b.y + b.h / 2 }, size: { x: b.w, y: b.h } });
  return {
    size: { x: e.map!.width, y: e.map!.height },
    pits: Object.fromEntries(e.map!.pits.map((p) => [p.address, { ...el(p), team: Object.entries(e.pits).find(([, a]) => a === p.address)?.[0] ?? null }])),
    areas: Object.fromEntries(e.map!.areas.map((a, i) => [`a${i}`, { ...el(a), label: a.label }])),
    labels: null,
    arrows: null,
    walls: null,
  };
}

const sec = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));

/** What The Blue Alliance would say about its matches. It has no practice matches here. */
export function rawTbaMatches(e: EventData) {
  return e.matches
    .filter((m) => m.level !== "practice")
    .map((m) => {
      const [comp_level, set_number, match_number] = m.level === "qual" ? ["qm", 1, m.number] : m.level === "playoff" ? ["sf", m.number, 1] : ["f", 1, m.number];
      const side = (teams: string[], score: number | null) => ({ score: score ?? -1, team_keys: teams.map((t) => `frc${t}`), surrogate_team_keys: [], dq_team_keys: [] });
      return {
        key: `${e.key}_${comp_level}${m.number}`, comp_level, set_number, match_number, event_key: e.key,
        alliances: { red: side(m.red, m.redScore), blue: side(m.blue, m.blueScore) },
        winning_alliance: m.winner ?? "",
        time: sec(m.scheduledAt), predicted_time: sec(m.startAt), actual_time: m.redScore === null ? null : sec(m.startAt),
      };
    })
    // The Blue Alliance doesn't promise an order.
    .sort((a, b) => a.key.localeCompare(b.key));
}

export const rawTbaRankings = (e: EventData) =>
  e.rankings.length
    ? {
        rankings: e.rankings.map((r) => {
          const [wins, losses, ties] = r.record.split("-").map(Number);
          return { rank: r.rank, team_key: `frc${r.team}`, matches_played: wins + losses, dq: 0, extra_stats: [], qual_average: null, record: { wins, losses, ties }, sort_orders: [r.rp, 100] };
        }),
        sort_order_info: [{ name: "Ranking Score", precision: 2 }, { name: "Avg Match", precision: 2 }],
        extra_stats_info: [],
      }
    : null;

export const rawTbaAlliances = (e: EventData) =>
  e.alliances.length ? e.alliances.map((a, i) => ({ name: `Alliance ${i + 1}`, declines: [], backup: null, picks: a.map((t) => `frc${t}`) })) : null;

export function rawTbaEvent(e: EventData, day: string) {
  return { key: e.key, name: e.name, short_name: "Demo", start_date: day, end_date: day, year: Number(day.slice(0, 4)), playoff_type: 10, webcasts: [{ type: "twitch", channel: "firstinspires", date: null }] };
}

export function fakeFeeds(event: () => EventData, team: string, today = () => localDay(Date.now())) {
  const app = new Hono();
  const send = (body: unknown, ifNoneMatch?: string) => {
    const text = JSON.stringify(body);
    const etag = `W/"${createHash("sha1").update(text).digest("hex")}"`;
    return ifNoneMatch === etag ? new Response(null, { status: 304, headers: { etag } }) : new Response(text, { headers: { "content-type": "application/json", etag } });
  };
  app.use("/nexus/*", async (c, next) => (c.req.header("nexus-api-key") ? next() : c.text("Missing API key", 401)));
  app.use("/tba/*", async (c, next) => (c.req.header("x-tba-auth-key") ? next() : c.json({ Error: "X-TBA-Auth-Key is required" }, 401)));
  app.get("/nexus/events", () => send({ [event().key]: { name: event().name } }));
  app.get("/nexus/event/demo", () => send(rawNexus(event())));
  app.get("/nexus/event/demo/pits", () => send(event().pits));
  app.get("/nexus/event/demo/map", () => send(rawNexusMap(event())));
  app.get("/nexus/event/demo/alliances", () => send(event().alliances));
  app.get("/tba/status", () => send({ current_season: 2027 }));
  app.get(`/tba/team/frc${team}/events/:year/simple`, () => send([rawTbaEvent(event(), today())]));
  const tba = (path: string, body: () => unknown) => app.get(`/tba/event/demo${path}`, (c) => send(body(), c.req.header("if-none-match")));
  tba("", () => rawTbaEvent(event(), today()));
  tba("/matches/simple", () => rawTbaMatches(event()));
  tba("/rankings", () => rawTbaRankings(event()));
  tba("/alliances", () => rawTbaAlliances(event()));
  return app;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { from: { type: "string", default: "quals" }, team: { type: "string", default: "3467" }, port: { type: "string", default: "3999" } } });
  const from = DEMO_STARTS[values.from];
  if (from === undefined) {
    console.error(`Use --from ${Object.keys(DEMO_STARTS).join("|")}`);
    process.exit(2);
  }
  const startedAt = Date.now() - from;
  serve({ fetch: fakeFeeds(() => demoEvent(Math.min(Date.now() - startedAt, DEMO_LENGTH), startedAt, values.team), values.team).fetch, hostname: "127.0.0.1", port: Number(values.port) }, (i) =>
    console.log(`Made-up Nexus and Blue Alliance on http://localhost:${i.port}. Use any 8 letters as a key.`),
  );
}
