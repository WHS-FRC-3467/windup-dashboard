/** The Blue Alliance (https://www.thebluealliance.com/apidocs/v3): schedule, scores, rankings, alliances and the stream. */
import { z } from "zod";
import { listOf } from "./nexus.ts";

const seconds = z.number().nullish().transform((t) => (t ? t * 1000 : null));
/** "frc3467" to "3467". */
const team = z.string().transform((k) => k.replace(/^frc/, ""));
const side = z.object({ score: z.number().nullish().transform((s) => (s === null || s === undefined || s < 0 ? null : s)), team_keys: listOf(team) });

const match = z.object({
  comp_level: z.enum(["pm", "qm", "ef", "qf", "sf", "f"]),
  set_number: z.number().int(),
  match_number: z.number().int().positive(),
  alliances: z.object({ red: side, blue: side }),
  /** An empty string for a tie. */
  winning_alliance: z.string().nullish(),
  time: seconds,
  predicted_time: seconds,
  actual_time: seconds,
});
export type TbaMatch = z.infer<typeof match>;
export const tbaMatchesSchema = listOf(match);

const record = z.object({ wins: z.number(), losses: z.number(), ties: z.number() });
/** Before the first match, The Blue Alliance answers with null. */
export const tbaRankingsSchema = z
  .object({
    rankings: listOf(z.object({ rank: z.number(), team_key: team, record: record.nullish(), sort_orders: listOf(z.number()) })),
    sort_order_info: listOf(z.object({ name: z.string() })),
  })
  .nullable();
export type TbaRankings = z.infer<typeof tbaRankingsSchema>;

export const tbaAlliancesSchema = z
  .array(z.object({ picks: listOf(team), backup: z.object({ in: team }).nullish().catch(null) }))
  .nullable()
  .transform((list) => (list ?? []).map((a) => [...new Set([...a.picks, ...(a.backup ? [a.backup.in] : [])])]));

const event = z.object({ key: z.string(), name: z.string(), start_date: z.string(), end_date: z.string() });
export type TbaEvent = z.infer<typeof event>;
export const tbaTeamEventsSchema = listOf(event);

export const tbaEventSchema = event.extend({
  short_name: z.string().nullish(),
  playoff_type: z.number().nullish(),
  webcasts: listOf(z.object({ type: z.string(), channel: z.string(), date: z.string().nullish() })),
});
export type TbaEventInfo = z.infer<typeof tbaEventSchema>;

/** The event's stream as a link the screens can play. Some events have a different video each day. */
export function streamLink(webcasts: TbaEventInfo["webcasts"], today: string): string | null {
  const links = webcasts.flatMap((w) => {
    const url = w.type === "youtube" ? `https://www.youtube.com/watch?v=${encodeURIComponent(w.channel)}` : w.type === "twitch" ? `https://www.twitch.tv/${encodeURIComponent(w.channel)}` : null;
    return url ? [{ url, date: w.date ?? null }] : [];
  });
  return (links.find((l) => l.date === today) ?? links.find((l) => l.date === null) ?? links[0])?.url ?? null;
}

/** The event going on now, or else the next one. An event still counts the morning after it ends. */
export function currentEvent(events: TbaEvent[], today: string): TbaEvent | null {
  return [...events].sort((a, b) => a.start_date.localeCompare(b.start_date)).find((e) => e.end_date >= today) ?? null;
}
