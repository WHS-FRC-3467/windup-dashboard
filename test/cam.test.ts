/** Windup CAM (docs/CAM_PLAN.md): the /api/cam routes, the wizard routes at /cam/x, storage cleanup and permissions. */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam } from "./helpers/cam";

vi.mock("../src/google/auth", () => ({
  SCOPES: { calendarRead: "x", drive: "https://www.googleapis.com/auth/drive" },
  getGoogleAccessToken: vi.fn(async () => "test-token"),
  googleFetch: vi.fn(async (_env: unknown, _scopes: string[], url: string, init?: RequestInit) => fetch(url, init)),
}));

import { camApp } from "../src/apps/cam/index";
import { enforceLimit, storageUsage } from "../src/apps/cam/ops";
import { crc32, zipStore } from "../src/apps/cam/zip";
import { APPS } from "../src/apps/index";
import { appEnabled, mcpAppAccess, parseConfigYaml } from "../src/config/schema";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];

const CAM_YAML = `${TEST_CONFIG_YAML}
hub:
  apps:
    cam: { enabled: true }
cam:
  storage_limit_mb: 10
  drive_folder_id: CAM_FOLDER
`;

describe("Windup CAM", () => {
  let env: any;
  let cam: ReturnType<typeof fakeCam>;
  const app = new Hono();
  app.route("/api/cam", camApp.api as any);
  app.route(camApp.pages!.mount, camApp.pages!.routes as any);

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000)
      .run();
    return `${kind === "google" ? "att_dash" : "att_student"}=${id}`;
  }

  async function call(method: string, path: string, cookie: string | null, body?: unknown, headers: Record<string, string> = {}) {
    const h: Record<string, string> = { ...headers };
    if (cookie) h.cookie = cookie;
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      h["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await app.request(path, { method, headers: h, body: payload }, env);
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(buf);
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, data, bytes: buf, headers: res.headers };
  }

  const job = (over: Record<string, unknown> = {}) => ({ name: "plate", material: "aluminum", thickness: "6.35mm", parts: [{ name: "plate", dxf: DXF }], ...over });

  let admin: string, viewer: string, student: string;

  beforeEach(async () => {
    cam = fakeCam();
    env = makeEnv({ CAM: cam, CAM_FILES: new TestKV() });
    await seedConfig(env, CAM_YAML);
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
  });

  describe("switches and access", () => {
    it("is off by default, and its connector tools are off by default", () => {
      const base = parseConfigYaml(TEST_CONFIG_YAML);
      if (!base.ok) throw new Error("bad config");
      expect(appEnabled(base.config, "cam")).toBe(false);
      const on = parseConfigYaml(`${CAM_YAML}mcp:\n  enabled: true\n`);
      if (!on.ok) throw new Error("bad config");
      expect(appEnabled(on.config, "cam")).toBe(true);
      expect(mcpAppAccess(on.config, "cam")).toEqual({ enabled: false, write: false });
      expect(on.config.cam.storage_limit_mb).toBe(10);
      expect(base.config.cam.storage_limit_mb).toBe(500);
    });

    it("is registered as a hub app with an API and pages under /cam/x", () => {
      const reg = APPS.find((a) => a.id === "cam")!;
      expect(reg.name).toBe("Windup CAM");
      expect(reg.pages?.mount).toBe("/cam/x");
      expect(reg.slack).toBeUndefined(); // sends no Slack messages
      expect(reg.jobs).toBeUndefined();
    });

    it("needs a staff sign-in everywhere", async () => {
      for (const cookie of [null, student]) {
        expect((await call("GET", "/api/cam/meta", cookie)).status).toBe(401);
        expect((await call("POST", "/api/cam/jobs", cookie, job())).status).toBe(401);
        expect((await call("POST", "/cam/x/set-machine", cookie, {})).status).toBe(401);
      }
      // A page load without a session goes to Google sign-in instead of showing JSON.
      const page = await call("GET", "/cam/x/wizard", null);
      expect(page.status).toBe(302);
      expect(page.headers.get("location")).toBe("/auth/google/login?redirect=%2Fcam%2Fnew");
      expect(cam.calls).toHaveLength(0);
    });

    it("blocks cross-site writes", async () => {
      const r = await call("POST", "/api/cam/jobs", admin, job(), { origin: "https://evil.example" });
      expect(r.status).toBe(403);
      expect(cam.calls).toHaveLength(0);
    });

    it("says what is missing when the service is not set up, without failing the page", async () => {
      env = makeEnv();
      await seedConfig(env, CAM_YAML);
      admin = await session("google", ADMIN, "Ada Admin");
      viewer = await session("google", VIEWER, "Vic Viewer");
      const meta = await call("GET", "/api/cam/meta", admin);
      expect(meta.status).toBe(200);
      expect(meta.data.ready).toBe(false);
      expect(meta.data.missing).toHaveLength(1); // the file store; without it nothing can run
      expect(meta.data.mode).toBe("none");
      // Mentors are told it is not ready, but not the infrastructure details.
      expect((await call("GET", "/api/cam/meta", viewer)).data.missing).toEqual([]);
      const r = await call("POST", "/api/cam/jobs", admin, job());
      expect(r.status).toBe(503);
      expect(r.data.error).toBe("cam_not_set_up");
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]);
      expect((await call("GET", "/api/cam/settings", admin)).data.summary).toBeNull();
    });
  });

  describe("team CAM config", () => {
    it("only admins save it, and the generator must accept it", async () => {
      expect((await call("PUT", "/api/cam/settings", viewer, { yaml: "version: 2" })).status).toBe(403);
      const bad = await call("PUT", "/api/cam/settings", admin, { yaml: "BROKEN" });
      expect(bad.status).toBe(400);
      expect(bad.data.message).toMatch(/Team config rejected/);
      expect((await call("GET", "/api/cam/settings", admin)).data.yaml).toBe("");

      const ok = await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n" });
      expect(ok.status).toBe(200);
      expect(ok.data.summary.default_machine).toBe("omio_x8");
      const got = await call("GET", "/api/cam/settings", viewer);
      expect(got.data.yaml).toBe("version: 2\n");
      expect(got.data.updatedByName).toBe("admin"); // not the full email
      const log = await env.DB.prepare("SELECT actor, action FROM audit_log WHERE action = 'cam.settings'").all();
      expect(log.results).toEqual([{ actor: ADMIN, action: "cam.settings" }]);
      expect((await call("GET", "/api/cam/meta", admin)).data.hasConfig).toBe(true);
    });

    it("sends the saved config with every generation", async () => {
      await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n" });
      await call("POST", "/api/cam/jobs", viewer, job());
      const gen = cam.calls.find((c) => c.path === "/v1/generate")!;
      expect(gen.body.config_yaml).toBe("version: 2\n");
    });
  });

  describe("jobs", () => {
    it("a mentor generates a job; the part, job and program are stored", async () => {
      const r = await call("POST", "/api/cam/jobs", viewer, job({ timestamp: "2026-03-04 05:06:07" }));
      expect(r.status).toBe(201);
      expect(r.data.outputUnits).toBe("mm");
      expect(r.data.programs).toHaveLength(1);
      expect(r.data.programs[0].filename).toBe("plate_20260304_050607.nc");
      expect(r.data.job.createdByName).toBe("Vic Viewer");
      expect(JSON.stringify(r.data)).not.toContain(VIEWER); // names, never emails
      expect(r.data.job.warnings).toEqual(["plate: tabs adjusted"]);
      expect(r.data.job.canRegenerate).toBe(true);

      const gen = cam.calls.find((c) => c.path === "/v1/generate")!.body;
      expect(gen).toMatchObject({ mode: "2d", material: "aluminum", thickness: "6.35mm", output_units: "machine", split: false, user_name: "Vic Viewer", timestamp: "2026-03-04 05:06:07" });
      expect(gen.header_note).toBeUndefined();
      expect(gen.parts).toEqual([{ name: "plate", dxf: DXF, place_x: 0, place_y: 0, rotation: 0, mirror: false }]);

      const list = await call("GET", "/api/cam/jobs", admin);
      expect(list.data).toHaveLength(1);
      expect(list.data[0].parts[0].name).toBe("plate");
      expect(list.data[0].settings.config_yaml).toBeUndefined();
      expect(list.data[0].settings.resolved.machine_id).toBe("omio_x8");

      const parts = await call("GET", "/api/cam/parts", admin);
      expect(parts.data).toHaveLength(1);
      expect(parts.data[0]).toMatchObject({ name: "plate", source: "upload", width: 10, height: 6, numHoles: 5, numPockets: 1, hasFile: true });
      const dxf = await call("GET", `/api/cam/parts/${parts.data[0].id}/dxf`, viewer);
      expect(dxf.data).toBe(DXF);

      const file = await call("GET", `/api/cam/files/${r.data.programs[0].fileId}`, viewer);
      expect(file.status).toBe(200);
      expect(file.headers.get("content-disposition")).toBe('attachment; filename="plate_20260304_050607.nc"');
      expect(file.data).toBe(r.data.programs[0].gcode);

      const log = await env.DB.prepare("SELECT actor FROM audit_log WHERE action = 'cam.job'").all();
      expect(log.results).toEqual([{ actor: VIEWER }]);
    });

    it("stores the same drawing once", async () => {
      await call("POST", "/api/cam/jobs", admin, job());
      await call("POST", "/api/cam/jobs", admin, job({ name: "again" }));
      expect((await call("GET", "/api/cam/parts", admin)).data).toHaveLength(1);
      expect((await call("GET", "/api/cam/jobs", admin)).data).toHaveLength(2);
    });

    it("passes the generator's refusal through and stores nothing", async () => {
      const r = await call("POST", "/api/cam/jobs", admin, job({ parts: [{ name: "bad", dxf: "garbage" }] }));
      expect(r.status).toBe(400);
      expect(r.data.error).toBe("cam_rejected");
      expect(r.data.partErrors[0].error).toMatch(/Could not read the DXF/);
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]);
      expect((await call("GET", "/api/cam/parts", admin)).data).toEqual([]);
    });

    it("rejects a malformed request before calling the generator", async () => {
      for (const body of [{ parts: [] }, { parts: [{ name: "x" }] }, { mode: "5-axis", parts: [{ dxf: DXF }] }, {}]) {
        const r = await call("POST", "/api/cam/jobs", admin, body);
        expect(r.status).toBe(400);
      }
      expect(cam.calls).toHaveLength(0);
    });

    it("split export stores two programs and zips them", async () => {
      const r = await call("POST", "/api/cam/jobs", admin, job({ split: true, skim: { enabled: true, depth: "0.1mm", position: "last" } }));
      expect(r.status).toBe(201);
      expect(r.data.programs.map((p: any) => p.role)).toEqual(["interior", "exterior"]);
      expect(r.data.job.split).toBe(true);
      expect(r.data.job.skim).toBe(true);
      expect(cam.calls.at(-1)!.body.skim).toEqual({ enabled: true, depth: "0.1mm", position: "last" });
      expect(r.data.job.files.map((f: any) => f.role)).toEqual(["interior", "exterior"]);

      const zip = await call("GET", `/api/cam/jobs/${r.data.job.id}/zip`, admin);
      expect(zip.headers.get("content-type")).toBe("application/zip");
      expect(new DataView(zip.bytes.buffer).getUint32(0, true)).toBe(0x04034b50);
      const text = new TextDecoder().decode(zip.bytes);
      for (const p of r.data.programs) {
        expect(text).toContain(p.filename);
        expect(text).toContain(p.gcode); // stored, not compressed
      }
    });

    it("a skim setting is ignored without split", async () => {
      await call("POST", "/api/cam/jobs", admin, job({ skim: { enabled: true, depth: "0.1mm" } }));
      expect(cam.calls.at(-1)!.body.skim).toBeUndefined();
    });

    it("generates from stored parts and regenerates a job", async () => {
      const first = await call("POST", "/api/cam/jobs", admin, job());
      const partId = first.data.job.parts[0].partId;
      const second = await call("POST", "/api/cam/jobs", viewer, { name: "from stored", parts: [{ partId, placeX: 2, rotation: 90 }] });
      expect(second.status).toBe(201);
      expect(cam.calls.at(-1)!.body.parts[0]).toMatchObject({ name: "plate", dxf: DXF, place_x: 2, rotation: 90 });

      const again = await call("POST", `/api/cam/jobs/${second.data.job.id}/regenerate`, admin);
      expect(again.status).toBe(201);
      expect(again.data.job.id).not.toBe(second.data.job.id);
      expect(cam.calls.at(-1)!.body.parts[0]).toMatchObject({ dxf: DXF, place_x: 2, rotation: 90 });
      expect((await call("POST", "/api/cam/jobs", admin, { parts: [{ partId: "cp_missing" }] })).status).toBe(404);
    });
  });

  describe("storage cleanup by size", () => {
    it("removes the oldest program bodies first, keeps the records, and keeps part DXFs", async () => {
      cam.gcodeBytes = 4 * 1024 * 1024;
      const ids: string[] = [];
      for (const name of ["one", "two", "three"]) {
        const r = await call("POST", "/api/cam/jobs", admin, job({ name }));
        expect(r.status).toBe(201);
        ids.push(r.data.job.id);
      }
      // Three 4 MB programs against a 10 MB limit: the oldest one's body is gone.
      const usage = await storageUsage(env);
      expect(usage.usedBytes).toBeLessThanOrEqual(10 * 1024 * 1024);
      expect(usage.files).toBe(2);
      const jobs = (await call("GET", "/api/cam/jobs", admin)).data;
      expect(jobs).toHaveLength(3);
      const oldest = jobs.find((j: any) => j.id === ids[0]);
      expect(oldest.files[0].hasFile).toBe(false);
      expect(oldest.canRegenerate).toBe(true); // its part DXF is still there
      expect(jobs.find((j: any) => j.id === ids[2]).files[0].hasFile).toBe(true);
      const gone = await call("GET", `/api/cam/files/${oldest.files[0].id}`, admin);
      expect(gone.status).toBe(410);
      expect(gone.data.error).toBe("file_removed");
      expect(await env.CAM_FILES.get(`file/${oldest.files[0].id}`)).toBeNull();
      expect((await call("GET", "/api/cam/parts", admin)).data[0].hasFile).toBe(true);

      // Regenerating brings the program back as a new job.
      const again = await call("POST", `/api/cam/jobs/${ids[0]}/regenerate`, admin);
      expect(again.status).toBe(201);
      expect((await call("GET", "/api/cam/meta", admin)).data.storage.limitBytes).toBe(10 * 1024 * 1024);
    });

    it("removes part DXFs only when no program is left to remove, and never the job being saved", async () => {
      const r = await call("POST", "/api/cam/jobs", admin, job());
      const cfg = parseConfigYaml(CAM_YAML);
      if (!cfg.ok) throw new Error("bad config");
      // Pretend the stored part is huge, so the limit is exceeded with nothing else to delete.
      await env.DB.prepare("UPDATE cam_parts SET bytes = ?1").bind(20 * 1024 * 1024).run();
      expect(await enforceLimit(env, cfg.config, r.data.job.id)).toBe(0); // protected: the job just saved
      expect(await enforceLimit(env, cfg.config)).toBe(2); // its program, then the DXF
      const after = (await call("GET", `/api/cam/jobs/${r.data.job.id}`, admin)).data;
      expect(after.files[0].hasFile).toBe(false);
      expect(after.parts[0].hasFile).toBe(false);
      expect(after.canRegenerate).toBe(false);
      const regen = await call("POST", `/api/cam/jobs/${r.data.job.id}/regenerate`, admin);
      expect(regen.status).toBe(409);
      expect(regen.data.error).toBe("parts_removed");
      // Uploading the same drawing again restores it.
      const back = await call("POST", "/api/cam/parts", admin, { name: "plate", dxf: DXF });
      expect(back.status).toBe(201);
      expect(back.data.hasFile).toBe(true);
    });
  });

  describe("Google Drive", () => {
    it("saves a program with the service account and marks the file", async () => {
      const uploads: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          uploads.push(String(url));
          const body = new TextDecoder().decode(init!.body as Uint8Array);
          expect(body).toContain('"parents":["CAM_FOLDER"]');
          return new Response(JSON.stringify({ id: "drive123" }), { status: 200, headers: { "content-type": "application/json" } });
        }),
      );
      try {
        const r = await call("POST", "/api/cam/jobs", admin, job());
        const fileId = r.data.programs[0].fileId;
        const saved = await call("POST", `/api/cam/files/${fileId}/drive`, viewer);
        expect(saved.status).toBe(200);
        expect(uploads).toHaveLength(1);
        const after = (await call("GET", `/api/cam/jobs/${r.data.job.id}`, admin)).data;
        expect(after.files[0].savedToDrive).toBe(true);
        expect(JSON.stringify(after)).not.toContain("drive123"); // no Drive file ids to the client
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("is off without a folder", async () => {
      await seedConfig(env, CAM_YAML.replace("drive_folder_id: CAM_FOLDER", 'drive_folder_id: ""'));
      const r = await call("POST", "/api/cam/jobs", admin, job());
      const saved = await call("POST", `/api/cam/files/${r.data.programs[0].fileId}/drive`, admin);
      expect(saved.status).toBe(409);
      expect((await call("GET", "/cam/x/drive/status", admin)).data).toEqual({ enabled: false, authenticated: true });
    });
  });

  describe("the wizard at /cam/x", () => {
    function jobForm(jobSpec: Record<string, unknown>, files: Record<string, string>) {
      const fd = new FormData();
      fd.append("job", JSON.stringify(jobSpec));
      fd.append("timestamp", "2026-03-04 05:06:07");
      for (const [key, text] of Object.entries(files)) fd.append(key, new File([text], `${key}.dxf`, { type: "application/dxf" }));
      return fd;
    }

    it("serves the page for staff with the dashboard's paths and locked-down framing", async () => {
      await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n" });
      const stored = await call("POST", "/api/cam/parts", admin, { name: "side plate", dxf: DXF });
      const page = await call("GET", `/cam/x/wizard?part=${stored.data.id}&part=nope`, viewer);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toMatch(/text\/html/);
      expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
      const req = cam.calls.find((c) => c.path === "/v1/wizard")!.body;
      expect(req).toMatchObject({ api_base: "/cam/x", static_base: "/cam/x/static", config_yaml: "version: 2\n", user_name: "Vic Viewer", drive_enabled: true });
      expect(req.preload_parts).toEqual([{ name: "side plate", url: `/api/cam/parts/${stored.data.id}/dxf` }]);
    });

    it("proxies only plain static file names", async () => {
      const js = await call("GET", "/cam/x/static/wizard.js", viewer);
      expect(js.status).toBe(200);
      expect(js.data).toContain("function api");
      expect((await call("GET", "/cam/x/static/nope.js", viewer)).status).toBe(404);
      expect((await call("GET", "/cam/x/static/..%2Fv1%2Fgenerate", viewer)).status).toBe(404);
    });

    it("answers /part-outline in the wizard's shape", async () => {
      const fd = new FormData();
      fd.append("file", new File([DXF], "plate.dxf"));
      const r = await call("POST", "/cam/x/part-outline", viewer, fd);
      expect(r.status).toBe(200);
      expect(r.data).toMatchObject({ success: true, name: "plate", width: 1, height: 1 });
      const bad = new FormData();
      bad.append("file", new File(["nope"], "plate.txt"));
      const b = await call("POST", "/cam/x/part-outline", viewer, bad);
      expect(b.status).toBe(400);
      expect(b.data.error).toMatch(/not a DXF file/);
    });

    it("runs /process-job, stores the job, and downloads by token", async () => {
      const spec = { material: "aluminum", tool_diameter: 0.157, thickness: 0.25, tab_spacing: 6, machine_id: "omio_x8", name: "plate", output_units: "machine", split: false, parts: [{ file_index: 0, name: "plate", place_x: 0, place_y: 0, rotation: 0, mirror: false }] };
      const r = await call("POST", "/cam/x/process-job", viewer, jobForm(spec, { file_0: DXF }));
      expect(r.status).toBe(200);
      expect(r.data.success).toBe(true);
      expect(r.data.output_units).toBe("mm");
      expect(r.data.gcode).toContain("M30");
      expect(r.data.programs).toBeUndefined();
      expect(r.data.cycle_time).toBe("2m 0s");
      expect(r.data.stock).toEqual({ width: 10, height: 6 });
      const dl = await call("GET", `/cam/x/download/${r.data.filename}`, viewer);
      expect(dl.status).toBe(200);
      expect(dl.data).toBe(r.data.gcode);
      expect((await call("GET", "/api/cam/jobs", admin)).data).toHaveLength(1);
      expect((await call("GET", "/api/cam/jobs", admin)).data[0].source).toBe("web");
    });

    it("split /process-job returns both programs and a zip token", async () => {
      const spec = { material: "aluminum", thickness: 0.25, name: "plate", split: true, skim: { enabled: true, depth: 0.004, position: "first" }, parts: [{ file_index: 0, name: "plate" }] };
      const r = await call("POST", "/cam/x/process-job", admin, jobForm(spec, { file_0: DXF }));
      expect(r.data.split).toBe(true);
      expect(r.data.programs.map((p: any) => p.role)).toEqual(["interior", "exterior"]);
      expect(r.data.filename).toBe(`zip-${r.data.job_id}`);
      expect(r.data.gcode).toBe(r.data.programs.map((p: any) => p.gcode).join("\n"));
      const zip = await call("GET", `/cam/x/download/${r.data.filename}`, admin);
      expect(zip.headers.get("content-type")).toBe("application/zip");
      const one = await call("GET", `/cam/x/download/${r.data.programs[1].filename}`, admin);
      expect(one.data).toBe(r.data.programs[1].gcode);
    });

    it("reports generator errors as part_errors", async () => {
      const spec = { material: "aluminum", name: "bad", parts: [{ file_index: 0, name: "bad" }] };
      const r = await call("POST", "/cam/x/process-job", admin, jobForm(spec, { file_0: "garbage" }));
      expect(r.status).toBe(400);
      expect(r.data.success).toBe(false);
      expect(r.data.part_errors[0].error).toMatch(/Could not read the DXF/);
      const missing = await call("POST", "/cam/x/process-job", admin, jobForm(spec, {}));
      expect(missing.status).toBe(400);
      expect(missing.data.part_errors[0].error).toMatch(/no file was attached/);
    });

    it("runs a tube job through /process", async () => {
      const fd = new FormData();
      fd.append("file", new File([DXF], "tube.dxf"));
      fd.append("file_face2", new File([DXF.replace("0.5", "0.25")], "tube2.dxf"));
      for (const [k, v] of Object.entries({ material: "aluminum_tube", thickness: "0.125", tool_diameter: "0.157", tube_height: "1", square_end: "1", cut_to_length: "0", rotation: "90", suggested_filename: "tube", output_units: "inch", timestamp: "2026-03-04 05:06:07" })) fd.append(k, v);
      const r = await call("POST", "/cam/x/process", admin, fd);
      expect(r.status).toBe(200);
      const body = cam.calls.at(-1)!.body;
      expect(body).toMatchObject({ mode: "tube", material: "aluminum", thickness: 0.125, output_units: "inch", tube: { height: 1, square_end: true, cut_to_length: false } });
      expect(body.parts).toHaveLength(2);
      expect(body.parts[0].rotation).toBe(90);
    });

    it("saves to Drive from the wizard in its response shape", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "d1" }), { status: 200, headers: { "content-type": "application/json" } })));
      try {
        const r = await call("POST", "/api/cam/jobs", admin, job());
        const up = await call("POST", `/cam/x/drive/upload/${r.data.programs[0].fileId}`, viewer, {});
        expect(up.data.success).toBe(true);
        expect(up.data.message).toMatch(/Saved .* to Google Drive/);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe("zip", () => {
    it("writes a valid stored archive", () => {
      const enc = new TextEncoder();
      expect(crc32(enc.encode("123456789"))).toBe(0xcbf43926);
      const zip = zipStore([
        { name: "a.nc", data: enc.encode("G0 X0\n") },
        { name: "b.nc", data: enc.encode("M30\n") },
      ]);
      const view = new DataView(zip.buffer);
      expect(view.getUint32(0, true)).toBe(0x04034b50);
      const end = zip.length - 22;
      expect(view.getUint32(end, true)).toBe(0x06054b50);
      expect(view.getUint16(end + 10, true)).toBe(2); // two entries
      const cdOffset = view.getUint32(end + 16, true);
      expect(view.getUint32(cdOffset, true)).toBe(0x02014b50);
      expect(view.getUint32(cdOffset + 16, true)).toBe(crc32(enc.encode("G0 X0\n")));
    });
  });
});
