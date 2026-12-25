import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_TRAIN_CONFIG } from "../../../src/core/train.js";
import { MAX_DEMO_FILE_BYTES, cleanDemos, parseDemoFile, serializeDemoFile, trainOnDemos, type RecordedDemo } from "../../../src/sim/index.js";
import { REPO_ROOT, SAMPLE_3L2R, SAMPLE_SAME, readRepoText } from "./helpersDivergence.js";

/**
 * `npm run train:demos -- <file> [<file> ...] [--seed <integer>]`
 * (scripts/train-demos.ts). All runs go straight through tsx's CLI with the
 * current Node, except one through `npm run --silent`; without --silent npm
 * prints its own banner on stdout. They run concurrently in beforeAll.
 *
 * Good input: exit 0, empty stderr, one JSON document equal to trainOnDemos()
 * run in this process. Bad input: exit 1, empty stdout, one stderr line that
 * names the real cause, no stack trace.
 *
 * Trains only on the scripted sample files and tiny made-up demos, never on a
 * recording of a person.
 */

const TSX_CLI = join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const SCRIPT = "scripts/train-demos.ts";
const SPAWN_TIMEOUT_MS = 120_000;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function run(command: string, args: readonly string[], shell: boolean, env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, shell, windowsHide: true, env: { ...process.env, ...env } });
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

const runCli = (args: readonly string[], env?: Record<string, string>): Promise<RunResult> => run(process.execPath, [TSX_CLI, SCRIPT, ...args], false, env);

/** A demo that never closes the gripper is valid under every scheme. */
function openDemo(action: readonly [number, number, number], ticks: number): RecordedDemo {
  const state = [0.28, -0.04, 0.1, 0, 0.28, -0.04, 0.02, 0.28, 0.12];
  return {
    actions: Array.from({ length: ticks }, () => [...action]),
    states: Array.from({ length: ticks }, () => [...state]),
    finalStateHash: "0123456789abcdef",
    endReason: "finish",
  };
}
const IDLE_TICKS = 7;

/** sample-same with one recorded jaw state flipped: still a valid demo file, but it no longer fits its scheme. */
function editedSample(): string {
  const demos = sample(SAMPLE_SAME).map((d) => ({ ...d, states: d.states.map((s) => [...s]) }));
  expect(demos[2]!.states[4]![3]).toBe(0);
  demos[2]!.states[4]![3] = 1;
  return serializeDemoFile(demos, "hover-auto");
}

function demosIn(text: string): RecordedDemo[] {
  const parsed = parseDemoFile(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.demos;
}
const sample = (file: string): RecordedDemo[] => demosIn(readRepoText(file));

/** Four demos that differ from each other. */
const FIRST = [0.001, 0.002, 0.003, 0.004].map((dx) => openDemo([dx, 0, 0], 3));

const FILES = {
  "not-json.json": "this is { not json\n",
  "other-json.json": '{"hello":"world"}\n',
  // Three bytes per character: over the limit in bytes, not in characters. And not JSON.
  "oversized.json": "\u20ac".repeat(Math.ceil((MAX_DEMO_FILE_BYTES + 1) / 3)),
  "hover-auto.json": serializeDemoFile([openDemo([0.001, 0, 0], 3)], "hover-auto"),
  "fixed-low.json": serializeDemoFile([openDemo([0.001, 0, 0], 3)], "fixed-low"),
  "idle.json": serializeDemoFile([openDemo([0, 0, 0], IDLE_TICKS)], "hover-auto"),
  "no-demos.json": serializeDemoFile([], "hover-auto"),
  "edited.json": editedSample(),
  "first.json": serializeDemoFile(FIRST, "hover-auto"),
  "between.json": serializeDemoFile([openDemo([0, -0.001, 0], 3)], "hover-auto"),
  // FIRST[3] again, at another index and after a new demo.
  "later.json": serializeDemoFile([openDemo([0, 0.001, 0], 3), FIRST[3]!], "hover-auto"),
  "twice-inside.json": serializeDemoFile([FIRST[0]!, FIRST[0]!], "hover-auto"),
} as const;
type FileName = keyof typeof FILES;
const isFileName = (arg: string): arg is FileName => arg in FILES;

/**
 * Loaded into the command's process: writes READ_MARK to stderr when the
 * content of a file in `watched` is read. It shows that an oversized file is
 * refused without reading it.
 */
const READ_MARK = "[content was read]";
const WATCHED: readonly FileName[] = ["not-json.json", "oversized.json"];
const PROBE = `
const fs = require("node:fs");
const watched = ${JSON.stringify(WATCHED)};
for (const name of ["readFileSync", "openSync"]) {
  const original = fs[name];
  fs[name] = function (path, ...rest) {
    if (watched.some((w) => String(path).endsWith(w))) fs.writeSync(2, ${JSON.stringify(READ_MARK)});
    return original.call(this, path, ...rest);
  };
}
require("node:module").syncBuiltinESMExports();
`;

/** Bad input: arguments (a FileName stands for its path in the temporary folder) and what the message must say. */
const BAD: readonly (readonly [string, readonly string[], RegExp])[] = [
  ["no file", [], /no demo file given; usage: /],
  ["only a seed", ["--seed", "3"], /no demo file given; usage: /],
  ["unknown flag", [SAMPLE_SAME, "--epochs", "5"], /unknown flag "--epochs"/],
  ["--seed=3 (not a supported form)", [SAMPLE_SAME, "--seed=3"], /unknown flag "--seed=3"/],
  ["--seed without a value", [SAMPLE_SAME, "--seed"], /--seed needs a value/],
  ["--seed with a fraction", [SAMPLE_SAME, "--seed", "1.5"], /--seed must be an integer, got "1\.5"/],
  ["--seed with a word", [SAMPLE_SAME, "--seed", "one"], /--seed must be an integer, got "one"/],
  ["--seed with an empty string", [SAMPLE_SAME, "--seed", ""], /--seed must be an integer, got ""/],
  ["--seed with an unsafe integer", [SAMPLE_SAME, "--seed", "9007199254740992"], /--seed must be an integer, got "9007199254740992"/],
  ["--seed twice", [SAMPLE_SAME, "--seed", "1", "--seed", "1"], /--seed given twice/],
  ["missing file", ["missing.json"], /cannot read .*missing\.json \(ENOENT\)/],
  ["folder", ["src"], /src is not a file/],
  ["invalid JSON", ["not-json.json"], /not-json\.json: not valid JSON/],
  ["JSON that is not a demo file", ["other-json.json"], /other-json\.json: format: expected /],
  ["oversized file", ["oversized.json"], new RegExp(`oversized\\.json is \\d+ bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}`)],
  // Both files hold the same demo, so this also shows that the schemes are checked before repeated demos.
  ["different schemes", ["hover-auto.json", "fixed-low.json"], /different schemes: .*hover-auto\.json "hover-auto", .*fixed-low\.json "fixed-low"/],
  ["only idle ticks", ["idle.json"], new RegExp(`no samples left \\(${IDLE_TICKS} ticks: 0 automatic, ${IDLE_TICKS} idle\\)`)],
  ["a file without demos", ["no-demos.json"], /no demos/],
  // After a good file, so the message must name the right one.
  ["edited gripper_closed", [SAMPLE_SAME, "edited.json"], /edited\.json: demos\[2\] tick 4: recorded gripper_closed is 1, but scheme "hover-auto" gives 0/],
  ["the same file twice", [SAMPLE_SAME, SAMPLE_SAME], /^train-demos: bench\/prototype\/sample-same\.demos\.json: demos\[0\] is the same demo as demos\[0\] in bench\/prototype\/sample-same\.demos\.json; each demo may be used only once\s*$/],
  // Two different paths, so the check compares content.
  ["one demo repeated in a second file", ["first.json", "later.json"], /later\.json: demos\[1\] is the same demo as demos\[3\] in .*first\.json; each demo may be used only once/],
  ["one demo repeated two files later", ["first.json", "between.json", "later.json"], /later\.json: demos\[1\] is the same demo as demos\[3\] in .*first\.json; each demo may be used only once/],
];

const SEED = -7;
let tmp = "";
const inTmp = (arg: string): string => (isFileName(arg) || arg === "missing.json" ? join(tmp, arg) : arg);
const results = new Map<string, RunResult>();

function get(name: string): RunResult {
  const r = results.get(name);
  if (r === undefined) throw new Error(`no result for ${name}`);
  return r;
}

beforeAll(async () => {
  expect(existsSync(TSX_CLI)).toBe(true);
  tmp = mkdtempSync(join(tmpdir(), "five-demos-train-cli-"));
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(tmp, name), text);
  const probe = join(tmp, "probe.cjs");
  writeFileSync(probe, PROBE);
  const probed = { NODE_OPTIONS: `--require "${probe.replaceAll("\\", "/")}"` };

  const jobs: [string, Promise<RunResult>][] = [
    ["one file", runCli([SAMPLE_SAME])],
    ["two files", runCli([SAMPLE_3L2R, SAMPLE_SAME])],
    ["equal demos inside one file", runCli([inTmp("twice-inside.json")])],
    ["seed", runCli(["--seed", String(SEED), SAMPLE_SAME])],
    // Through npm itself (shell needed for npm.cmd on Windows). The path has no spaces.
    ["npm", run("npm", ["run", "--silent", "train:demos", "--", SAMPLE_SAME, "--seed", String(SEED)], true)],
    ["probe: small file", runCli([inTmp("not-json.json")], probed)],
    ["probe: oversized file", runCli([inTmp("oversized.json")], probed)],
    ...BAD.map(([name, args]): [string, Promise<RunResult>] => [name, runCli(args.map(inTmp))]),
  ];
  const settled = await Promise.all(jobs.map(([, p]) => p));
  jobs.forEach(([name], i) => results.set(name, settled[i]!));
}, SPAWN_TIMEOUT_MS * 2);

afterAll(() => {
  if (tmp !== "") rmSync(tmp, { recursive: true, force: true });
});

describe("train:demos on valid files", () => {
  it.each([
    ["one file", [SAMPLE_SAME], DEFAULT_TRAIN_CONFIG.seed, 800],
    ["two files", [SAMPLE_3L2R, SAMPLE_SAME], DEFAULT_TRAIN_CONFIG.seed, 286],
    // Allowed on purpose: only a repeat across files is refused.
    ["equal demos inside one file", ["twice-inside.json"], DEFAULT_TRAIN_CONFIG.seed, 4000],
    ["seed", [SAMPLE_SAME], SEED, 800],
    ["npm", [SAMPLE_SAME], SEED, 800],
  ] as const)("%s: exit 0, empty stderr, one JSON document equal to trainOnDemos in this process", (name, files, seed, epochs) => {
    const r = get(name);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const settings = { hidden: [64, 64], epochs, batchSize: 64, learningRate: 0.002, seed };
    const { counts, fit } = trainOnDemos(files.flatMap((f) => (isFileName(f) ? demosIn(FILES[f]) : sample(f))), "hover-auto", settings);
    // JSON.parse rejects anything after the first document.
    expect(JSON.parse(r.stdout)).toStrictEqual({ files: files.map(inTmp), scheme: "hover-auto", settings, counts, fit });
  }, SPAWN_TIMEOUT_MS);

  it("the seed changes the result", () => {
    expect((JSON.parse(get("seed").stdout) as { fit: unknown }).fit).not.toEqual((JSON.parse(get("one file").stdout) as { fit: unknown }).fit);
  });
});

describe("train:demos on bad input", () => {
  it("the files that should fail for one reason are otherwise fine", () => {
    const kept = { "hover-auto.json": 3, "fixed-low.json": 3, "first.json": 12, "between.json": 3, "later.json": 6, "twice-inside.json": 6 };
    for (const [name, count] of Object.entries(kept)) {
      const parsed = parseDemoFile(FILES[name as FileName]);
      if (!parsed.ok) throw new Error(parsed.error);
      expect(cleanDemos(parsed.demos, parsed.scheme).counts.kept, name).toBe(count);
    }
    for (const name of ["idle.json", "no-demos.json", "edited.json"] as const) expect(parseDemoFile(FILES[name]).ok).toBe(true);
    expect(FILES["oversized.json"].length).toBeLessThan(MAX_DEMO_FILE_BYTES);
  });

  it.each(BAD)("%s: exit 1, empty stdout, one stderr line with the cause", (name, _args, cause) => {
    const r = get(name);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^train-demos: [^\r\n]+\r?\n$/);
    expect(r.stderr).toMatch(cause);
    expect(r.stderr).not.toMatch(/\sat .*:\d+:\d+/);
  });

  it("checks the size before it reads the content", () => {
    expect(get("probe: small file").stderr).toContain(READ_MARK); // the probe works
    expect(get("probe: oversized file").stderr).not.toContain(READ_MARK);
    expect(get("probe: oversized file").stderr).toBe(get("oversized file").stderr);
  });
});
