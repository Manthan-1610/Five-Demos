import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CARRY_TIE_M, DIVERGENCE_METRIC, ENDPOINT_TOLERANCE_M, SUCCESS_RADIUS, THRESHOLD_M } from "../../../src/sim/index.js";
import { readRepoText, repoPath } from "./helpersDivergence.js";

/**
 * QA round 3 (spike task 2, employee A): the divergence constants as the docs
 * must state them.
 *
 * checkDocConstants is a pure checker (unit-tested below on inline strings).
 * Because the 3 cm block and the 20 x 30 cm table appear in any task-2 doc,
 * a bare "3 cm" or "4 cm" anywhere would prove nothing, so each value must
 * appear on a LINE that also names the quantity:
 *   - threshold: a line containing "threshold" (any case, so THRESHOLD_M
 *     counts) and "0.03 m" or "3 cm";
 *   - endpoint tolerance: a line containing "endpoint" or "tolerance" (any
 *     case, so ENDPOINT_TOLERANCE_M counts) and "0.04 m" or "4 cm";
 *   - the carry rule: the word "longest" anywhere (any case).
 * A value must not be part of a longer number ("0.035 m", "13 cm" do not count).
 */
export function checkDocConstants(text: string): string[] {
  const problems: string[] = [];
  const lines = text.split(/\r?\n/);
  const threshold = /(?<![\d.])(?:0\.03\s*m\b|3\s*cm\b)/;
  const tolerance = /(?<![\d.])(?:0\.04\s*m\b|4\s*cm\b)/;
  if (!lines.some((l) => /threshold/i.test(l) && threshold.test(l))) {
    problems.push('threshold: no line names the threshold together with "0.03 m" or "3 cm"');
  }
  if (!lines.some((l) => /endpoint|tolerance/i.test(l) && tolerance.test(l))) {
    problems.push('endpoint tolerance: no line names the endpoint tolerance together with "0.04 m" or "4 cm"');
  }
  if (!/longest/i.test(text)) {
    problems.push('carry rule: the word "longest" (longest released closed run) does not appear');
  }
  return problems;
}

describe("checkDocConstants (pure checker)", () => {
  const GOOD = [
    "## Q4 route divergence",
    "The carry is the longest released closed run.",
    "Divergence threshold: `THRESHOLD_M` = 0.03 m (one block width).",
    "Endpoint offsets are discounted up to `ENDPOINT_TOLERANCE_M` = 0.04 m.",
  ].join("\n");

  it("accepts a doc that states all three", () => {
    expect(checkDocConstants(GOOD)).toEqual([]);
  });

  it("accepts the cm spellings and CRLF line endings", () => {
    const text = "The threshold is 3 cm.\r\nThe endpoint tolerance is 4 cm.\r\nWe take the LONGEST carry.";
    expect(checkDocConstants(text)).toEqual([]);
  });

  it("accepts a table row that names the quantity and the value", () => {
    const text = "| Divergence threshold | 0.03 m |\n| Endpoint tolerance | 0.04 m |\n| Carry | longest released run |";
    expect(checkDocConstants(text)).toEqual([]);
  });

  it("reports every missing item on an empty doc", () => {
    const problems = checkDocConstants("");
    expect(problems.length).toBe(3);
    expect(problems[0]).toMatch(/^threshold/);
    expect(problems[1]).toMatch(/^endpoint tolerance/);
    expect(problems[2]).toMatch(/^carry rule/);
  });

  it("a bare '3 cm' or '4 cm' about the block or table does not count as the threshold or tolerance", () => {
    const text = "Pick the 3 cm block and move it 4 cm.\nThe threshold is explained elsewhere.\nlongest";
    const problems = checkDocConstants(text);
    expect(problems.length).toBe(2);
    expect(problems[0]).toMatch(/^threshold/);
    expect(problems[1]).toMatch(/^endpoint tolerance/);
  });

  it("wrong values are rejected: 0.035 m, 13 cm, 0.3 m, 10.03 m, 0.045 m, 14 cm", () => {
    for (const bad of ["0.035 m", "13 cm", "0.3 m", "10.03 m"]) {
      expect(checkDocConstants(`threshold ${bad}\nendpoint tolerance 0.04 m\nlongest`), bad).toEqual([
        'threshold: no line names the threshold together with "0.03 m" or "3 cm"',
      ]);
    }
    for (const bad of ["0.045 m", "14 cm", "0.4 m"]) {
      expect(checkDocConstants(`threshold 0.03 m\nendpoint tolerance ${bad}\nlongest`), bad).toEqual([
        'endpoint tolerance: no line names the endpoint tolerance together with "0.04 m" or "4 cm"',
      ]);
    }
  });

  it("a doc that never says 'longest' fails only the carry-rule item", () => {
    const text = "threshold 0.03 m\nendpoint tolerance 0.04 m\ncarry = final release";
    expect(checkDocConstants(text)).toEqual(['carry rule: the word "longest" (longest released closed run) does not appear']);
  });

  it("src/sim/README.md (Route divergence section) passes the checker: a real positive case", () => {
    expect(checkDocConstants(readRepoText("src/sim/README.md"))).toEqual([]);
  });
});

describe("divergence constants", () => {
  it("THRESHOLD_M === 0.03 and ENDPOINT_TOLERANCE_M === 2 * SUCCESS_RADIUS, exactly", () => {
    expect(THRESHOLD_M).toBe(0.03);
    expect(SUCCESS_RADIUS).toBe(0.02);
    expect(ENDPOINT_TOLERANCE_M).toBe(2 * SUCCESS_RADIUS);
    expect(ENDPOINT_TOLERANCE_M).toBe(0.04);
    expect(CARRY_TIE_M).toBe(1e-9);
  });

  it("DIVERGENCE_METRIC names the endpoint discount cap and the longest-run phase rule", () => {
    expect(DIVERGENCE_METRIC).toContain("0.04 m");
    expect(DIVERGENCE_METRIC).toContain("longest released closed run");
    expect(DIVERGENCE_METRIC).toContain("N=100");
  });

  const DOC = "docs/spike/task2-mouse-control.md";
  it.runIf(existsSync(repoPath(DOC)))(`${DOC} (when present) states the threshold, the endpoint tolerance and the longest-run carry rule`, () => {
    expect(checkDocConstants(readRepoText(DOC))).toEqual([]);
  });
});
