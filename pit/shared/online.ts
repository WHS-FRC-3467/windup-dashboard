/**
 * What the pit computer and Windup Dashboard send each other. Both halves check against this file, so it must only
 * import zod. The pit computer starts every conversation, because nothing on the internet can reach it in a pit.
 *
 * Each kind of data is changed on one side only, so nothing conflicts after an outage: the dashboard owns
 * shifts, the checklist's items and who can be called; the pit computer owns everything that happens in the pit.
 */
import { z } from "zod";

const text = (max: number) => z.string().max(max);
const count = z.number().int().nonnegative();

/** A summary of the pit for people who aren't there. The newest one replaces the last. */
export const pitStatusSchema = z.object({
  /** The pit computer's clock when it was made. */
  at: z.number(),
  /** The readiness line from the Robot screen. */
  robot: z.object({ tone: z.enum(["good", "warn", "bad", "off"]), text: text(200) }),
  /** null when no match is coming up. */
  nextMatch: z.object({ name: text(40), side: z.enum(["red", "blue"]).nullable(), queueAt: z.number().nullable(), startAt: z.number().nullable() }).nullable(),
  checklist: z.object({ label: text(40), done: count, total: count }),
  battery: z.object({ inRobot: text(60).nullable(), next: text(60).nullable() }),
  pitTest: z.object({ text: text(60), detail: text(200), at: z.number() }).nullable(),
  loans: z.object({ out: count, needed: count }),
  /** The items the pit uses now, so an admin can start from them. */
  checklistItems: text(10_000),
});
export type PitStatus = z.infer<typeof pitStatusSchema>;

export const syncRequestSchema = z.object({ status: pitStatusSchema });

export const personSchema = z.object({
  /** Slack user id. */
  id: text(30),
  /** First name and last initial, because the TV is public. */
  name: text(100),
});
export type OnlinePerson = z.infer<typeof personSchema>;

export const shiftSchema = z.object({ id: text(60), label: text(60), startAt: z.number(), endAt: z.number(), people: z.array(personSchema) });
export type OnlineShift = z.infer<typeof shiftSchema>;

export const syncResponseSchema = z.object({
  /** null until an admin saves a list online. Until then the pit's own list is used. */
  checklist: text(10_000).nullable(),
  /** From a few hours ago to a few days ahead, in order. */
  shifts: z.array(shiftSchema),
  /** Everyone who can be called to the pit. */
  people: z.array(personSchema),
  /** An admin has switched on Slack messages and picked a channel. */
  callsOn: z.boolean(),
});
export type SyncResponse = z.infer<typeof syncResponseSchema>;

export const callRequestSchema = z.object({ userId: text(30).min(1) });

/** Pit shifts on now, and the next ones to start. */
export function currentShifts<T extends { startAt: number; endAt: number }>(shifts: T[], now: number): { on: T[]; next: T[] } {
  const later = shifts.filter((s) => s.startAt > now).sort((a, b) => a.startAt - b.startAt);
  return { on: shifts.filter((s) => s.startAt <= now && s.endAt > now), next: later.filter((s) => s.startAt === later[0].startAt) };
}
