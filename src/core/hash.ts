/**
 * Content hash for numeric state (weights, trajectories), used by the golden
 * and determinism tests. Two independent 32-bit FNV-1a lanes over the raw
 * little-endian bytes of each float64 give a 64-bit hex digest. Not
 * cryptographic; it only has to change when any bit changes.
 */
export function hashFloat64(...arrays: Float64Array[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  const view = new DataView(new ArrayBuffer(8));
  for (const arr of arrays) {
    // Mix in the length so [a] + [b, c] differs from [a, b] + [c].
    view.setUint32(0, arr.length, true);
    for (let k = 0; k < 4; k++) {
      const byte = view.getUint8(k);
      h1 = Math.imul(h1 ^ byte, 0x01000193);
      h2 = Math.imul(h2 ^ byte, 0x01000193);
    }
    for (let i = 0; i < arr.length; i++) {
      view.setFloat64(0, arr[i]!, true);
      for (let k = 0; k < 8; k++) {
        const byte = view.getUint8(k);
        h1 = Math.imul(h1 ^ byte, 0x01000193);
        h2 = Math.imul(h2 ^ (byte ^ 0x5a), 0x01000193);
      }
    }
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}
