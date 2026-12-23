/**
 * Mesh utilities for the web-asset generator (scripts/build-web-assets.ts).
 *
 * Deterministic: integer arithmetic and + - * / with Math.round/floor/abs
 * only, fixed iteration order, no Math.random, no clock. Coordinates are in
 * metres (the Menagerie SO-101 STL files are in metres; the generator prints
 * every bounding box).
 */

/** An indexed triangle mesh. positions holds x, y, z per vertex (float32 values). */
export interface IndexedMesh {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
}

/** Parses a binary STL into a triangle soup: 9 float32 per triangle (normals are ignored). */
export function parseBinaryStl(bytes: Uint8Array, label: string): Float32Array {
  if (bytes.length < 84) throw new Error(`${label}: STL shorter than 84 bytes.`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(80, true);
  if (bytes.length !== 84 + 50 * count) {
    throw new Error(`${label}: binary STL size ${bytes.length} does not match ${count} triangles.`);
  }
  const soup = new Float32Array(9 * count);
  for (let t = 0; t < count; t++) {
    const base = 84 + 50 * t + 12; // skip the facet normal
    for (let k = 0; k < 9; k++) soup[9 * t + k] = view.getFloat32(base + 4 * k, true);
  }
  return soup;
}

/**
 * Welds a triangle soup into an indexed mesh by exact float32 bit patterns.
 * Vertices are numbered in order of first occurrence.
 */
export function weldSoup(soup: Float32Array): IndexedMesh {
  const bits = new Uint32Array(soup.buffer, soup.byteOffset, soup.length);
  const ids = new Map<string, number>();
  const pos: number[] = [];
  const count = soup.length / 9;
  const indices = new Uint32Array(3 * count);
  for (let c = 0; c < 3 * count; c++) {
    const key = `${bits[3 * c]!},${bits[3 * c + 1]!},${bits[3 * c + 2]!}`;
    let id = ids.get(key);
    if (id === undefined) {
      id = pos.length / 3;
      ids.set(key, id);
      pos.push(soup[3 * c]!, soup[3 * c + 1]!, soup[3 * c + 2]!);
    }
    indices[c] = id;
  }
  return { positions: Float32Array.from(pos), indices };
}

/** Axis-aligned bounding box of the vertices referenced by the mesh's faces. */
export function boundingBox(mesh: IndexedMesh): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.indices.length; i++) {
    const v = mesh.indices[i]!;
    for (let c = 0; c < 3; c++) {
      const x = mesh.positions[3 * v + c]!;
      if (x < min[c]!) min[c] = x;
      if (x > max[c]!) max[c] = x;
    }
  }
  return { min, max };
}

/**
 * A mesh on an integer grid: coordinate = grid[i] / unitsPerMetre. Faces are
 * 0-based vertex indices.
 */
export interface GridMesh {
  readonly grid: Int32Array;
  readonly indices: Uint32Array;
  readonly unitsPerMetre: number;
}

/**
 * Snaps every vertex to the grid round(x * unitsPerMetre / step) * step (in
 * grid units), merges vertices that land on the same grid point, drops faces
 * that become degenerate (two equal corners or an exactly zero integer cross
 * product) and unreferenced vertices. Faces keep their order and winding;
 * vertices are numbered in order of first use.
 */
export function quantise(mesh: IndexedMesh, unitsPerMetre: number, step: number): GridMesh {
  const nv = mesh.positions.length / 3;
  const snapped = new Int32Array(3 * nv);
  for (let i = 0; i < 3 * nv; i++) {
    const k = Math.round((mesh.positions[i]! * unitsPerMetre) / step) * step;
    if (!Number.isFinite(k) || Math.abs(k) > 1e9) throw new Error(`quantise: coordinate ${mesh.positions[i]} out of range.`);
    snapped[i] = k;
  }
  const ids = new Map<string, number>();
  const remap = new Int32Array(nv).fill(-1);
  for (let v = 0; v < nv; v++) {
    const key = `${snapped[3 * v]!},${snapped[3 * v + 1]!},${snapped[3 * v + 2]!}`;
    const id = ids.get(key);
    if (id === undefined) {
      ids.set(key, v);
      remap[v] = v;
    } else {
      remap[v] = id;
    }
  }
  const faces: number[] = [];
  for (let f = 0; f < mesh.indices.length; f += 3) {
    const a = remap[mesh.indices[f]!]!;
    const b = remap[mesh.indices[f + 1]!]!;
    const c = remap[mesh.indices[f + 2]!]!;
    if (a === b || b === c || a === c) continue;
    if (integerCrossIsZero(snapped, a, b, c)) continue;
    faces.push(a, b, c);
  }
  // Renumber in order of first use.
  const order = new Int32Array(nv).fill(-1);
  const grid: number[] = [];
  const indices = new Uint32Array(faces.length);
  for (let i = 0; i < faces.length; i++) {
    const v = faces[i]!;
    if (order[v] === -1) {
      order[v] = grid.length / 3;
      grid.push(snapped[3 * v]!, snapped[3 * v + 1]!, snapped[3 * v + 2]!);
    }
    indices[i] = order[v]!;
  }
  return { grid: Int32Array.from(grid), indices, unitsPerMetre };
}

function integerCrossIsZero(p: Int32Array, a: number, b: number, c: number): boolean {
  const ux = p[3 * b]! - p[3 * a]!;
  const uy = p[3 * b + 1]! - p[3 * a + 1]!;
  const uz = p[3 * b + 2]! - p[3 * a + 2]!;
  const vx = p[3 * c]! - p[3 * a]!;
  const vy = p[3 * c + 1]! - p[3 * a + 1]!;
  const vz = p[3 * c + 2]! - p[3 * a + 2]!;
  // |components| < 2^31, products < 2^62: exact in float64 only below 2^53,
  // so the generator keeps grid coordinates below 2^26 (asserted by callers).
  return uy * vz - uz * vy === 0 && uz * vx - ux * vz === 0 && ux * vy - uy * vx === 0;
}

/** Applies a vertex permutation: newIndex = remap[oldIndex]; vertex count is unchanged. */
export function remapGridMesh(mesh: GridMesh, remap: Uint32Array, indices: Uint32Array): GridMesh {
  const nv = mesh.grid.length / 3;
  const grid = new Int32Array(3 * nv);
  for (let v = 0; v < nv; v++) {
    const to = remap[v]!;
    grid[3 * to] = mesh.grid[3 * v]!;
    grid[3 * to + 1] = mesh.grid[3 * v + 1]!;
    grid[3 * to + 2] = mesh.grid[3 * v + 2]!;
  }
  return { grid, indices, unitsPerMetre: mesh.unitsPerMetre };
}

/**
 * Prints an integer count of 1/unitsPerMetre as a decimal number of metres
 * using integer arithmetic only: no trailing zeros, no leading "0" before
 * the point when leadingZero is false, "0" for zero. unitsPerMetre must be a
 * power of ten.
 */
export function formatGrid(k: number, unitsPerMetre: number, digits: number, leadingZero: boolean): string {
  if (k === 0) return "0";
  const neg = k < 0;
  const a = neg ? -k : k;
  const whole = Math.floor(a / unitsPerMetre);
  let frac = String(a - whole * unitsPerMetre).padStart(digits, "0");
  let end = frac.length;
  while (end > 0 && frac.charCodeAt(end - 1) === 48) end--;
  frac = frac.slice(0, end);
  let s = whole === 0 && !leadingZero && frac.length > 0 ? "" : String(whole);
  if (frac.length > 0) s += "." + frac;
  return (neg ? "-" : "") + s;
}

/** Float32 positions of a grid mesh, computed as fround(k / unitsPerMetre). */
export function gridPositions(mesh: GridMesh): Float32Array {
  const out = new Float32Array(mesh.grid.length);
  for (let i = 0; i < mesh.grid.length; i++) out[i] = mesh.grid[i]! / mesh.unitsPerMetre;
  return out;
}

/**
 * Wavefront OBJ text, LF endings, laid out for small gzip output:
 * - each vertex is written as "v x y z" just before the first face that uses
 *   it (vertices must be numbered in order of first use, which meshoptimizer's
 *   reorderMesh guarantees);
 * - faces are "f a b c" with NEGATIVE indices relative to the number of
 *   vertices written so far (-1 = the last vertex written), so a
 *   vertex-cache-ordered index stream becomes small, repetitive numbers.
 * Coordinates are printed from the integer grid with formatGrid, keeping the
 * leading zero ("0.01234").
 */
export function encodeObj(mesh: GridMesh, digits: number): string {
  const parts: string[] = [];
  const u = mesh.unitsPerMetre;
  const g = mesh.grid;
  let written = 0;
  for (let f = 0; f < mesh.indices.length; f += 3) {
    for (let k = 0; k < 3; k++) {
      const v = mesh.indices[f + k]!;
      if (v > written) throw new Error("encodeObj: vertices are not numbered in order of first use.");
      if (v === written) {
        parts.push(
          `v ${formatGrid(g[3 * v]!, u, digits, true)} ${formatGrid(g[3 * v + 1]!, u, digits, true)} ${formatGrid(g[3 * v + 2]!, u, digits, true)}\n`,
        );
        written++;
      }
    }
    parts.push(`f ${mesh.indices[f]! - written} ${mesh.indices[f + 1]! - written} ${mesh.indices[f + 2]! - written}\n`);
  }
  if (written !== g.length / 3) throw new Error("encodeObj: the mesh has unreferenced vertices.");
  return parts.join("");
}

/**
 * Parses the OBJ subset written by encodeObj back into float32 positions:
 * "v" lines with three coordinates, "f" lines with three indices, where an
 * index i < 0 means (vertices read so far) + i and i > 0 means i - 1, as in
 * the OBJ specification and tinyobjloader. Each decimal is parsed to the
 * nearest float64 and then rounded to float32. The generator separately
 * checks that MuJoCo compiles these files to exactly the same vertices and
 * faces as binary STL files holding these float32 values.
 */
export function decodeObj(text: string, label: string): IndexedMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length === 0) continue;
    const t = line.split(" ");
    if (t.length !== 4) throw new Error(`${label}: line ${i + 1} is not "v x y z" or "f a b c".`);
    if (t[0] === "v") {
      for (let c = 1; c <= 3; c++) {
        const x = Math.fround(Number(t[c]));
        if (!Number.isFinite(x)) throw new Error(`${label}: non-finite coordinate on line ${i + 1}.`);
        pos.push(x);
      }
    } else if (t[0] === "f") {
      const nv = pos.length / 3;
      for (let c = 1; c <= 3; c++) {
        const k = Number(t[c]);
        if (!Number.isInteger(k) || k === 0) throw new Error(`${label}: bad face index on line ${i + 1}.`);
        const v = k < 0 ? nv + k : k - 1;
        if (v < 0 || v >= nv) throw new Error(`${label}: face index out of range on line ${i + 1}.`);
        idx.push(v);
      }
    } else {
      throw new Error(`${label}: unexpected OBJ record "${t[0]}" on line ${i + 1}.`);
    }
  }
  return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
}

/** Binary STL (zero normals, zero attribute bytes, 80-byte zero header) of an indexed mesh. */
export function encodeBinaryStl(positions: Float32Array, indices: Uint32Array): Uint8Array {
  const count = indices.length / 3;
  const out = new Uint8Array(84 + 50 * count);
  const view = new DataView(out.buffer);
  view.setUint32(80, count, true);
  for (let t = 0; t < count; t++) {
    const base = 84 + 50 * t + 12;
    for (let k = 0; k < 3; k++) {
      const v = indices[3 * t + k]!;
      for (let c = 0; c < 3; c++) view.setFloat32(base + 12 * k + 4 * c, positions[3 * v + c]!, true);
    }
  }
  return out;
}

/** Legacy MuJoCo .msh: int32 nvertex, nnormal (0), ntexcoord (0), nface; float32 vertices; int32 faces. */
export function encodeMsh(positions: Float32Array, indices: Uint32Array): Uint8Array {
  const nv = positions.length / 3;
  const nf = indices.length / 3;
  const out = new Uint8Array(16 + 12 * nv + 12 * nf);
  const view = new DataView(out.buffer);
  view.setInt32(0, nv, true);
  view.setInt32(4, 0, true);
  view.setInt32(8, 0, true);
  view.setInt32(12, nf, true);
  let o = 16;
  for (let i = 0; i < positions.length; i++, o += 4) view.setFloat32(o, positions[i]!, true);
  for (let i = 0; i < indices.length; i++, o += 4) view.setInt32(o, indices[i]!, true);
  return out;
}

export interface FaceCheck {
  readonly nonFinite: number;
  readonly degenerate: number;
}

/**
 * Counts non-finite coordinates and zero-area faces. A face is zero-area when
 * the cross product of its edges, evaluated in float32 arithmetic (every
 * intermediate rounded with Math.fround), has squared length 0.
 */
export function checkFaces(mesh: IndexedMesh): FaceCheck {
  let nonFinite = 0;
  for (let i = 0; i < mesh.positions.length; i++) if (!Number.isFinite(mesh.positions[i]!)) nonFinite++;
  let degenerate = 0;
  const f = Math.fround;
  const p = mesh.positions;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const a = 3 * mesh.indices[t]!;
    const b = 3 * mesh.indices[t + 1]!;
    const c = 3 * mesh.indices[t + 2]!;
    const ux = f(p[b]! - p[a]!);
    const uy = f(p[b + 1]! - p[a + 1]!);
    const uz = f(p[b + 2]! - p[a + 2]!);
    const vx = f(p[c]! - p[a]!);
    const vy = f(p[c + 1]! - p[a + 1]!);
    const vz = f(p[c + 2]! - p[a + 2]!);
    const cx = f(f(uy * vz) - f(uz * vy));
    const cy = f(f(uz * vx) - f(ux * vz));
    const cz = f(f(ux * vy) - f(uy * vx));
    const len2 = f(f(f(cx * cx) + f(cy * cy)) + f(cz * cz));
    if (!(len2 > 0)) degenerate++;
  }
  return { nonFinite, degenerate };
}
