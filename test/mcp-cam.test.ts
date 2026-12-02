/** Windup CAM tools for the Claude connector (src/apps/cam/mcp.ts, docs/CAM_PLAN.md). */
import { describe, it, expect, beforeEach } from "vitest";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam } from "./helpers/cam";
import { camMcpTools } from "../src/apps/cam/mcp";
import { runJob, saveSettings, type Who } from "../src/apps/cam/ops";
import { APPS } from "../src/apps/index";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { visibleTools } from "../src/mcp/server";
import type { McpToolContext } from "../src/mcp/types";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const YAML = (extra = "") => `${TEST_CONFIG_YAML}
hub:
  apps:
    cam: { enabled: true }
cam:
  claude_gcode_max_chars: 2000
${extra}`;

function cfgOf(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

const tool = (name: string) => {
  const t = camMcpTools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
};

describe("cam MCP tools", () => {
  let env: any;
  let cfg: AppConfig;
  let ctx: McpToolContext;
  let cam: ReturnType<typeof fakeCam>;
  const human: Who = { email: VIEWER, name: "Vic Viewer", role: "mentor" };
  const run = async (name: string, args: unknown = {}): Promise<any> => {
    const t = tool(name);
    return t.run(ctx, t.input.parse(args));
  };

  beforeEach(async () => {
    cam = fakeCam();
    env = makeEnv({ CAM: cam, CAM_FILES: new TestKV() });
    cfg = cfgOf(YAML());
    await seedConfig(env, YAML());
    ctx = { env, cfg, caller: { email: ADMIN, name: "Ada Admin", role: "admin" }, waitUntil: () => {} };
  });

  it("is offered only when switched on, and write tools only to admins with writes on", () => {
    const admin = { email: ADMIN, name: "Ada", role: "admin" as const };
    const viewer = { email: VIEWER, name: "Vic", role: "mentor" as const };
    const names = (c: AppConfig, who: typeof admin | typeof viewer) => visibleTools(c, who).map((t) => t.tool.name).filter((n) => n.startsWith("cam_"));
    expect(APPS.find((a) => a.id === "cam")!.mcpTools).toBe(camMcpTools);
    // Connector on, CAM tools left at their default: none.
    expect(names(cfgOf(YAML("mcp: { enabled: true }")), admin)).toEqual([]);
    const readOnly = cfgOf(YAML("mcp: { enabled: true, apps: { cam: { enabled: true } } }"));
    const reads = camMcpTools.filter((t) => t.access === "read").map((t) => t.name);
    expect(names(readOnly, viewer).sort()).toEqual([...reads].sort());
    expect(names(readOnly, admin).sort()).toEqual([...reads].sort());
    const writes = cfgOf(YAML("mcp: { enabled: true, apps: { cam: { enabled: true, write: true } } }"));
    expect(names(writes, viewer).sort()).toEqual([...reads].sort());
    expect(names(writes, admin).sort()).toEqual(camMcpTools.map((t) => t.name).sort());
    // CAM app off: no tools, whatever mcp says.
    const appOff = cfgOf(`${TEST_CONFIG_YAML}\nmcp: { enabled: true, apps: { cam: { enabled: true, write: true } } }`);
    expect(names(appOff, admin)).toEqual([]);
  });

  it("names start with cam_ and every tool describes itself", () => {
    for (const t of camMcpTools) {
      expect(t.name).toMatch(/^cam_[a-z_]+$/);
      expect(t.description.length).toBeGreaterThan(40);
    }
    expect(new Set(camMcpTools.map((t) => t.name)).size).toBe(camMcpTools.length);
  });

  it("cam_list_machines summarizes the config in both units", async () => {
    cam.describe = {
      omio_x8: { name: "Omio X8 - Mach3", controller: "Mach3", x_max: 22.2, y_max: 30.3, z_max: 3.3, tool: 0.15748, tool_text: "4mm", output_units: "mm", dwell_units: "seconds", coolant: null, has_park_position: true, skim: { enabled: false, depth: 0.003937, position: "first" }, tabs_enabled: true, pause_before_perimeter: false, materials: [{ id: "aluminum", name: "Aluminum", complete: true, spindle_speed: 18000, feed_rate: 50, plunge_rate: 14 }] },
    };
    const out = await run("cam_list_machines");
    expect(out.defaultMachine).toBe("omio_x8");
    expect(out.machines[0]).toMatchObject({ id: "omio_x8", outputUnits: "mm", coolant: "none", parksWithG53: true });
    expect(out.machines[0].bed.x).toEqual({ mm: 563.88, inch: 22.2 });
    expect(out.machines[0].defaultTool).toEqual({ text: "4mm", diameter: { mm: 4, inch: 0.1575 } });
    expect(out.machines[0].skimPassDefault.depth.mm).toBe(0.1);
    expect(out.machines[0].materials[0]).toMatchObject({ id: "aluminum", spindleRpm: 18000 });
  });

  it("cam_get_settings returns the saved YAML, or says none is saved", async () => {
    expect(await run("cam_get_settings")).toMatchObject({ saved: false, yaml: "" });
    await saveSettings(env, { email: ADMIN, name: "Ada", role: "admin" }, "version: 2\n");
    expect(await run("cam_get_settings")).toEqual({ saved: true, note: undefined, yaml: "version: 2\n" });
  });

  it("lists and reads parts and jobs without emails or storage ids", async () => {
    const made = await runJob(env, cfg, human, { name: "side plate", material: "aluminum", thickness: "6.35mm", split: true, skim: { enabled: true, depth: "0.1mm" }, parts: [{ name: "side plate", dxf: DXF }] }, "web");
    const parts = await run("cam_list_parts", { search: "SIDE" });
    expect(parts.count).toBe(1);
    expect(parts.parts[0]).toMatchObject({ name: "side plate", source: "upload", holes: 5, pockets: 1, addedBy: "Vic Viewer", dxfStored: true });
    expect(parts.parts[0].width).toEqual({ mm: 254, inch: 10 });
    expect((await run("cam_list_parts", { search: "nothing" })).count).toBe(0);
    expect((await run("cam_get_part", { partId: parts.parts[0].id })).name).toBe("side plate");
    await expect(run("cam_get_part", { partId: "cp_nope" })).rejects.toThrow(/not found/i);

    const jobs = await run("cam_list_jobs", {});
    expect(jobs.count).toBe(1);
    const j = jobs.jobs[0];
    expect(j).toMatchObject({ id: made.job.id, name: "side plate", machine: "Omio X8 - Mach3", outputUnits: "mm", madeBy: "Vic Viewer", madeThrough: "dashboard", canRegenerate: true });
    expect(j.export).toBe("split into interior and exterior files, with a skim pass");
    expect(j.thickness).toEqual({ mm: 6.35, inch: 0.25 });
    expect(j.feedRate).toEqual({ mmPerMin: 1270, inchPerMin: 50 });
    expect(j.files.map((f: any) => f.role)).toEqual(["interior", "exterior"]);
    expect(j.dashboardLink).toBe(`https://ww.test/cam/jobs/${made.job.id}`);
    const all = JSON.stringify([parts, jobs]);
    expect(all).not.toContain(VIEWER);
    expect(all).not.toContain("@");
    expect(all).not.toContain("sha256");
  });

  it("cam_get_job returns G-code only when asked and only under the size cap", async () => {
    const small = await runJob(env, cfg, human, { name: "small", parts: [{ name: "p", dxf: DXF }] }, "web");
    const plain = await run("cam_get_job", { jobId: small.job.id });
    expect(plain.gcode).toBeNull();
    expect(plain.gcodeNote).toMatch(/includeGcode: true/);
    const withText = await run("cam_get_job", { jobId: small.job.id, includeGcode: true });
    expect(withText.gcodeNote).toBeNull();
    expect(withText.gcode).toEqual([{ role: "single", filename: small.programs[0].filename, text: small.programs[0].gcode }]);

    cam.gcodeBytes = 5000;
    const big = await runJob(env, cfg, human, { name: "big", parts: [{ name: "p", dxf: DXF }] }, "web");
    const capped = await run("cam_get_job", { jobId: big.job.id, includeGcode: true });
    expect(capped.gcode).toBeNull();
    expect(capped.gcodeNote).toMatch(/over the 2000 character limit/);
    expect(capped.gcodeNote).toContain(`https://ww.test/cam/jobs/${big.job.id}`);
    await expect(run("cam_get_job", { jobId: "cj_nope" })).rejects.toThrow(/not found/i);
  });
});
