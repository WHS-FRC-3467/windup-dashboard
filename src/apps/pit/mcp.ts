/**
 * Windup Pit tools for the Claude connector. They call the same functions as the dashboard (./ops.ts).
 * There is deliberately no tool that calls someone to the pit: connector tools never send Slack messages.
 */
import { DateTime } from "luxon";
import { z } from "zod";
import { ApiError } from "../../api/http";
import { defineTool, type McpTool, type McpToolContext } from "../../mcp/types";
import { listPeople, listShifts, overview, saveShift } from "./ops";
import type { PitShift } from "./types";

const DAY = 86_400_000;
const at = (ctx: McpToolContext, ms: number) => DateTime.fromMillis(ms, { zone: ctx.cfg.timezone }).toISO({ suppressMilliseconds: true });
const shift = (ctx: McpToolContext, s: PitShift) => ({
  id: s.id, label: s.label || null, start: at(ctx, s.startAt), end: at(ctx, s.endAt), people: s.people.map((p) => ({ userId: p.userId, name: p.name })),
});

/** "2027-03-05T08:00" is read in the team's time zone. */
function time(ctx: McpToolContext, text: string): number {
  const t = DateTime.fromISO(text, { zone: ctx.cfg.timezone });
  if (!t.isValid) throw new ApiError(400, "bad_time", `"${text}" isn't a date and time like 2027-03-05T08:00.`);
  return t.toMillis();
}

const status = defineTool({
  name: "pit_status",
  title: "Pit status",
  description: "What the pit's Mac mini last reported: robot readiness, next match, checklist progress, batteries, pit test and borrowed tools, with when it reported, plus who is on pit shift now and soon.",
  input: z.object({}),
  access: "read",
  async run(ctx) {
    const o = await overview(ctx.env);
    const { checklistItems: _items, at: _at, ...rest } = o.status ?? ({} as Record<string, unknown>);
    return { lastReport: o.seenAt === null ? null : at(ctx, o.seenAt), pit: o.status ? rest : null, shifts: o.shifts.slice(0, 50).map((s) => shift(ctx, s)) };
  },
});

const shifts = defineTool({
  name: "pit_list_shifts",
  title: "List pit shifts",
  description: "Pit shifts between two dates (at most 31 days), with who is on each. Dates are YYYY-MM-DD in the team's time zone.",
  input: z.object({ from: z.string().describe("First day, YYYY-MM-DD"), to: z.string().describe("Last day, YYYY-MM-DD") }),
  access: "read",
  async run(ctx, i) {
    const from = time(ctx, i.from);
    const to = time(ctx, i.to) + DAY;
    if (to <= from || to - from > 32 * DAY) throw new ApiError(400, "bad_time", "Pick a range of 1 to 31 days.");
    const list = await listShifts(ctx.env, from, to);
    return { shifts: list.slice(0, 100).map((s) => shift(ctx, s)), more: Math.max(0, list.length - 100) };
  },
});

const people = defineTool({
  name: "pit_list_people",
  title: "List people for pit shifts",
  description: "Everyone who can be put on a pit shift, with the user id pit_add_shift needs. Pass a name to narrow it down.",
  input: z.object({ name: z.string().optional().describe("Part of a name") }),
  access: "read",
  async run(ctx, i) {
    const q = i.name?.trim().toLowerCase() ?? "";
    const list = (await listPeople(ctx.env, ctx.cfg)).filter((p) => p.name.toLowerCase().includes(q));
    return { people: list.slice(0, 100).map((p) => ({ userId: p.userId, name: p.name })), more: Math.max(0, list.length - 100) };
  },
});

const addShift = defineTool({
  name: "pit_add_shift",
  title: "Add a pit shift",
  description: "Adds one pit shift. Times are in the team's time zone, like 2027-03-05T08:00. It doesn't check whether someone is already on another shift, so list the shifts first. Nobody is messaged.",
  input: z.object({
    start: z.string().describe("Start, like 2027-03-05T08:00"),
    end: z.string().describe("End, like 2027-03-05T10:00"),
    userIds: z.array(z.string()).max(40).describe("From pit_list_people"),
    label: z.string().max(60).optional().describe("Optional, like Mechanical"),
  }),
  access: "write",
  async run(ctx, i) {
    return shift(ctx, await saveShift(ctx.env, ctx.cfg, ctx.caller.email, { startAt: time(ctx, i.start), endAt: time(ctx, i.end), userIds: i.userIds, label: i.label }));
  },
});

export const pitMcpTools: McpTool[] = [status, shifts, people, addShift];
