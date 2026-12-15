import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { PDFDocument, PDFTextField } from "pdf-lib";

vi.mock("../src/slack/roster", async (orig) => ({
  ...(await orig<typeof import("../src/slack/roster")>()),
  getExpectedResponders: vi.fn(async () => ["U1", "U2"]),
}));

import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";
import { clearConfigCache } from "../src/config/load";
import {
  FORM_FIELDS,
  addressLines,
  formDates,
  pdfSafe,
  renderSlipForm,
  slipFormFor,
  slipFormInfo,
  slipFormUrl,
  transportPlanText,
  verifySlipFormLink,
} from "../src/slips/form";
import { slipRoutes } from "../src/slips/routes";
import { apiRoutes } from "../src/api/routes";
import { studentRoutes } from "../src/api/student";
import { promptForSlip } from "../src/slips/index";
import { getConfig } from "../src/config/load";
import { getEvent } from "../src/db/rsvp";
import type { AppEnv } from "../src/env";

const DAY = 86_400_000;
const TEMPLATE = readFileSync(join(__dirname, "..", "dashboard", "public", "forms", "4h-permission-release.pdf"));

const FORM_YAML = TEST_CONFIG_YAML.replace(
  "  drive_parent_folder: PARENT_FOLDER\n",
  `  drive_parent_folder: PARENT_FOLDER
  form:
    club: Windup Robotics 4-H Club
    activity: "{event} with the {club}."
hub:
  apps:
    transport: { enabled: true }
`,
);

const app = new Hono<AppEnv>();
app.route("/slips", slipRoutes);
app.route("/api/student", studentRoutes);
app.route("/api", apiRoutes);

let env: any;

/** ASSETS serving dashboard/public/forms, and the SPA's index.html for anything else (as Workers assets do). */
function assets() {
  return {
    fetch: async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === "/forms/4h-permission-release.pdf") return new Response(TEMPLATE, { headers: { "content-type": "application/pdf" } });
      return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
    },
  };
}

async function fieldValues(bytes: Uint8Array): Promise<Record<string, string | undefined>> {
  const doc = await PDFDocument.load(bytes);
  const out: Record<string, string | undefined> = {};
  for (const f of doc.getForm().getFields()) if (f instanceof PDFTextField) out[f.getName()] = f.getText();
  return out;
}

async function session(kind: "google" | "slack", subject: string): Promise<string> {
  const id = `s_${kind}_${subject}_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, 'Pat', ?4, ?5)")
    .bind(id, kind, subject, Date.now(), Date.now() + DAY)
    .run();
  return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
}

async function call(path: string, cookie?: string, opts: { method?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { origin: "https://ww.test" };
  if (cookie) headers.cookie = cookie;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return app.request(`https://ww.test${path}`, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }, env);
}

async function competition(over: Record<string, unknown> = {}) {
  const start = Date.UTC(2027, 2, 6, 5, 0); // Sat Mar 6, 2027, local midnight (America/New_York, EST)
  return insertEvent(env, {
    type_id: "competition",
    title: "Granite State District Event",
    location: "Windham High School, 64 London Bridge Rd, Windham, NH 03087, USA",
    start_at: start,
    end_at: start + 2 * DAY,
    all_day: 1,
    ...over,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  env = makeEnv({ ASSETS: assets() });
  await seedConfig(env, FORM_YAML);
  await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, display_name, is_bot, deleted, updated_at) VALUES ('U1', 'sam', 'Sam Student', 'Sam', 0, 0, 1)").run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearConfigCache();
});

describe("form text helpers", () => {
  it("keeps text the form's font can print", () => {
    expect(pdfSafe("Sam’s “big” day – 6:00 🎉\r\nnext  line")).toBe(`Sam's "big" day - 6:00\nnext line`);
    expect(pdfSafe("Café Señor")).toBe("Café Señor");
  });

  it("writes one date, or a range for events over several days", () => {
    const tz = "America/New_York";
    const s = Date.UTC(2026, 9, 10, 13, 0);
    expect(formDates(tz, { start_at: s, end_at: s + 8 * 3_600_000, all_day: 0 })).toBe("10/10/2026");
    const d = Date.UTC(2027, 2, 6, 5, 0);
    expect(formDates(tz, { start_at: d, end_at: d + 2 * DAY, all_day: 1 })).toBe("3/6/2027 - 3/7/2027");
    expect(formDates(tz, { start_at: d, end_at: d + DAY, all_day: 1 })).toBe("3/6/2027");
  });

  it("splits a calendar location into address lines", () => {
    expect(addressLines("Merrimack High School, 38 McElwain St, Merrimack, NH 03054, USA")).toEqual(["Merrimack High School", "38 McElwain St", "Merrimack, NH 03054"]);
    expect(addressLines("Shop")).toEqual(["Shop"]);
    expect(addressLines(null)).toEqual([]);
  });

  it("states the transport plan from Windup Transport, or the no-transport line", async () => {
    const cfg = await getConfig(env);
    const form = cfg.slips!.form!;
    expect(transportPlanText(cfg, form, null)).toBe("No transportation provided to/from event. Families are responsible before/after event.");
    const depart = Date.UTC(2027, 2, 6, 11, 0); // 6:00 AM EST
    const text = transportPlanText(cfg, form, {
      modes: ["team_bus", "parent_dropoff"],
      buses: [{ kind: "bus", label: "Team bus", leg: "both", depart_at: depart, return_at: depart + 12 * 3_600_000, depart_location: "Windham High School", service_date: null }],
    });
    expect(text).toBe("Team bus: leaves Windham High School Sat 3/6 6:00 AM, returns from the event Sat 3/6 6:00 PM.\nOr: parent drop-off and pick-up. Each student's ride is signed up with the team before the event.");
    expect(transportPlanText(cfg, form, { modes: ["carpool", "parent_dropoff"], buses: [] })).toMatch(/^Transportation: carpool with another team family or parent drop-off and pick-up\./);
  });
});

describe("the filled form", () => {
  it("is only made for slip-required events when slips.form is set", async () => {
    const cfg = await getConfig(env);
    expect(slipFormFor(cfg, { type_id: "competition" })).not.toBeNull();
    expect(slipFormFor(cfg, { type_id: "meeting" })).toBeNull();
    await seedConfig(env); // no form block
    expect(slipFormFor(await getConfig(env), { type_id: "competition" })).toBeNull();
  });

  it("fills the event, dates, description and the student's name", async () => {
    const id = await competition();
    const cfg = await getConfig(env);
    const ev = (await getEvent(env, id))!;
    const pdf = await renderSlipForm(env, cfg, ev, cfg.slips!.form!, "Sam Student");
    const v = await fieldValues(pdf.bytes);
    expect(v[FORM_FIELDS.event]).toBe("Granite State District Event 3/6/2027 - 3/7/2027");
    expect(v[FORM_FIELDS.student]).toBe("Sam Student");
    expect(v[FORM_FIELDS.studentPrint]).toBe("Sam Student");
    expect(v[FORM_FIELDS.description]).toBe(
      "Granite State District Event with the Windup Robotics 4-H Club.\nNo transportation provided to/from event. Families are responsible before/after event.\n\nWindham High School\n64 London Bridge Rd\nWindham, NH 03087",
    );
    // Parent fields stay blank for the family to fill in.
    expect(v["Print ParentGuardian Name"]).toBeUndefined();
    expect(pdf.fileName).toBe("Permission Form - Granite State District Event 3-6-2027 - 3-7-2027 - Sam Student.pdf");
  });

  it("uses the team bus from Windup Transport", async () => {
    const id = await competition();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO transport_events (id, calendar_id, gcal_event_id, event_id, title, start_at, end_at, all_day, modes, created_at, updated_at)
       VALUES ('t1', 'cal@test', 'g1', ?1, 'Granite State', 0, 0, 1, '["team_bus","parent_dropoff"]', ?2, ?2)`,
    )
      .bind(id, now)
      .run();
    const depart = Date.UTC(2027, 2, 6, 11, 0);
    await env.DB.prepare(
      `INSERT INTO transport_vehicles (tevent_id, kind, label, leg, capacity, depart_at, return_at, depart_location, status, created_at, updated_at)
       VALUES ('t1', 'bus', 'Team bus', 'both', 50, ?1, ?2, 'Windham High School', 'open', ?3, ?3)`,
    )
      .bind(depart, depart + DAY + 12 * 3_600_000, now)
      .run();
    const cfg = await getConfig(env);
    const info = await slipFormInfo(env, cfg, (await getEvent(env, id))!, cfg.slips!.form!);
    expect(info.description).toContain("Team bus: leaves Windham High School Sat 3/6 6:00 AM, returns from the event Sun 3/7 6:00 PM.");
    expect(info.description).toContain("Or: parent drop-off and pick-up.");

    // Transport switched off for the event: back to the no-transport line.
    await env.DB.prepare("UPDATE transport_events SET enabled = 0").run();
    expect((await slipFormInfo(env, cfg, (await getEvent(env, id))!, cfg.slips!.form!)).description).toContain("No transportation provided");
  });

  it("prints an admin's wording instead of the automatic text", async () => {
    const id = await competition({ slip_form_text: "Bus leaves at 6 from WHS.\nHome by 9 PM." });
    const cfg = await getConfig(env);
    const info = await slipFormInfo(env, cfg, (await getEvent(env, id))!, cfg.slips!.form!);
    expect(info).toMatchObject({ custom: true, description: "Bus leaves at 6 from WHS.\nHome by 9 PM." });
    expect(info.automatic).toContain("No transportation provided");
  });
});

describe("signed student links", () => {
  it("opens the student's own copy without signing in, and refuses a changed link", async () => {
    const id = await competition();
    const url = await slipFormUrl(env, id, "U1");
    expect(url).toMatch(new RegExp(`^https://ww.test/slips/form/${id}\\?u=U1&s=[A-Za-z0-9_-]{22}$`));
    const res = await app.request(url, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect((await fieldValues(new Uint8Array(await res.arrayBuffer())))[FORM_FIELDS.student]).toBe("Sam Student");

    const sig = new URL(url).searchParams.get("s")!;
    expect(await verifySlipFormLink(env, id, "U2", sig)).toBe(false);
    expect((await app.request(url.replace("u=U1", "u=U2"), {}, env)).status).toBe(404);
    expect((await app.request(`https://ww.test/slips/form/${id}?u=U1`, {}, env)).status).toBe(404);

    await env.DB.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?1").bind(id).run();
    expect((await app.request(url, {}, env)).status).toBe(404);
  });

  it("links the form from the slip prompt", async () => {
    const id = await competition({ start_at: Date.now() + 10 * DAY, end_at: Date.now() + 11 * DAY });
    const dms: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: any, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.url;
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.endsWith("conversations.open")) return Response.json({ ok: true, channel: { id: "D1" } });
        if (url.endsWith("chat.postMessage")) {
          dms.push(body);
          return Response.json({ ok: true, ts: "1.1", channel: "D1" });
        }
        throw new Error(`Unexpected fetch ${url}`);
      }),
    );
    await promptForSlip(env, id, "U1");
    expect(dms).toHaveLength(1);
    const expected = await slipFormUrl(env, id, "U1");
    expect(dms[0].blocks[0].text.text).toContain(`<${expected}|Download the 4-H Activity Youth Permission and Release Form>`);
    expect(dms[0].text).toContain(`Download the 4-H Activity Youth Permission and Release Form (${expected})`);
  });

  it("gives the student a link on My events", async () => {
    const id = await competition({ start_at: Date.now() + 10 * DAY, end_at: Date.now() + 11 * DAY, published_at: Date.now() });
    await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, 'U1', 'attending', 1, 1)").bind(id).run();
    const res = await call("/api/student/overview", await session("slack", "U1"));
    const body = (await res.json()) as any;
    const ev = [...body.upcoming].find((e: any) => e.id === id);
    expect(ev.slip.formUrl).toBe(await slipFormUrl(env, id, "U1"));
  });
});

describe("staff API", () => {
  it("lets mentors download the form and admins change its wording", async () => {
    const id = await competition();
    const mentor = await session("google", "viewer@team3467.org");
    const admin = await session("google", "admin@team3467.org");

    const detail = (await (await call(`/api/events/${id}`, mentor)).json()) as any;
    expect(detail.slipForm).toMatchObject({ title: "4-H Activity Youth Permission and Release Form", eventLine: "Granite State District Event 3/6/2027 - 3/7/2027", custom: false });

    const blank = await call(`/api/events/${id}/slip-form`, mentor);
    expect(blank.status).toBe(200);
    expect((await fieldValues(new Uint8Array(await blank.arrayBuffer())))[FORM_FIELDS.student]).toBeUndefined();
    const named = await call(`/api/events/${id}/slip-form?user=U1`, mentor);
    expect((await fieldValues(new Uint8Array(await named.arrayBuffer())))[FORM_FIELDS.student]).toBe("Sam Student");
    expect((await call(`/api/events/${id}/slip-form?user=bad;id`, mentor)).status).toBe(400);

    expect((await call(`/api/events/${id}/slip-form`, mentor, { method: "PUT", body: { text: "x" } })).status).toBe(403);
    const put = await call(`/api/events/${id}/slip-form`, admin, { method: "PUT", body: { text: "  Parents drive. Meet at the pit.  " } });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ custom: true, description: "Parents drive. Meet at the pit." });
    expect(await env.DB.prepare("SELECT action FROM audit_log ORDER BY id DESC LIMIT 1").first()).toMatchObject({ action: "slip_form_text_set" });

    const reset = await call(`/api/events/${id}/slip-form`, admin, { method: "PUT", body: { text: null } });
    expect(await reset.json()).toMatchObject({ custom: false });
    expect(await env.DB.prepare("SELECT slip_form_text FROM events WHERE id = ?1").bind(id).first()).toMatchObject({ slip_form_text: null });

    const meeting = await insertEvent(env);
    expect((await call(`/api/events/${meeting}/slip-form`, mentor)).status).toBe(404);
  });
});
