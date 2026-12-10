import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";
import {
  exitCodeFor,
  type DiagnosticErrorType,
} from "../src/contract/envelope.js";

/**
 * OCORE-4: the shared exit-code taxonomy, the spec's full table 0-7 (opum-doc
 * command-contract §3, as amended by DEC-167 / ODOC-447). `validation` and
 * `drift` are two distinct `error_type` strings that intentionally share code 6;
 * `indeterminate` is code 7 and is never folded into 0 or 6 (DEC-333 point 2).
 */

const CLASSIFIABLE: readonly DiagnosticErrorType[] = [
  "usage",
  "not_found",
  "denied",
  "conflict",
  "validation",
  "drift",
  "indeterminate",
];

test("the taxonomy is exactly 0-7 with the documented names", () => {
  expect(exitCodes).toEqual({
    success: 0,
    uncaught: 1,
    usage: 2,
    notFound: 3,
    denied: 4,
    conflict: 5,
    validationOrDrift: 6,
    indeterminate: 7,
  });
  expect(Object.values(exitCodes)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
});

test("the semantic mapping is exactly 2/3/4/5/6/6/7", () => {
  expect(CLASSIFIABLE.map(exitCodeFor)).toEqual([2, 3, 4, 5, 6, 6, 7]);
});

test("indeterminate is 7, never folded into success (0) or validation/drift (6)", () => {
  expect(exitCodeFor("indeterminate")).toBe(7);
  expect(exitCodeFor("indeterminate")).not.toBe(exitCodes.success);
  expect(exitCodeFor("indeterminate")).not.toBe(exitCodes.validationOrDrift);
});

test("no classifiable type maps to success (0) or uncaught (1)", () => {
  for (const type of CLASSIFIABLE)
    expect([exitCodes.success, exitCodes.uncaught]).not.toContain(
      exitCodeFor(type),
    );
});

test("every classifiable type round-trips through a value in the taxonomy", () => {
  const allowed: readonly number[] = Object.values(exitCodes);
  for (const type of CLASSIFIABLE)
    expect(allowed).toContain(exitCodeFor(type));
});
