import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { divergenceReport, parseDemoFile } from "../../../src/sim/index.js";
import { REPO_ROOT, SAMPLE_3L2R, SAMPLE_SAME, readRepoText, repoPath } from "./helpersDivergence.js";

/**
 * QA (spike task 2, employee B): `npm run divergence -- <demos.json>`
 * (scripts/divergence.ts).
 *
 * Seven runs go straight through tsx's CLI with the current Node
 * (no npm overhead) and one goes through `npm run --silent divergence` to
 * prove the npm script itself works. All eight run concurrently in
 * beforeAll to keep the added `npm test` time small.
 *
 * Acceptance: a valid file prints ONE JSON document whose numbers equal
 * divergenceReport(parseDemoFile(text).demos) computed in-process (the same
 * shared function the in-page report uses), exit 0; invalid input exits 1
 * with exactly one non-empty stderr line, no stack trace and no JSON on
 * stdout.
 */

const TSX_CLI = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SCRIPT = "scripts/divergence.ts";
const SPAWN_TIMEOUT_MS = 60_000;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: readonly string[], shell: boolean): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, shell, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out: ${command} ${args.join(" ")}`));
    }, SPAWN_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

function runCli(...args: string[]): Promise<RunResult> {
  return run(process.execPath, [TSX_CLI, SCRIPT, ...args], false);
}

let tmp = "";
const results = new Map<string, RunResult>();

const INVALID_CASES = ["no-args", "missing-file", "non-json", "version-2", "proto-key", "root-array"] as const;
type InvalidCase = (typeof INVALID_CASES)[number];

beforeAll(async () => {
  expect(existsSync(TSX_CLI)).toBe(true);
  tmp = mkdtempSync(join(tmpdir(), "five-demos-qa-b-cli-"));
  const valid = readRepoText(SAMPLE_SAME);
  expect(valid).toContain('"version":1,');
  const files: Record<Exclude<InvalidCase, "no-args" | "missing-file">, string> = {
    "non-json": "this is { not json\n",
    "version-2": valid.replace('"version":1,', '"version":2,'),
    "proto-key": valid.replace(/^\{/, '{"__proto__":{"polluted":true},'),
    "root-array": "[]\n",
  };
  const paths: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    const p = join(tmp, `${name}.demos.json`);
    writeFileSync(p, text);
    paths[name] = p;
  }
  const jobs: [string, Promise<RunResult>][] = [
    ["valid-3l2r", runCli(SAMPLE_3L2R)],
    // Through npm itself (shell needed for npm.cmd on Windows). The path has no spaces.
    ["npm-same", run("npm", ["run", "--silent", "divergence", "--", SAMPLE_SAME], true)],
    ["no-args", runCli()],
    ["missing-file", runCli(join(tmp, "does-not-exist.demos.json"))],
    ["non-json", runCli(paths["non-json"]!)],
    ["version-2", runCli(paths["version-2"]!)],
    ["proto-key", runCli(paths["proto-key"]!)],
    ["root-array", runCli(paths["root-array"]!)],
  ];
  const settled = await Promise.all(jobs.map(([, p]) => p));
  jobs.forEach(([name], i) => results.set(name, settled[i]!));
}, SPAWN_TIMEOUT_MS * 2);

afterAll(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

function get(name: string): RunResult {
  const r = results.get(name);
  if (r === undefined) throw new Error(`no result for ${name}`);
  return r;
}

function expectedReport(repoRelative: string): unknown {
  const parsed = parseDemoFile(readRepoText(repoRelative));
  if (!parsed.ok) throw new Error(`sample did not parse: ${parsed.error}`);
  // JSON round trip: the CLI prints JSON, so compare like with like (doubles round-trip exactly).
  return JSON.parse(JSON.stringify(divergenceReport(parsed.demos)));
}

describe("divergence CLI on valid files", () => {
  it("tsx scripts/divergence.ts <sample-3left2right>: exit 0, one JSON document equal to the in-process divergenceReport", () => {
    const r = get("valid-3l2r");
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as {
      pairs: { a: number; b: number; distance: number | null; divergent: boolean }[];
      divergentPairs: number;
      divergentFraction: number;
      demosOutsideLargestGroup: number;
      thresholdMetres: number;
    };
    expect(out).toEqual(expectedReport(SAMPLE_3L2R));
    // And the numbers the brief names, explicitly.
    expect(out.pairs.length).toBe(10);
    expect(out.divergentPairs).toBe(6);
    expect(out.divergentFraction).toBe(0.6);
    expect(out.demosOutsideLargestGroup).toBe(2);
    expect(out.thresholdMetres).toBe(0.03);
    for (const p of out.pairs) expect(typeof p.distance === "number" && Number.isFinite(p.distance)).toBe(true);
  });

  it("the printed JSON carries demosWithMissingPhase and missingPhaseDemos (after demosOutsideLargestGroup), equal to the in-process report", () => {
    for (const [name, file] of [
      ["valid-3l2r", SAMPLE_3L2R],
      ["npm-same", SAMPLE_SAME],
    ] as const) {
      const r = get(name);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout) as Record<string, unknown>;
      const expected = expectedReport(file) as Record<string, unknown>;
      expect(out).toHaveProperty("demosWithMissingPhase");
      expect(out).toHaveProperty("missingPhaseDemos");
      expect(out.demosWithMissingPhase).toBe(expected.demosWithMissingPhase);
      expect(out.missingPhaseDemos).toEqual(expected.missingPhaseDemos);
      expect(out.demosWithMissingPhase).toBe(0);
      expect(out.missingPhaseDemos).toEqual([]);
      const keys = Object.keys(out);
      const i = keys.indexOf("demosOutsideLargestGroup");
      expect(keys.slice(i, i + 3)).toEqual(["demosOutsideLargestGroup", "demosWithMissingPhase", "missingPhaseDemos"]);
    }
    const lr = JSON.parse(get("valid-3l2r").stdout) as { divergentPairs: number; demosOutsideLargestGroup: number };
    expect(lr.divergentPairs).toBe(6);
    expect(lr.demosOutsideLargestGroup).toBe(2);
  });

  it("npm run --silent divergence -- <sample-same>: exit 0, pure JSON equal to the in-process report (0/10)", () => {
    const r = get("npm-same");
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout) as { divergentPairs: number; demosOutsideLargestGroup: number };
    expect(out).toEqual(expectedReport(SAMPLE_SAME));
    expect(out.divergentPairs).toBe(0);
    expect(out.demosOutsideLargestGroup).toBe(0);
  });
});

describe("divergence CLI on invalid input", () => {
  it.each(INVALID_CASES)("%s: exit 1, exactly one non-empty stderr line, no stack trace, no JSON on stdout", (name) => {
    const r = get(name);
    expect(r.code).toBe(1);
    expect(r.stdout.trim()).toBe("");
    const lines = r.stderr.replace(/\r?\n$/, "").split(/\r?\n/);
    expect(lines.length).toBe(1);
    expect(lines[0]!.trim().length).toBeGreaterThan(0);
    expect(r.stderr).not.toMatch(/^\s+at /m);
    expect(r.stderr).toMatch(/^divergence: /);
  });

  it("the messages name the problem", () => {
    expect(get("no-args").stderr).toMatch(/usage/i);
    expect(get("missing-file").stderr).toMatch(/cannot read .*ENOENT/);
    expect(get("version-2").stderr).toMatch(/version/);
    expect(get("proto-key").stderr).toMatch(/__proto__/);
    expect(get("root-array").stderr).toMatch(/array/);
    expect(get("non-json").stderr).toMatch(/JSON/i);
    // The sample path used by the tests exists, so the failures above are about the inputs.
    expect(existsSync(repoPath(SAMPLE_SAME))).toBe(true);
  });
});
