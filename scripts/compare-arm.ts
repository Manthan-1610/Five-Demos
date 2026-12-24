/**
 * `npm run compare:arm [-- --out <dir>]`: PNGs of the original SO-101 arm
 * (left) next to the simplified web arm (right), written to
 * docs/spike/images/. For people to look at: neither this script nor the
 * images say whether the web arm looks right.
 *
 * - Both arms stand in the prototype scene at its home pose, compiled by
 *   MuJoCo in Node. For the original arm the scene XML is redirected to
 *   assets/so101/ in memory. Every drawn geom must have the same pose in both
 *   (POSE_TOLERANCE); MuJoCo re-centres each mesh on its own inertia frame,
 *   so mesh geoms are compared in the frame of the mesh file.
 * - The page's own SceneView (src/web/renderer.ts) draws them, through a Vite
 *   dev server and headless Chromium (bench/web/compareArmPage.ts). Only the camera position changes.
 *   Headless Chromium has no MSAA here, so each panel is drawn at twice its
 *   size and scaled down. Colours are rounded to steps of COLOUR_STEP (of
 *   255), which keeps the PNGs small; smooth shading shows faint bands.
 * - Folded faces: a web face is counted when its normal points away (negative
 *   dot product) from the normal of the original triangle nearest to its
 *   centroid. Triangles within TIE_M of the nearest count as equally near and
 *   the best-agreeing one is used. This is a heuristic. The largest folded
 *   faces with a free line of sight get a close-up.
 *
 * Exit 1: poses differ, or the images exceed MAX_TOTAL_BYTES.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { chromium } from "@playwright/test";
import * as THREE from "three";
import { createServer } from "vite";
import type { ComparePayload, CompareImages, Shot } from "../bench/web/compareArm.js";
import { DEFAULT_VERTICAL_SCHEME } from "../src/sim/prototype.js";
import { PROTOTYPE_SCENE_PATH, type VisualGeom } from "../src/sim/prototypeApi.js";
import { readPrototypeSceneFiles, readSpikeSceneFiles } from "../src/sim/nodeAssets.js";
import { prototypeSceneFromModel } from "../src/sim/prototype.js";
import { loadScene, meshNames } from "./lib/physics-check.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = "docs/spike/images";
const FILE_PREFIX = "arm-";
/** Not 4173 (preview), 4273 or 5173 (dev). */
const PORT = 4390;
const PANEL = { width: 560, height: 420 } as const;
const MAX_TOTAL_BYTES = 500_000;
const COLOUR_STEP = 8;
/** Metres for positions, unitless for rotation matrix entries. */
const POSE_TOLERANCE = 1e-6;
const TIE_M = 1e-7;
const CLOSE_UPS = 2;
/** Camera distance of a close-up, metres (the page camera clips nearer than 0.01). */
const CLOSE_UP_M = 0.025;

const VIEWS: readonly Shot[] = [
  { file: "page-camera", caption: "the page's own camera", camera: [0.17, -0.5, 0.5], lookAt: [0.17, 0.02, 0.08], ring: false },
  { file: "front", caption: "from the front, right of the arm", camera: [0.46, -0.3, 0.3], lookAt: [0.13, -0.01, 0.1], ring: false },
  { file: "far-side", caption: "from the far side of the table", camera: [0.13, 0.44, 0.2], lookAt: [0.13, 0, 0.1], ring: false },
  { file: "behind", caption: "from behind the base", camera: [-0.26, -0.22, 0.32], lookAt: [0.1, 0, 0.1], ring: false },
  { file: "gripper", caption: "close to the gripper", camera: [0.36, -0.24, 0.2], lookAt: [0.24, -0.03, 0.13], ring: false },
];

interface Arm {
  readonly geoms: readonly VisualGeom[];
  readonly poses: Float32Array;
  /** Compiled meshes of the drawn geoms, by mesh id. */
  readonly meshes: ReadonlyMap<number, { readonly vertices: Float32Array; readonly faces: Uint32Array }>;
  readonly meshNameOf: (geom: VisualGeom) => string;
  /** World pose of each geom; for a mesh geom, of the frame its mesh file uses. */
  readonly fileFrames: readonly THREE.Matrix4[];
}

async function loadArm(files: ReadonlyMap<string, Uint8Array>): Promise<Arm> {
  const loaded = await loadScene(files, PROTOTYPE_SCENE_PATH);
  const names = meshNames(loaded);
  const meshPos = Float64Array.from(loaded.model.mesh_pos as Float64Array);
  const meshQuat = Float64Array.from(loaded.model.mesh_quat as Float64Array);
  const scene = prototypeSceneFromModel(loaded.mj, loaded.model, DEFAULT_VERTICAL_SCHEME);
  try {
    const geoms = scene.visualGeoms();
    const poses = new Float32Array(12 * geoms.length);
    scene.writeGeomPoses(poses);
    const meshes = new Map<number, { vertices: Float32Array; faces: Uint32Array }>();
    for (const g of geoms) if (g.meshId >= 0 && g.group < 3 && !meshes.has(g.meshId)) meshes.set(g.meshId, scene.meshGeometry(g.meshId));
    const fileFrames = geoms.map((g) => {
      const world = poseMatrix(poses, g.id);
      if (g.meshId < 0) return world;
      // Compiled vertex = meshFrame^-1 * file vertex.
      const [p, q] = [3 * g.meshId, 4 * g.meshId];
      const meshFrame = new THREE.Matrix4().compose(
        new THREE.Vector3(meshPos[p], meshPos[p + 1], meshPos[p + 2]),
        new THREE.Quaternion(meshQuat[q + 1], meshQuat[q + 2], meshQuat[q + 3], meshQuat[q]),
        new THREE.Vector3(1, 1, 1),
      );
      return world.multiply(meshFrame.invert());
    });
    return { geoms, poses, meshes, meshNameOf: (g) => names[g.meshId]!, fileFrames };
  } finally {
    scene.delete();
  }
}

function poseMatrix(poses: Float32Array, geom: number): THREE.Matrix4 {
  const p = poses.subarray(12 * geom, 12 * geom + 12);
  return new THREE.Matrix4().set(p[3]!, p[4]!, p[5]!, p[0]!, p[6]!, p[7]!, p[8]!, p[1]!, p[9]!, p[10]!, p[11]!, p[2]!, 0, 0, 0, 1);
}

/** Largest difference between the two arms over all geom poses; throws if they do not have the same geoms. */
function poseDifference(a: Arm, b: Arm): number {
  if (a.geoms.length !== b.geoms.length) throw new Error(`geom counts differ: ${a.geoms.length} and ${b.geoms.length}`);
  let max = 0;
  a.geoms.forEach((g, i) => {
    const h = b.geoms[i]!;
    if (g.type !== h.type || g.group !== h.group || (g.meshId >= 0 && g.group < 3 && a.meshNameOf(g) !== b.meshNameOf(h))) {
      throw new Error(`geom ${i} is a different geom in the two models`);
    }
    if (g.group >= 3) return; // collision geoms are not drawn
    a.fileFrames[i]!.elements.forEach((x, k) => (max = Math.max(max, Math.abs(x - b.fileFrames[i]!.elements[k]!))));
  });
  return max;
}

function worldTriangles(arm: Arm, geom: VisualGeom): THREE.Triangle[] {
  const { vertices, faces } = arm.meshes.get(geom.meshId)!;
  const m = poseMatrix(arm.poses, geom.id);
  const corner = (i: number): THREE.Vector3 => new THREE.Vector3().fromArray(vertices, 3 * faces[i]!).applyMatrix4(m);
  const out: THREE.Triangle[] = [];
  for (let i = 0; i < faces.length; i += 3) out.push(new THREE.Triangle(corner(i), corner(i + 1), corner(i + 2)));
  return out;
}

interface Fold {
  readonly mesh: string;
  readonly areaM2: number;
  readonly centroid: THREE.Vector3;
  /** Normal of the nearest original triangle. */
  readonly outward: THREE.Vector3;
}

/** Folded faces of one simplified mesh, in world coordinates. */
function foldedFaces(mesh: string, original: readonly THREE.Triangle[], web: readonly THREE.Triangle[]): Fold[] {
  const n = original.length;
  const centre = original.map((t) => t.getMidpoint(new THREE.Vector3()));
  const radius = original.map((t, i) => Math.max(...[t.a, t.b, t.c].map((v) => v.distanceTo(centre[i]!))));
  const normal = original.map((t) => t.getNormal(new THREE.Vector3()));
  const bound = new Float64Array(n);
  const distance = new Float64Array(n);
  const closest = new THREE.Vector3();
  const out: Fold[] = [];
  for (const face of web) {
    const p = face.getMidpoint(new THREE.Vector3());
    // Lower bounds first; only triangles whose bound beats the best distance are measured.
    let start = 0;
    for (let i = 0; i < n; i++) {
      bound[i] = centre[i]!.distanceTo(p) - radius[i]!;
      if (bound[i]! < bound[start]!) start = i;
    }
    let best = original[start]!.closestPointToPoint(p, closest).distanceTo(p);
    for (let i = 0; i < n; i++) {
      distance[i] = bound[i]! > best + TIE_M ? Infinity : original[i]!.closestPointToPoint(p, closest).distanceTo(p);
      best = Math.min(best, distance[i]!);
    }
    const own = face.getNormal(new THREE.Vector3());
    let nearest = -1;
    for (let i = 0; i < n; i++) {
      if (distance[i]! <= best + TIE_M && (nearest < 0 || own.dot(normal[i]!) > own.dot(normal[nearest]!))) nearest = i;
    }
    if (own.dot(normal[nearest]!) < 0) out.push({ mesh, areaM2: face.getArea(), centroid: p, outward: normal[nearest]!.clone() });
  }
  return out;
}

/** True when no drawn front face lies between the camera and the point (0.5 mm slack). */
function inSight(camera: THREE.Vector3, point: THREE.Vector3, triangles: readonly THREE.Triangle[]): boolean {
  const ray = new THREE.Ray(camera, point.clone().sub(camera).normalize());
  const limit = camera.distanceTo(point) - 0.0005;
  const hit = new THREE.Vector3();
  return !triangles.some((t) => ray.intersectTriangle(t.a, t.b, t.c, true, hit) !== null && hit.distanceTo(camera) < limit);
}

function closeUps(folds: readonly Fold[], blockers: readonly THREE.Triangle[]): Shot[] {
  const shots: Shot[] = [];
  for (const f of [...folds].sort((a, b) => b.areaM2 - a.areaM2)) {
    if (shots.length === CLOSE_UPS) break;
    const camera = f.centroid.clone().addScaledVector(f.outward, CLOSE_UP_M);
    if (!inSight(camera, f.centroid, blockers)) continue;
    shots.push({
      file: `fold-${shots.length + 1}`,
      caption: `folded face of ${(f.areaM2 * 1e6).toFixed(1)} mm2 on ${f.mesh}, seen from ${CLOSE_UP_M * 1000} mm`,
      camera: [camera.x, camera.y, camera.z],
      lookAt: [f.centroid.x, f.centroid.y, f.centroid.z],
      ring: true,
    });
  }
  return shots;
}

/** 8-bit RGB PNG with rounded colours. Unfiltered rows compress best here, because rounding makes long runs. */
function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const raw = Buffer.alloc(height * (1 + 3 * width));
  for (let i = 0; i < width * height; i++) {
    const o = Math.floor(i / width) + 1 + 3 * i; // one filter byte (0) before each row
    for (let c = 0; c < 3; c++) raw[o + c] = Math.min(255, Math.round(rgba[4 * i + c]! / COLOUR_STEP) * COLOUR_STEP);
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const base64 = (a: Float32Array | Uint32Array): string => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");

async function render(arms: readonly Arm[], shots: readonly Shot[]): Promise<{ renderer: string; pngs: Buffer[] }> {
  const cacheDir = mkdtempSync(join(tmpdir(), "compare-arm-"));
  const server = await createServer({
    root: ROOT,
    configFile: false,
    cacheDir,
    logLevel: "error",
    appType: "custom",
    server: { port: PORT, strictPort: true, hmr: false },
    optimizeDeps: { entries: [], include: ["three"] },
    plugins: [
      {
        name: "blank-page",
        configureServer(s) {
          s.middlewares.use("/blank.html", (_req, res) => {
            res.setHeader("content-type", "text/html");
            res.end("<!doctype html><title>compare:arm</title><body></body>");
          });
        },
      },
    ],
  });
  const browser = await chromium.launch({ headless: true });
  try {
    await server.listen();
    const page = await browser.newPage();
    await page.goto(`http://localhost:${PORT}/blank.html`);
    const payload: ComparePayload = {
      arms: arms.map((arm, i) => {
        const triangles = arm.geoms.reduce((sum, g) => sum + (g.meshId >= 0 && g.group < 3 ? arm.meshes.get(g.meshId)!.faces.length / 3 : 0), 0);
        return {
          title: `${i === 0 ? "Original arm" : "Web arm"} (${triangles.toLocaleString("en-US")} triangles drawn)`,
          geoms: arm.geoms,
          poses: base64(arm.poses),
          meshes: [...arm.meshes].map(([meshId, m]) => ({ meshId, vertices: base64(m.vertices), faces: base64(m.faces) })),
        };
      }),
      shots,
      panel: PANEL,
    };
    // The browser half is loaded inside the page, so this file needs no DOM types.
    const images = await page.evaluate(
      async ({ module, payload }) => ((await import(module)) as { renderShots(p: ComparePayload): CompareImages }).renderShots(payload),
      { module: "/bench/web/compareArmPage.ts", payload },
    );
    return { renderer: images.renderer, pngs: images.rgba.map((b64) => encodePng(Buffer.from(b64, "base64"), images.width, images.height)) };
  } finally {
    await browser.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

async function main(args: readonly string[]): Promise<void> {
  if (args.length !== 0 && !(args.length === 2 && args[0] === "--out")) throw new Error("accepted arguments: --out <dir>");
  const out = args[1] ?? DEFAULT_OUT;

  const webFiles = readPrototypeSceneFiles();
  const sceneXml = new TextDecoder().decode(webFiles.get(PROTOTYPE_SCENE_PATH)!);
  const originalFiles = new Map(readSpikeSceneFiles("original"));
  originalFiles.set(PROTOTYPE_SCENE_PATH, new TextEncoder().encode(sceneXml.replaceAll("../so101_web/", "../so101/")));
  const original = await loadArm(originalFiles);
  const web = await loadArm(webFiles);
  const difference = poseDifference(original, web);
  if (difference > POSE_TOLERANCE) throw new Error(`geom poses differ by up to ${difference}`);
  process.stdout.write(`Poses: ${web.geoms.filter((g) => g.group < 3).length} drawn geoms, largest difference ${difference.toExponential(1)} (limit ${POSE_TOLERANCE})\n`);

  const folds: Fold[] = [];
  const blockers: THREE.Triangle[] = [];
  const seen = new Set<string>();
  let simplifiedFaces = 0;
  web.geoms.forEach((g, i) => {
    if (g.meshId < 0 || g.group >= 3) return;
    const webTriangles = worldTriangles(web, g);
    const originalTriangles = worldTriangles(original, original.geoms[i]!);
    blockers.push(...webTriangles, ...originalTriangles);
    const name = web.meshNameOf(g);
    // Each mesh once, at its first geom; meshes that were not simplified cannot have folds.
    if (seen.has(name) || webTriangles.length === originalTriangles.length) return;
    seen.add(name);
    simplifiedFaces += webTriangles.length;
    folds.push(...foldedFaces(name, originalTriangles, webTriangles));
  });
  const area = (fs: readonly Fold[]): string => (fs.reduce((sum, f) => sum + f.areaM2, 0) * 1e6).toFixed(2);
  process.stdout.write(`Folded faces: ${folds.length} of ${simplifiedFaces} faces in ${seen.size} simplified meshes, ${area(folds)} mm2 in total\n`);
  for (const name of seen) {
    const own = folds.filter((f) => f.mesh === name);
    if (own.length > 0) process.stdout.write(`  ${name}: ${own.length}, ${area(own)} mm2\n`);
  }
  const details = closeUps(folds, blockers);
  if (details.length === 0) process.stdout.write("No folded face has a free line of sight: no close-up.\n");

  const shots = [...VIEWS, ...details];
  const { renderer, pngs } = await render([original, web], shots);
  const outDir = resolve(ROOT, out);
  mkdirSync(outDir, { recursive: true });
  for (const old of readdirSync(outDir)) if (old.startsWith(FILE_PREFIX) && old.endsWith(".png")) rmSync(join(outDir, old));
  let total = 0;
  shots.forEach((shot, i) => {
    const file = `${FILE_PREFIX}${shot.file}.png`;
    writeFileSync(join(outDir, file), pngs[i]!);
    total += pngs[i]!.length;
    process.stdout.write(`${out}/${file}: ${pngs[i]!.length} B, ${shot.caption}\n`);
  });
  process.stdout.write(`${shots.length} images, ${total} B in total (limit ${MAX_TOTAL_BYTES} B), drawn with ${renderer}\n`);
  if (total > MAX_TOTAL_BYTES) throw new Error("the images are over the size limit");
}

main(process.argv.slice(2)).catch((err: unknown) => {
  process.stderr.write(`compare:arm: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
