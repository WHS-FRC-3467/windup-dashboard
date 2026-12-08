import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig } from "./helpers/config";
import { queryActivity } from "../src/api/activity";
import { logSlip } from "../src/slips/log";
import { promptForSlip, runSlipReminders } from "../src/slips/index";
import { drainDmOutbox } from "../src/slack/outbox";
import { slipRequiredFor } from "../src/slack/roster";
import { getEventDetail, listEventSummaries } from "../src/api/data";
import { getConfig } from "../src/config/load";
import { recordRsvp } from "../src/db/rsvp";

const DAY = 86_400_000;
let env: any;

/** Capture Slack DMs (conversations.open + chat.postMessage). */
function captureDms(): string[] {
  const to: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: any, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.url;
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
      if (url.endsWith("conversations.open")) return Response.json({ ok: true, channel: { id: `D_${body.users}` } });
      if (url.endsWith("chat.postMessage")) {
        to.push(String(body.channel).replace(/^D_/, ""));
        return Response.json({ ok: true, ts: "1.1", channel: body.channel });
      }
      throw new Error(`Unexpected fetch ${url}`);
    }),
  );
  return to;
}

async function roster(...users: string[]) {
  for (const u of users) await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', ?1)").bind(u).run();
}

beforeEach(async () => {
  env = makeEnv();
  await seedConfig(env);
});
afterEach(() => vi.unstubAllGlobals());

describe("activity feed with permission slips", () => {
  it("merges slip events with RSVPs, newest first, and paginates across both", async () => {
    const id = await insertEvent(env, { type_id: "competition", title: "River Rage", start_at: Date.now() + 30 * DAY, end_at: Date.now() + 31 * DAY });
    const cfg = await getConfig(env);
    await recordRsvp(env, cfg, id, "U1", "attending", "channel", 1000);
    await logSlip(env, { eventId: id, userId: "U1", action: "submitted", files: 2, at: 2000 });
    await logSlip(env, { eventId: id, userId: "U1", action: "rejected", note: "Page 2 missing", byEmail: "admin@team3467.org", at: 3000 });
    await logSlip(env, { eventId: id, userId: "U1", action: "paper", byEmail: "admin@team3467.org", at: 4000 });

    const all = await queryActivity(env, { limit: 10 });
    expect(all.items.map((i) => i.kind)).toEqual(["slip_paper", "slip_rejected", "slip_submitted", "first"]);
    expect(all.items[1]).toMatchObject({ action: null, slip: { note: "Page 2 missing", by: "admin@team3467.org" }, eventTitle: "River Rage" });
    expect(all.items[2].slip).toMatchObject({ files: 2, by: null });
    expect(new Set(all.items.map((i) => i.key)).size).toBe(4);

    const p1 = await queryActivity(env, { limit: 3 });
    expect(p1.items).toHaveLength(3);
    expect(p1.nextBefore).toMatch(/^\d+_[rs]_\d+$/);
    const p2 = await queryActivity(env, { limit: 3, before: p1.nextBefore! });
    expect(p2.items.map((i) => i.kind)).toEqual(["first"]);
    expect(p2.nextBefore).toBeNull();

    expect((await queryActivity(env, { limit: 10, user: "U2" })).items).toHaveLength(0);
  });
});

describe("permission slips only for the student roster", () => {
  it("slipRequiredFor: roster members only, everyone when the roster is empty", () => {
    expect(slipRequiredFor(new Set(["U1"]), "U1")).toBe(true);
    expect(slipRequiredFor(new Set(["U1"]), "MENTOR")).toBe(false);
    expect(slipRequiredFor([], "ANYONE")).toBe(true);
  });

  it("does not DM non-roster attendees for a slip, but does DM students", async () => {
    await roster("U1");
    const dms = captureDms();
    const id = await insertEvent(env, { type_id: "competition", start_at: Date.now() + 30 * DAY, end_at: Date.now() + 31 * DAY });
    await promptForSlip(env, id, "MENTOR");
    await promptForSlip(env, id, "U1");
    expect(dms).toEqual(["U1"]);
  });

  it("slip reminders skip non-roster attendees", async () => {
    await roster("U1");
    const dms = captureDms();
    const start = Date.now() + 9 * DAY; // deadline 7d before => 2 days from now; reminder 3d before deadline is due
    const id = await insertEvent(env, { type_id: "competition", start_at: start, end_at: start + DAY, published_at: Date.now() - 20 * DAY, message_ts: "1.1", channel_id: "C1" });
    for (const u of ["U1", "MENTOR"]) {
      await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, 'attending', 0, 0)").bind(id, u).run();
    }
    await runSlipReminders(env, new Date());
    await drainDmOutbox(env);
    expect(dms).toEqual(["U1"]);
  });

  it("dashboard counts and per-person flags ignore non-roster attendees", async () => {
    await roster("U1");
    const id = await insertEvent(env, { type_id: "competition", start_at: Date.now() + 30 * DAY, end_at: Date.now() + 31 * DAY });
    for (const u of ["U1", "MENTOR"]) {
      await env.DB.prepare("INSERT INTO responses (event_id, user_id, status, first_responded_at, responded_at) VALUES (?1, ?2, 'attending', 0, 0)").bind(id, u).run();
    }
    const cfg = await getConfig(env);
    const row = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    const detail = await getEventDetail(env, cfg, row);
    expect(detail.counts).toMatchObject({ attending: 2, slipsMissing: 1 });
    const byId = Object.fromEntries(detail.people.map((p) => [p.userId, p]));
    expect(byId.U1.slipNeeded).toBe(true);
    expect(byId.MENTOR.slipNeeded).toBe(false);
    const summaries = await listEventSummaries(env, cfg, { from: 0, to: Date.now() + 365 * DAY });
    expect(summaries.find((s) => s.id === id)!.counts.slipsMissing).toBe(1);
  });
});
