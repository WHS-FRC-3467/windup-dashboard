/**
 * The active config is built once per isolate and reused until the stored text or people lists
 * change (src/config/load.ts), because rebuilding it costs several ms of CPU per request.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { getActiveConfig, getConfig, saveActiveConfig } from "../src/config/load";
import { emptyPeople, peopleInRaw, setPeopleInRaw, withPeople, type People } from "../src/config/people";
import { parseConfigYaml, validateConfig } from "../src/config/schema";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML } from "./helpers/config";

const SHIPPED = readFileSync(join(__dirname, "..", "config", "config.yaml"), "utf8");

afterEach(() => vi.useRealTimers());

describe("setPeopleInRaw", () => {
  const cases: [string, Partial<People>][] = [
    ["no lists", {}],
    ["admins and viewers", { admins: ["a@x.org", "b@x.org"], viewers: ["c@x.org"] }],
    ["groups and act-as", { admin_groups: ["g@x.org"], mentor_groups: ["m@x.org"], groups_act_as: ["svc@x.org"] }],
    ["coordinators and boosters", { coordinators: ["t@x.org"], booster_presidents: ["p@x.org"], booster_treasurers: ["q@x.org"] }],
    ["purchase reminders", { purchase_reminders: ["r@x.org"] }],
  ];
  for (const yaml of [SHIPPED, TEST_CONFIG_YAML]) {
    for (const [name, lists] of cases) {
      it(`gives the same config as withPeople + parse (${name})`, () => {
        const people = { ...emptyPeople(), ...lists };
        const viaText = parseConfigYaml(withPeople(yaml, people));
        const raw = YAML.parse(yaml);
        setPeopleInRaw(raw, people);
        const viaRaw = validateConfig(raw);
        expect(viaRaw).toEqual(viaText);
        expect(peopleInRaw(raw)).toEqual(peopleInRaw(YAML.parse(withPeople(yaml, people))));
      });
    }
  }

  it("removes an emptied single value and keeps an emptied list's key", () => {
    const raw = YAML.parse("access:\n  admins: [a@x.org]\n  groups_act_as: svc@x.org\n");
    setPeopleInRaw(raw, emptyPeople());
    expect(raw).toEqual({ access: { admins: [] } });
  });
});

describe("active config cache", () => {
  it("reuses the built config after the cache expires when nothing changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = makeEnv();
    await seedConfig(env);
    const a = await getConfig(env);
    vi.setSystemTime(Date.now() + 60_000);
    const b = await getConfig(env);
    expect(b).toBe(a);
  });

  it("rebuilds when another isolate saves, and when the people lists change", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = makeEnv();
    await seedConfig(env);
    const a = await getConfig(env);
    // A save made elsewhere: the row changes without this isolate's cache being cleared.
    await env.DB.prepare("UPDATE config SET yaml = ?1, version = version + 1 WHERE id = 1").bind(TEST_CONFIG_YAML.replace("America/New_York", "America/Chicago")).run();
    expect(await getConfig(env)).toBe(a); // still within the 15 s window
    vi.setSystemTime(Date.now() + 16_000);
    const b = await getConfig(env);
    expect(b).not.toBe(a);
    expect(b.timezone).toBe("America/Chicago");

    await env.DB.prepare("INSERT OR REPLACE INTO private_people (id, people, updated_by, updated_at) VALUES (1, ?1, 'test', 0)")
      .bind(JSON.stringify({ ...emptyPeople(), admins: ["new@x.org"] }))
      .run();
    vi.setSystemTime(Date.now() + 16_000);
    const c = await getActiveConfig(env);
    expect(c.config.access.admins).toContain("new@x.org");
    expect(c.config.access.admins).toContain("admin@team3467.org");
    expect(c.yaml).toMatch(/new@x\.org/);
    expect(parseConfigYaml(c.yaml)).toEqual({ ok: true, config: c.config });
  });

  it("picks up a new version number without rebuilding", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = makeEnv();
    await seedConfig(env);
    const a = await getActiveConfig(env);
    await env.DB.prepare("UPDATE config SET version = version + 1, commit_url = 'https://example.test/c' WHERE id = 1").run();
    vi.setSystemTime(Date.now() + 16_000);
    const b = await getActiveConfig(env);
    expect(b.config).toBe(a.config);
    expect(b.version).toBe(a.version + 1);
    expect(b.commitUrl).toBe("https://example.test/c");
  });

  it("shares one reload between concurrent requests", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const env = makeEnv();
    await seedConfig(env);
    const batch = vi.spyOn(env.DB, "batch");
    const all = await Promise.all([getConfig(env), getConfig(env), getConfig(env), getConfig(env)]);
    expect(new Set(all).size).toBe(1);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("a dashboard save in this isolate applies at once", async () => {
    const env = makeEnv();
    await seedConfig(env);
    await getConfig(env);
    await saveActiveConfig(env, TEST_CONFIG_YAML.replace("America/New_York", "America/Denver"), "admin@team3467.org");
    expect((await getConfig(env)).timezone).toBe("America/Denver");
  });
});
