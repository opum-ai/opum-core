import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";
import {
  exitCodeForType,
  type DiagnosticErrorType,
} from "../src/contract/envelope.js";

/**
 * OCORE-4 AC2: Core's conformance test for the frozen command contract
 * (opum-doc `docs/specs/opum-command-contract.md`, "Conformance test").
 *
 * The spec requires a component test with three properties:
 *   1. it ENUMERATES the required set from the component's own live source at
 *      test time, never a hand-transcribed literal array asserted against
 *      nothing;
 *   2. it asserts NON-VACUITY by exact equality, so neither an empty golden map
 *      nor an empty live registry can pass by accident; and
 *   3. it is PROVEN to fail — not merely assumed to — on deliberate violations:
 *      an empty/vacuous enumeration, a corrupted entry, a missing entry, an
 *      undocumented exit-code collision, and an out-of-band code.
 *
 * Two live sources are enumerated:
 *   - the `exitCodes` name -> code table (`../contract/exit-codes`), and
 *   - the error_type -> code map, built by asking the live `exitCodeForType`
 *     for every member of the `DiagnosticErrorType` union (`TYPES` below). This
 *     is where `validation` and `drift` really appear as two keys sharing code
 *     6, so the documented-collision allowance is exercised on REAL input
 *     rather than being dead in the name -> code table (which has a single
 *     `validationOrDrift: 6` key).
 *
 * Core owns no `kind` registry: DEC-333 point 5 leaves each module's dotted-kind
 * registry to that module and keeps only the non-empty-`kind` runtime rule in
 * Core. §1a.7 streaming conformance is per streaming module, not Core (DEC-333
 * (a1), option A, opum-ai/opum-doc#2316), and is outside this test.
 */

/**
 * The classifiable error_type domain, exhaustively. `satisfies
 * Record<DiagnosticErrorType, true>` makes a NEW `DiagnosticErrorType` member a
 * COMPILE error here until it is added, so the live map below cannot silently
 * miss a type. Its keys are the live source the map is built from.
 */
const TYPES = {
  usage: true,
  not_found: true,
  denied: true,
  conflict: true,
  validation: true,
  drift: true,
  indeterminate: true,
} satisfies Record<DiagnosticErrorType, true>;

/** The §3 name -> code table, golden. */
const GOLDEN_TAXONOMY: Readonly<Record<string, number>> = {
  success: 0,
  uncaught: 1,
  usage: 2,
  notFound: 3,
  denied: 4,
  conflict: 5,
  validationOrDrift: 6,
  indeterminate: 7,
};

/** The §3 error_type -> code map, golden. `validation` and `drift` share 6. */
const GOLDEN_TYPE_CODES: Readonly<Record<string, number>> = {
  usage: 2,
  not_found: 3,
  denied: 4,
  conflict: 5,
  validation: 6,
  drift: 6,
  indeterminate: 7,
};

/** The frozen exit-code band (§3: 0–7). */
const FROZEN_MIN = 0;
const FROZEN_MAX = 7;

/** The documented collision: this pair, AT this code (§3: 6). */
const DOCUMENTED_COLLISION_CODE = exitCodes.validationOrDrift;
const DOCUMENTED_COLLISION: readonly string[] = ["drift", "validation"];

type Violation =
  | { readonly kind: "vacuous" }
  | {
      readonly kind: "enumeration";
      readonly missing: string[];
      readonly extra: string[];
    }
  | {
      readonly kind: "value";
      readonly key: string;
      readonly expected: number;
      readonly actual: number;
    }
  | { readonly kind: "collision"; readonly code: number; readonly keys: string[] }
  | { readonly kind: "out_of_band"; readonly key: string; readonly code: number };

/**
 * True ONLY for the documented pair at the documented code. Tied to code 6 and
 * to an exact two-key set, so `{validation, drift, conflict}` at 6,
 * `{validation, usage}` at 6, and `{validation, drift}` at any other code are
 * all refused.
 */
function isDocumentedCollision(code: number, keys: readonly string[]): boolean {
  if (code !== DOCUMENTED_COLLISION_CODE) return false;
  const sorted = [...keys].sort();
  return (
    sorted.length === DOCUMENTED_COLLISION.length &&
    sorted.every((key, index) => key === DOCUMENTED_COLLISION[index])
  );
}

/**
 * Check one taxonomy against a golden map. Returns every violation found; an
 * empty array means the taxonomy is conformant. This is the gate the harness
 * below drives with deliberately broken inputs to prove it goes red — a check
 * whose clean answer certifies conformance must be shown to reject.
 */
function findViolations(
  live: Readonly<Record<string, number>>,
  golden: Readonly<Record<string, number>>,
): Violation[] {
  const liveKeys = Object.keys(live);
  const goldenKeys = Object.keys(golden);

  // Non-vacuity FIRST: a check over nothing must fail, never pass by accident.
  if (liveKeys.length === 0 || goldenKeys.length === 0) {
    return [{ kind: "vacuous" }];
  }

  const violations: Violation[] = [];

  // Enumerate, then compare the key sets by EXACT equality (missing + extra).
  const liveSet = new Set(liveKeys);
  const goldenSet = new Set(goldenKeys);
  const missing = goldenKeys.filter((key) => !liveSet.has(key)).sort();
  const extra = liveKeys.filter((key) => !goldenSet.has(key)).sort();
  if (missing.length > 0 || extra.length > 0) {
    violations.push({ kind: "enumeration", missing, extra });
  }

  // Every shared key must carry the golden code.
  for (const key of goldenKeys) {
    const actual = live[key];
    if (liveSet.has(key) && actual !== golden[key]) {
      violations.push({
        kind: "value",
        key,
        expected: golden[key] as number,
        actual: actual as number,
      });
    }
  }

  // No code may fall outside the frozen band (above OR below).
  for (const [key, code] of Object.entries(live)) {
    if (code < FROZEN_MIN || code > FROZEN_MAX) {
      violations.push({ kind: "out_of_band", key, code });
    }
  }

  // No two distinct types may share a code, except the documented pair at 6.
  const byCode = new Map<number, string[]>();
  for (const [key, code] of Object.entries(live)) {
    const keys = byCode.get(code) ?? [];
    keys.push(key);
    byCode.set(code, keys);
  }
  for (const [code, keys] of byCode) {
    if (keys.length > 1 && !isDocumentedCollision(code, keys)) {
      violations.push({ kind: "collision", code, keys: [...keys].sort() });
    }
  }

  return violations;
}

/** Build the live error_type -> code map by asking the live resolver, per type. */
function liveTypeCodes(): Record<string, number> {
  return Object.fromEntries(
    (Object.keys(TYPES) as DiagnosticErrorType[]).map(
      (type) => [type, exitCodeForType(type)] as const,
    ),
  );
}

// --- Both ways, accepted: the REAL live sources, non-vacuously ---------------

test("the live error_type->code map is conformant, non-vacuously, and its documented collision is allowed", () => {
  const live = liveTypeCodes();
  // Positive control: the map read ALL seven types, not a slice.
  expect(Object.keys(live).length).toBe(7);
  expect(Object.keys(GOLDEN_TYPE_CODES).length).toBe(7);
  // Exact equality, then the checker's own verdict. `validation` and `drift`
  // both carry 6 in `live`, so the documented-collision allowance is exercised
  // on real input here — a mutation that breaks the allowance reddens this test.
  expect(live).toEqual(GOLDEN_TYPE_CODES);
  expect(findViolations(live, GOLDEN_TYPE_CODES)).toEqual([]);
});

test("the live exitCodes table is conformant, non-vacuously", () => {
  const live: Record<string, number> = Object.fromEntries(
    Object.entries(exitCodes).map(([key, code]) => [key, code] as const),
  );
  expect(Object.keys(live).length).toBe(8);
  expect(Object.keys(GOLDEN_TAXONOMY).length).toBe(8);
  expect(live).toEqual(GOLDEN_TAXONOMY);
  expect(findViolations(live, GOLDEN_TAXONOMY)).toEqual([]);
});

// --- Both ways, refused: each deliberate violation ---------------------------

test("an empty LIVE enumeration is refused as vacuous", () => {
  expect(findViolations({}, GOLDEN_TAXONOMY)).toEqual([{ kind: "vacuous" }]);
});

test("an empty GOLDEN map is refused as vacuous", () => {
  expect(findViolations(exitCodes, {})).toEqual([{ kind: "vacuous" }]);
  expect(findViolations({}, {})).toEqual([{ kind: "vacuous" }]);
});

test("a corrupted entry is refused", () => {
  const corrupted = { ...GOLDEN_TAXONOMY, indeterminate: 6 };
  expect(findViolations(exitCodes, corrupted)).toEqual([
    { kind: "value", key: "indeterminate", expected: 6, actual: 7 },
  ]);
});

test("a live entry absent from the golden map is refused as extra", () => {
  const { indeterminate: _dropped, ...missingGolden } = GOLDEN_TAXONOMY;
  void _dropped;
  expect(findViolations(exitCodes, missingGolden)).toContainEqual({
    kind: "enumeration",
    missing: [],
    extra: ["indeterminate"],
  });
});

test("a golden entry absent from the live map is refused as missing", () => {
  const { indeterminate: _dropped, ...live } = {
    ...exitCodes,
  } as Record<string, number>;
  void _dropped;
  expect(findViolations(live, GOLDEN_TAXONOMY)).toContainEqual({
    kind: "enumeration",
    missing: ["indeterminate"],
    extra: [],
  });
});

test("an undocumented exit-code collision is refused", () => {
  const live = { usage: 3, not_found: 3 };
  const golden = { usage: 2, not_found: 3 };
  expect(findViolations(live, golden)).toContainEqual({
    kind: "collision",
    code: 3,
    keys: ["not_found", "usage"],
  });
});

test("the documented validation/drift pair at code 6 is allowed", () => {
  expect(
    findViolations({ drift: 6, validation: 6 }, { drift: 6, validation: 6 }),
  ).toEqual([]);
});

test("a third type sharing code 6 is refused (the exception is narrow)", () => {
  expect(
    findViolations(
      { conflict: 6, drift: 6, validation: 6 },
      { conflict: 6, drift: 6, validation: 6 },
    ),
  ).toContainEqual({
    kind: "collision",
    code: 6,
    keys: ["conflict", "drift", "validation"],
  });
});

test("another type sharing code 6 with validation is refused", () => {
  expect(
    findViolations({ usage: 6, validation: 6 }, { usage: 6, validation: 6 }),
  ).toContainEqual({ kind: "collision", code: 6, keys: ["usage", "validation"] });
});

test("the validation/drift pair at a code other than 6 is refused", () => {
  expect(
    findViolations({ drift: 5, validation: 5 }, { drift: 5, validation: 5 }),
  ).toContainEqual({ kind: "collision", code: 5, keys: ["drift", "validation"] });
});

test("an out-of-band code above the band is refused", () => {
  // 8, not 9: the band's upper edge is 7, so 8 must already be refused. A test
  // using 9 lets `FROZEN_MAX = 8`, `code > FROZEN_MAX + 1` and `code >= 9` all
  // survive; 8 pins the edge exactly.
  expect(findViolations({ usage: 8 }, { usage: 8 })).toContainEqual({
    kind: "out_of_band",
    key: "usage",
    code: 8,
  });
});

test("an out-of-band code below the band is refused", () => {
  expect(findViolations({ usage: -1 }, { usage: -1 })).toContainEqual({
    kind: "out_of_band",
    key: "usage",
    code: -1,
  });
});
