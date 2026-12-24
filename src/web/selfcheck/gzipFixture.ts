/**
 * A small gzip file and the bytes it must decode to. The preview server sends
 * the .gz meshes already inflated, so loading the page does not exercise
 * DecompressionStream; decoding this fixture does.
 */
const GZIP_BASE64 =
  "H4sIAAAAAAAC/4XUuW1EQQwD0HyrYAEORueMFBvbybfxAV/wBcPVL8YFmDkjPkrX8/vA/fH8+oHH3/MND+fP59f7cYen8+XAaIzL9d+INIREtLFIxBo6ScYb" +
  "6SQTDdEgoWyoJAnNhrmR0GqEKAlVY2qxGkdDxqBt77rNWOOiDZnKWpdduxQrXnzrOOteomE2WfuSDR/F+pfZ8BImIJtgGTOQauQKpqCjsbiCSqM06e63wkhn" +
  "DGp7tZLMQX3jL2UQuq8gkt6B5l5JTEahsyGVi1no+ptTMAythrotpmFj745zmDS0ZjEP04bpTPqMrGFRxjzMG1Y2mIdFw3XRy7B9GZnBPGw2YmQwD9u34Wsy" +
  "D6tGlEldbkWc36AOBgAA";

export function gzipFixture(): Uint8Array {
  return Uint8Array.from(atob(GZIP_BASE64), (c) => c.charCodeAt(0));
}

export function gzipFixtureExpected(): Uint8Array {
  let text = "";
  for (let i = 0; i < 40; i++) text += `Five Demos gzip fixture, line ${i}: ${i * i * i}\n`;
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}
