/**
 * Pre-filled permission form (config `slips.form`).
 *
 * Every event that needs a permission slip gets the team's blank fillable form (the UNH 4-H
 * Activity Youth Permission and Release Form, shipped in dashboard/public/forms) with the event's
 * name, dates, address and transport plan filled in. The slip prompt links to a copy with the
 * student's name filled in too; staff download it from the event page. Families print or sign it,
 * then upload the photos as before, so signed-slip coverage is counted exactly as it was.
 *
 * The description box is built from the calendar (title, location) and Windup Transport (team
 * buses and the ride options allowed), unless an admin has written their own (events.slip_form_text).
 */
import { PDFDocument, PDFTextField, StandardFonts } from "pdf-lib";
import { DateTime } from "luxon";
import type { Env } from "../env";
import type { EventRow } from "../db/types";
import { appEnabled, eventTypeById, type AppConfig, type TransportMode } from "../config/schema";
import { hmacSign, timingSafeEqual } from "../lib/crypto";
import { modesOf } from "../apps/transport/db";
import type { TEventRow, VehicleRow } from "../apps/transport/db";

/** Field names in the blank form (dashboard/public/forms/4h-permission-release.pdf). */
export const FORM_FIELDS = {
  student: "Name",
  event: "Name & Date(s) of Event",
  description: "Description of this activity and transportation methods are as follows",
  /** Page 2, the Code of Conduct: "I ____ (Print Name) have read ...". */
  studentPrint: "Print Name",
} as const;

/** Longest description an admin may write (the box holds about eight lines). */
export const SLIP_FORM_TEXT_MAX = 600;

export type SlipFormConfig = NonNullable<NonNullable<AppConfig["slips"]>["form"]>;

/** The form settings when this event gets a pre-filled form: slips are required for its type and `slips.form` is set. */
export function slipFormFor(cfg: AppConfig, ev: Pick<EventRow, "type_id">): SlipFormConfig | null {
  const form = cfg.slips?.form;
  if (!form) return null;
  return eventTypeById(cfg, ev.type_id)?.permission_slip?.required ? form : null;
}

/** How the form names ride options (MODE_LABELS are for students choosing a ride). */
const MODE_PHRASES: Record<TransportMode, string> = {
  team_bus: "team bus",
  carpool: "carpool with another team family",
  drive_self: "student driving themself (with approval)",
  student_driver: "riding with an approved student driver",
  parent_dropoff: "parent drop-off and pick-up",
  other: "another arrangement approved by a mentor",
};

/**
 * The form's fonts only cover Windows-1252 (Helvetica), so curly quotes, dashes and the like are
 * replaced, and anything else outside it (emoji) dropped, rather than failing the whole PDF.
 */
export function pdfSafe(s: string): string {
  return s
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[   ]/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\n\x20-\x7E¡-ÿ]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/** "10/10/2026", or "3/6/2027 - 3/8/2027" for an event over several days (all-day ends are exclusive). */
export function formDates(tz: string, ev: Pick<EventRow, "start_at" | "end_at" | "all_day">): string {
  const s = DateTime.fromMillis(ev.start_at, { zone: tz });
  const e = DateTime.fromMillis(ev.all_day ? ev.end_at - 1 : ev.end_at, { zone: tz });
  const d = (x: DateTime) => x.toFormat("L/d/yyyy");
  return s.hasSame(e, "day") ? d(s) : `${d(s)} - ${d(e)}`;
}

/** The calendar location as address lines: "Merrimack High School, 38 McElwain St, Merrimack, NH 03054, USA" → name / street / town. */
export function addressLines(location: string | null): string[] {
  const parts = (location ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length && /^(USA|United States( of America)?|US)$/i.test(parts[parts.length - 1])) parts.pop();
  if (!parts.length) return [];
  // Keep "Town, ST 01234" together on the last line; everything before it gets a line each.
  if (parts.length >= 2 && /^[A-Z]{2}( \d{5}(-\d{4})?)?$/.test(parts[parts.length - 1])) {
    const state = parts.pop()!;
    const town = parts.pop()!;
    return [...parts, `${town}, ${state}`];
  }
  return parts;
}

interface TransportFacts {
  modes: TransportMode[];
  buses: Pick<VehicleRow, "kind" | "label" | "leg" | "depart_at" | "return_at" | "depart_location" | "service_date">[];
}

/** The event's team transport from Windup Transport, or null when there is none (app off, not tracked, switched off, cancelled). */
async function transportFacts(env: Env, cfg: AppConfig, ev: Pick<EventRow, "id">): Promise<TransportFacts | null> {
  if (!appEnabled(cfg, "transport")) return null;
  const tev = await env.DB.prepare("SELECT * FROM transport_events WHERE event_id = ?1 AND enabled = 1 AND status = 'scheduled' ORDER BY created_at LIMIT 1")
    .bind(ev.id)
    .first<TEventRow>();
  if (!tev) return null;
  const buses = (
    await env.DB.prepare("SELECT * FROM transport_vehicles WHERE tevent_id = ?1 AND kind IN ('bus', 'shuttle') AND status = 'open' ORDER BY depart_at, id")
      .bind(tev.id)
      .all<VehicleRow>()
  ).results;
  return { modes: modesOf(cfg, tev), buses };
}

function busSentence(tz: string, b: TransportFacts["buses"][number]): string {
  const at = (ms: number) => DateTime.fromMillis(ms, { zone: tz }).toFormat("ccc L/d h:mm a");
  const bits: string[] = [];
  if (b.leg !== "from" && b.depart_at) bits.push(`leaves ${b.depart_location ? `${b.depart_location} ` : ""}${at(b.depart_at)}`);
  else if (b.leg !== "from" && b.depart_location) bits.push(`leaves ${b.depart_location}`);
  if (b.leg !== "to" && b.return_at) bits.push(`returns from the event ${at(b.return_at)}`);
  if (b.leg === "to") bits.push("one way to the event");
  if (b.leg === "from") bits.push("one way home from the event");
  return `${b.label}${bits.length ? `: ${bits.join(", ")}` : ""}.`;
}

/** The transport plan as the form states it. */
export function transportPlanText(cfg: AppConfig, form: SlipFormConfig, facts: TransportFacts | null): string {
  if (!facts) return form.no_transport;
  const tz = cfg.timezone;
  const lines: string[] = [];
  // Daily shuttles repeat each day; name the first and say it runs daily.
  const shuttles = facts.buses.filter((b) => b.kind === "shuttle");
  const buses = facts.buses.filter((b) => b.kind === "bus");
  if (facts.modes.includes("team_bus")) {
    for (const b of buses.slice(0, 3)) lines.push(busSentence(tz, b));
    if (buses.length > 3) lines.push(`${buses.length - 3} more team ${buses.length - 3 === 1 ? "bus" : "buses"}.`);
    if (!buses.length) lines.push("Team bus (times to be announced).");
  }
  if (shuttles.length) lines.push(`${shuttles[0].label} between the team hotel and the event each day.`);
  const others = facts.modes.filter((m) => m !== "team_bus").map((m) => MODE_PHRASES[m]);
  if (others.length) {
    const list = others.length === 1 ? others[0] : `${others.slice(0, -1).join(", ")} or ${others[others.length - 1]}`;
    lines.push(`${facts.modes.includes("team_bus") ? "Or" : "Transportation"}: ${list}. Each student's ride is signed up with the team before the event.`);
  }
  return lines.join("\n");
}

/** The description box built from the calendar and Transport (what an admin's wording replaces). */
export async function autoDescription(env: Env, cfg: AppConfig, ev: EventRow, form: SlipFormConfig): Promise<string> {
  const activity = form.activity.replace(/\{event\}/g, ev.title).replace(/\{club\}/g, form.club);
  const transport = transportPlanText(cfg, form, await transportFacts(env, cfg, ev));
  const address = addressLines(ev.location);
  return pdfSafe([activity, transport, ...(address.length ? ["", ...address] : [])].join("\n"));
}

export interface SlipFormInfo {
  /** "Mayhem in Merrimack 10/10/2026" */
  eventLine: string;
  /** The description box as it will be printed. */
  description: string;
  /** What it would say without the admin's wording. */
  automatic: string;
  /** An admin's wording is in use. */
  custom: boolean;
}

export async function slipFormInfo(env: Env, cfg: AppConfig, ev: EventRow, form: SlipFormConfig): Promise<SlipFormInfo> {
  const automatic = await autoDescription(env, cfg, ev, form);
  const custom = !!ev.slip_form_text?.trim();
  return {
    eventLine: pdfSafe(`${ev.title} ${formDates(cfg.timezone, ev)}`),
    description: custom ? pdfSafe(ev.slip_form_text!) : automatic,
    automatic,
    custom,
  };
}

/** The blank form from the dashboard's static files. */
async function loadTemplate(env: Env, form: SlipFormConfig): Promise<Uint8Array> {
  const res = await env.ASSETS.fetch(new Request(`https://assets.local${form.template}`));
  const type = res.headers.get("content-type") ?? "";
  if (!res.ok || type.startsWith("text/html")) throw new Error(`Permission form template ${form.template} not found`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Helvetica, the font pdf-lib draws form fields with. */
type Font = Awaited<ReturnType<PDFDocument["embedFont"]>>;

/** Lines `text` wraps to in a box `width` wide at `size`. */
function wrappedLines(font: Font, text: string, size: number, width: number): number {
  let n = 0;
  for (const para of text.split("\n")) {
    let line = "";
    n++;
    for (const word of para.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (line && font.widthOfTextAtSize(next, size) > width) {
        n++;
        line = word;
      } else line = next;
    }
  }
  return n;
}

/** Largest size (at most `max`) at which the text fits the field: one line, or wrapped to the box for a multiline field. */
function fitSize(font: Font, field: PDFTextField, text: string, max: number): number {
  const r = field.acroField.getWidgets()[0]?.getRectangle();
  if (!r || !text) return max;
  const width = r.width - 4;
  for (let size = max; size > 6; size -= 0.5) {
    if (field.isMultiline() ? wrappedLines(font, text, size, width) * size * 1.17 <= r.height - 4 : font.widthOfTextAtSize(text, size) <= width) return size;
  }
  return 6;
}

function setText(fields: Map<string, PDFTextField>, font: Font, name: string, value: string, max: number) {
  const f = fields.get(name);
  if (!f) return;
  f.setFontSize(fitSize(font, f, value, max));
  f.setText(value);
}

/**
 * The filled form as PDF bytes. `student` fills both name lines; leave it out for a copy with
 * them blank (staff downloads). Parent fields and signatures stay empty and fillable.
 */
export async function renderSlipForm(
  env: Env,
  cfg: AppConfig,
  ev: EventRow,
  form: SlipFormConfig,
  student?: string | null,
): Promise<{ bytes: Uint8Array; info: SlipFormInfo; fileName: string }> {
  const [bytes, info] = await Promise.all([loadTemplate(env, form), slipFormInfo(env, cfg, ev, form)]);
  const doc = await PDFDocument.load(bytes);
  const fields = new Map<string, PDFTextField>();
  for (const f of doc.getForm().getFields()) if (f instanceof PDFTextField) fields.set(f.getName(), f);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const name = student ? pdfSafe(student) : "";
  setText(fields, font, FORM_FIELDS.student, name, 12);
  setText(fields, font, FORM_FIELDS.studentPrint, name, 11);
  setText(fields, font, FORM_FIELDS.event, info.eventLine, 12);
  setText(fields, font, FORM_FIELDS.description, info.description, 11);
  doc.setTitle(`${form.title}: ${info.eventLine}`);
  doc.setProducer("Windup Dashboard");
  return { bytes: await doc.save(), info, fileName: slipFormFileName(info, name || null) };
}

/** File name for a download: "4-H Permission Form - Mayhem in Merrimack 10-10-2026.pdf". */
export function slipFormFileName(info: Pick<SlipFormInfo, "eventLine">, student?: string | null): string {
  const clean = (s: string) => s.replace(/[\/\\:*?"<>|]/g, "-").replace(/\s+/g, " ").trim();
  return `${clean(`Permission Form - ${info.eventLine}${student ? ` - ${student}` : ""}`)}.pdf`;
}

// ---------------------------------------------------------------------------
// Signed links (the slip prompt DM and the student's My events page)
// ---------------------------------------------------------------------------

async function linkSig(env: Env, eventId: string, userId: string): Promise<string> {
  return (await hmacSign(env.SESSION_SECRET, `slipform:${eventId}:${userId}`)).slice(0, 22);
}

/**
 * A link to the student's own filled copy. It opens without signing in (a parent may open it
 * from the student's phone or forwarded email), so it is signed and names only that student.
 */
export async function slipFormUrl(env: Env, eventId: string, userId: string): Promise<string> {
  const q = new URLSearchParams({ u: userId, s: await linkSig(env, eventId, userId) });
  return `${env.PUBLIC_BASE_URL}/slips/form/${encodeURIComponent(eventId)}?${q}`;
}

export async function verifySlipFormLink(env: Env, eventId: string, userId: string | undefined, sig: string | undefined): Promise<boolean> {
  if (!userId || !sig || !/^[A-Z0-9]{1,32}$/.test(userId) || sig.length !== 22) return false;
  return timingSafeEqual(sig, await linkSig(env, eventId, userId));
}
