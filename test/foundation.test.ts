import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfigYaml, parseDuration, roleForEmail, audienceFor, eventTypeById } from "../src/config/schema";
import { getConfig, saveActiveConfig, clearConfigCache } from "../src/config/load";
import { mergePeople, peopleInYaml, withPeople, withoutPeople } from "../src/config/people";
import { recordRsvp, isLocked } from "../src/db/rsvp";
import { safeRedirect } from "../src/auth/session";
import { hmacHex } from "../src/lib/crypto";
import { makeEnv, insertEvent } from "./helpers/d1";
import { testConfig, seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

// Read from the shipped config rather than written here, so a team that copies the repo and
// edits config/config.yaml keeps a passing test suite.
const SHIPPED = parseConfigYaml(readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8"));
const SHIPPED_SLIPS_FOLDER = SHIPPED.ok ? SHIPPED.config.slips?.drive_parent_folder : undefined;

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
    expect(roleForEmail(cfg, "viewer@team3467.org")).toBe("mentor");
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
    expect(first.slips?.drive_parent_folder).toBe(SHIPPED_SLIPS_FOLDER);

    const bundled = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");
    await saveActiveConfig(env, bundled.replace("timezone: America/New_York", "timezone: America/Chicago"), "admin@team3467.org");
    expect((await getConfig(env)).timezone).toBe("America/Chicago");
  });

  it("a deploy of an earlier dashboard save does not undo the save made after it", async () => {
    const bundled = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");
    const later = bundled.replace("timezone: America/New_York", "timezone: America/Chicago");
    // Save A is what this deploy bundles; save B came a minute later and is the active config.
    const setup = async (savedAgoMs: number) => {
      const env = makeEnv();
      clearConfigCache();
      await getConfig(env);
      const now = Date.now();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO config_history (yaml, version, source, updated_by, updated_at) VALUES (?1, 2, 'dashboard', 'someone', ?2)").bind(bundled, now - savedAgoMs - 60_000),
        env.DB.prepare("INSERT INTO config_history (yaml, version, source, updated_by, updated_at) VALUES (?1, 3, 'dashboard', 'someone', ?2)").bind(later, now - savedAgoMs),
        env.DB.prepare("UPDATE config SET yaml = ?1, version = 3, updated_by = 'someone', updated_at = ?2, repo_hash = 'hash-before-save-a' WHERE id = 1").bind(later, now - savedAgoMs),
      ]);
      clearConfigCache();
      return env;
    };
    const env = await setup(2 * 60_000);
    expect((await getConfig(env)).timezone).toBe("America/Chicago");
    const row = (await env.DB.prepare("SELECT version, repo_hash FROM config WHERE id = 1").first()) as any;
    expect(row.version).toBe(3);
    expect(row.repo_hash).not.toBe("hash-before-save-a"); // recorded, so it is not looked at again

    // Hours later the same text in the repo is a deliberate revert, and the repo wins as before.
    const env2 = await setup(3 * 3_600_000);
    expect((await getConfig(env2)).timezone).toBe("America/New_York");
    clearConfigCache();
  });

  it("refuses a save whose base version is no longer current, and writes nothing", async () => {
    const env = makeEnv();
    clearConfigCache();
    await getConfig(env);
    const bundled = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");
    const first = await saveActiveConfig(env, bundled.replace("timezone: America/New_York", "timezone: America/Chicago"), "first-admin", { baseVersion: 1 });
    expect(first).toMatchObject({ version: 2 });
    const second = await saveActiveConfig(env, bundled.replace("timezone: America/New_York", "timezone: America/Denver"), "second-admin", { baseVersion: 1 });
    expect(second).toEqual({ conflict: true, currentVersion: 2 });
    expect((await getConfig(env)).timezone).toBe("America/Chicago");
    expect(((await env.DB.prepare("SELECT COUNT(*) AS n FROM config_history WHERE source = 'dashboard'").first()) as any).n).toBe(1);
    clearConfigCache();
  });

  it("keeps the repo copy free of personal emails", () => {
    const bundled = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");
    // Calendar ids and calendar_edits.act_as (a shared team account, not a person) are fine.
    const allowed = (line: string, e: string) => e.endsWith("@group.calendar.google.com") || /^\s*act_as:/.test(line);
    const found = bundled.split("\n").flatMap((line) => (line.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []).filter((e) => !allowed(line, e)));
    expect(found).toEqual([]);
    expect(parseConfigYaml(bundled).ok).toBe(true);
  });

  it("moves the people lists of an existing install into the private store on first load", async () => {
    const env = makeEnv();
    // An install from before the private store: its active config row still holds the emails,
    // and a deploy brings a newer bundled config without them.
    await env.DB.prepare("INSERT INTO config (id, yaml, version, repo_hash, updated_by, updated_at) VALUES (1, ?1, 1, 'old', 'repo', 0)")
      .bind(TEST_CONFIG_YAML)
      .run();
    clearConfigCache();
    const cfg = await getConfig(env);
    expect(cfg.slips?.drive_parent_folder).toBe(SHIPPED_SLIPS_FOLDER); // the bundled config replaced it
    expect(roleForEmail(cfg, "admin@team3467.org")).toBe("admin");
    expect(roleForEmail(cfg, "viewer@team3467.org")).toBe("mentor");
    const row = await env.DB.prepare("SELECT yaml FROM config WHERE id = 1").first<{ yaml: string }>();
    expect(peopleInYaml(row!.yaml)).toEqual({ admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
  });

  it("merges lists written in the YAML with the private ones, and saves strip them", async () => {
    const env = makeEnv();
    await seedConfig(env);
    await env.DB.prepare("INSERT INTO private_people (id, people, updated_at) VALUES (1, ?1, 0)")
      .bind(JSON.stringify({ admins: ["mentor@team3467.org"], viewers: [], coordinators: [] }))
      .run();
    clearConfigCache();
    let cfg = await getConfig(env);
    expect(cfg.access.admins).toEqual(["admin@team3467.org", "mentor@team3467.org"]);

    const { publicYaml } = await saveActiveConfig(env, TEST_CONFIG_YAML.replace("admins: [admin@team3467.org]", "admins: [Admin@Team3467.org]"), "admin@team3467.org");
    expect(peopleInYaml(publicYaml)).toEqual({ admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
    cfg = await getConfig(env);
    expect(cfg.access).toEqual({ admins: ["Admin@Team3467.org"], viewers: ["viewer@team3467.org"], admin_groups: [], mentor_groups: [] }); // mentor was removed in Settings
  });

  it("keeps Google Group addresses private too", async () => {
    const env = makeEnv();
    await seedConfig(env);
    clearConfigCache();
    const withGroups = TEST_CONFIG_YAML.replace(
      "access:",
      "access:\n  admin_groups: [leads@team3467.org]\n  mentor_groups: [mentors@team3467.org]\n  groups_act_as: reader@team3467.org",
    );
    const { publicYaml } = await saveActiveConfig(env, `${withGroups}\ncalendar_edits:\n  act_as: it@team3467.org\n`, "test");
    expect(publicYaml).not.toContain("leads@");
    expect(publicYaml).not.toContain("mentors@");
    expect(publicYaml).not.toContain("groups_act_as"); // the key goes, not just its value
    const priv = await env.DB.prepare("SELECT people FROM private_people WHERE id = 1").first<{ people: string }>();
    expect(JSON.parse(priv!.people)).toMatchObject({ admin_groups: ["leads@team3467.org"], mentor_groups: ["mentors@team3467.org"], groups_act_as: ["reader@team3467.org"] });
    const cfg = await getConfig(env);
    expect(cfg.access).toMatchObject({ admin_groups: ["leads@team3467.org"], mentor_groups: ["mentors@team3467.org"], groups_act_as: "reader@team3467.org" });
  });

  it("moves a private value saved in the active YAML to the private store before a deploy replaces it", async () => {
    const env = makeEnv();
    // Saved before groups_act_as was private: it's only in the active YAML, and a newer repo config is bundled.
    await seedConfig(env, TEST_CONFIG_YAML.replace("access:", "access:\n  groups_act_as: reader@team3467.org"));
    await env.DB.prepare("UPDATE config SET repo_hash = 'older' WHERE id = 1").run();
    await env.DB.prepare("INSERT INTO private_people (id, people, updated_at) VALUES (1, ?1, 0)").bind(JSON.stringify({ admins: ["mentor@team3467.org"] })).run();
    clearConfigCache();
    const cfg = await getConfig(env);
    expect(cfg.access.groups_act_as).toBe("reader@team3467.org");
    expect(cfg.access.admins).toContain("mentor@team3467.org");
    const row = await env.DB.prepare("SELECT yaml FROM config WHERE id = 1").first<{ yaml: string }>();
    expect(row!.yaml).not.toContain("reader@"); // the bundled repo config replaced it
    const priv = await env.DB.prepare("SELECT people FROM private_people WHERE id = 1").first<{ people: string }>();
    expect(JSON.parse(priv!.people).groups_act_as).toEqual(["reader@team3467.org"]);
  });

  it("keeps one value for a single private setting", () => {
    const yaml = "access:\n  admins: []\n  groups_act_as: a@x.org\ncalendars: [a]\n";
    expect(peopleInYaml(yaml).groups_act_as).toEqual(["a@x.org"]);
    expect(withoutPeople(yaml)).not.toContain("groups_act_as");
    const none = { admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [] };
    expect(mergePeople({ ...none, groups_act_as: ["a@x.org"] }, { ...none, groups_act_as: ["b@x.org"] }).groups_act_as).toEqual(["a@x.org"]);
    expect(withPeople("access:\n  admins: []\n", { ...none, groups_act_as: ["b@x.org"] })).toContain("groups_act_as: b@x.org");
  });
});

describe("people lists", () => {
  it("reads, merges and writes the lists, keeping comments", () => {
    const yaml = "# top\naccess:\n  admins: [] # who\n  viewers: []\ncalendars: [a]\n";
    const withList = withPeople(yaml, { admins: ["a@x.org"], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
    expect(withList).toContain("# top");
    expect(peopleInYaml(withList)).toEqual({ admins: ["a@x.org"], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
    expect(withList).not.toContain("transport"); // empty lists aren't added where missing
    expect(peopleInYaml(withoutPeople(withList)).admins).toEqual([]);
    const none = { viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] };
    expect(mergePeople({ admins: ["A@x.org"], ...none }, { admins: ["a@x.org", "b@x.org"], ...none }).admins).toEqual(["A@x.org", "b@x.org"]);
    expect(peopleInYaml("nope: [")).toEqual({ admins: [], viewers: [], admin_groups: [], mentor_groups: [], coordinators: [], booster_presidents: [], booster_treasurers: [], purchase_reminders: [], groups_act_as: [] });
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
    expect(safeRedirect("/purchases/carts?vendor=wcp#top")).toBe("/purchases/carts?vendor=wcp#top");
    expect(safeRedirect("/checkin/complete?ticket=abc.def")).toBe("/checkin/complete?ticket=abc.def");
  });

  it("safeRedirect refuses paths a browser would read as another site", () => {
    // Browsers strip tabs and newlines from a URL before parsing it: "/<tab>/evil.com" is "//evil.com".
    for (const p of ["/\t/evil.com/login", "/\n/evil.com", "/\r/evil.com", "/\t\t//evil.com", "/ok\u0000", "\t//evil.com"]) {
      expect(safeRedirect(p), JSON.stringify(p)).toBe("/");
      expect(safeRedirect(p, "/checkin/complete")).toBe("/checkin/complete");
    }
    expect(safeRedirect(null)).toBe("/");
    expect(safeRedirect("")).toBe("/");
    expect(safeRedirect("events")).toBe("/");
  });

  it("hmacHex matches Slack's documented example format", async () => {
    const sig = await hmacHex("secret", "v0:123:body");
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
  });
});
