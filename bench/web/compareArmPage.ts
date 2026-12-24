/**
 * Browser half of scripts/compare-arm.ts, served to headless Chromium by a
 * Vite dev server: draws every shot of both arms with the page's own
 * SceneView and returns the finished images as raw RGBA.
 */
import { SceneView } from "../../src/web/renderer.js";
import type { ComparePayload, CompareImages } from "./compareArm.js";

const GAP = 4;
const BAR = 28;
const RING_RADIUS = 60;

const bytes = (b64: string): ArrayBuffer => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;

function toBase64(data: Uint8ClampedArray): string {
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function renderShots({ arms, shots, panel: { width: w, height: h } }: ComparePayload): CompareImages {
  const views = arms.map((arm) => {
    const canvas = document.createElement("canvas");
    // Twice the panel size: scaled down below, instead of MSAA.
    canvas.style.cssText = `width:${2 * w}px;height:${2 * h}px;display:block`;
    document.body.append(canvas);
    const view = new SceneView(canvas, {
      type: "ready",
      ngeom: arm.geoms.length,
      geoms: arm.geoms,
      meshes: arm.meshes.map((m) => ({ meshId: m.meshId, vertices: new Float32Array(bytes(m.vertices)), faces: new Uint32Array(bytes(m.faces)) })),
      targetPosition: [0, 0, 0],
      timings: { fetchMs: 0, mujocoMs: 0, sceneMs: 0 },
      sceneBytes: 0,
      alreadyInflated: [],
    });
    view.applyPoses(new Float32Array(bytes(arm.poses)));
    return { canvas, view, title: arm.title };
  });

  const out = document.createElement("canvas");
  out.width = 2 * w + GAP;
  out.height = h + 2 * BAR;
  const ctx = out.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.textBaseline = "middle";
  const rgba = shots.map((shot) => {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    views.forEach(({ canvas, view, title }, i) => {
      const x = i * (w + GAP);
      view.camera.position.set(...shot.camera);
      view.camera.lookAt(...shot.lookAt);
      view.render();
      ctx.drawImage(canvas, x, BAR, w, h);
      if (shot.ring) {
        ctx.strokeStyle = "#d0021b";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(x + w / 2, BAR + h / 2, RING_RADIUS, 0, 2 * Math.PI);
        ctx.stroke();
      }
      ctx.fillStyle = "#111111";
      ctx.font = "bold 15px sans-serif";
      ctx.fillText(title, x + 8, BAR / 2);
    });
    ctx.font = "14px sans-serif";
    ctx.fillText(`Home pose, ${shot.caption}`, 8, BAR + h + BAR / 2);
    return toBase64(ctx.getImageData(0, 0, out.width, out.height).data);
  });
  return { renderer: views[0]!.view.webglRenderer, width: out.width, height: out.height, rgba };
}
