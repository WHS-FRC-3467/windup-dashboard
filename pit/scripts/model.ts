/**
 * Makes a light copy of the robot's CAD model for the TV. The model in log-viewer has every screw and millions of
 * triangles; this leaves out fasteners, joins the faces of each part and simplifies them, and keeps every part's name.
 */
import { Document, NodeIO, getBounds, type Mesh, type Node, type Primitive } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { dedup, dequantize, joinPrimitives, mergeDocuments, prune, quantize, simplifyPrimitive, unpartition, weldPrimitive } from "@gltf-transform/functions";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MeshoptSimplifier } from "meshoptimizer";
import type { ModelInfo } from "../shared/model.ts";

/** Too small to point at, and there are hundreds. Bigger things with these names, like a hex shaft with a nut, stay. */
const FASTENER = /screw|washer|\bnut\b|locknut|rivet|SHCS|BHCS|heat-set|insert|\bbolt\b|\bstud\b/i;
const FASTENER_MAX_M = 0.09;
/** How far a simplified surface may move: a share of the part's size, but never this many meters, or layers poke through each other. */
const ERROR = 0.004;
const ERROR_MAX_M = 0.0015;
/** Bearings come with every ball modeled, and there are hundreds. */
const BEARING_ERROR = 0.05;

const triangles = (p: Primitive) => (p.getIndices()?.getCount() ?? p.getAttribute("POSITION")!.getCount()) / 3;
const size = (n: Node) => {
  const { min, max } = getBounds(n);
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
};

export async function makeModel(robot: string, out: string): Promise<ModelInfo> {
  await MeshoptSimplifier.ready;
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const name = (JSON.parse(readFileSync(join(robot, "config.json"), "utf8")) as { name: string }).name;
  // model.glb is the frame, and model_0.glb and up are the moving parts, drawn where they sit on the robot.
  const files = readdirSync(robot).filter((f) => /^model(_\d+)?\.glb$/.test(f)).sort();
  if (!files.length) throw new Error("The robot has no model.glb");
  const doc = new Document();
  for (const f of files) mergeDocuments(doc, await io.read(join(robot, f)));
  const root = doc.getRoot();
  const [scene, ...others] = root.listScenes();
  for (const other of others) {
    for (const child of other.listChildren()) scene.addChild(child);
    other.dispose();
  }
  root.setDefaultScene(scene);
  await doc.transform(dequantize());

  for (const node of root.listNodes())
    if (node.getMesh() && FASTENER.test(node.getName()) && size(node) < FASTENER_MAX_M) node.dispose();
  await doc.transform(prune());

  for (const mesh of root.listMeshes()) lighten(mesh, /bearing/i.test(mesh.listParents().find((p) => p !== root)?.getName() ?? "") ? BEARING_ERROR : ERROR);
  await doc.transform(dedup(), prune(), quantize({ quantizePosition: 14 }), unpartition());

  const parts = root.listNodes().filter((n) => n.getMesh());
  const info: ModelInfo = {
    name,
    parts: parts.length,
    triangles: parts.reduce((sum, n) => sum + n.getMesh()!.listPrimitives().reduce((s, p) => s + triangles(p), 0), 0),
    version: Date.now(),
  };
  mkdirSync(out, { recursive: true });
  await io.write(join(out, "robot.glb"), doc);
  writeFileSync(join(out, "model.json"), JSON.stringify(info));
  return info;
}

/** CAD exports make every face its own piece. This makes one piece for each color. */
function lighten(mesh: Mesh, error: number): void {
  const byMaterial = new Map<unknown, Primitive[]>();
  for (const p of mesh.listPrimitives()) {
    // Only the shape and color are used. Shading is worked out from the shape.
    for (const s of p.listSemantics()) if (s !== "POSITION") p.setAttribute(s, null);
    byMaterial.set(p.getMaterial(), [...(byMaterial.get(p.getMaterial()) ?? []), p]);
  }
  const { min, max } = mesh.listPrimitives().reduce(
    (box, p) => {
      const at = p.getAttribute("POSITION")!;
      return { min: at.getMin([]).map((v, i) => Math.min(v, box.min[i])), max: at.getMax([]).map((v, i) => Math.max(v, box.max[i])) };
    },
    { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] },
  );
  const widest = Math.max(...max.map((v, i) => v - min[i]));
  for (const group of byMaterial.values()) {
    const joined = group.length > 1 ? joinPrimitives(group) : group[0];
    if (group.length > 1) {
      for (const p of group) p.dispose();
      mesh.addPrimitive(joined);
    }
    weldPrimitive(joined);
    if (triangles(joined) > 60) simplifyPrimitive(joined, { simplifier: MeshoptSimplifier, ratio: 0, error: Math.min(error, error === ERROR ? ERROR_MAX_M / widest : error) });
  }
}
