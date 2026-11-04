import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigYaml, parseDuration, roleForEmail, audienceFor, eventTypeById } from "../src/config/schema";
import { getConfig, saveActiveConfig, clearConfigCache } from "../src/config/load";
import { recordRsvp, isLocked } from "../src/db/rsvp";
import { safeRedirect } from "../src/auth/session";
import { hmacHex } from "../src/lib/crypto";
import { makeEnv, insertEvent } from "./helpers/d1";
import { testConfig, seedConfig } from "./helpers/config";

describe("config schema", () => {
  it("accepts the shipped config/config.yaml", () => {
    const r = parseConfigYaml(readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8"));
    expect(r.ok ? [] : r.errors).toEqual([]);
  });

  it("parses durations", () => {
    expect(parseDuration("30m")).toBe(1_800_000);
    expect(parseDuration("24h")).toBe(86_400_000);
    expect(parseDuration("21d")).toBe(21 * 86_400_000);
    expect(() => parseDuration("3 days")).toThrow();
  });

  it("reports readable errors", () => {
    const r = parseConfigYaml("timezone: Mars/Base\ncalendars: []\naccess: { admins: [] }\nevent_types: []");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("\n")).toMatch(/calendars/);
  });

  it("requires slips folder when a type requires slips", () => {
    const yaml = `calendars: [a]\naccess: { admins: [a@b.org] }\nevent_types:\n  - id: c\n    match: { title_contains: [x] }\n    channel: C1\n    publish: { mode: lead_time, lead: 1d, at: "09:00" }\n    permission_slip: { required: true }\n`;
    const r = parseConfigYaml(yaml);
    expect(r.ok).toBe(false);
  });

  it("resolves roles case-insensitively and audiences", () => {
    const cfg = testConfig();
    expect(roleForEmail(cfg, "Admin@Team3467.org")).toBe("admin");
    expect(roleForEmail(cfg, "viewer@team3467.org")).toBe("viewer");
    expect(roleForEmail(cfg, "stranger@gmail.com")).toBeNull();
    expect(audienceFor(cfg, eventTypeById(cfg, "competition")!)).toEqual(["S_STUDENTS", "S_TRAVEL"]);
    expect(audienceFor(cfg, eventTypeById(cfg, "meeting")!)).toEqual(["S_STUDENTS"]);
  });
});

describe("config loading", () => {
  it("bootstraps from the bundled repo config, then dashboard saves win until the next deploy", async () => {
    const env = makeEnv();
    clearConfigCache();
    const first = await getConfig(env);
    expect(first.slips?.drive_parent_folder).toBe("1zMT1lmTU1eZRwcEn7xR7ctX7pmkGUt9G");

    const bundled = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");
    await saveActiveConfig(env, bundled.replace("timezone: America/New_York", "timezone: America/Chicago"), "admin@team3467.org");
    expect((await getConfig(env)).timezone).toBe("America/Chicago");
  });
});

describe("recordRsvp", () => {
  let env: any;
  const cfg = testConfig();
  beforeEach(async () => {
    env = makeEnv();
    await seedConfig(env);
  });

  it("records first response, change, and ignores duplicate clicks", async () => {
    const id = await insertEvent(env);
    expect(await recordRsvp(env, cfg, id, "U1", "attending", "channel")).toEqual({ kind: "recorded", previous: null, changed: true });
    expect(await recordRsvp(env, cfg, id, "U1", "attending", "channel")).toEqual({ kind: "recorded", previous: "attending", changed: false });
    expect(await recordRsvp(env, cfg, id, "U1", "not_attending", "reminder_dm")).toEqual({ kind: "recorded", previous: "attending", changed: true });
    const log = (await env.DB.prepare("SELECT action, previous, source FROM response_log ORDER BY id").all()).results;
    expect(log).toEqual([
      { action: "attending", previous: null, source: "channel" },
      { action: "not_attending", previous: "attending", source: "reminder_dm" },
    ]);
    const resp = await env.DB.prepare("SELECT status FROM responses WHERE event_id = ?1 AND user_id = 'U1'").bind(id).first();
    expect(resp.status).toBe("not_attending");
  });

  it("rejects and logs clicks after the response lock", async () => {
    const start = Date.now() + 3_600_000;
    const id = await insertEvent(env, { type_id: "competition", start_at: start, end_at: start + 3_600_000 });
    expect(isLocked(cfg, { type_id: "competition", start_at: start })).toBe(true); // 3d lock
    expect(await recordRsvp(env, cfg, id, "U1", "attending", "channel")).toEqual({ kind: "locked" });
    const log = await env.DB.prepare("SELECT late, rejected FROM response_log").first();
    expect(log).toEqual({ late: 1, rejected: 1 });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM responses").first("n")).toBe(0);
  });

  it("refuses cancelled events", async () => {
    const id = await insertEvent(env, { status: "cancelled" });
    expect(await recordRsvp(env, cfg, id, "U1", "attending", "channel")).toEqual({ kind: "cancelled" });
  });
});

describe("helpers", () => {
  it("safeRedirect only allows same-site paths", () => {
    expect(safeRedirect("/events/1")).toBe("/events/1");
    expect(safeRedirect("//evil.com")).toBe("/");
    expect(safeRedirect("https://evil.com")).toBe("/");
    expect(safeRedirect("/\\evil.com")).toBe("/");
  });

  it("hmacHex matches Slack's documented example format", async () => {
    const sig = await hmacHex("secret", "v0:123:body");
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });
});
