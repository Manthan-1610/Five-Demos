/** URL parameters of selfcheck.html; documented in report.ts. */
import { DEFAULT_REPEATS, FULL_SECTIONS, GOLDENS_SECTIONS, SECTIONS, type SectionName } from "./report.js";

export interface Params {
  readonly mode: "full" | "goldens";
  readonly requested: readonly SectionName[];
  readonly repeats: number;
  /** Set when a parameter is unknown or has a bad value; then nothing runs. */
  readonly error: string | null;
}

export function parseParams(search: string): Params {
  const params = new URLSearchParams(search);
  const errors: string[] = [];
  for (const key of new Set(params.keys())) {
    if (!["mode", "sections", "repeats"].includes(key)) errors.push(`unknown parameter "${key}"`);
    else if (params.getAll(key).length > 1) errors.push(`"${key}" is given more than once`);
  }
  const modeText = params.get("mode") ?? "full";
  const mode = modeText === "goldens" ? "goldens" : "full";
  if (mode !== modeText) errors.push(`mode "${modeText}": expected full or goldens`);

  let requested = mode === "goldens" ? GOLDENS_SECTIONS : FULL_SECTIONS;
  const list = params.get("sections");
  if (list !== null) {
    const names = list.split(",");
    const unknown = names.filter((n) => !(SECTIONS as readonly string[]).includes(n));
    if (unknown.length > 0) errors.push(`sections: unknown "${unknown.join(",")}"; expected some of ${SECTIONS.join(",")}`);
    else requested = SECTIONS.filter((s) => names.includes(s));
  }

  let repeats = DEFAULT_REPEATS;
  const repeatsText = params.get("repeats");
  if (repeatsText !== null) {
    const n = /^\d{1,2}$/.test(repeatsText) ? Number(repeatsText) : 0;
    if (n >= 1 && n <= 50) repeats = n;
    else errors.push(`repeats "${repeatsText}": expected a whole number from 1 to 50`);
  }
  return { mode, requested, repeats, error: errors.length === 0 ? null : errors.join("; ") };
}
