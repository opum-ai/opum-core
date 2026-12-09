import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";
import {
  exitCodeFor,
  type DiagnosticErrorType,
} from "../src/contract/envelope.js";

/**
 * OCORE-4: the shared exit-code taxonomy, codes 0-6 (opum-doc command-contract
 * §3). `validation` and `drift` are two distinct `error_type` strings that
 * intentionally share code 6. Code 7 (`indeterminate`) is OPEN (point 2) and is
 * deliberately absent, so the taxonomy is exactly 0-6 and nothing maps to 0/1
 * from the classifiable set.
 */

const CLASSIFIABLE: readonly DiagnosticErrorType[] = [
  "usage",
  "not_found",
  "denied",
  "conflict",
  "validation",
  "drift",
];

test("the taxonomy is exactly 0-6 with the documented names", () => {
  expect(exitCodes).toEqual({
    success: 0,
    uncaught: 1,
    usage: 2,
    notFound: 3,
    denied: 4,
    conflict: 5,
    validationOrDrift: 6,
  });
  expect(Object.values(exitCodes)).toEqual([0, 1, 2, 3, 4, 5, 6]);
});

test("the semantic mapping is exactly 2/3/4/5/6/6", () => {
  expect(CLASSIFIABLE.map(exitCodeFor)).toEqual([2, 3, 4, 5, 6, 6]);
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
