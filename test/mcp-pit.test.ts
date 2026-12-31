/** Windup Pit tools for the Claude connector (src/apps/pit/mcp.ts). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeEnv } from "./helpers/d1";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { APPS } from "../src/apps/index";
import { pitMcpTools } from "../src/apps/pit/mcp";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { visibleTools } from "../src/mcp/server";
import type { McpToolContext } from "../src/mcp/types";

const ADMIN = { email: testConfig().access.admins[0], name: "Ada", role: "admin" as const };
const VIEWER = { email: testConfig().access.viewers[0], name: "Vic", role: "mentor" as const };
const YAML = (extra = "") => `${TEST_CONFIG_YAML}\nhub: { apps: { pit: { enabled: true } } }\npit: { send_messages: true, channel: C0PIT }\n${extra}`;
const cfgOf = (yaml: string): AppConfig => {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
};

describe("pit MCP tools", () => {
  let ctx: McpToolContext;
  const run = async (name: string, args: unknown = {}): Promise<any> => {
    const t = pitMcpTools.find((x) => x.name === name)!;
    return t.run(ctx, t.input.parse(args));
  };
  beforeEach(async () => {
    const env = makeEnv();
    await seedConfig(env, YAML());
    await env.DB.prepare("INSERT INTO slack_users (user_id, name, real_name, email, is_bot, deleted, updated_at) VALUES ('U1', 'a', 'Avery Chen', 'a@private.example', 0, 0, 1)").run();
    await env.DB.prepare("INSERT INTO usergroup_members (usergroup_id, user_id) VALUES ('S_STUDENTS', 'U1')").run();
    ctx = { env, cfg: cfgOf(YAML()), caller: ADMIN, waitUntil: () => {} };
  });

  it("is off by default, and adding shifts is for admins with writes on", () => {
    const names = (extra: string, who: typeof ADMIN | typeof VIEWER) => visibleTools(cfgOf(YAML(extra)), who).map((t) => t.tool.name).filter((n) => n.startsWith("pit_"));
    expect(APPS.find((a) => a.id === "pit")!.mcpTools).toBe(pitMcpTools);
    expect(names("mcp: { enabled: true }", ADMIN)).toEqual([]);
    const reads = ["pit_status", "pit_list_shifts", "pit_list_people"];
    expect(names("mcp: { enabled: true, apps: { pit: { enabled: true } } }", ADMIN)).toEqual(reads);
    expect(names("mcp: { enabled: true, apps: { pit: { enabled: true, write: true } } }", VIEWER)).toEqual(reads);
    expect(names("mcp: { enabled: true, apps: { pit: { enabled: true, write: true } } }", ADMIN)).toEqual([...reads, "pit_add_shift"]);
  });

  it("adds and lists shifts in the team's time zone, and never messages anyone", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const { people } = await run("pit_list_people", { name: "avery" });
    expect(people).toEqual([{ userId: "U1", name: "Avery Chen" }]);
    const made = await run("pit_add_shift", { start: "2027-03-05T08:00", end: "2027-03-05T10:00", userIds: ["U1"], label: "Mechanical" });
    expect(made).toMatchObject({ start: "2027-03-05T08:00:00-05:00", label: "Mechanical", people: [{ name: "Avery Chen" }] });
    expect((await run("pit_list_shifts", { from: "2027-03-05", to: "2027-03-05" })).shifts).toEqual([made]);
    expect((await run("pit_list_shifts", { from: "2027-03-06", to: "2027-03-07" })).shifts).toEqual([]);
    await expect(run("pit_add_shift", { start: "tomorrow", end: "2027-03-05T10:00", userIds: [] })).rejects.toThrow(/isn't a date/);
    expect(await run("pit_status")).toMatchObject({ lastReport: null, pit: null });
    expect(fetched).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
