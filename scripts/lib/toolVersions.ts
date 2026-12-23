/**
 * Versions of the tools the generator names in assets/so101_web/SOURCE.md
 * (Apache-2.0 section 4(b) provenance), read from the installed packages
 * rather than hard-coded, and cross-checked against the exact pins in the
 * repository's package.json.
 *
 * resolveToolVersion is pure (it takes already-parsed JSON), so the guard can
 * be exercised without touching package.json or node_modules.
 * readToolVersions is the thin file-reading wrapper the generator calls.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** An exact semver version: no ^, ~, ranges, wildcards, tags or URLs. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export class ToolVersionError extends Error {}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function declaredSpec(rootPackageJson: unknown, name: string): string | undefined {
  if (!isRecord(rootPackageJson)) return undefined;
  for (const field of ["dependencies", "devDependencies"] as const) {
    const deps = rootPackageJson[field];
    if (isRecord(deps) && typeof deps[name] === "string") return deps[name];
  }
  return undefined;
}

/**
 * Return the installed version of `name` after checking that:
 *   1. the installed package.json has a string `version` that is an exact semver;
 *   2. the root package.json declares `name` in dependencies or devDependencies;
 *   3. that declaration is an exact version (no ^, ~, range or tag);
 *   4. the declaration equals the installed version.
 * Throws ToolVersionError naming the package and both values otherwise.
 */
export function resolveToolVersion(name: string, rootPackageJson: unknown, installedPackageJson: unknown): string {
  const installed = isRecord(installedPackageJson) ? installedPackageJson["version"] : undefined;
  if (typeof installed !== "string" || !EXACT_VERSION.test(installed)) {
    throw new ToolVersionError(`${name}: installed package.json has no valid version (got ${JSON.stringify(installed)}).`);
  }
  if (isRecord(installedPackageJson) && installedPackageJson["name"] !== name) {
    throw new ToolVersionError(
      `${name}: installed package.json names ${JSON.stringify(installedPackageJson["name"])}, expected ${JSON.stringify(name)}.`,
    );
  }
  const declared = declaredSpec(rootPackageJson, name);
  if (declared === undefined) {
    throw new ToolVersionError(
      `${name}: not declared in package.json dependencies or devDependencies (installed ${installed}).`,
    );
  }
  if (!EXACT_VERSION.test(declared)) {
    throw new ToolVersionError(
      `${name}: package.json declares ${JSON.stringify(declared)}, which is not an exact version pin (installed ${installed}).`,
    );
  }
  if (declared !== installed) {
    throw new ToolVersionError(
      `${name}: package.json pins ${declared} but node_modules has ${installed}; run npm ci.`,
    );
  }
  return installed;
}

function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new ToolVersionError(`cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    throw new ToolVersionError(`cannot parse ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Read REPO_ROOT/package.json and REPO_ROOT/node_modules/<name>/package.json
 * for each name (by path: some packages' "exports" maps block the
 * "<name>/package.json" subpath) and return name -> checked installed version.
 */
export function readToolVersions(repoRoot: string, names: readonly string[]): ReadonlyMap<string, string> {
  const rootPackageJson = readJson(resolve(repoRoot, "package.json"));
  const versions = new Map<string, string>();
  for (const name of names) {
    const installed = readJson(resolve(repoRoot, "node_modules", ...name.split("/"), "package.json"));
    versions.set(name, resolveToolVersion(name, rootPackageJson, installed));
  }
  return versions;
}
