/** Draws the robot. Everything that needs three.js is here, so it is only downloaded when the model is opened. */
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { partName } from "../../shared/model.ts";

export interface Part {
  id: number;
  name: string;
  /** The assembly it is in, or "". */
  assembly: string;
}
export type Point = [number, number, number];

interface Piece {
  part: Part;
  matrix: THREE.Matrix4;
}

const ACCENT = 0xffc000;

export class RobotView {
  /** Called after each drawing, to move the pins. */
  onDraw: () => void = () => {};
  readonly parts: Part[] = [];
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(40, 1, 0.02, 30);
  private controls: OrbitControls;
  private robot = new THREE.Group();
  private marked = new THREE.Group();
  private pieces = new Map<THREE.InstancedMesh, Piece[]>();
  private hidden = new Set<number>();
  private radius = 1;
  private frame = 0;
  private sizes: ResizeObserver;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.setClearColor(0x4a4a4a);
    this.scene.add(this.robot, this.marked, this.camera, new THREE.HemisphereLight(0xffffff, 0x555555, 2.2));
    // On the camera, so the side being looked at is always lit.
    const lamp = new THREE.DirectionalLight(0xffffff, 1.8);
    lamp.position.set(0.5, 1, 1);
    this.camera.add(lamp);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.addEventListener("change", () => this.draw());
    this.sizes = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = canvas.parentElement!;
      this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
      this.draw();
    });
    this.sizes.observe(canvas.parentElement!);
  }

  async load(url: string): Promise<void> {
    const gltf = await new GLTFLoader().loadAsync(url);
    const nodes = gltf.parser.json.nodes as { name?: string }[];
    gltf.scene.updateMatrixWorld(true);
    const partOf = new Map<THREE.Object3D, Part>();
    // The loader changes names to suit animations, so the CAD names are read from the file.
    const cadName = (o: THREE.Object3D) => {
      const at = gltf.parser.associations.get(o)?.nodes;
      return at === undefined ? null : partName(nodes[at].name ?? "");
    };
    const groups = new Map<string, { geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial; pieces: Piece[] }>();
    gltf.scene.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      // A part with several colors is a group with a mesh for each.
      let node: THREE.Object3D = o;
      while (cadName(node) === null && node.parent) node = node.parent;
      let part = partOf.get(node);
      if (!part) {
        let up = node.parent;
        while (up && !cadName(up)) up = up.parent;
        part = { id: this.parts.length, name: cadName(node) || "Part", assembly: up ? (cadName(up) ?? "") : "" };
        partOf.set(node, part);
        this.parts.push(part);
      }
      const material = o.material as THREE.MeshStandardMaterial;
      const key = `${o.geometry.uuid} ${material.color.getHex()} ${material.opacity}`;
      const g = groups.get(key) ?? { geometry: o.geometry as THREE.BufferGeometry, material, pieces: [] };
      g.pieces.push({ part, matrix: o.matrixWorld.clone() });
      groups.set(key, g);
    });
    for (const { geometry, material, pieces } of groups.values()) {
      const clear = material.opacity < 0.99;
      // Copies of the same part are drawn together, which is what keeps this fast.
      const mesh = new THREE.InstancedMesh(
        geometry,
        new THREE.MeshStandardMaterial({ color: material.color, opacity: material.opacity, transparent: clear, depthWrite: !clear, flatShading: true, roughness: 0.7, side: THREE.DoubleSide }),
        pieces.length,
      );
      pieces.forEach((p, i) => mesh.setMatrixAt(i, p.matrix));
      mesh.computeBoundingSphere();
      this.robot.add(mesh);
      this.pieces.set(mesh, pieces);
    }
    this.home();
  }

  /** The whole robot, from a front corner. */
  home(): void {
    const ball = new THREE.Box3().setFromObject(this.robot).getBoundingSphere(new THREE.Sphere());
    this.radius = ball.radius;
    this.controls.target.copy(ball.center);
    this.controls.minDistance = ball.radius * 0.05;
    this.controls.maxDistance = ball.radius * 6;
    this.camera.position.copy(ball.center).add(new THREE.Vector3(1, 0.7, 1.2).normalize().multiplyScalar(ball.radius * 3));
    this.controls.update();
    this.draw();
  }

  /** Turns the view, in degrees. */
  turn(across: number, up: number): void {
    const from = this.camera.position.clone().sub(this.controls.target);
    const s = new THREE.Spherical().setFromVector3(from);
    s.theta += THREE.MathUtils.degToRad(across);
    s.phi = Math.max(0.05, Math.min(Math.PI - 0.05, s.phi + THREE.MathUtils.degToRad(up)));
    this.camera.position.copy(this.controls.target).add(from.setFromSpherical(s));
    this.controls.update();
    this.draw();
  }

  zoom(by: number): void {
    const from = this.camera.position.clone().sub(this.controls.target);
    from.setLength(Math.max(this.controls.minDistance, Math.min(this.controls.maxDistance, from.length() * by)));
    this.camera.position.copy(this.controls.target).add(from);
    this.controls.update();
    this.draw();
  }

  /** Brings a point to the middle, close enough to see the part. */
  lookAt(at: Point): void {
    const to = new THREE.Vector3(...at);
    const from = this.camera.position.clone().sub(this.controls.target).setLength(this.radius * 1.9);
    this.controls.target.copy(to);
    this.camera.position.copy(to).add(from);
    this.controls.update();
    this.draw();
  }

  /** The part under the pointer. Clear panels are looked through, unless there is nothing behind them. */
  pick(clientX: number, clientY: number): { part: Part; at: Point } | null {
    const box = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((clientX - box.left) / box.width) * 2 - 1, 1 - ((clientY - box.top) / box.height) * 2), this.camera);
    const hits = ray
      .intersectObjects([...this.pieces.keys()], false)
      .map((h) => ({ part: this.pieces.get(h.object as THREE.InstancedMesh)![h.instanceId!].part, at: h.point, clear: ((h.object as THREE.InstancedMesh).material as THREE.Material).transparent }))
      .filter((h) => !this.hidden.has(h.part.id));
    const hit = hits.find((h) => !h.clear) ?? hits[0];
    return hit ? { part: hit.part, at: [hit.at.x, hit.at.y, hit.at.z] } : null;
  }

  mark(part: Part | null): void {
    this.marked.clear();
    if (part && !this.hidden.has(part.id))
      for (const [mesh, pieces] of this.pieces)
        pieces.forEach((p, i) => {
          if (p.part !== part) return;
          const copy = new THREE.Mesh(mesh.geometry, new THREE.MeshStandardMaterial({ color: ACCENT, emissive: ACCENT, emissiveIntensity: 0.35, flatShading: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
          copy.matrixAutoUpdate = false;
          mesh.getMatrixAt(i, copy.matrix);
          this.marked.add(copy);
        });
    this.draw();
  }

  /** Takes a part away to see behind it. null brings everything back. */
  hide(part: Part | null): void {
    if (part) this.hidden.add(part.id);
    else this.hidden.clear();
    const gone = new THREE.Matrix4().makeScale(0, 0, 0);
    for (const [mesh, pieces] of this.pieces) {
      pieces.forEach((p, i) => mesh.setMatrixAt(i, this.hidden.has(p.part.id) ? gone : p.matrix));
      mesh.instanceMatrix.needsUpdate = true;
    }
    this.mark(null);
  }

  /** Where a point is on the screen, as shares of the width and height, or null if it is behind the camera. */
  place(at: Point): { x: number; y: number } | null {
    const p = new THREE.Vector3(...at).project(this.camera);
    return p.z > 1 || Math.abs(p.x) > 1 || Math.abs(p.y) > 1 ? null : { x: (p.x + 1) / 2, y: (1 - p.y) / 2 };
  }

  /** Only draws when something changed, so the computer isn't working while nobody touches it. */
  private draw(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      // Kept close to what is in view, so thin layers don't flicker through each other.
      const away = this.camera.position.distanceTo(this.controls.target);
      this.camera.near = Math.max(0.005, away * 0.05);
      this.camera.far = away + this.radius * 4;
      this.camera.updateProjectionMatrix();
      this.renderer.render(this.scene, this.camera);
      this.onDraw();
    });
  }

  /** For checking how much there is to draw. */
  get drawn(): { calls: number; triangles: number } {
    return { calls: this.renderer.info.render.calls, triangles: this.renderer.info.render.triangles };
  }

  close(): void {
    cancelAnimationFrame(this.frame);
    this.sizes.disconnect();
    this.controls.dispose();
    for (const mesh of this.pieces.keys()) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
      mesh.dispose();
    }
    this.renderer.dispose();
  }
}
