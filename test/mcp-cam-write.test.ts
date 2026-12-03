/** Windup CAM connector tools that change data or return pictures: load, generate, render, config (src/apps/cam/mcp.ts). */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam, TINY_PNG } from "./helpers/cam";
import { camApp } from "../src/apps/cam/index";
import { camMcpTools } from "../src/apps/cam/mcp";
import { getJob, storageUsage } from "../src/apps/cam/ops";
import { parseConfigYaml, type AppConfig } from "../src/config/schema";
import { toolResult } from "../src/mcp/server";
import { imagesOf, withImages, type McpToolContext } from "../src/mcp/types";

const ADMIN = testConfig().access.admins[0];
const YAML = `${TEST_CONFIG_YAML}\nhub:\n  apps:\n    cam: { enabled: true }\n`;
const LINK = `https://cad.onshape.com/documents/${"a".repeat(24)}/w/${"b".repeat(24)}/e/${"c".repeat(24)}`;

function cfgOf(yaml: string): AppConfig {
  const r = parseConfigYaml(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.config;
}

describe("cam MCP tools: writes and renders", () => {
  let env: any;
  let ctx: McpToolContext;
  let cam: ReturnType<typeof fakeCam>;
  const run = async (name: string, args: unknown = {}): Promise<any> => {
    const t = camMcpTools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t.run(ctx, t.input.parse(args));
  };
  const parse = (name: string, args: unknown) => camMcpTools.find((x) => x.name === name)!.input.safeParse(args);

  beforeEach(async () => {
    cam = fakeCam();
    env = makeEnv({ CAM: cam, CAM_FILES: new TestKV(), ONSHAPE_CLIENT_ID: "id", ONSHAPE_CLIENT_SECRET: "secret" });
    await seedConfig(env, YAML);
    ctx = { env, cfg: cfgOf(YAML), caller: { email: ADMIN, name: "Ada Admin", role: "admin" }, waitUntil: () => {} };
  });
  afterEach(() => vi.unstubAllGlobals());

  it("the tools that change data are marked write; the render tool is read", () => {
    const access = Object.fromEntries(camMcpTools.map((t) => [t.name, t.access]));
    expect(access).toMatchObject({ cam_render_job: "read", cam_load_part_dxf: "write", cam_load_part_onshape: "write", cam_generate: "write", cam_update_settings: "write" });
    expect(camMcpTools.filter((t) => t.access === "write").map((t) => t.name).sort()).toEqual(["cam_generate", "cam_load_part_dxf", "cam_load_part_onshape", "cam_update_settings"]);
  });

  describe("cam_load_part_dxf", () => {
    it("stores a DXF the generator accepts, once", async () => {
      const a = await run("cam_load_part_dxf", { name: "gusset.dxf", dxf: DXF });
      expect(a.stored).toBe(true);
      expect(a.part).toMatchObject({ name: "gusset", source: "claude", addedBy: "Ada Admin", dxfStored: true });
      expect(a.part.width).toEqual({ mm: 25.4, inch: 1 });
      const b = await run("cam_load_part_dxf", { name: "same drawing", dxf: DXF });
      expect(b.part.id).toBe(a.part.id);
      expect((await storageUsage(env)).parts).toBe(1);
    });

    it("rejects text that does not parse as a DXF and stores nothing", async () => {
      await expect(run("cam_load_part_dxf", { name: "bad", dxf: "this is not a drawing at all" })).rejects.toThrow(/Could not read the DXF/);
      expect((await storageUsage(env)).parts).toBe(0);
    });
  });

  describe("cam_generate", () => {
    let partId: string;
    beforeEach(async () => {
      partId = (await run("cam_load_part_dxf", { name: "gusset", dxf: DXF })).part.id;
    });

    it("lengths must carry a unit", () => {
      const base = { material: "aluminum", parts: [{ partId }] };
      expect(parse("cam_generate", { ...base, thickness: "6.35mm" }).success).toBe(true);
      expect(parse("cam_generate", { ...base, thickness: "0.25 in" }).success).toBe(true);
      for (const bad of ["6.35", 6.35, "6.35 cm", "a quarter inch", ""]) expect(parse("cam_generate", { ...base, thickness: bad }).success, String(bad)).toBe(false);
      expect(parse("cam_generate", { ...base, thickness: "6.35mm", parts: [{ partId, x: "300" }] }).success).toBe(false);
      expect(parse("cam_generate", { ...base, thickness: "6.35mm", skim: { depth: "0.1" } }).success).toBe(false);
    });

    it("makes a job marked as from Claude, converts placements, and returns no G-code", async () => {
      const out = await run("cam_generate", {
        name: "gusset",
        material: "aluminum",
        thickness: "6.35mm",
        toolDiameter: "4mm",
        split: true,
        skim: { depth: "0.1mm", position: "last" },
        parts: [{ partId, x: "25.4mm", y: "0.5in", rotationDegrees: 90, flipped: true }],
      });
      expect(out.generated).toBe(true);
      expect(out.job.madeThrough).toBe("Claude connector");
      expect(out.job.madeBy).toBe("Ada Admin");
      expect(out.job.files.map((f: any) => f.role)).toEqual(["interior", "exterior"]);
      expect(out.next).toMatch(/cam_render_job/);
      expect(JSON.stringify(out)).not.toContain("G1 X");
      expect(JSON.stringify(out)).not.toContain(ADMIN);

      const sent = cam.calls.findLast((c) => c.path === "/v1/generate")!.body;
      expect(sent).toMatchObject({ mode: "2d", material: "aluminum", thickness: "6.35mm", tool_diameter: "4mm", split: true, skim: { enabled: true, depth: "0.1mm", position: "last" }, user_name: "Ada Admin" });
      expect(sent.header_note).toBe("Generated via Claude connector by Ada Admin, check the preview before running");
      expect(sent.parts[0]).toMatchObject({ rotation: 90, mirror: true, place_y: 0.5 });
      expect(sent.parts[0].place_x).toBeCloseTo(1, 9);
      expect((await getJob(env, out.job.id)).source).toBe("claude");
      const log = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'cam.job'").first();
      expect(JSON.parse(log.detail).source).toBe("claude");
    });

    it("refuses a skim pass without split, and passes on the generator's refusal", async () => {
      await expect(run("cam_generate", { material: "aluminum", thickness: "6.35mm", skim: { depth: "0.1mm" }, parts: [{ partId }] })).rejects.toThrow(/split: true/);
      await expect(run("cam_generate", { material: "aluminum", thickness: "6.35mm", parts: [{ partId: "cp_nope" }] })).rejects.toThrow(/not found/i);
    });
  });

  describe("cam_render_job", () => {
    let jobId: string;
    beforeEach(async () => {
      const partId = (await run("cam_load_part_dxf", { name: "gusset", dxf: DXF })).part.id;
      jobId = (await run("cam_generate", { material: "aluminum", thickness: "6.35mm", parts: [{ partId }] })).job.id;
    });

    it("returns the summary as JSON and the pictures as image content", async () => {
      const out = await run("cam_render_job", { jobId, views: ["toolpath", "diff"] });
      expect(out.units).toBe("mm");
      expect(out.images.map((i: any) => i.view)).toEqual(["toolpath", "diff"]);
      expect(out.summary.warnings).toEqual(["plate: tabs adjusted"]);
      expect(out.summary.diff.worst_over_cut).toBe(0);
      expect(JSON.stringify(out)).not.toContain(TINY_PNG); // pictures are not inside the JSON
      const images = imagesOf(out);
      expect(images).toEqual([{ data: TINY_PNG, mimeType: "image/png" }, { data: TINY_PNG, mimeType: "image/png" }]);

      const wire = toolResult(out);
      expect(wire.content.map((c: any) => c.type)).toEqual(["text", "image", "image"]);
      expect(wire.content[1]).toEqual({ type: "image", data: TINY_PNG, mimeType: "image/png" });
      expect(JSON.parse((wire.content[0] as any).text).jobId).toBe(jobId);

      const sent = cam.calls.findLast((c) => c.path === "/v1/render")!.body;
      expect(sent.views).toEqual(["toolpath", "diff"]);
      expect(sent.programs).toHaveLength(1);
      expect(sent.parts[0].dxf).toBe(DXF);
      expect(sent.warnings).toEqual(["plate: tabs adjusted"]);
    });

    it("passes options through, and caches each view", async () => {
      await run("cam_render_job", { jobId, views: ["toolpath"], program: "all", region: { minX: 0, minY: 0, maxX: 50, maxY: 40 }, step: 120, size: 800 });
      const sent = cam.calls.findLast((c) => c.path === "/v1/render")!.body;
      expect(sent).toMatchObject({ region: { min_x: 0, min_y: 0, max_x: 50, max_y: 40 }, step: 120, size: 800, program: "all" });
      const before = cam.calls.filter((c) => c.path === "/v1/render").length;
      const again = await run("cam_render_job", { jobId, views: ["toolpath"], program: "all", region: { minX: 0, minY: 0, maxX: 50, maxY: 40 }, step: 120, size: 800 });
      expect(cam.calls.filter((c) => c.path === "/v1/render").length).toBe(before); // served from the cache
      expect(imagesOf(again)).toHaveLength(1);
      await run("cam_render_job", { jobId, views: ["toolpath"], step: 121 });
      expect(cam.calls.filter((c) => c.path === "/v1/render").length).toBe(before + 1); // different options
    });

    it("renders are stored with the job and count toward the storage limit", async () => {
      const usage = await storageUsage(env);
      await run("cam_render_job", { jobId, views: ["toolpath"] });
      const after = await storageUsage(env);
      expect(after.files).toBe(usage.files + 2); // the picture and its summary
      expect(after.usedBytes).toBeGreaterThan(usage.usedBytes);
    });

    it("limits the inputs", () => {
      expect(parse("cam_render_job", { jobId, views: ["isometric"] }).success).toBe(false);
      expect(parse("cam_render_job", { jobId, size: 5000 }).success).toBe(false);
      expect(parse("cam_render_job", { jobId, step: 0 }).success).toBe(false);
      expect(parse("cam_render_job", { jobId, views: [] }).success).toBe(false);
    });

    it("says so when the program was removed to free space", async () => {
      await env.DB.prepare("UPDATE cam_files SET removed_at = 1 WHERE job_id = ?1").bind(jobId).run();
      await expect(run("cam_render_job", { jobId })).rejects.toThrow(/removed to free space/);
    });
  });

  describe("the job page's review routes", () => {
    const app = new Hono();
    app.route("/api/cam", camApp.api as any);
    it("serves a PNG and the review numbers to staff", async () => {
      await env.DB.prepare("INSERT INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES ('s1', 'google', ?1, 'Ada Admin', ?2, ?3)").bind(ADMIN, Date.now(), Date.now() + 86_400_000).run();
      const partId = (await run("cam_load_part_dxf", { name: "gusset", dxf: DXF })).part.id;
      const jobId = (await run("cam_generate", { material: "aluminum", thickness: "6.35mm", parts: [{ partId }] })).job.id;
      const png = await app.request(`/api/cam/jobs/${jobId}/render?view=removal`, { headers: { cookie: "att_dash=s1" } }, env);
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(await png.arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([0x50, 0x4e, 0x47]));
      const review = await app.request(`/api/cam/jobs/${jobId}/review`, { headers: { cookie: "att_dash=s1" } }, env);
      expect(((await review.json()) as any).summary.diff.worst_over_cut).toBe(0);
      expect((await app.request(`/api/cam/jobs/${jobId}/render?view=nope`, { headers: { cookie: "att_dash=s1" } }, env)).status).toBe(400);
      expect((await app.request(`/api/cam/jobs/${jobId}/render`, {}, env)).status).toBe(401);
    });
  });

  describe("cam_load_part_onshape", () => {
    it("asks the person to connect Onshape first", async () => {
      await expect(run("cam_load_part_onshape", { link: LINK })).rejects.toThrow(/Connect your Onshape account first: open https:\/\/ww\.test\/cam\/new/);
    });

    it("lists the parts when there are several, and imports the one chosen", async () => {
      const { seal } = await import("../src/apps/cam/onshape");
      await env.DB.prepare("INSERT INTO cam_onshape_tokens (email, access_enc, refresh_enc, expires_at, connected_at, updated_at) VALUES (?1, ?2, NULL, ?3, 1, 1)").bind(ADMIN, await seal(env, "access-1"), Date.now() + 3_600_000).run();
      const list = await run("cam_load_part_onshape", { link: LINK });
      expect(list).toMatchObject({ stored: false, needsChoice: true });
      expect(list.parts).toEqual([{ bodyId: "JHD", name: "Side plate", hasFlatFace: true }, { bodyId: "JHH", name: "Spacer", hasFlatFace: false }]);
      const got = await run("cam_load_part_onshape", { link: LINK, bodyId: "JHD" });
      expect(got.stored).toBe(true);
      expect(got.part).toMatchObject({ name: "Side plate", source: "onshape", onshapeLink: LINK });
      expect(got.modelThickness).toEqual({ mm: 6.35, inch: 0.25 });
      expect(got.note).toMatch(/Confirm the actual stock thickness/);
      expect(JSON.stringify(got)).not.toContain("access-1");
    });

    it("works in browser mode too, asking Onshape directly", async () => {
      env.CAM = undefined;
      const { seal } = await import("../src/apps/cam/onshape");
      await env.DB.prepare("INSERT INTO cam_onshape_tokens (email, access_enc, refresh_enc, expires_at, connected_at, updated_at) VALUES (?1, ?2, NULL, ?3, 1, 1)").bind(ADMIN, await seal(env, "access-1"), Date.now() + 3_600_000).run();
      const plate = { id: "JHD", properties: { name: "Side plate" }, faces: [{ id: "JHDtop", area: 0.01, surface: { type: "PLANE", normal: { z: 1 }, origin: { z: 0.00635 } } }, { id: "JHDbot", area: 0.01, surface: { type: "PLANE", normal: { z: -1 }, origin: { z: 0 } } }] };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => (String(url).endsWith("/bodydetails") ? new Response(JSON.stringify({ bodies: [plate] })) : new Response(DXF))),
      );
      const got = await run("cam_load_part_onshape", { link: LINK });
      expect(got.stored).toBe(true);
      expect(got.part).toMatchObject({ name: "Side plate", source: "onshape", onshapeLink: LINK });
      expect(got.modelThickness).toEqual({ mm: 6.35, inch: 0.25 });
      expect(got.note).toMatch(/size is measured when it is opened in the Windup CAM wizard: https:\/\/ww\.test\/cam\/new\?part=/);
    });

    it("is refused where Onshape is not set up", async () => {
      env.ONSHAPE_CLIENT_ID = undefined;
      await expect(run("cam_load_part_onshape", { link: LINK })).rejects.toThrow(/not set up/);
    });
  });

  describe("cam_update_settings", () => {
    it("saves a config the generator accepts and audits it", async () => {
      const out = await run("cam_update_settings", { yaml: "version: 2\nmachines: {}\n" });
      expect(out).toMatchObject({ saved: true, defaultMachine: "omio_x8" });
      expect((await run("cam_get_settings")).yaml).toBe("version: 2\nmachines: {}\n");
      const log = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'cam.settings'").all();
      expect(log.results).toEqual([{ actor: ADMIN }]);
    });

    it("saves nothing when the generator refuses it", async () => {
      await expect(run("cam_update_settings", { yaml: "BROKEN: [config" })).rejects.toThrow(/Team config rejected/);
      expect((await run("cam_get_settings")).saved).toBe(false);
    });
  });

  it("withImages keeps pictures out of the JSON", () => {
    const value = withImages({ a: 1 }, [{ data: "AAAA", mimeType: "image/png" }]);
    expect(JSON.stringify(value)).toBe('{"a":1}');
    expect(Object.keys(value)).toEqual(["a"]);
    expect(imagesOf(value)).toHaveLength(1);
    expect(imagesOf({ a: 1 })).toEqual([]);
    expect(toolResult({ a: 1 }).content).toHaveLength(1);
  });
});
