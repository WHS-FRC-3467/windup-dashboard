import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";

vi.mock("../src/slack/roster", async (orig) => ({ ...(await orig<typeof import("../src/slack/roster")>()), getExpectedResponders: vi.fn(async () => []) }));
vi.mock("../src/slack/publish", () => ({
  publishEvent: vi.fn(async () => {}),
  refreshEventMessage: vi.fn(async () => {}),
  announceCancellation: vi.fn(async () => ({ dmed: 0, postError: null })),
}));
vi.mock("../src/slack/jobs", () => ({ notifyResponsesReopened: vi.fn(async () => 3) }));
vi.mock("../src/jobs/preview", () => ({ previewMatches: vi.fn(async () => []) }));
vi.mock("../src/slips/index", () => ({ promptForSlip: vi.fn(async () => {}), notifySlipVerified: vi.fn(async () => true) }));

import { apiRoutes } from "../src/api/routes";
import { refreshEventMessage } from "../src/slack/publish";
import { notifyResponsesReopened } from "../src/slack/jobs";
import { effectiveLockTime, isLocked, isReopened, recordRsvp } from "../src/db/rsvp";
import { makeQrToken, verifyQrToken, qrGraceSlots } from "../src/checkin/qr";
import { parseConfigYaml } from "../src/config/schema";
import { makeEnv, insertEvent } from "./helpers/d1";
import { seedConfig, testConfig, TEST_CONFIG_YAML } from "./helpers/config";
import type { AppEnv } from "../src/env";

const app = new Hono<AppEnv>();
app.route("/api", apiRoutes);
const HOUR = 3_600_000;
const DAY = 86_400_000;
let env: any;

async function call(path: string, body: unknown, as = "admin@team3467.org") {
  const id = `s_${Math.random().toString(36).slice(2)}`;
  await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, 'google', ?2, 'T', ?3, ?4)")
    .bind(id, as, Date.now(), Date.now() + DAY)
    .run();
  return app.request(
    `https://ww.test${path}`,
    { method: "POST", headers: { cookie: `att_dash=${id}`, "content-type": "application/json" }, body: JSON.stringify(body) },
    env,
  );
}

describe("admin response override", () => {
  const cfg = testConfig();
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
    vi.clearAllMocks();
  });

  it("lock helpers honor the override", () => {
    const now = Date.now();
    const ev = { type_id: "competition", start_at: now + DAY, end_at: now + DAY + HOUR, responses_override_at: now }; // 3d lock => already locked
    expect(isLocked(cfg, ev, now)).toBe(true);
    expect(isLocked(cfg, { ...ev, responses_override: "open" as const }, now)).toBe(false);
    expect(isReopened(cfg, { ...ev, responses_override: "open" as const }, now)).toBe(true);
    expect(effectiveLockTime(cfg, { ...ev, responses_override: "open" as const })).toBe(ev.start_at);
    // reopened events lock again at the start
    expect(isLocked(cfg, { ...ev, responses_override: "open" as const }, ev.start_at)).toBe(true);
    // closed early, before the scheduled lock
    const later = { type_id: "competition", start_at: now + 10 * DAY, end_at: now + 10 * DAY + HOUR };
    expect(isLocked(cfg, later, now)).toBe(false);
    expect(isLocked(cfg, { ...later, responses_override: "closed" as const, responses_override_at: now - 1 }, now)).toBe(true);
  });

  it("after_start keeps responses open for a grace period after the start", async () => {
    const graceYaml = TEST_CONFIG_YAML.replace("response_lock: { before_start: 0m }", "response_lock: { after_start: 15m }");
    expect(graceYaml).not.toBe(TEST_CONFIG_YAML);
    const parsed = parseConfigYaml(graceYaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const g = parsed.config;
    const start = Date.now();
    const ev = { type_id: "meeting", start_at: start, end_at: start + 2 * HOUR };
    expect(effectiveLockTime(g, ev)).toBe(start + 15 * 60_000);
    expect(isLocked(g, ev, start + 10 * 60_000)).toBe(false);
    expect(isLocked(g, ev, start + 15 * 60_000)).toBe(true);
    // An answer 10 minutes in is accepted (and not flagged late); 20 minutes in is rejected.
    await seedConfig(env, graceYaml);
    const id = await insertEvent(env, ev);
    expect(await recordRsvp(env, g, id, "U1", "attending", "channel", start + 10 * 60_000)).toMatchObject({ kind: "recorded", changed: true });
    expect(await env.DB.prepare("SELECT late FROM response_log WHERE user_id = 'U1'").first("late")).toBe(0);
    expect(await recordRsvp(env, g, id, "U1", "not_attending", "channel", start + 20 * 60_000)).toEqual({ kind: "locked" });
    // Setting both directions is a config error.
    expect(parseConfigYaml(TEST_CONFIG_YAML.replace("response_lock: { before_start: 0m }", "response_lock: { before_start: 1h, after_start: 15m }")).ok).toBe(false);
  });

  it("reopen accepts late responses (flagged late), refreshes the post and can notify", async () => {
    const id = await insertEvent(env, {
      type_id: "competition",
      start_at: Date.now() + DAY,
      end_at: Date.now() + DAY + HOUR,
      message_ts: "1.1",
      channel_id: "C1",
      published_at: Date.now() - 20 * DAY,
    });
    expect((await recordRsvp(env, cfg, id, "U1", "attending", "channel")).kind).toBe("locked");
    await env.DB.prepare("INSERT INTO job_runs (job, run_key, ran_at) VALUES ('lock', ?1, 0)").bind(id).run();

    const res = await call(`/api/events/${id}/responses`, { action: "reopen", notify: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, override: "open", locked: false, notified: 3 });
    expect(refreshEventMessage).toHaveBeenCalledWith(env, id);
    expect(notifyResponsesReopened).toHaveBeenCalledWith(env, id);
    // lock job row cleared so the post re-renders when the event starts
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE job = 'lock'").first("n")).toBe(0);

    const ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    expect(ev.responses_override_by).toBe("admin@team3467.org");
    expect((await recordRsvp(env, cfg, id, "U1", "attending", "channel")).kind).toBe("recorded");
    const log = await env.DB.prepare("SELECT late, rejected FROM response_log WHERE rejected = 0").first();
    expect(log).toEqual({ late: 1, rejected: 0 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'responses_reopen'").first("n")).toBe(1);
  });

  it("reopen without notify sends no DMs; close and reset work", async () => {
    const id = await insertEvent(env, {
      type_id: "meeting",
      start_at: Date.now() + 2 * DAY,
      end_at: Date.now() + 2 * DAY + HOUR,
      message_ts: "1.2",
      channel_id: "C1",
    });
    expect(await (await call(`/api/events/${id}/responses`, { action: "close" })).json()).toMatchObject({ override: "closed", locked: true });
    expect((await recordRsvp(env, cfg, id, "U2", "attending", "channel")).kind).toBe("locked");
    expect(await (await call(`/api/events/${id}/responses`, { action: "reset" })).json()).toMatchObject({ override: null, locked: false });
    // before the scheduled deadline, reopen just follows the schedule (no override needed)
    expect(await (await call(`/api/events/${id}/responses`, { action: "reopen" })).json()).toMatchObject({ override: null, notified: 0 });
    expect(notifyResponsesReopened).not.toHaveBeenCalled();
  });

  it("reopens any event type after it starts, until it ends", async () => {
    const now = Date.now();
    // meeting locks at its start (before_start: 0m), so it is already locked
    const id = await insertEvent(env, { type_id: "meeting", start_at: now - HOUR, end_at: now + HOUR, message_ts: "1.3", channel_id: "C1" });
    expect((await recordRsvp(env, cfg, id, "U1", "attending", "channel")).kind).toBe("locked");
    const res = await call(`/api/events/${id}/responses`, { action: "reopen", notify: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, override: "open", locked: false, notified: 3 });
    expect((await recordRsvp(env, cfg, id, "U1", "attending", "channel")).kind).toBe("recorded");
    expect(await env.DB.prepare("SELECT late FROM response_log WHERE rejected = 0").first("late")).toBe(1);

    const ev = await env.DB.prepare("SELECT * FROM events WHERE id = ?1").bind(id).first();
    expect(effectiveLockTime(cfg, ev)).toBe(ev.end_at);
    expect(isReopened(cfg, ev, now)).toBe(true);
    expect(isLocked(cfg, ev, ev.end_at)).toBe(true);
    expect(isReopened(cfg, ev, ev.end_at)).toBe(false);
    // a reopen made before the start still ends at the start
    expect(effectiveLockTime(cfg, { ...ev, responses_override_at: ev.start_at - 1 })).toBe(ev.start_at);
  });

  it("is admin-only and refuses ended or cancelled events and bad actions", async () => {
    const id = await insertEvent(env, { start_at: Date.now() - 2 * HOUR, end_at: Date.now() - HOUR });
    expect((await call(`/api/events/${id}/responses`, { action: "reopen" }, "viewer@team3467.org")).status).toBe(403);
    const ended = await call(`/api/events/${id}/responses`, { action: "reopen" });
    expect(ended.status).toBe(400);
    expect(await ended.json()).toMatchObject({ error: "ended" });
    const c = await insertEvent(env, { status: "cancelled" });
    expect((await call(`/api/events/${c}/responses`, { action: "reopen" })).status).toBe(400);
    expect((await call(`/api/events/${id}/responses`, { action: "bogus" })).status).toBe(400);
  });
});

describe("configurable QR rotation", () => {
  beforeEach(() => {
    env = makeEnv();
  });

  it("uses the configured rotation for slots and keeps at least 60 s of grace", async () => {
    const now = 1_800_000_000_000;
    const rot = 10_000;
    const { token, slotEndsAt } = await makeQrToken(env, "ev_1", now, rot);
    expect(slotEndsAt % rot).toBe(0);
    expect(slotEndsAt - now).toBeLessThanOrEqual(rot);
    expect(qrGraceSlots(rot)).toBe(6);
    expect(await verifyQrToken(env, token, now + 60_000, rot)).not.toBeNull();
    expect(await verifyQrToken(env, token, now + 80_000, rot)).toBeNull();
    // a token made under one rotation doesn't verify under another
    expect(await verifyQrToken(env, token, now, 30_000)).toBeNull();
  });

  it("long rotations keep one previous slot; 30 s keeps two", () => {
    expect(qrGraceSlots(120_000)).toBe(1);
    expect(qrGraceSlots(30_000)).toBe(2);
  });

  it("config defaults to 30 s and validates the range", () => {
    expect(testConfig().qr.rotation_seconds).toBe(30);
    expect(parseConfigYaml(TEST_CONFIG_YAML + "qr:\n  rotation_seconds: 5\n").ok).toBe(false);
    const ok = parseConfigYaml(TEST_CONFIG_YAML + "qr:\n  rotation_seconds: 45\n");
    expect(ok.ok && ok.config.qr.rotation_seconds).toBe(45);
  });
});

describe("reopen before the scheduled deadline", () => {
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });

  it("after an early close, reopen returns to the normal schedule", async () => {
    const id = await insertEvent(env, { type_id: "competition", start_at: Date.now() + 10 * DAY, end_at: Date.now() + 10 * DAY + HOUR });
    await call(`/api/events/${id}/responses`, { action: "close" });
    expect(await (await call(`/api/events/${id}/responses`, { action: "reopen" })).json()).toMatchObject({ override: null, locked: false });
  });
});
