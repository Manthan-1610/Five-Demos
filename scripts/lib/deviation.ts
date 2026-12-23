/**
 * Independent, deterministic two-sided surface deviation between two
 * triangle meshes (scripts/build-web-assets.ts acceptance bound).
 *
 * It does not use the simplifier's error estimate. Only + - * / and
 * Math.sqrt/min/max/abs/floor/ceil in a fixed iteration order, all in
 * float64, so results are bit-identical on every OS. No Math.random.
 *
 * Sample pattern on a mesh (the "source"):
 *   1. every vertex referenced by a face, once, in vertex-index order;
 *   2. on every face (a, b, c), in face order, 7 fixed barycentric points:
 *      the centroid (1,1,1)/3, the three edge midpoints (1,1,0)/2, (0,1,1)/2,
 *      (1,0,1)/2, and (4,1,1)/6, (1,4,1)/6, (1,1,4)/6;
 *   3. on every face whose longest edge L is longer than GRID_SPACING_M,
 *      the regular barycentric grid (i/n, j/n, (n-i-j)/n) for 0 <= i, j and
 *      i + j <= n, excluding the three corners, with n = ceil(L / GRID_SPACING_M).
 * Distance of a sample = exact Euclidean distance to the closest point on the
 * closest triangle of the other mesh (BVH with AABB lower-bound pruning).
 */

/** Spacing of the extra grid samples on long faces, metres (1 mm). */
export const GRID_SPACING_M = 1e-3;

export interface MeshInput {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

export interface DirectionStats {
  readonly samples: number;
  /** Metres. */
  readonly max: number;
  /** Metres: arithmetic mean over all samples of this direction. */
  readonly mean: number;
}

export interface Deviation {
  /** Samples on the original, distances to the derived surface. */
  readonly originalToDerived: DirectionStats;
  /** Samples on the derived mesh, distances to the original surface. */
  readonly derivedToOriginal: DirectionStats;
  /** Max over both directions, metres. */
  readonly max: number;
  /** Mean over all samples of both directions, metres. */
  readonly mean: number;
}

// ---------------------------------------------------------------------------
// BVH over triangles.

const LEAF_SIZE = 4;

class TriangleBvh {
  /** 9 float64 per triangle (a, b, c), in BVH leaf order. */
  readonly tri: Float64Array;
  /** Per node: minx, miny, minz, maxx, maxy, maxz. */
  readonly box: Float64Array;
  /** Per node: left child (inner) or -1 - firstTriangle (leaf). */
  readonly first: Int32Array;
  /** Per node: right child (inner) or triangle count (leaf). */
  readonly second: Int32Array;
  readonly triangleCount: number;

  constructor(mesh: MeshInput) {
    const n = mesh.indices.length / 3;
    if (n === 0) throw new Error("TriangleBvh: mesh has no triangles.");
    this.triangleCount = n;
    const src = new Float64Array(9 * n);
    const cen = new Float64Array(3 * n);
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 3; k++) {
        const v = mesh.indices[3 * t + k]!;
        for (let c = 0; c < 3; c++) src[9 * t + 3 * k + c] = mesh.positions[3 * v + c]!;
      }
      for (let c = 0; c < 3; c++) cen[3 * t + c] = (src[9 * t + c]! + src[9 * t + 3 + c]! + src[9 * t + 6 + c]!) / 3;
    }
    const order = new Uint32Array(n);
    for (let t = 0; t < n; t++) order[t] = t;
    const maxNodes = 2 * n;
    const box = new Float64Array(6 * maxNodes);
    const first = new Int32Array(maxNodes);
    const second = new Int32Array(maxNodes);
    let nodeCount = 0;

    const build = (start: number, end: number): number => {
      const node = nodeCount++;
      let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      let cx0 = Infinity, cy0 = Infinity, cz0 = Infinity, cx1 = -Infinity, cy1 = -Infinity, cz1 = -Infinity;
      for (let i = start; i < end; i++) {
        const t = order[i]!;
        for (let k = 0; k < 3; k++) {
          const x = src[9 * t + 3 * k]!, y = src[9 * t + 3 * k + 1]!, z = src[9 * t + 3 * k + 2]!;
          x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
          x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
        }
        const x = cen[3 * t]!, y = cen[3 * t + 1]!, z = cen[3 * t + 2]!;
        cx0 = Math.min(cx0, x); cy0 = Math.min(cy0, y); cz0 = Math.min(cz0, z);
        cx1 = Math.max(cx1, x); cy1 = Math.max(cy1, y); cz1 = Math.max(cz1, z);
      }
      box[6 * node] = x0; box[6 * node + 1] = y0; box[6 * node + 2] = z0;
      box[6 * node + 3] = x1; box[6 * node + 4] = y1; box[6 * node + 5] = z1;
      const count = end - start;
      const ex = cx1 - cx0, ey = cy1 - cy0, ez = cz1 - cz0;
      if (count <= LEAF_SIZE || (ex === 0 && ey === 0 && ez === 0)) {
        first[node] = -1 - start;
        second[node] = count;
        return node;
      }
      const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
      // Total order (centroid on axis, then triangle index): a unique sort result.
      order.subarray(start, end).sort((a, b) => {
        const d = cen[3 * a + axis]! - cen[3 * b + axis]!;
        return d < 0 ? -1 : d > 0 ? 1 : a - b;
      });
      const mid = start + Math.floor(count / 2);
      const left = build(start, mid);
      const right = build(mid, end);
      first[node] = left;
      second[node] = right;
      return node;
    };
    build(0, n);

    this.tri = new Float64Array(9 * n);
    for (let i = 0; i < n; i++) {
      const t = order[i]!;
      for (let k = 0; k < 9; k++) this.tri[9 * i + k] = src[9 * t + k]!;
    }
    this.box = box.slice(0, 6 * nodeCount);
    this.first = first.slice(0, nodeCount);
    this.second = second.slice(0, nodeCount);
  }
}

/**
 * Squared distance from p to triangle (a, b, c): Ericson, Real-Time Collision
 * Detection, ClosestPtPointTriangle (Voronoi regions), float64.
 */
function pointTriangleDist2(tri: Float64Array, o: number, px: number, py: number, pz: number): number {
  const ax = tri[o]!, ay = tri[o + 1]!, az = tri[o + 2]!;
  const bx = tri[o + 3]!, by = tri[o + 4]!, bz = tri[o + 5]!;
  const cx = tri[o + 6]!, cy = tri[o + 7]!, cz = tri[o + 8]!;
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  let qx: number, qy: number, qz: number;
  if (d1 <= 0 && d2 <= 0) {
    qx = ax; qy = ay; qz = az;
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) {
      qx = bx; qy = by; qz = bz;
    } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3);
        qx = ax + v * abx; qy = ay + v * aby; qz = az + v * abz;
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) {
          qx = cx; qy = cy; qz = cz;
        } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6);
            qx = ax + w * acx; qy = ay + w * acy; qz = az + w * acz;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
              const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
              qx = bx + w * (cx - bx); qy = by + w * (cy - by); qz = bz + w * (cz - bz);
            } else {
              const denom = 1 / (va + vb + vc);
              const v = vb * denom;
              const w = vc * denom;
              qx = ax + abx * v + acx * w; qy = ay + aby * v + acy * w; qz = az + abz * v + acz * w;
            }
          }
        }
      }
    }
  }
  const dx = px - qx, dy = py - qy, dz = pz - qz;
  return dx * dx + dy * dy + dz * dz;
}

function boxDist2(box: Float64Array, node: number, px: number, py: number, pz: number): number {
  const o = 6 * node;
  const dx = Math.max(box[o]! - px, 0, px - box[o + 3]!);
  const dy = Math.max(box[o + 1]! - py, 0, py - box[o + 4]!);
  const dz = Math.max(box[o + 2]! - pz, 0, pz - box[o + 5]!);
  return dx * dx + dy * dy + dz * dz;
}

/** Nearest-surface query with a warm start: the last hit triangle seeds the bound. */
class Query {
  private readonly bvh: TriangleBvh;
  private readonly stack: Int32Array;
  private lastTri = 0;

  constructor(bvh: TriangleBvh) {
    this.bvh = bvh;
    this.stack = new Int32Array(256);
  }

  dist2(px: number, py: number, pz: number): number {
    const { tri, box, first, second } = this.bvh;
    let best = pointTriangleDist2(tri, 9 * this.lastTri, px, py, pz);
    let bestTri = this.lastTri;
    const stack = this.stack;
    let sp = 0;
    stack[sp++] = 0;
    while (sp > 0) {
      const node = stack[--sp]!;
      if (boxDist2(box, node, px, py, pz) >= best) continue;
      const f = first[node]!;
      if (f < 0) {
        const start = -1 - f;
        const end = start + second[node]!;
        for (let t = start; t < end; t++) {
          const d = pointTriangleDist2(tri, 9 * t, px, py, pz);
          if (d < best) {
            best = d;
            bestTri = t;
          }
        }
      } else {
        const l = f;
        const r = second[node]!;
        const dl = boxDist2(box, l, px, py, pz);
        const dr = boxDist2(box, r, px, py, pz);
        // Push the farther child first so the nearer one is visited first.
        if (dl <= dr) {
          if (dr < best) stack[sp++] = r;
          if (dl < best) stack[sp++] = l;
        } else {
          if (dl < best) stack[sp++] = l;
          if (dr < best) stack[sp++] = r;
        }
      }
    }
    this.lastTri = bestTri;
    return best;
  }
}

// ---------------------------------------------------------------------------
// Sampling.

const FIXED_PATTERN: readonly (readonly [number, number, number])[] = [
  [1 / 3, 1 / 3, 1 / 3],
  [0.5, 0.5, 0],
  [0, 0.5, 0.5],
  [0.5, 0, 0.5],
  [4 / 6, 1 / 6, 1 / 6],
  [1 / 6, 4 / 6, 1 / 6],
  [1 / 6, 1 / 6, 4 / 6],
];

/** Calls visit(x, y, z) for every sample of the pattern above, in a fixed order. */
function forEachSample(mesh: MeshInput, visit: (x: number, y: number, z: number) => void): void {
  const p = mesh.positions;
  const idx = mesh.indices;
  const nv = p.length / 3;
  const used = new Uint8Array(nv);
  for (let i = 0; i < idx.length; i++) used[idx[i]!] = 1;
  for (let v = 0; v < nv; v++) if (used[v] === 1) visit(p[3 * v]!, p[3 * v + 1]!, p[3 * v + 2]!);
  for (let t = 0; t < idx.length; t += 3) {
    const a = 3 * idx[t]!, b = 3 * idx[t + 1]!, c = 3 * idx[t + 2]!;
    const ax = p[a]!, ay = p[a + 1]!, az = p[a + 2]!;
    const bx = p[b]!, by = p[b + 1]!, bz = p[b + 2]!;
    const cx = p[c]!, cy = p[c + 1]!, cz = p[c + 2]!;
    for (let s = 0; s < FIXED_PATTERN.length; s++) {
      const [u, v, w] = FIXED_PATTERN[s]!;
      visit(u * ax + v * bx + w * cx, u * ay + v * by + w * cy, u * az + v * bz + w * cz);
    }
    const lab = Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay) + (bz - az) * (bz - az));
    const lbc = Math.sqrt((cx - bx) * (cx - bx) + (cy - by) * (cy - by) + (cz - bz) * (cz - bz));
    const lca = Math.sqrt((ax - cx) * (ax - cx) + (ay - cy) * (ay - cy) + (az - cz) * (az - cz));
    const longest = Math.max(lab, lbc, lca);
    if (longest > GRID_SPACING_M) {
      const n = Math.ceil(longest / GRID_SPACING_M);
      for (let i = 0; i <= n; i++) {
        for (let j = 0; i + j <= n; j++) {
          const k = n - i - j;
          if (i === n || j === n || k === n) continue; // corners are vertex samples
          const u = i / n, v = j / n, w = k / n;
          visit(u * ax + v * bx + w * cx, u * ay + v * by + w * cy, u * az + v * bz + w * cz);
        }
      }
    }
  }
}

function oneDirection(source: MeshInput, target: TriangleBvh): DirectionStats & { sum: number } {
  const q = new Query(target);
  let samples = 0;
  let max2 = 0;
  let sum = 0;
  forEachSample(source, (x, y, z) => {
    const d2 = q.dist2(x, y, z);
    if (d2 > max2) max2 = d2;
    sum += Math.sqrt(d2);
    samples++;
  });
  return { samples, max: Math.sqrt(max2), mean: sum / samples, sum };
}

/** Two-sided sampled deviation between the original and the derived mesh (metres). */
export function twoSidedDeviation(original: MeshInput, derived: MeshInput): Deviation {
  const origBvh = new TriangleBvh(original);
  const derivedBvh = new TriangleBvh(derived);
  const od = oneDirection(original, derivedBvh);
  const dor = oneDirection(derived, origBvh);
  return {
    originalToDerived: { samples: od.samples, max: od.max, mean: od.mean },
    derivedToOriginal: { samples: dor.samples, max: dor.max, mean: dor.mean },
    max: Math.max(od.max, dor.max),
    mean: (od.sum + dor.sum) / (od.samples + dor.samples),
  };
}
