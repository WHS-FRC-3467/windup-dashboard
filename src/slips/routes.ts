/**
 * GET /slips/form/:eventId?u=<Slack id>&s=<sig>  the student's pre-filled permission form (src/slips/form.ts).
 * No sign-in: the link is signed for one event and one student (slipFormUrl), so a parent can open it.
 */
import { Hono } from "hono";
import type { AppEnv } from "../env";
import type { SlackUserRow } from "../db/types";
import { getConfig } from "../config/load";
import { getEvent } from "../db/rsvp";
import { renderSlipForm, slipFormFor, verifySlipFormLink } from "./form";

export const slipRoutes = new Hono<AppEnv>();

/** A PDF response; `inline` opens it in the browser's viewer, where it can be printed or filled. */
export function pdfResponse(bytes: Uint8Array, fileName: string): Response {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "'");
  return new Response(bytes, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

slipRoutes.get("/form/:eventId", async (c) => {
  const eventId = c.req.param("eventId");
  const userId = c.req.query("u");
  if (!(await verifySlipFormLink(c.env, eventId, userId, c.req.query("s")))) return c.text("This link isn't valid. Use the link in your Slack message.", 404);
  const ev = await getEvent(c.env, eventId);
  const cfg = await getConfig(c.env);
  const form = ev && ev.status !== "cancelled" ? slipFormFor(cfg, ev) : null;
  if (!ev || !form) return c.text("There is no permission form for this event.", 404);
  const u = await c.env.DB.prepare("SELECT * FROM slack_users WHERE user_id = ?1").bind(userId).first<SlackUserRow>();
  const name = u?.real_name || u?.display_name || null;
  const pdf = await renderSlipForm(c.env, cfg, ev, form, name);
  return pdfResponse(pdf.bytes, pdf.fileName);
});
