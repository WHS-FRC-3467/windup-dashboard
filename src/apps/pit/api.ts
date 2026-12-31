/**
 * Windup Pit API, mounted by the hub at /api/pit. Three kinds of callers:
 *   /device/*  the pit computer, with its own key (Authorization: Bearer). It can do nothing else.
 *   /my        a student's own shifts (Slack sign-in)
 *   the rest   staff: mentors read, admins change
 */
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../env";
import { ApiError, jsonBody, jsonErrorHandler, queryParams, sameOriginOnly } from "../../api/http";
import { requireAdmin, requireMentor, requireStudent } from "../../auth/session";
import { getConfig } from "../../config/load";
import { callRequestSchema, syncRequestSchema } from "../../../pit/shared/online";
import { addDevice, callToPit, checkKey, deleteShift, getSetup, listPeople, listShifts, myShifts, overview, removeDevice, saveChecklist, saveShift, sync } from "./ops";

type C = Context<AppEnv>;
const actor = (c: C) => c.get("user")!.email;
const DAY = 86_400_000;

export const pitApi = new Hono<AppEnv>();
pitApi.onError(jsonErrorHandler);
pitApi.use("*", async (c, next) => {
  await next();
  c.res.headers.set("cache-control", "no-store");
});

function deviceKey(c: C): string {
  const m = /^Bearer (wpit_[\w-]{20,100})$/.exec(c.req.header("authorization") ?? "");
  if (!m) throw new ApiError(401, "bad_key", "This key isn't valid. Copy it again from Windup Dashboard.");
  return m[1];
}

pitApi.post("/device/sync", async (c) => {
  const key = deviceKey(c);
  const { status } = await jsonBody(c, syncRequestSchema);
  return c.json(await sync(c.env, await getConfig(c.env), key, status));
});

pitApi.post("/device/call", async (c) => {
  await checkKey(c.env, deviceKey(c));
  const { userId } = await jsonBody(c, callRequestSchema);
  return c.json(await callToPit(c.env, await getConfig(c.env), userId));
});

pitApi.use("*", sameOriginOnly);

pitApi.get("/my", requireStudent, async (c) => c.json(await myShifts(c.env, c.get("slackUser")!.userId)));

pitApi.use("*", requireMentor);

pitApi.get("/overview", async (c) => c.json(await overview(c.env)));

const Range = z.object({ from: z.coerce.number().int(), to: z.coerce.number().int() });
pitApi.get("/shifts", async (c) => {
  const { from, to } = queryParams(c, Range);
  if (to <= from || to - from > 100 * DAY) throw new ApiError(400, "bad_time", "Pick up to 100 days.");
  return c.json(await listShifts(c.env, from, to));
});

const Shift = z.object({
  label: z.string().trim().max(60, "Use a shorter label").optional(),
  startAt: z.number().int().positive(),
  endAt: z.number().int().positive(),
  userIds: z.array(z.string().min(1).max(30)).max(40),
});
pitApi.get("/people", requireAdmin, async (c) => c.json(await listPeople(c.env, await getConfig(c.env))));
pitApi.post("/shifts", requireAdmin, async (c) => c.json(await saveShift(c.env, await getConfig(c.env), actor(c), await jsonBody(c, Shift))));
pitApi.put("/shifts/:id", requireAdmin, async (c) => c.json(await saveShift(c.env, await getConfig(c.env), actor(c), await jsonBody(c, Shift), c.req.param("id"))));
pitApi.delete("/shifts/:id", requireAdmin, async (c) => {
  await deleteShift(c.env, actor(c), c.req.param("id"));
  return c.json({ ok: true });
});

pitApi.get("/setup", requireAdmin, async (c) => c.json(await getSetup(c.env, await getConfig(c.env))));
pitApi.put("/checklist", requireAdmin, async (c) => {
  await saveChecklist(c.env, actor(c), (await jsonBody(c, z.object({ source: z.string().max(10_000, "The list is too long") }))).source);
  return c.json({ ok: true });
});
pitApi.post("/devices", requireAdmin, async (c) => c.json(await addDevice(c.env, actor(c), (await jsonBody(c, z.object({ name: z.string().trim().min(1, "Name the pit computer").max(40) }))).name)));
pitApi.delete("/devices/:id", requireAdmin, async (c) => {
  await removeDevice(c.env, actor(c), c.req.param("id"));
  return c.json({ ok: true });
});
