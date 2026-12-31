/**
 * Puts Nexus and The Blue Alliance together into one event. Nexus knows the queue, times and pits; The Blue
 * Alliance knows scores, rankings and who won. Either one alone is enough to show something.
 *
 * The rules about Nexus come from notes PitFUSION's authors recorded at real events (their CLAUDE.md):
 *
 * - Played matches stay "On field" forever. Only the last one can really be there.
 * - A break, or a bracket spot that isn't decided, clears nowQueuing. Then the last "On field" match may be over.
 * - An estimate that has passed is replaced with the current time, so it isn't an estimate any more.
 * - Practice matches that were skipped stay "Queuing soon".
 */
import type { EventData, Match } from "../../shared/event.ts";
import type { NexusMatch, NexusStatus } from "./nexus.ts";
import type { TbaMatch, TbaRankings } from "./tba.ts";

const MIN = 60_000;
/** A little longer than a match takes. */
const MATCH_LENGTH = 3 * MIN;
type Level = Match["level"];
const ORDER: Level[] = ["practice", "qual", "playoff", "final"];
const PREFIX: Record<Level, string> = { practice: "pm", qual: "qm", playoff: "sf", final: "f" };
/** The Blue Alliance's numbers for 8- and 4-alliance double elimination, the brackets we can draw. */
const DRAWN = new Map([[10, 8], [11, 4]]);

export interface Sources {
  key: string;
  name: string;
  now: number;
  /** When the newest answer that matters arrived. */
  asOf: number;
  nexus: NexusStatus | null;
  nexusAlliances: string[][];
  pits: Record<string, string>;
  map: EventData["map"];
  /** null when The Blue Alliance hasn't answered. */
  tba: { matches: TbaMatch[]; rankings: TbaRankings; alliances: string[][]; playoffType: number | null } | null;
}

export function readLabel(label: string): { level: Level; number: number; replay: boolean } | null {
  const m = /^\s*(practice|qualification|qual|playoff|final)s?\s+(\d+)\b(.*)$/i.exec(label);
  if (!m || Number(m[2]) < 1) return null;
  const word = m[1].toLowerCase();
  return { level: word.startsWith("qual") ? "qual" : (word as Level), number: Number(m[2]), replay: /replay/i.test(m[3]) };
}

interface Result extends Pick<TbaMatch, "time" | "predicted_time" | "actual_time"> {
  level: Level;
  number: number;
  red: string[];
  blue: string[];
  redScore: number | null;
  blueScore: number | null;
  winner: Match["winner"];
}

/** Bracket matches are numbered by set in double elimination. In other formats, by play order. */
function results(matches: TbaMatch[], playoffType: number | null): Result[] {
  const doubleElim = playoffType === null || DRAWN.has(playoffType);
  const rank = { pm: 0, qm: 1, ef: 2, qf: 3, sf: 4, f: 5 };
  const sorted = [...matches].sort((a, b) => rank[a.comp_level] - rank[b.comp_level] || a.match_number - b.match_number || a.set_number - b.set_number);
  let count = 0;
  return sorted.map((m) => {
    const level: Level = m.comp_level === "pm" ? "practice" : m.comp_level === "qm" ? "qual" : m.comp_level === "f" ? "final" : "playoff";
    const { red, blue } = m.alliances;
    const scored = red.score !== null && blue.score !== null;
    return {
      level,
      number: level !== "playoff" ? m.match_number : doubleElim ? m.set_number : ++count,
      red: red.team_keys, blue: blue.team_keys,
      redScore: scored ? red.score : null, blueScore: scored ? blue.score : null,
      winner: scored && (m.winning_alliance === "red" || m.winning_alliance === "blue") ? m.winning_alliance : null,
      time: m.time, predicted_time: m.predicted_time, actual_time: m.actual_time,
    };
  });
}

const slot = (m: { level: Level; number: number }) => `${PREFIX[m.level]}${m.number}`;

function fromResult(r: Result): Match {
  const done = r.redScore !== null;
  return {
    id: slot(r), level: r.level, number: r.number, replay: false, red: r.red, blue: r.blue,
    status: done ? "done" : "scheduled",
    scheduledAt: r.time, queueAt: null, startAt: done ? (r.actual_time ?? r.time) : (r.predicted_time ?? r.time),
    redScore: r.redScore, blueScore: r.blueScore, winner: r.winner, breakAfter: null,
  };
}

type Labeled = { n: NexusMatch; level: Level; number: number; replay: boolean };

function fromNexus(status: NexusStatus, byslot: Map<string, Result>, now: number): Match[] {
  const all: Labeled[] = status.matches.flatMap((n) => {
    const label = readLabel(n.label);
    return label ? [{ n, ...label }] : [];
  });
  const lastField = all.findLastIndex((m) => m.n.status === "On field");
  const reached = (m: Labeled) => m.n.status === "On field" || !!m.n.times.actualOnFieldTime;
  /** A replay that has been on the field owns the score. Until then the score is from the match that didn't count. */
  const replayOf = (m: Labeled) => all.find((x) => x.replay && x.level === m.level && x.number === m.number);

  const score = (m: Labeled): Result | null => {
    const r = byslot.get(slot(m));
    if (!r || r.redScore === null) return null;
    if (!m.replay) return replayOf(m) ? null : r;
    const at = m.n.times.actualOnFieldTime;
    return reached(m) && (!at || !r.actual_time || r.actual_time > at - 10 * MIN) ? r : null;
  };
  const over = (m: Labeled, i: number): boolean => {
    if (m.n.times.actualCommitTime || score(m)) return true;
    if (!m.replay && replayOf(m)) return true;
    if (i < lastField) return m.n.status === "On field" || ORDER.indexOf(m.level) < ORDER.indexOf(all[lastField].level);
    if (i !== lastField) return false;
    const { actualStartTime: started, actualOnFieldTime: entered } = m.n.times;
    if (started) return now - started >= MATCH_LENGTH;
    if (status.nowQueuing !== null) return false;
    // Nothing is queuing, so this one is either being played or was the last before a break.
    // The Blue Alliance has it and will post a score. Give up waiting after half an hour.
    if (byslot.has(slot(m))) return !!entered && now - entered > 30 * MIN;
    return !entered || now - entered > 10 * MIN;
  };

  return all.map((m, i): Match => {
    const t = m.n.times;
    const r = byslot.get(slot(m));
    const done = over(m, i);
    const won = score(m);
    // An estimate at or before the time of the data has passed. While matches are being queued that means "any minute".
    const estimate = (x: number | null | undefined) => (x && (x > status.dataAsOfTime || status.nowQueuing !== null) ? x : null);
    const scheduledAt = t.scheduledStartTime ?? r?.time ?? null;
    const known: Record<string, Match["status"]> = { "On field": "field", "On deck": "deck", "Now queuing": "queuing" };
    return {
      id: `${slot(m)}${m.replay ? "r" : ""}`, level: m.level, number: m.number, replay: m.replay,
      red: m.n.redTeams.length ? m.n.redTeams : (r?.red ?? []), blue: m.n.blueTeams.length ? m.n.blueTeams : (r?.blue ?? []),
      status: done ? "done" : (known[m.n.status] ?? "scheduled"),
      scheduledAt,
      queueAt: t.actualQueueTime ?? estimate(t.estimatedQueueTime),
      startAt: t.actualStartTime ?? (done ? (won?.actual_time ?? t.estimatedStartTime ?? null) : (estimate(t.estimatedStartTime) ?? (scheduledAt && scheduledAt > now ? scheduledAt : null))),
      redScore: won?.redScore ?? null, blueScore: won?.blueScore ?? null, winner: won?.winner ?? null,
      breakAfter: m.n.breakAfter,
    };
  });
}

export function buildEvent(s: Sources): EventData {
  const scored = s.tba ? results(s.tba.matches, s.tba.playoffType) : [];
  const byslot = new Map(scored.map((r) => [slot(r), r]));
  let matches = s.nexus ? fromNexus(s.nexus, byslot, s.now) : [];
  // Whole phases that Nexus doesn't have, like the schedule at an event that doesn't use it for queuing.
  const has = new Set(matches.map((m) => m.level));
  matches = [...matches, ...scored.filter((r) => !has.has(r.level)).map(fromResult)];
  // Sorting is stable, so Nexus's play order holds within a phase.
  matches.sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level));
  // A later match that has been played means an earlier one can't still be on the field.
  const lastDone = matches.findLastIndex((m) => m.status === "done");
  matches.forEach((m, i) => i < lastDone && m.status === "field" && (m.status = "done"));
  // In the bracket, a replay takes the place of the match that didn't count.
  const replayed = new Set(matches.filter((m) => m.replay && ORDER.indexOf(m.level) >= 2).map(slot));
  matches = matches.filter((m) => m.replay || !replayed.has(slot(m)));
  // Best two of three: once an alliance has two, the rest won't be played.
  const wins = (side: string) => matches.filter((m) => m.level === "final" && m.winner === side).length;
  if (wins("red") >= 2 || wins("blue") >= 2) matches = matches.filter((m) => m.level !== "final" || m.status === "done");

  const type = s.tba?.playoffType ?? null;
  const alliances = s.tba?.alliances.length ? s.tba.alliances : s.nexusAlliances;
  // While alliances are being picked, Nexus may list only the first few.
  const size = type === null ? (alliances.length > 4 ? 8 : 0) : (DRAWN.get(type) ?? 0);
  const rankings = s.tba?.rankings;
  const hasRp = /rank|\brp\b/i.test(rankings?.sort_order_info[0]?.name ?? "");

  return {
    key: s.key,
    name: s.name,
    asOf: s.asOf,
    matches,
    rankings: (rankings?.rankings ?? [])
      .map((r) => ({ rank: r.rank, team: r.team_key, record: r.record ? `${r.record.wins}-${r.record.losses}-${r.record.ties}` : "", rp: hasRp ? (r.sort_orders[0] ?? null) : null }))
      .sort((a, b) => a.rank - b.rank),
    alliances: alliances.some((a) => a.length) ? [...alliances, ...Array.from({ length: Math.max(0, size - alliances.length) }, () => [])] : [],
    drawBracket: type === null || DRAWN.has(type),
    messages: [
      ...(s.nexus?.announcements ?? []).map((a) => ({ id: `a:${a.id}`, kind: "announcement" as const, team: null, text: a.announcement, at: a.postedTime })),
      ...(s.nexus?.partsRequests ?? []).map((p) => ({ id: `p:${p.id}`, kind: "parts" as const, team: p.requestedByTeam ? String(p.requestedByTeam) : null, text: p.parts, at: p.postedTime })),
    ].sort((a, b) => b.at - a.at),
    pits: s.pits,
    map: s.map,
  };
}
