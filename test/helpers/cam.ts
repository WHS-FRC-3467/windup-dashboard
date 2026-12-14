/** Test stand-ins for Windup CAM: a sample DXF and a fake windup-cam Worker. */

export const DXF = "0\nSECTION\n2\nENTITIES\n0\nCIRCLE\n8\n0\n10\n1\n20\n1\n40\n0.5\n0\nENDSEC\n0\nEOF\n";

/** A 1 x 1 PNG, base64. */
export const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A stand-in for the windup-cam Worker. Records every request body it receives. */
export function fakeCam(opts: { gcodeBytes?: number } = {}) {
  const calls: { path: string; body: any }[] = [];
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetcher = {
    calls,
    /** Make the Onshape endpoints answer "token refused". */
    onshapeRefuses: false,
    /** Size of each generated program; change it between calls. */
    gcodeBytes: opts.gcodeBytes ?? 64,
    /** Machines returned by /v1/config/describe; set it to test a richer config. */
    describe: { omio_x8: { name: "Omio X8", output_units: "mm", materials: [{ id: "aluminum", name: "Aluminum" }] } } as Record<string, unknown>,
    fetch: async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.startsWith("/static/")) return path === "/static/wizard.js" ? new Response("function api(path) {}", { headers: { "content-type": "text/javascript" } }) : new Response("no", { status: 404 });
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ path, body });
      if (path === "/v1/wizard") return new Response(`<html><body data-api="${body.api_base}">wizard for ${body.user_name}; parts ${JSON.stringify(body.preload_parts)}</body></html>`, { headers: { "content-type": "text/html" } });
      if (path === "/v1/config/describe") {
        if (String(body.config_yaml).includes("BROKEN")) return json({ ok: false, error: "Team config rejected: bad YAML" }, 400);
        return json({ ok: true, api_version: 1, warnings: [], using_defaults: !body.config_yaml, team_number: 3467, team_name: "Windham Windup", default_machine: "omio_x8", machines: fetcher.describe });
      }
      if (path === "/v1/part/outline") {
        if (!String(body.dxf).includes("SECTION")) return json({ ok: false, error: "Could not read the DXF: not a DXF" }, 400);
        return json({ ok: true, name: body.name, bytes: body.dxf.length, width: 1, height: 1, outline: [[0, 0], [1, 0], [1, 1], [0, 1]], holes: [], inner: [], num_holes: 1, num_pockets: 0, layers: 0 });
      }
      if (path === "/v1/generate") {
        if (body.parts.some((p: any) => !String(p.dxf).includes("SECTION"))) return json({ ok: false, error: "Some parts could not be read.", errors: [{ part_index: 0, name: "bad", error: "Could not read the DXF: not a DXF" }] }, 400);
        const units = body.output_units === "inch" ? "G20  ; Inches" : "G21  ; Millimeters";
        const text = (role: string) => `(${role})\n${units}\n` + "G1 X1.0 F100.0\n".repeat(Math.ceil(fetcher.gcodeBytes / 15)) + "M30  ; Program end\n";
        const roles = body.split ? ["interior", "exterior"] : ["single"];
        const stamp = String(body.timestamp).replace(/[-:]/g, "").replace(" ", "_");
        return json({
          ok: true,
          mode: body.mode,
          split: !!body.split,
          programs: roles.map((role, i) => ({ role, filename: role === "single" ? `${body.name}_${stamp}.nc` : `${body.name}_${i + 1}_${role}_${stamp}.nc`, gcode: text(role), cycle_time: "1m 0s", cycle_time_seconds: 60, total_lines: 3 })),
          output_units: body.output_units === "machine" ? "mm" : body.output_units,
          warnings: ["plate: tabs adjusted"],
          cycle_time: "2m 0s",
          cycle_time_seconds: 120,
          stock: { width: 10, height: 6 },
          parts: body.parts.map((p: any, index: number) => ({ index, name: p.name, place_x: p.place_x, place_y: p.place_y, rotation: p.rotation, bbox: { minX: 0, minY: 0, maxX: 10, maxY: 6 }, num_holes: 5, num_pockets: 1 })),
          settings: { machine_id: "omio_x8", machine_name: "Omio X8 - Mach3", material: body.material, thickness: 0.25, tool_diameter: 0.157, tab_spacing: 6, spindle_speed: 18000, feed_rate: 50, plunge_rate: 14, material_top: 0.25, cut_depth: -0.008 },
        });
      }
      if (path === "/v1/render") {
        if (!Array.isArray(body.programs) || !body.programs.length) return json({ ok: false, error: "No programs to render." }, 400);
        const views: string[] = body.views ?? ["toolpath"];
        return json({
          ok: true,
          units: "mm",
          images: views.map((view) => ({ view, program: body.program ?? "all", width: 1, height: 1, bytes: 68, png_base64: TINY_PNG })),
          summary: { units: "mm", deepest_z: -0.2, operations: [], tab_moves: 4, warnings: body.warnings ?? [], ...(views.includes("diff") ? { diff: { worst_over_cut: 0, over_cut_area: 0 }, uncut_edges: [] } : {}) },
        });
      }
      if (path === "/v1/onshape/parts" || path === "/v1/onshape/import") {
        if (fetcher.onshapeRefuses || !body.access_token) return json({ ok: false, error: "Onshape did not accept the sign-in.", code: "onshape_auth" }, 401);
        if (path.endsWith("/parts")) return json({ ok: true, context: {}, parts: [{ body_id: "JHD", name: "Side plate", faces: 8, planar_faces: 6 }, { body_id: "JHH", name: "Spacer", faces: 3, planar_faces: 0 }] });
        if (body.body_id === "JHH") return json({ ok: false, error: "Could not find a flat face on that part to export.", code: "no_face" }, 400);
        return json({ ok: true, name: "Side plate", dxf: DXF, thickness: 0.25, body_id: body.body_id ?? "JHD", face_id: "JHDtop", context: {}, bytes: DXF.length, width: 10, height: 6, outline: [], holes: [], inner: [], num_holes: 5, num_pockets: 1, layers: 0 });
      }
      return json({ ok: false, error: "Not found." }, 404);
    },
  };
  return fetcher;
}
