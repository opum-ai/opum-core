import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";
import {
  exitCodeFor,
  exitCodeForType,
  OpumError,
  type DiagnosticErrorType,
} from "../src/contract/envelope.js";

/**
 * OCORE-4: the shared exit-code taxonomy, the spec's full table 0-7 (opum-doc
 * command-contract §3, as amended by DEC-167 / ODOC-447). `validation` and
 * `drift` are two distinct `error_type` strings that intentionally share code 6;
 * `indeterminate` is code 7 and is never folded into 0 or 6 (DEC-333 point 2).
 *
 * §3 names `exitCodeFor()` as "the one function that maps any thrown value to its
 * code", so the public `exitCodeFor(thrown)` maps a thrown value — an
 * `OpumError` by its `type`, anything else to 1. The type -> code table is kept
 * as data (`EXIT_CODE_FOR`) and reachable as the named helper
 * `exitCodeForType(type)`.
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

// --- exitCodeForType: the type -> code table (2/3/4/5/6/6/7) ---------------

test("the semantic mapping is exactly 2/3/4/5/6/6/7", () => {
  expect(CLASSIFIABLE.map(exitCodeForType)).toEqual([2, 3, 4, 5, 6, 6, 7]);
});

test("indeterminate is 7, never folded into success (0) or validation/drift (6)", () => {
  expect(exitCodeForType("indeterminate")).toBe(7);
  expect(exitCodeForType("indeterminate")).not.toBe(exitCodes.success);
  expect(exitCodeForType("indeterminate")).not.toBe(exitCodes.validationOrDrift);
});

test("no classifiable type maps to success (0) or uncaught (1)", () => {
  for (const type of CLASSIFIABLE)
    expect([exitCodes.success, exitCodes.uncaught]).not.toContain(
      exitCodeForType(type),
    );
});

test("every classifiable type round-trips through a value in the taxonomy", () => {
  const allowed: readonly number[] = Object.values(exitCodes);
  for (const type of CLASSIFIABLE)
    expect(allowed).toContain(exitCodeForType(type));
});

// --- exitCodeFor: map ANY thrown value to its code (§3) --------------------

test("exitCodeFor maps an OpumError by its type, 2/3/4/5/6/6/7", () => {
  const codes = CLASSIFIABLE.map((type) =>
    exitCodeFor(new OpumError(type, "x")),
  );
  expect(codes).toEqual([2, 3, 4, 5, 6, 6, 7]);
});

test("exitCodeFor maps an indeterminate OpumError to 7, not 0 or 6", () => {
  expect(exitCodeFor(new OpumError("indeterminate", "x"))).toBe(7);
});

test("exitCodeFor maps anything that is not an OpumError to 1", () => {
  // A bare string is not a diagnostic type here: it is a non-OpumError throw.
  expect(exitCodeFor("conflict")).toBe(1);
  expect(exitCodeFor("indeterminate")).toBe(1);
  expect(exitCodeFor(new Error("boom"))).toBe(1);
  expect(exitCodeFor(undefined)).toBe(1);
  expect(exitCodeFor(null)).toBe(1);
  expect(exitCodeFor(42)).toBe(1);
  expect(exitCodeFor({ type: "usage" })).toBe(1);
});

test("exitCodeFor never throws on a revoked Proxy and returns 1", () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  expect(() => exitCodeFor(proxy)).not.toThrow();
  expect(exitCodeFor(proxy)).toBe(1);
});

test("exitCodeFor returns 1, without throwing, for a null-prototype object", () => {
  const value = Object.create(null) as Record<string, unknown>;
  expect(() => exitCodeFor(value)).not.toThrow();
  expect(exitCodeFor(value)).toBe(1);
});

test("exitCodeFor does not duck-type a throwing 'type' getter on a non-OpumError", () => {
  // isOpumError is instanceof-only, so it never reads `type` on this object; the
  // getter must therefore never run, and the value maps to 1 without throwing.
  let read = false;
  const fake = {
    get type(): string {
      read = true;
      throw new Error("type getter must not be read");
    },
  };
  expect(() => exitCodeFor(fake)).not.toThrow();
  expect(exitCodeFor(fake)).toBe(1);
  expect(read).toBe(false);
});

test("exitCodeFor returns 1, without throwing, for an OpumError whose 'type' getter throws", () => {
  const hostile = new OpumError("usage", "x");
  Object.defineProperty(hostile, "type", {
    get() {
      throw new Error("type getter raised");
    },
  });
  expect(() => exitCodeFor(hostile)).not.toThrow();
  expect(exitCodeFor(hostile)).toBe(1);
});
