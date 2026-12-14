/** Windup CAM in browser mode (src/apps/cam/browser.ts): no windup-cam service; the signed-in person's browser generates and the server stores. */
import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";
import { makeEnv } from "./helpers/d1";
import { TestKV } from "./helpers/kv";
import { seedConfig, TEST_CONFIG_YAML, testConfig } from "./helpers/config";
import { DXF, fakeCam } from "./helpers/cam";
import { camApp } from "../src/apps/cam/index";
import { camMcpTools } from "../src/apps/cam/mcp";
import { camMode } from "../src/apps/cam/service";
import { bootPage, checkBrowserResult } from "../src/apps/cam/browser";
import { parseConfigYaml } from "../src/config/schema";
import type { McpToolContext } from "../src/mcp/types";

const ADMIN = testConfig().access.admins[0];
const VIEWER = testConfig().access.viewers[0];
const YAML = `${TEST_CONFIG_YAML}\nhub:\n  apps:\n    cam: { enabled: true }\n`;
const VERSION = "abc123def456";

const SUMMARY = {
  ok: true,
  api_version: 1,
  warnings: [],
  using_defaults: false,
  team_number: 3467,
  team_name: "Windham Windup",
  default_machine: "omio_x8",
  machines: { omio_x8: { name: "Omio X8", controller: "Mach3", x_max: 22.2, y_max: 30.3, z_max: 3.3, tool: 0.157, tool_text: "4mm", output_units: "mm", dwell_units: "seconds", coolant: null, has_park_position: false, skim: { enabled: false, depth: 0.004, position: "first" }, tabs_enabled: true, pause_before_perimeter: false, materials: [{ id: "aluminum", name: "Aluminum", complete: true, spindle_speed: 18000, feed_rate: 50, plunge_rate: 14 }] } },
};

describe("Windup CAM: browser mode", () => {
  let env: any;
  let admin: string, viewer: string, student: string;
  /** Stands in for the engine in the browser: computes a generate result from a prepared request. */
  const engine = fakeCam();
  const app = new Hono();
  app.route("/api/cam", camApp.api as any);
  app.route(camApp.pages!.mount, camApp.pages!.routes as any);

  async function session(kind: "google" | "slack", subject: string, name: string) {
    const id = `${kind}-${subject}`;
    await env.DB.prepare("INSERT OR REPLACE INTO sessions (id, kind, subject, name, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)").bind(id, kind, subject, name, Date.now(), Date.now() + 86_400_000).run();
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
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, data, headers: res.headers };
  }

  /** What the engine in the browser would compute for a prepared request. */
  async function compute(request: unknown): Promise<any> {
    return (await engine.fetch("https://engine/v1/generate", { method: "POST", body: JSON.stringify(request) })).json();
  }

  async function publishBundle() {
    await env.CAM_FILES.put("bundle/manifest.json", JSON.stringify({ version: VERSION, worker: "cam_engine_worker.js", files: ["cam_engine_worker.js", "pyodide.asm.wasm", "wizard.js"] }));
    await env.CAM_FILES.put("bundle/cam_engine_worker.js", "self.onmessage = function () {};");
    await env.CAM_FILES.put("bundle/pyodide.asm.wasm", new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await env.CAM_FILES.put("bundle/wizard.js", "function api(path) {}");
  }

  function jobForm(spec: Record<string, unknown>) {
    const fd = new FormData();
    fd.append("job", JSON.stringify(spec));
    fd.append("timestamp", "2026-03-04 05:06:07");
    fd.append("file_0", new File([DXF], "bracket.dxf", { type: "application/dxf" }));
    return fd;
  }
  const SPEC = { material: "aluminum", thickness: 0.25, tool_diameter: 0.157, name: "bracket", output_units: "machine", split: false, parts: [{ file_index: 0, name: "bracket" }] };

  beforeEach(async () => {
    env = makeEnv({ CAM_FILES: new TestKV() }); // no CAM service binding
    await seedConfig(env, YAML);
    admin = await session("google", ADMIN, "Ada Admin");
    viewer = await session("google", VIEWER, "Vic Viewer");
    student = await session("slack", "U01", "Sam Student");
    await publishBundle();
  });

  describe("mode", () => {
    it("is chosen by which bindings exist", () => {
      expect(camMode(makeEnv())).toBe("none");
      expect(camMode(makeEnv({ CAM_FILES: new TestKV() }))).toBe("browser");
      expect(camMode(makeEnv({ CAM_FILES: new TestKV(), CAM: fakeCam() }))).toBe("worker");
    });

    it("meta says browser mode and where the engine is", async () => {
      const meta = (await call("GET", "/api/cam/meta", viewer)).data;
      expect(meta).toMatchObject({ ready: true, mode: "browser", onshape: false, engine: { version: VERSION, base: `/cam/x/engine/${VERSION}`, worker: "cam_engine_worker.js" } });
    });

    it("is not ready until the engine bundle is uploaded", async () => {
      await env.CAM_FILES.delete("bundle/manifest.json");
      const meta = (await call("GET", "/api/cam/meta", admin)).data;
      expect(meta.ready).toBe(false);
      expect(meta.engine).toBeNull();
      expect(meta.missing[0]).toMatch(/engine bundle/);
      expect((await call("GET", "/api/cam/meta", viewer)).data.missing).toEqual([]);
      expect((await call("GET", "/cam/x/wizard", admin)).status).toBe(503);
    });

    it("server-side generation and outlines say they need the service; Onshape import doesn't", async () => {
      const gen = await call("POST", "/api/cam/jobs", admin, { parts: [{ name: "p", dxf: DXF }] });
      expect(gen.status).toBe(503);
      expect(gen.data.error).toBe("cam_browser_mode");
      expect((await call("POST", "/api/cam/parts", admin, { name: "p", dxf: DXF })).data.error).toBe("cam_browser_mode");
      expect((await call("GET", "/api/cam/onshape/status", admin)).data.configured).toBe(false);
      // With the Onshape app set up, the dashboard asks Onshape itself (test/cam-onshape.test.ts).
      env.ONSHAPE_CLIENT_ID = "id";
      env.ONSHAPE_CLIENT_SECRET = "secret";
      expect((await call("GET", "/api/cam/onshape/status", admin)).data.configured).toBe(true);
      expect((await call("GET", "/api/cam/meta", admin)).data.onshape).toBe(true);
    });
  });

  describe("the engine bundle", () => {
    it("is served to staff only, with the right types and caching", async () => {
      const base = `/cam/x/engine/${VERSION}`;
      for (const cookie of [null, student]) expect((await call("GET", `${base}/wizard.js`, cookie)).status).toBe(401);
      const wasm = await call("GET", `${base}/pyodide.asm.wasm`, viewer);
      expect(wasm.status).toBe(200);
      expect(wasm.headers.get("content-type")).toBe("application/wasm");
      expect(wasm.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(wasm.headers.get("x-content-type-options")).toBe("nosniff");
      const worker = await call("GET", `${base}/cam_engine_worker.js`, viewer);
      expect(worker.headers.get("content-type")).toMatch(/^text\/javascript/); // a module worker needs this
      const manifest = await call("GET", `${base}/manifest.json`, viewer);
      expect(manifest.data.version).toBe(VERSION);
      expect(manifest.headers.get("cache-control")).toBe("no-store");
    });

    it("does not long-cache a file asked for under an old version, and serves nothing else from the store", async () => {
      expect((await call("GET", "/cam/x/engine/oldversion1/wizard.js", viewer)).headers.get("cache-control")).toBe("no-store");
      expect((await call("GET", `/cam/x/engine/${VERSION}/nope.js`, viewer)).status).toBe(404);
      // Job files and part DXFs live in the same KV namespace; the bundle route must not reach them.
      await env.CAM_FILES.put("file/cf_secret", "G-code of someone's job");
      await env.CAM_FILES.put("part/cp_secret", DXF);
      for (const sneaky of ["..%2Ffile%2Fcf_secret", "%2E%2E%2Fpart%2Fcp_secret", "cf_secret"]) expect((await call("GET", `/cam/x/engine/${VERSION}/${sneaky}`, viewer)).status).toBe(404);
    });
  });

  describe("the wizard page", () => {
    it("is a page that starts the engine, with everything it needs embedded as data", async () => {
      await env.DB.prepare("INSERT INTO cam_settings (id, config_yaml, updated_by, updated_at) VALUES (1, 'version: 2\n', 'x', 1)").run();
      const page = await call("GET", "/cam/x/wizard", viewer);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
      expect(page.data).toContain('<script src="/cam-boot.js"></script>');
      const boot = JSON.parse(/<script type="application\/json" id="cam-boot">(.*?)<\/script>/s.exec(page.data)![1]);
      expect(boot).toMatchObject({ engineBase: `/cam/x/engine/${VERSION}`, worker: "cam_engine_worker.js", version: VERSION });
      expect(boot.wizard).toMatchObject({ config_yaml: "version: 2\n", api_base: "/cam/x", static_base: `/cam/x/engine/${VERSION}`, user_name: "Vic Viewer", brand: "Windup CAM", drive_enabled: false });
    });

    it("cannot be broken out of by a name", () => {
      const html = bootPage({ wizard: { user_name: '</script><script>alert(1)</script>' } });
      expect(html).not.toContain("</script><script>alert(1)");
      expect(html.match(/<script/g)).toHaveLength(2); // the data block and /cam-boot.js
      const boot = JSON.parse(/id="cam-boot">(.*?)<\/script>/s.exec(html)![1]);
      expect(boot.wizard.user_name).toBe('</script><script>alert(1)</script>');
    });
  });

  describe("prepare, generate in the browser, store", () => {
    it("the wizard's form becomes a complete request, and the result is stored as a browser job", async () => {
      await env.DB.prepare("INSERT INTO cam_settings (id, config_yaml, updated_by, updated_at) VALUES (1, 'version: 2\n', 'x', 1)").run();
      const prep = await call("POST", "/cam/x/prepare/job", viewer, jobForm(SPEC));
      expect(prep.status).toBe(200);
      expect(prep.data.success).toBe(true);
      expect(prep.data.request).toMatchObject({ mode: "2d", material: "aluminum", thickness: 0.25, split: false, config_yaml: "version: 2\n", user_name: "Vic Viewer", timestamp: "2026-03-04 05:06:07", name: "bracket" });
      expect(prep.data.request.parts).toEqual([{ name: "bracket", dxf: DXF, place_x: 0, place_y: 0, rotation: 0, mirror: false }]);
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]); // nothing stored yet

      const result = await compute(prep.data.request);
      const stored = await call("POST", "/cam/x/store-job", viewer, { input: prep.data.input, result, engineVersion: VERSION });
      expect(stored.status).toBe(200);
      expect(stored.data).toMatchObject({ success: true, output_units: "mm", cycle_time: "2m 0s" });
      expect(stored.data.gcode).toBe(result.programs[0].gcode);
      const dl = await call("GET", `/cam/x/download/${stored.data.filename}`, viewer);
      expect(dl.data).toBe(result.programs[0].gcode);

      const jobs = (await call("GET", "/api/cam/jobs", admin)).data;
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ name: "bracket", engine: "browser", source: "web", createdByName: "Vic Viewer", canRegenerate: true });
      expect((await call("GET", "/api/cam/parts", admin)).data[0]).toMatchObject({ name: "bracket", numHoles: 5, hasFile: true });
      const log = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'cam.job'").first();
      expect(JSON.parse(log.detail).engine).toBe("browser");
    });

    it("a split job stores both programs and offers the zip", async () => {
      const prep = await call("POST", "/cam/x/prepare/job", admin, jobForm({ ...SPEC, split: true, skim: { enabled: true, depth: 0.004, position: "first" } }));
      const stored = await call("POST", "/cam/x/store-job", admin, { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION });
      expect(stored.data.split).toBe(true);
      expect(stored.data.programs.map((p: any) => p.role)).toEqual(["interior", "exterior"]);
      expect(stored.data.filename).toBe(`zip-${stored.data.job_id}`);
    });

    it("passes the wizard's tabs and cutouts choices on, and a regenerated job keeps them", async () => {
      const prep = await call("POST", "/cam/x/prepare/job", admin, jobForm({ ...SPEC, tabs: false, cutouts: "clear" }));
      expect(prep.data.request).toMatchObject({ tabs: false, cutouts: "clear" });
      const plain = await call("POST", "/cam/x/prepare/job", admin, jobForm({ ...SPEC, cutouts: "sometimes" }));
      expect(plain.data.request.tabs).toBeUndefined();
      expect(plain.data.request.cutouts).toBeUndefined();

      const stored = await call("POST", "/cam/x/store-job", admin, { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION });
      const again = await call("POST", `/api/cam/jobs/${stored.data.job_id}/prepare`, admin);
      expect(again.data.request).toMatchObject({ tabs: false, cutouts: "clear" });
    });

    it("prepares and stores through /api/cam too, and regenerates a stored job", async () => {
      const prep = await call("POST", "/api/cam/jobs/prepare", viewer, { name: "plate", material: "aluminum", thickness: "6.35mm", parts: [{ name: "plate", dxf: DXF }] });
      expect(prep.status).toBe(200);
      const first = await call("POST", "/api/cam/jobs/store", viewer, { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION });
      expect(first.status).toBe(201);
      expect(first.data.job.engine).toBe("browser");

      const again = await call("POST", `/api/cam/jobs/${first.data.job.id}/prepare`, admin);
      expect(again.data.input.parts[0].partId).toBe(first.data.job.parts[0].partId);
      expect(again.data.request.parts[0].dxf).toBe(DXF); // read back from the store
      expect(again.data.request.user_name).toBe("Ada Admin");
      const second = await call("POST", "/api/cam/jobs/store", admin, { input: again.data.input, result: await compute(again.data.request), engineVersion: VERSION });
      expect(second.status).toBe(201);
      expect(second.data.job.id).not.toBe(first.data.job.id);
      expect((await call("GET", "/api/cam/parts", admin)).data).toHaveLength(1);
    });

    it("hands the browser the render request for a stored job", async () => {
      const prep = await call("POST", "/api/cam/jobs/prepare", viewer, { parts: [{ name: "plate", dxf: DXF }] });
      const job = (await call("POST", "/api/cam/jobs/store", viewer, { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION })).data.job;
      const r = await call("GET", `/api/cam/jobs/${job.id}/render-request?views=diff,nonsense&program=all`, viewer);
      expect(r.status).toBe(200);
      expect(r.data.request.views).toEqual(["diff"]);
      expect(r.data.request.programs[0].gcode).toContain("M30");
      expect(r.data.request.parts[0].dxf).toBe(DXF);
      // Drawing on the server is not available in this mode.
      expect((await call("GET", `/api/cam/jobs/${job.id}/render?view=toolpath`, viewer)).data.error).toBe("cam_browser_mode");
    });

    it("needs a staff session and the same origin", async () => {
      const prep = await call("POST", "/cam/x/prepare/job", viewer, jobForm(SPEC));
      const body = { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION };
      for (const cookie of [null, student]) {
        expect((await call("POST", "/cam/x/store-job", cookie, body)).status).toBe(401);
        expect((await call("POST", "/api/cam/jobs/store", cookie, body)).status).toBe(401);
        expect((await call("POST", "/cam/x/prepare/job", cookie, jobForm(SPEC))).status).toBe(401);
      }
      expect((await call("POST", "/api/cam/jobs/store", viewer, body, { origin: "https://evil.example" })).status).toBe(403);
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]);
    });
  });

  describe("what the browser sends back is checked", () => {
    let prep: any;
    let good: any;
    const store = (result: unknown, input = prep.input, engineVersion: string | undefined = VERSION) => call("POST", "/api/cam/jobs/store", admin, { input, result, engineVersion });
    beforeEach(async () => {
      prep = (await call("POST", "/api/cam/jobs/prepare", admin, { name: "plate", parts: [{ name: "plate", dxf: DXF }] })).data;
      good = await compute(prep.request);
    });

    it("accepts the generator's answer", async () => {
      expect((await store(good)).status).toBe(201);
    });

    it("refuses anything that is not a complete, plain G-code program", async () => {
      const withGcode = (gcode: unknown) => ({ ...good, programs: [{ ...good.programs[0], gcode }] });
      const cases: [string, unknown][] = [
        ["a failed result", { ok: false, error: "nope" }],
        ["no programs", { ...good, programs: [] }],
        ["three programs", { ...good, programs: [good.programs[0], good.programs[0], good.programs[0]] }],
        ["a program with no end", withGcode("G0 X0 Y0\nG1 X10.0 F100.0\nG0 Z10.0\n")],
        ["non-ASCII text", withGcode(`${good.programs[0].gcode}\n(café)\n`)],
        ["a comment inside a comment", withGcode(good.programs[0].gcode.replace("(single)", "(cut (deep) here)"))],
        ["a comment that is not closed", withGcode(good.programs[0].gcode.replace("(single)", "(single"))],
        ["a square bracket in a comment", withGcode(good.programs[0].gcode.replace("(single)", "(offset [a - b])"))],
        ["the other units word", withGcode(good.programs[0].gcode.replace(/^G2[01]\b.*$/m, (w: string) => (w.startsWith("G21") ? "G20" : "G21")))],
        ["no units word", withGcode(good.programs[0].gcode.replace(/^G2[01]\b.*\n/m, ""))],
        ["moves after the end", withGcode(`${good.programs[0].gcode}G1 X5.0 F100.0\n`)],
        ["units that were not asked for", { ...good, output_units: good.output_units === "mm" ? "inch" : "mm" }],
        ["a control character", withGcode(`${good.programs[0].gcode}\u0007`)],
        ["not text", withGcode(12345)],
        ["an unknown role", { ...good, programs: [{ ...good.programs[0], role: "bonus" }] }],
        ["bad units", { ...good, output_units: "furlongs" }],
        ["missing settings", { ...good, settings: undefined }],
        ["nothing", null],
      ];
      for (const [label, result] of cases) {
        const r = await store(result);
        expect(r.status, label).toBe(400);
        expect(r.data.error, label).toBe("bad_result");
      }
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]);
      expect((await call("GET", "/api/cam/parts", admin)).data).toEqual([]);
    });

    it("refuses a result that answers a different job", async () => {
      // A split pair for a job that asked for one file, and the other way round.
      const splitPrep = (await call("POST", "/api/cam/jobs/prepare", admin, { split: true, parts: [{ name: "plate", dxf: DXF }] })).data;
      const splitResult = await compute(splitPrep.request);
      expect((await store(splitResult)).data.message).toMatch(/does not match the job/);
      expect((await store(good, splitPrep.input)).data.message).toMatch(/does not match the job/);
      expect((await store({ ...good, mode: "tube" })).data.message).toMatch(/does not match the job/);
      expect((await store({ ...good, parts: [good.parts[0], { ...good.parts[0], index: 1 }] })).data.message).toMatch(/more parts/);
    });

    it("refuses a result from an engine version that is no longer the published one", async () => {
      // A tab opened before the engine was updated, and a page too old to say its version.
      for (const version of ["0ldversion00", undefined]) {
        const r = version ? await store(good, prep.input, version) : await call("POST", "/api/cam/jobs/store", admin, { input: prep.input, result: good });
        expect(r.status).toBe(409);
        expect(r.data.error).toBe("engine_changed");
        expect(r.data.message).toMatch(/Reload the page/);
      }
      const old = await call("POST", "/cam/x/store-job", admin, { input: prep.input, result: good, engineVersion: "0ldversion00" });
      expect(old.status).toBe(409);
      expect(old.data).toMatchObject({ success: false });
      expect((await call("GET", "/api/cam/jobs", admin)).data).toEqual([]);
      // The current version is stored with the job.
      const job = (await store(good)).data.job;
      expect(job.settings.engine_version).toBe(VERSION);
    });

    it("the job itself is validated like any other", async () => {
      expect((await store(good, { parts: [] })).status).toBe(400);
      expect((await store(good, { parts: [{ partId: "cp_missing" }] })).status).toBe(404);
    });

    it("checkBrowserResult keeps only the known fields", () => {
      const out = checkBrowserResult({ ...good, extra: "ignored", programs: [{ ...good.programs[0], sneaky: true }] }, prep.request) as any;
      expect(out.extra).toBeUndefined();
      expect(out.programs[0].sneaky).toBeUndefined();
    });

    it("is never accepted while the windup-cam service is available", async () => {
      env.CAM = fakeCam();
      const r = await store(good);
      expect(r.status).toBe(409);
      expect(r.data.error).toBe("not_browser_mode");
      expect((await call("POST", "/cam/x/store-job", admin, { input: prep.input, result: good })).status).toBe(409);
    });
  });

  describe("the machine config", () => {
    it("is saved with the summary the admin's browser computed", async () => {
      const none = await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n" });
      expect(none.status).toBe(400);
      expect(none.data.error).toBe("needs_check");
      expect((await call("PUT", "/api/cam/settings", viewer, { yaml: "version: 2\n", summary: SUMMARY })).status).toBe(403);
      expect((await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n", summary: { ok: true, machines: "nope" } })).status).toBe(400);

      const saved = await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n", summary: SUMMARY });
      expect(saved.status).toBe(200);
      const got = (await call("GET", "/api/cam/settings", viewer)).data;
      expect(got.yaml).toBe("version: 2\n");
      expect(got.summary.machines.omio_x8.output_units).toBe("mm");
      expect((await call("GET", "/api/cam/machines", viewer)).data.default_machine).toBe("omio_x8");
      const log = await env.DB.prepare("SELECT detail FROM audit_log WHERE action = 'cam.settings'").first();
      expect(JSON.parse(log.detail).checkedBy).toBe("browser");
      // Checking an unsaved file on the server is not possible in this mode.
      expect((await call("POST", "/api/cam/settings/check", admin, { yaml: "version: 2\n" })).data.error).toBe("cam_browser_mode");
    });
  });

  describe("connector tools", () => {
    const cfg = (() => {
      const r = parseConfigYaml(YAML);
      if (!r.ok) throw new Error("bad config");
      return r.config;
    })();
    const run = async (name: string, args: unknown = {}): Promise<any> => {
      const ctx: McpToolContext = { env, cfg, caller: { email: ADMIN, name: "Ada Admin", role: "admin" }, waitUntil: () => {} };
      const t = camMcpTools.find((x) => x.name === name)!;
      return t.run(ctx, t.input.parse(args));
    };

    it("read what is stored, and say plainly that generating needs the service", async () => {
      await expect(run("cam_list_machines")).rejects.toThrow(/No machine config has been saved/);
      await call("PUT", "/api/cam/settings", admin, { yaml: "version: 2\n", summary: SUMMARY });
      expect((await run("cam_list_machines")).machines[0]).toMatchObject({ id: "omio_x8", outputUnits: "mm" });

      const prep = await call("POST", "/api/cam/jobs/prepare", viewer, { parts: [{ name: "plate", dxf: DXF }] });
      const job = (await call("POST", "/api/cam/jobs/store", viewer, { input: prep.data.input, result: await compute(prep.data.request), engineVersion: VERSION })).data.job;
      expect((await run("cam_list_jobs")).jobs[0].name).toBe("plate");
      expect((await run("cam_get_job", { jobId: job.id, includeGcode: true })).gcode[0].text).toContain("M30");

      const partId = job.parts[0].partId;
      await expect(run("cam_generate", { material: "aluminum", thickness: "6.35mm", parts: [{ partId }] })).rejects.toThrow(/needs the windup-cam service/);
      await expect(run("cam_render_job", { jobId: job.id })).rejects.toThrow(/needs the windup-cam service/);
      await expect(run("cam_load_part_dxf", { name: "p", dxf: DXF.replace("0.5", "0.75") })).rejects.toThrow(/needs the windup-cam service/);
    });
  });
});

describe("Windup CAM: browser result size", () => {
  it("refuses a program over 2 MB before reading it", () => {
    const gcode = "G1 X1.0000 Y1.0000\n".repeat(120_000) + "M30\n"; // about 2.2 MB
    const result = { ok: true, mode: "2d", split: false, programs: [{ role: "single", filename: "a.nc", gcode }] };
    expect(() => checkBrowserResult(result, { mode: "2d", split: false, parts: [1] })).toThrow(/over 2 MB/);
  });
});
