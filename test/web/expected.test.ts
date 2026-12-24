import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { readPrototypeSceneFiles, readSpikeSceneFiles } from "../../src/sim/nodeAssets.js";
import { loadMujoco, parseDemoFile } from "../../src/sim/index.js";
import * as expected from "../../src/web/selfcheck/expected.js";
import { runGoldens } from "../../src/web/selfcheck/goldens.js";
import { gzipFixture, gzipFixtureExpected } from "../../src/web/selfcheck/gzipFixture.js";
import { DEMO_FILE_NAMES, DEMOS_PER_FILE, GOLDEN_IDS, type GoldenResult } from "../../src/web/selfcheck/report.js";

/**
 * Recomputes in Node every value the browser self-check expects, with the
 * code the page's worker runs. This is the only runGoldens() call in the test
 * suite: it takes several seconds.
 */

const GOLDENS_TIMEOUT_MS = 300_000;

const url = (repoRelative: string): URL => new URL(`../../${repoRelative}`, import.meta.url);
const demoText = (name: string): string => readFileSync(url(`bench/prototype/${name}.demos.json`), "utf8");

/** "<file>:<index>" -> finalStateHash, read from the committed demo files. */
const demoHashes = new Map<string, string>();
for (const name of DEMO_FILE_NAMES) {
  const parsed = parseDemoFile(demoText(name));
  if (!parsed.ok) throw new Error(`${name}: ${parsed.error}`);
  parsed.demos.forEach((d, i) => demoHashes.set(`${name}:${i}`, d.finalStateHash));
}

describe("expected values of the browser self-check, recomputed in Node", () => {
  let results: GoldenResult[] = [];

  beforeAll(async () => {
    results = await runGoldens(
      {
        mujoco: loadMujoco,
        spikeFiles: async () => readSpikeSceneFiles("web"),
        prototypeFiles: async () => readPrototypeSceneFiles(),
        demoText: async (name) => demoText(name),
      },
      () => undefined,
    );
  }, GOLDENS_TIMEOUT_MS);

  it("computes exactly the 32 goldens, in order", () => {
    expect(GOLDEN_IDS).toHaveLength(32);
    expect(results.map((g) => g.id)).toEqual(GOLDEN_IDS);
  });

  it("every value passes", () => {
    const wrong = results
      .filter((g) => g.status !== "pass" || g.actual !== g.expected)
      .map((g) => `${g.id} (${g.label}): ${g.status}, expected ${g.expected}, actual ${g.actual ?? "none"}, ${g.reason}`);
    expect(wrong).toEqual([]);
  });

  it("the demos are compared with the finalStateHash values of the committed files", () => {
    expect(demoHashes.size).toBe(DEMO_FILE_NAMES.length * DEMOS_PER_FILE);
    for (const [key, hash] of demoHashes) {
      expect(results.find((g) => g.id === `demo:${key}`)?.expected, `demo:${key}`).toBe(hash);
    }
  });
});

describe("expected.ts", () => {
  it("holds the values recorded for the existing scenes and the toy task", () => {
    expect(expected.SPIKE_RESET_HASH).toBe("5ead5bac00f8a5a2");
    expect(expected.SPIKE_STEPS).toBe(1000);
    expect(expected.SPIKE_1000_HASH).toBe("d6c4008b2c70fca5");
    expect(expected.HOME_HASH).toBe("1808baf5708e8723");
    expect(expected.TOY_DATASET_HASH).toBe("1b0700036b1e2ba1");
    expect(expected.TOY_WEIGHTS_HASH).toBe("f4248fb528d709b3");
  });

  it("lists the detExp cases of test/detmath.test.ts", () => {
    const source = readFileSync(url("test/detmath.test.ts"), "utf8");
    const bits = [...source.matchAll(/"([0-9a-f]{16})"/g)].map((m) => m[1]);
    expect(bits).toHaveLength(10);
    expect(expected.DETEXP_CASES.map((c) => c[1])).toEqual(bits);
    expect(source.includes(`[${expected.DETEXP_CASES.map((c) => c[0]).join(", ")}]`), "the same inputs in the same order").toBe(true);
  });

  it("no finalStateHash is copied into src/web/selfcheck", () => {
    for (const file of readdirSync(url("src/web/selfcheck/"))) {
      const text = readFileSync(url(`src/web/selfcheck/${file}`), "utf8");
      const copied = [...demoHashes].filter(([, hash]) => text.includes(hash)).map(([key]) => key);
      expect(copied, `${file} holds the final state hash of these demos`).toEqual([]);
    }
  });
});

it("the embedded gzip fixture decodes to its expected bytes", () => {
  expect(Buffer.from(gunzipSync(gzipFixture())).equals(gzipFixtureExpected())).toBe(true);
});
