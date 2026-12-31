/**
 * One event, in our own shape. Nexus and The Blue Alliance each get a small program that turns their
 * data into this, so the screens and the rules below never deal with either service directly.
 */
import { z } from "zod";

const team = z.string().min(1);
const time = z.number().nullable();

export const matchSchema = z.object({
  /** Unique within the event, e.g. "qm12". */
  id: z.string(),
  level: z.enum(["practice", "qual", "playoff", "final"]),
  number: z.number().int().positive(),
  /** Played again because the first try didn't count. */
  replay: z.boolean().default(false),
  /** In station order when known. Empty until the teams are known. */
  red: z.array(team),
  blue: z.array(team),
  /** "done" means played, whether or not a score has posted. */
  status: z.enum(["scheduled", "soon", "queuing", "deck", "field", "done"]),
  /** From the published schedule. Playoffs usually have none. */
  scheduledAt: time,
  /** Best current estimates. */
  queueAt: time,
  startAt: time,
  redScore: z.number().nullable(),
  blueScore: z.number().nullable(),
  winner: z.enum(["red", "blue"]).nullable(),
  /** Name of a break that follows this match, e.g. "Lunch". */
  breakAfter: z.string().nullable(),
});
export type Match = z.infer<typeof matchSchema>;

const box = z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() });

export const eventSchema = z.object({
  key: z.string(),
  name: z.string(),
  /** When the source says this data was true. */
  asOf: z.number(),
  /** In play order. */
  matches: z.array(matchSchema),
  rankings: z.array(z.object({ rank: z.number(), team, record: z.string(), rp: z.number().nullable() })),
  /** Alliance 1 first. Empty until selection. */
  alliances: z.array(z.array(team)),
  /** False for playoff formats we don't draw. */
  drawBracket: z.boolean().default(true),
  messages: z.array(
    z.object({ id: z.string(), kind: z.enum(["announcement", "parts"]), team: team.nullable(), text: z.string(), at: z.number() }),
  ),
  /** Team number to pit address, e.g. "B4". */
  pits: z.record(team, z.string()),
  /** x and y are each box's top left corner. */
  map: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
      pits: z.array(box.extend({ address: z.string() })),
      areas: z.array(box.extend({ label: z.string() })),
      /** Words and walls drawn on the floor plan. */
      labels: z.array(box.extend({ label: z.string() })).default([]),
      walls: z.array(box).default([]),
    })
    .nullable(),
});
export type EventData = z.infer<typeof eventSchema>;

export type Side = "red" | "blue";

const LEVEL = { practice: "Practice", qual: "Qual", playoff: "Playoff", final: "Final" } as const;
export const matchName = (m: Pick<Match, "level" | "number" | "replay">) => `${LEVEL[m.level]} ${m.number}${m.replay ? " replay" : ""}`;

export function sideOf(m: Match, team: string): Side | null {
  return m.red.includes(team) ? "red" : m.blue.includes(team) ? "blue" : null;
}

export const ourMatches = (e: EventData, team: string) => e.matches.filter((m) => sideOf(m, team));

/** Our first match that hasn't been played, including one on the field now. */
export const nextMatch = (e: EventData, team: string) => ourMatches(e, team).find((m) => m.status !== "done") ?? null;

export interface Countdown {
  /** What the pit should do or wait for. */
  label: string;
  /** Milliseconds left, or null when there is nothing to count down to. */
  left: number | null;
  /** True once the team should be moving. */
  urgent: boolean;
}

/** Counts down to queuing first, because that is when the robot leaves the pit, then to the start. */
export function countdown(m: Match, now: number): Countdown {
  const toStart = m.startAt === null ? null : Math.max(0, m.startAt - now);
  switch (m.status) {
    case "done":
      return { label: "Played", left: null, urgent: false };
    case "field":
      return { label: "On the field", left: null, urgent: true };
    case "deck":
      return { label: "On deck, starts in", left: toStart, urgent: true };
    case "queuing":
      return { label: "Queue now, starts in", left: toStart, urgent: true };
  }
  if (m.queueAt !== null) {
    const left = m.queueAt - now;
    // The time has passed but nobody has called us: the event is running late.
    if (left <= 0) return { label: "Queuing any minute", left: null, urgent: true };
    return { label: "Queues in", left, urgent: false };
  }
  if (toStart === null) return { label: "Time not posted", left: null, urgent: false };
  return toStart > 0 ? { label: "Starts in", left: toStart, urgent: false } : { label: "Starts any minute", left: null, urgent: true };
}

/** "1:05:09", "12:30" or "0:45". */
export function clockText(ms: number): string {
  const s = Math.ceil(ms / 1000);
  const [h, m, sec] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, String(s % 60).padStart(2, "0")];
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * Minutes the field is behind (negative means ahead), from the next match that has both a published
 * time and an estimate. null when there is no such match, or when the gap is so large that the match
 * has really moved to another day.
 */
export function minutesBehind(e: EventData): number | null {
  const m = e.matches.find((x) => x.status !== "done" && x.status !== "field" && x.scheduledAt !== null && x.startAt !== null);
  if (!m) return null;
  const minutes = Math.round((m.startAt! - m.scheduledAt!) / 60_000);
  return Math.abs(minutes) > 180 ? null : minutes;
}

export function behindText(minutes: number | null): string | null {
  if (minutes === null) return null;
  if (Math.abs(minutes) < 3) return "On time";
  return minutes > 0 ? `${minutes} min behind` : `${-minutes} min ahead`;
}

/** What is happening on the field right now. */
export function fieldNow(e: EventData): { field: Match | null; deck: Match | null; queuing: Match | null; onBreak: string | null } {
  const at = (status: Match["status"]) => e.matches.find((m) => m.status === status) ?? null;
  const field = at("field");
  const next = e.matches.findIndex((m) => m.status !== "done");
  const last = next === 0 ? null : (e.matches.at(next === -1 ? -1 : next - 1) ?? null);
  return { field, deck: at("deck"), queuing: at("queuing"), onBreak: field || !last ? null : last.breakAfter };
}

// ---------------------------------------------------------------- playoff bracket

type Source = { seed: number } | { winner: number } | { loser: number };
export interface Slot {
  number: number;
  round: string;
  bracket: "upper" | "lower";
  red: Source;
  blue: Source;
}

/** The standard FRC 8-alliance double elimination bracket. */
export const BRACKET_8: Slot[] = [
  { number: 1, round: "Round 1", bracket: "upper", red: { seed: 1 }, blue: { seed: 8 } },
  { number: 2, round: "Round 1", bracket: "upper", red: { seed: 4 }, blue: { seed: 5 } },
  { number: 3, round: "Round 1", bracket: "upper", red: { seed: 2 }, blue: { seed: 7 } },
  { number: 4, round: "Round 1", bracket: "upper", red: { seed: 3 }, blue: { seed: 6 } },
  { number: 5, round: "Round 2", bracket: "lower", red: { loser: 1 }, blue: { loser: 2 } },
  { number: 6, round: "Round 2", bracket: "lower", red: { loser: 3 }, blue: { loser: 4 } },
  { number: 7, round: "Round 2", bracket: "upper", red: { winner: 1 }, blue: { winner: 2 } },
  { number: 8, round: "Round 2", bracket: "upper", red: { winner: 3 }, blue: { winner: 4 } },
  { number: 9, round: "Round 3", bracket: "lower", red: { loser: 7 }, blue: { winner: 6 } },
  { number: 10, round: "Round 3", bracket: "lower", red: { loser: 8 }, blue: { winner: 5 } },
  { number: 11, round: "Round 4", bracket: "upper", red: { winner: 7 }, blue: { winner: 8 } },
  { number: 12, round: "Round 4", bracket: "lower", red: { winner: 10 }, blue: { winner: 9 } },
  { number: 13, round: "Round 5", bracket: "lower", red: { loser: 11 }, blue: { winner: 12 } },
];
/** The 4-alliance version some offseason events use. Match numbers mean different things in it. */
export const BRACKET_4: Slot[] = [
  { number: 1, round: "Round 1", bracket: "upper", red: { seed: 1 }, blue: { seed: 4 } },
  { number: 2, round: "Round 1", bracket: "upper", red: { seed: 2 }, blue: { seed: 3 } },
  { number: 3, round: "Round 2", bracket: "upper", red: { winner: 1 }, blue: { winner: 2 } },
  { number: 4, round: "Round 2", bracket: "lower", red: { loser: 1 }, blue: { loser: 2 } },
  { number: 5, round: "Round 3", bracket: "lower", red: { loser: 3 }, blue: { winner: 4 } },
];

export interface BracketTeam {
  /** Alliance number, or null when it isn't decided. */
  alliance: number | null;
  text: string;
  ours: boolean;
}
export interface BracketCard extends Slot {
  match: Match | null;
  redTeam: BracketTeam;
  blueTeam: BracketTeam;
}
export interface Bracket {
  cards: BracketCard[];
  /** Best two of three. */
  finals: { matches: Match[]; redTeam: BracketTeam; blueTeam: BracketTeam; redWins: number; blueWins: number };
}

/** The bracket, or null when alliances aren't picked or the event uses a format we don't draw. */
export function buildBracket(e: EventData, team: string): Bracket | null {
  const layout = e.alliances.length === 8 ? BRACKET_8 : e.alliances.length === 4 ? BRACKET_4 : null;
  if (!layout || !e.drawBracket) return null;
  const won = new Map<number, number | null>();
  const lost = new Map<number, number | null>();

  const allianceOf = (teams: string[]) => {
    const i = e.alliances.findIndex((a) => teams.some((t) => a.includes(t)));
    return i < 0 ? null : i + 1;
  };
  const describe = (source: Source, teams: string[]): BracketTeam => {
    // The teams actually in the match are the best evidence; otherwise work it out from results.
    const alliance =
      allianceOf(teams) ??
      ("seed" in source ? source.seed : "winner" in source ? (won.get(source.winner) ?? null) : (lost.get(source.loser) ?? null));
    if (alliance === null) return { alliance, text: "winner" in source ? `Winner of ${source.winner}` : `Loser of ${(source as { loser: number }).loser}`, ours: false };
    return { alliance, text: e.alliances[alliance - 1].join(" ") || `Alliance ${alliance}`, ours: e.alliances[alliance - 1].includes(team) };
  };

  const cards = layout.map((slot): BracketCard => {
    const match = e.matches.find((m) => m.level === "playoff" && m.number === slot.number) ?? null;
    const redTeam = describe(slot.red, match?.red ?? []);
    const blueTeam = describe(slot.blue, match?.blue ?? []);
    if (match?.winner) {
      won.set(slot.number, match.winner === "red" ? redTeam.alliance : blueTeam.alliance);
      lost.set(slot.number, match.winner === "red" ? blueTeam.alliance : redTeam.alliance);
    }
    return { ...slot, match, redTeam, blueTeam };
  });
  const finals = e.matches.filter((m) => m.level === "final");
  const upper = layout.filter((s) => s.bracket === "upper").at(-1)!.number;
  const lower = layout.filter((s) => s.bracket === "lower").at(-1)!.number;
  return {
    cards,
    finals: {
      matches: finals,
      redTeam: describe({ winner: upper }, finals[0]?.red ?? []),
      blueTeam: describe({ winner: lower }, finals[0]?.blue ?? []),
      redWins: finals.filter((m) => m.winner === "red").length,
      blueWins: finals.filter((m) => m.winner === "blue").length,
    },
  };
}

/** "just now", "4 min ago", "2 h ago". */
export function ageText(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
}
/** Older than this, the screen says so. Sources check about every 15 seconds. */
export const STALE_MS = 2 * 60_000;
