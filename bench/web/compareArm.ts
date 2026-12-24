/** What scripts/compare-arm.ts (Node) and compareArmPage.ts (browser) exchange. Binary data is base64. */
import type { VisualGeom } from "../../src/sim/prototypeApi.js";

export type Vec3 = readonly [number, number, number];

export interface Shot {
  readonly file: string;
  readonly caption: string;
  readonly camera: Vec3;
  readonly lookAt: Vec3;
  /** Draw a ring at the centre of both panels. */
  readonly ring: boolean;
}

export interface ComparePayload {
  readonly arms: readonly {
    readonly title: string;
    readonly geoms: readonly VisualGeom[];
    /** Float32: 12 per geom, as in PoseMessage. */
    readonly poses: string;
    readonly meshes: readonly { readonly meshId: number; readonly vertices: string; readonly faces: string }[];
  }[];
  readonly shots: readonly Shot[];
  readonly panel: { readonly width: number; readonly height: number };
}

export interface CompareImages {
  readonly renderer: string;
  readonly width: number;
  readonly height: number;
  /** One image per shot: 8-bit RGBA. */
  readonly rgba: readonly string[];
}
