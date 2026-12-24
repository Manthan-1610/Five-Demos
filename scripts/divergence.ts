/**
 * Route divergence of recorded demos (spike task 2, Q4).
 *
 *   npm run divergence -- <demos.json>
 *
 * Reads a demo file exported by the prototype (format "five-demos/demos",
 * version 1), validates it with the same parser the browser uses
 * (parseDemoFile), and prints the report of the same function the browser's
 * in-page report uses (divergenceReport) as JSON on stdout; exit 0.
 *
 * On a missing, oversized or invalid file it prints ONE line to stderr and
 * exits 1, never a stack trace. The file size is checked before it is read.
 */
import { readFileSync, statSync } from "node:fs";
import { MAX_DEMO_FILE_BYTES, divergenceReport, parseDemoFile } from "../src/sim/index.js";

function die(message: string): never {
  process.stderr.write(`divergence: ${message.replace(/\s+/g, " ").trim()}\n`);
  process.exit(1);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length !== 1) die("usage: npm run divergence -- <demos.json>");
  const path = args[0]!;
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) die(`${path} is not a file`);
    size = st.size;
  } catch (err) {
    die(`cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (size > MAX_DEMO_FILE_BYTES) die(`${path} is ${size} bytes, more than the limit of ${MAX_DEMO_FILE_BYTES}`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    die(`cannot read ${path} (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
  const parsed = parseDemoFile(text);
  if (!parsed.ok) die(`${path}: ${parsed.error}`);
  const report = divergenceReport(parsed.demos);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

try {
  main();
} catch (err) {
  die(`unexpected error (${err instanceof Error ? err.message : String(err)})`);
}
