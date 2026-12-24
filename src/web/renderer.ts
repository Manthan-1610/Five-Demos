/**
 * Three.js view of the prototype scene (main thread only).
 *
 * Geometry comes from the worker once (ReadyMessage): primitives are built
 * from geom type + size, meshes from MuJoCo's compiled mesh_vert/mesh_face
 * (meshGeometry), which are in the frame that geom_xpos/geom_xmat describe.
 * Every pose update sets each mesh's world matrix from xpos + row-major xmat.
 *
 * Visibility: geoms in group 3 or higher (the SO-101 collision geoms, groups
 * 3 and 4) are not drawn. Everything else is: the visual meshes (group 2),
 * the floor, table, block and the visual-only target marker.
 *
 * Camera: to the side of the robot (world -y), raised about 40 degrees,
 * looking across the table along +y. On screen "right" is world +x (away
 * from the robot base, which is on the left) and "up/away" is world +y.
 */
import * as THREE from "three";
import type { VisualGeom } from "../sim/prototypeApi.js";
import type { ReadyMessage } from "./protocol.js";

/** Table top height (world z, metres): the mouse ray-casts onto this plane. */
export const TABLE_TOP_Z = 0.05;

const GEOM_PLANE = 0;
const GEOM_SPHERE = 2;
const GEOM_CAPSULE = 3;
const GEOM_ELLIPSOID = 4;
const GEOM_CYLINDER = 5;
const GEOM_BOX = 6;
const GEOM_MESH = 7;

/** MuJoCo draws the material colour when a geom has a material, else geom_rgba. */
function displayRgba(g: VisualGeom): VisualGeom["rgba"] {
  return g.materialRgba ?? g.rgba;
}

function geometryFor(g: VisualGeom, meshes: ReadonlyMap<number, THREE.BufferGeometry>): THREE.BufferGeometry | null {
  const [s0, s1, s2] = g.size;
  switch (g.type) {
    case GEOM_PLANE: {
      // size 0 means infinite in MuJoCo; draw 3 x 3 m.
      const w = s0 > 0 ? 2 * s0 : 3;
      const h = s1 > 0 ? 2 * s1 : 3;
      return new THREE.PlaneGeometry(w, h);
    }
    case GEOM_SPHERE:
      return new THREE.SphereGeometry(s0, 24, 16);
    case GEOM_ELLIPSOID:
      return new THREE.SphereGeometry(1, 24, 16).scale(s0, s1, s2);
    case GEOM_CAPSULE:
      return new THREE.CapsuleGeometry(s0, 2 * s1, 6, 16).rotateX(Math.PI / 2);
    case GEOM_CYLINDER:
      return new THREE.CylinderGeometry(s0, s0, 2 * s1, 24).rotateX(Math.PI / 2);
    case GEOM_BOX:
      return new THREE.BoxGeometry(2 * s0, 2 * s1, 2 * s2);
    case GEOM_MESH:
      return meshes.get(g.meshId) ?? null;
    default:
      return null;
  }
}

/** Unmasked WebGL renderer string from a throwaway context, or "unknown". */
export function webglRendererName(): string {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (gl === null) return "unknown";
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(gl.getParameter(ext === null ? gl.RENDERER : ext.UNMASKED_RENDERER_WEBGL));
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return name;
}

export class SceneView {
  readonly renderer: THREE.WebGLRenderer;
  /** WebGL renderer string (GPU or software). */
  readonly webglRenderer: string;
  /** True for a software WebGL implementation (SwiftShader / llvmpipe): no MSAA, pixel ratio 1. */
  readonly software: boolean;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  private readonly geomObjects: (THREE.Mesh | null)[] = [];
  private readonly cursorRing: THREE.Mesh;
  private readonly raycaster = new THREE.Raycaster();
  private readonly tablePlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -TABLE_TOP_Z);
  private readonly ndc = new THREE.Vector2();
  private readonly hit = new THREE.Vector3();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    ready: ReadyMessage,
  ) {
    this.webglRenderer = webglRendererName();
    this.software = /swiftshader|llvmpipe|software/i.test(this.webglRenderer);
    // Software WebGL (no GPU): skip MSAA and render at 1 CSS px per pixel;
    // measured in headless Chromium, MSAA alone cost about 1/3 of the frame rate.
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !this.software, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(this.software ? 1 : Math.min(2, window.devicePixelRatio || 1));
    this.scene.background = new THREE.Color(0xdfe6ee);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 10);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(0.17, -0.5, 0.5);
    this.camera.lookAt(0.17, 0.02, 0.08);

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(0.3, 0.6, 1.2);
    this.scene.add(sun);

    const meshGeoms = new Map<number, THREE.BufferGeometry>();
    for (const m of ready.meshes) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(m.vertices, 3));
      geo.setIndex(new THREE.BufferAttribute(m.faces, 1));
      geo.computeVertexNormals();
      meshGeoms.set(m.meshId, geo);
    }

    for (const g of ready.geoms) {
      if (g.group >= 3) {
        this.geomObjects.push(null);
        continue;
      }
      const geo = geometryFor(g, meshGeoms);
      if (geo === null) {
        this.geomObjects.push(null);
        continue;
      }
      const rgba = displayRgba(g);
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(rgba[0], rgba[1], rgba[2]),
        roughness: 0.75,
        metalness: 0.05,
        transparent: rgba[3] < 1,
        opacity: rgba[3],
        side: g.type === GEOM_PLANE ? THREE.DoubleSide : THREE.FrontSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.matrixAutoUpdate = false;
      mesh.name = g.name;
      this.scene.add(mesh);
      this.geomObjects.push(mesh);
    }

    // Ring on the table at the commanded (clamped) cursor target.
    this.cursorRing = new THREE.Mesh(
      new THREE.RingGeometry(0.006, 0.009, 32),
      new THREE.MeshBasicMaterial({ color: 0x1565c0, side: THREE.DoubleSide }),
    );
    this.cursorRing.position.set(0.25, 0, TABLE_TOP_Z + 0.0005);
    this.scene.add(this.cursorRing);
    this.resize();
  }

  /** poses: 12 floats per geom (xpos, row-major xmat). */
  applyPoses(poses: Float32Array): void {
    for (let g = 0; g < this.geomObjects.length; g++) {
      const obj = this.geomObjects[g];
      if (obj === null || obj === undefined) continue;
      const o = 12 * g;
      obj.matrix.set(
        poses[o + 3]!, poses[o + 4]!, poses[o + 5]!, poses[o]!,
        poses[o + 6]!, poses[o + 7]!, poses[o + 8]!, poses[o + 1]!,
        poses[o + 9]!, poses[o + 10]!, poses[o + 11]!, poses[o + 2]!,
        0, 0, 0, 1,
      );
      obj.matrixWorldNeedsUpdate = true;
    }
  }

  setCommandedTarget(x: number, y: number): void {
    this.cursorRing.position.set(x, y, TABLE_TOP_Z + 0.0005);
  }

  resize(): void {
    const w = this.canvas.clientWidth || 640;
    const h = this.canvas.clientHeight || 480;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  render(): void {
    this.renderer.render(this.scene, this.camera);
  }

  /** World xy where the ray through a client point hits the table-top plane, or null. */
  rayToTable(clientX: number, clientY: number): [number, number] | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    this.ndc.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    const p = this.raycaster.ray.intersectPlane(this.tablePlane, this.hit);
    if (p === null) return null;
    return [p.x, p.y];
  }

  /** Client (CSS px) coordinates of a world point, for tests and benches. */
  worldToClient(x: number, y: number, z: number): [number, number] {
    const v = new THREE.Vector3(x, y, z).project(this.camera);
    const rect = this.canvas.getBoundingClientRect();
    return [rect.left + ((v.x + 1) / 2) * rect.width, rect.top + ((1 - v.y) / 2) * rect.height];
  }
}
