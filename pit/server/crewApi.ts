import { Hono, type Context } from "hono";
import { z } from "zod";
import { loanStatus, newLoanSchema } from "../shared/crew.ts";
import { CrewError, type Crew } from "./crew.ts";

/** Checks the request, makes the change, and turns a problem into words for the screen. */
export async function change<T>(c: Context, schema: z.ZodType<T>, act: (body: T) => void | Promise<void>) {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: parsed.error.issues[0].message }, 400);
  try {
    await act(parsed.data);
    return c.json({ ok: true });
  } catch (e) {
    if (e instanceof CrewError) return c.json({ error: e.message }, 409);
    throw e;
  }
}

/** `checklistOnline`: admins change the list in Windup Dashboard, so a change here would only be overwritten. */
export function crewApi(crew: Crew, checklistOnline: () => boolean) {
  const api = new Hono();
  api.get("/", (c) => c.json(crew.snapshot()));
  api.post("/tick", (c) =>
    change(c, z.object({ run: z.number(), item: z.string(), done: z.boolean() }), (b) => crew.tick(b.run, b.item, b.done)),
  );
  api.post("/start-over", (c) => change(c, z.object({}), () => crew.startOver()));
  api.put("/checklist", (c) =>
    change(c, z.object({ source: z.string().max(10_000) }), (b) => {
      if (checklistOnline()) throw new CrewError("Admins change this list in Windup Dashboard");
      crew.setChecklist(b.source);
    }),
  );
  api.post("/batteries", (c) => change(c, z.object({ name: z.string() }), (b) => crew.addBattery(b.name)));
  api.put("/batteries", (c) =>
    change(c, z.object({ name: z.string(), status: z.enum(["robot", "empty", "charging", "retired"]) }), (b) => crew.moveBattery(b.name, b.status)),
  );
  api.post("/loans", (c) => change(c, newLoanSchema, (b) => crew.addLoan(b)));
  api.put("/loans", (c) => change(c, z.object({ id: z.number().int(), status: loanStatus }), (b) => crew.setLoan(b.id, b.status)));
  return api;
}
