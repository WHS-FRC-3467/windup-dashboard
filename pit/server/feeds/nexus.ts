/**
 * Nexus (https://frc.nexus/api/v1/docs): queue status, times, announcements, parts requests, pits and alliances.
 * Everything is optional here: one odd match must never blank the screen.
 */
import { z } from "zod";
import type { EventData } from "../../shared/event.ts";

/** Keeps the items that make sense and drops the rest. */
export const listOf = <T extends z.ZodType>(item: T) =>
  z
    .array(z.unknown())
    .nullish()
    .catch(null)
    .transform((list) => (list ?? []).flatMap((x) => { const r = item.safeParse(x); return r.success ? [r.data] : []; }));

const time = z.number().nullish().catch(null).transform((t) => t ?? null);
/** An unfilled station is null, and so is a whole alliance that isn't decided. The order means nothing. */
const teams = listOf(z.union([z.string(), z.number()]).transform(String));

const match = z.object({
  label: z.string(),
  status: z.string().nullish().transform((s) => s ?? ""),
  redTeams: teams,
  blueTeams: teams,
  times: z
    .object({
      scheduledStartTime: time, estimatedQueueTime: time, estimatedStartTime: time,
      actualQueueTime: time, actualOnFieldTime: time, actualStartTime: time, actualCommitTime: time,
    })
    .partial()
    .nullish()
    .catch(null)
    .transform((t) => t ?? {}),
  breakAfter: z.string().nullish().catch(null).transform((b) => b || null),
});
export type NexusMatch = z.infer<typeof match>;

export const nexusStatusSchema = z.object({
  dataAsOfTime: z.number(),
  /** The match called to queue most recently. null means Nexus isn't queuing: a break, or a bracket spot not decided. */
  nowQueuing: z.string().nullish().transform((x) => x || null),
  matches: listOf(match),
  announcements: listOf(z.object({ id: z.string(), announcement: z.string(), postedTime: z.number() })),
  partsRequests: listOf(z.object({ id: z.string(), parts: z.string(), requestedByTeam: z.union([z.string(), z.number()]).nullish(), postedTime: z.number() })),
});
export type NexusStatus = z.infer<typeof nexusStatusSchema>;

export const nexusPitsSchema = z.record(z.string(), z.string());

/** Captain first, by seed. Fills in while alliances are being picked. */
export const nexusAlliancesSchema = z.array(teams);

const xy = z.object({ x: z.number(), y: z.number() });
const element = z.object({ position: xy, size: xy, angle: z.number().nullish() });
const group = <T extends z.ZodType>(item: T) =>
  z
    .record(z.string(), z.unknown())
    .nullish()
    .catch(null)
    .transform((all) => Object.entries(all ?? {}).flatMap(([key, x]) => { const r = item.safeParse(x); return r.success ? [{ key, ...(r.data as z.infer<T> & object) }] : []; }));

export const nexusMapSchema = z.object({
  size: xy,
  pits: group(element.extend({ team: z.union([z.string(), z.number()]).nullish() })),
  areas: group(element.extend({ label: z.string() })),
  labels: group(element.extend({ label: z.string() })),
  walls: group(element),
});

/** Nexus gives each box's center and a turn. We draw upright boxes, so a quarter turn swaps the sides. */
function box(e: z.infer<typeof element>) {
  const turned = Math.abs((((e.angle ?? 0) % 180) + 180) % 180 - 90) < 45;
  const [w, h] = turned ? [e.size.y, e.size.x] : [e.size.x, e.size.y];
  return { x: e.position.x - w / 2, y: e.position.y - h / 2, w, h };
}
const drawable = (e: { size: { x: number; y: number } }) => e.size.x > 0 && e.size.y > 0;

/** The map in our shape, and the teams it names. */
export function readMap(m: z.infer<typeof nexusMapSchema>): { map: EventData["map"]; pits: Record<string, string> } {
  const pits = m.pits.filter(drawable);
  return {
    map:
      drawable({ size: m.size }) && pits.length
        ? {
            width: m.size.x,
            height: m.size.y,
            pits: pits.map((p) => ({ address: p.key, ...box(p) })),
            areas: m.areas.filter(drawable).map((a) => ({ label: a.label, ...box(a) })),
            labels: m.labels.filter(drawable).map((a) => ({ label: a.label, ...box(a) })),
            walls: m.walls.filter(drawable).map(box),
          }
        : null,
    pits: Object.fromEntries(m.pits.flatMap((p) => (p.team ? [[String(p.team), p.key]] : []))),
  };
}
