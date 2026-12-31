import { Document, NodeIO } from "@gltf-transform/core";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { makeModel } from "../scripts/model.ts";
import { describe as describeViewer } from "../scripts/viewer-setup.ts";
import { createApp } from "../server/app.ts";
import { Crew } from "../server/crew.ts";
import { PitDb } from "../server/db.ts";
import { PitTests } from "../server/pitTests.ts";
import { PitStore } from "../server/store.ts";
import { partName } from "../shared/model.ts";
import { testConfig, testFeed, testLink, testLogs, testNotes } from "./helpers.ts";

const folders: string[] = [];
const folder = () => folders[folders.push(mkdtempSync(join(tmpdir(), "windup-model-"))) - 1];
afterEach(() => folders.splice(0).forEach((f) => rmSync(f, { recursive: true, force: true })));

function setup(db: PitDb, robot: string | null = "2026 Perry") {
  const store = new PitStore(testConfig());
  const crew = new Crew(db.db, store);
  const notes = testNotes(db.db, store, robot);
  const app = createApp(store, crew, new PitTests(db.db, store), testLink(db.db, store, crew), testFeed(store), testLogs(db.db, store), notes, () => {});
  const call = async (method: string, body: unknown) => {
    const res = await app.request("http://localhost/api/model/notes", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as { error?: string }) };
  };
  return { notes, call };
}
const NOTE = { part: "3467-2026-B-0417", text: " Tighten this ", at: [0.1, 0.2, -0.3] };

test("notes survive a restart, and belong to one robot", async () => {
  const file = join(folder(), "pit.db");
  let db = new PitDb(file);
  expect(await setup(db).call("POST", NOTE)).toEqual({ status: 200, ok: true });
  db.close();
  db = new PitDb(file);
  expect(setup(db).notes.snapshot().notes).toMatchObject([{ part: NOTE.part, text: "Tighten this", at: NOTE.at, doneAt: null }]);
  expect(setup(db, "2027 Robot").notes.snapshot().notes).toEqual([]);
  db.close();
});

test("notes are done, undone and corrected", async () => {
  const { notes, call } = setup(new PitDb(":memory:"));
  await call("POST", NOTE);
  await call("POST", { ...NOTE, text: "Second" });
  await call("PUT", { id: 1, done: true });
  expect(notes.snapshot().notes.map((n) => [n.text, n.doneAt !== null])).toEqual([["Second", false], ["Tighten this", true]]);
  await call("PUT", { id: 1, done: false, text: "Tighten both" });
  expect(notes.snapshot().notes[0]).toMatchObject({ text: "Tighten both", doneAt: null });
});

test("bad notes are refused with a reason", async () => {
  const { call } = setup(new PitDb(":memory:"));
  expect(await call("POST", { ...NOTE, text: "  " })).toEqual({ status: 400, error: "Type a note" });
  expect((await call("POST", { ...NOTE, at: [1, 2] })).status).toBe(400);
  expect((await call("PUT", { id: 9, done: true })).status).toBe(409);
  expect((await setup(new PitDb(":memory:"), null).call("POST", NOTE)).status).toBe(409);
});

test("the light model keeps parts and their names, and leaves out screws", async () => {
  const robot = folder();
  const doc = new Document();
  const buffer = doc.createBuffer();
  // Two faces of a 10 cm square, as CAD exports them: a separate piece for each.
  const face = (points: number[]) =>
    doc.createPrimitive().setMaterial(material).setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(new Float32Array(points)).setBuffer(buffer));
  const material = doc.createMaterial("gray");
  const plate = doc.createMesh().addPrimitive(face([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0])).addPrimitive(face([0.1, 0, 0, 0.1, 0.1, 0, 0, 0.1, 0]));
  const screw = doc.createMesh().addPrimitive(face([0, 0, 0, 0.01, 0, 0, 0, 0.01, 0]));
  const top = doc.createNode("3467-2026-A-0200 <1>").addChild(doc.createNode("3467-2026-B-0417 <2>").setMesh(plate)).addChild(doc.createNode("Socket head cap screw #10-32 x 0.5").setMesh(screw));
  doc.createScene().addChild(top);
  await new NodeIO().write(join(robot, "model.glb"), doc);
  writeFileSync(join(robot, "config.json"), JSON.stringify({ name: "2026 Test" }));

  const out = join(folder(), "model");
  expect(await makeModel(robot, out)).toMatchObject({ name: "2026 Test", parts: 1, triangles: 2 });
  const file = readFileSync(join(out, "robot.glb"));
  const json = JSON.parse(file.subarray(20, 20 + file.readUInt32LE(12)).toString()) as { nodes: { name?: string }[]; meshes: { primitives: unknown[] }[] };
  expect(json.nodes.map((n) => partName(n.name ?? "")).sort()).toEqual(["3467-2026-A-0200", "3467-2026-B-0417"]);
  expect(json.meshes.map((m) => m.primitives.length)).toEqual([1]);
});

test("the newest field and our newest robot are used", () => {
  const [bundled, ours] = [folder(), folder()];
  const asset = (at: string, name: string, config: object) => {
    mkdirSync(join(at, name));
    writeFileSync(join(at, name, "config.json"), JSON.stringify(config));
  };
  asset(bundled, "Field2d_2026FRCFieldV1", { name: "2026 Field", isFTC: false });
  asset(bundled, "Field2d_2027FRCFieldV1", { name: "2027 Field", isFTC: false });
  asset(bundled, "Field2d_20262027FTCFieldV1", { name: "FTC", isFTC: true });
  asset(bundled, "Robot_2027FRCKitBotV1", { name: "2027 KitBot" });
  asset(ours, "Robot_Perry_2026", { name: "2026 Perry" });
  asset(ours, "Robot_New_2027", { name: "2027 New" });
  expect(describeViewer("v27.0.0", bundled, ours)).toEqual({ lite: "27.0.0", robot: "2027 New", robotFolder: "Robot_New_2027", field2d: "FRC:2027 Field", field3d: null });
});
