/**
 * Trains a policy on recorded demos and reports how well it fits them.
 *
 *   npm run train:demos -- <demos.json> [<demos.json> ...] [--seed <integer>]
 *
 * (In PowerShell call npm.cmd; plain npm drops the flag there.)
 *
 * Reads demo files exported by the prototype, validates them with the same
 * parser the browser uses (parseDemoFile), and runs trainOnDemos on all their
 * demos together, in the order given. Every setting except the seed comes from
 * demoTrainConfig: about 4,000 weight updates, so the number of epochs depends
 * on the samples left after cleaning. Seeds repeat every 2^32, so 4294967297
 * trains the same policy as 1. Prints one JSON document on stdout, with the
 * settings that were used; exit 0.
 *
 * The fit is measured on the training samples. It is not a test of whether the
 * policy completes the task.
 *
 * On bad arguments, a missing, oversized or invalid file, files with different
 * schemes, a demo that is also in an earlier file (exports from one session
 * overlap), or demos that leave no samples, it prints ONE line to stderr and
 * exits 1, never a stack trace. The file size is checked before it is read.
 */
import { readFileSync, statSync } from "node:fs";
import { DEFAULT_TRAIN_CONFIG } from "../src/core/train.js";
import {
  MAX_DEMO_FILE_BYTES,
  classifyDemos,
  cleanDemos,
  demoTrainConfig,
  parseDemoFile,
  trainOnDemos,
  type ParsedDemoFile,
} from "../src/sim/index.js";

const USAGE = "usage: npm run train:demos -- <demos.json> [<demos.json> ...] [--seed <integer>]";

function die(message: string): never {
  process.stderr.write(`train-demos: ${message.replace(/\s+/g, " ").trim()}\n`);
  process.exit(1);
}

function parseArgs(args: readonly string[]): { files: string[]; seed: number } {
  const files: string[] = [];
  let seed: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--seed") {
      if (seed !== undefined) die("--seed given twice");
      const value = args[++i];
      if (value === undefined) die(`--seed needs a value; ${USAGE}`);
      seed = Number(value);
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(seed)) die(`--seed must be an integer, got "${value}"`);
    } else if (arg.startsWith("-")) {
      die(`unknown flag "${arg}"; ${USAGE}`);
    } else {
      files.push(arg);
    }
  }
  if (files.length === 0) die(`no demo file given; ${USAGE}`);
  return { files, seed: seed ?? DEFAULT_TRAIN_CONFIG.seed };
}

function readDemoFile(path: string): ParsedDemoFile {
  let text: string;
  try {
    const st = statSync(path);
    if (!st.isFile()) die(`${path} is not a file`);
    if (st.size > MAX_DEMO_FILE_BYTES) die(`${path} is ${st.size} bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}`);
    text = readFileSync(path, "utf8");
  } catch (err) {
    die(`cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const parsed = parseDemoFile(text);
  if (!parsed.ok) die(`${path}: ${parsed.error}`);
  try {
    // Checked per file, so that an error names the file and its own demo index.
    classifyDemos(parsed.demos, parsed.scheme);
  } catch (err) {
    die(`${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsed;
}

/**
 * Refuses a demo that an earlier file already holds: training on it twice would
 * double its weight and count its gripper changes twice. Compares content, not
 * paths; parseDemoFile gives equal demos equal JSON. Equal demos inside one
 * file are allowed.
 */
function refuseRepeatedDemos(files: readonly string[], parsed: readonly ParsedDemoFile[]): void {
  const seen = new Map<string, { file: number; demo: number }>();
  parsed.forEach(({ demos }, file) => {
    demos.forEach((d, demo) => {
      const key = JSON.stringify(d);
      const first = seen.get(key);
      if (first === undefined) seen.set(key, { file, demo });
      else if (first.file !== file) {
        die(`${files[file]}: demos[${demo}] is the same demo as demos[${first.demo}] in ${files[first.file]}; each demo may be used only once`);
      }
    });
  });
}

function main(): void {
  const { files, seed } = parseArgs(process.argv.slice(2));
  const parsed = files.map(readDemoFile);
  const scheme = parsed[0]!.scheme;
  const other = parsed.findIndex((p) => p.scheme !== scheme);
  if (other >= 0) die(`the files use different schemes: ${files[0]} "${scheme}", ${files[other]} "${parsed[other]!.scheme}"`);
  refuseRepeatedDemos(files, parsed);
  const demos = parsed.flatMap((p) => p.demos);
  const settings = demoTrainConfig(cleanDemos(demos, scheme).counts.kept, seed);
  const { counts, fit } = trainOnDemos(demos, scheme, settings);
  process.stdout.write(JSON.stringify({ files, scheme, settings, counts, fit }, null, 2) + "\n");
}

try {
  main();
} catch (err) {
  die(err instanceof Error ? err.message : String(err));
}
