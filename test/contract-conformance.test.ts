import { expect, test } from "bun:test";

import { exitCodes } from "../src/contract/exit-codes.js";

/**
 * OCORE-4 AC2: Core's conformance test for the frozen exit-code taxonomy
 * (opum-doc `docs/specs/opum-command-contract.md`, "Conformance test").
 *
 * The spec requires a component test with three properties:
 *   1. it ENUMERATES the required set from the component's own live source at
 *      test time, never a hand-transcribed literal array asserted against
 *      nothing (`exitCodes` below is that live source);
 *   2. it asserts NON-VACUITY by exact equality, so neither an empty golden map
 *      nor an empty live registry can pass by accident; and
 *   3. it is PROVEN to fail — not merely assumed to — on deliberate violations:
 *      an empty/vacuous enumeration, a corrupted entry, a missing entry, an
 *      undocumented exit-code collision, and an out-of-band code.
 *
 * Core owns no `kind` registry: DEC-333 point 5 leaves each module's dotted-kind
 * registry to that module and keeps only the non-empty-`kind` runtime rule in
 * Core. So this conformance test is scoped to Core's own exit-code taxonomy. The
 * §1a.7 streaming conformance gates are outside this test's scope.
 */

/**
 * The frozen §3 table, hand-transcribed here as the GOLDEN (spec §3, with
 * `indeterminate` = 7 per the 2026-10-06 amendment, DEC-167). The live set it is
 * compared against is read from Core's source at test time, not from this map.
 */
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

/** The frozen exit-code band (§3: 0–7). */
const FROZEN_MIN = 0;
const FROZEN_MAX = 7;

/**
 * The one documented collision (§3): `validation` and `drift` are two distinct
 * `error_type` strings that intentionally share code 6. Sorted for comparison.
 */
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

function isDocumentedCollision(keys: readonly string[]): boolean {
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

  // No code may fall outside the frozen band.
  for (const [key, code] of Object.entries(live)) {
    if (code < FROZEN_MIN || code > FROZEN_MAX) {
      violations.push({ kind: "out_of_band", key, code });
    }
  }

  // No two distinct types may share a code, except the documented pair.
  const byCode = new Map<number, string[]>();
  for (const [key, code] of Object.entries(live)) {
    const keys = byCode.get(code) ?? [];
    keys.push(key);
    byCode.set(code, keys);
  }
  for (const [code, keys] of byCode) {
    if (keys.length > 1 && !isDocumentedCollision(keys)) {
      violations.push({ kind: "collision", code, keys: [...keys].sort() });
    }
  }

  return violations;
}

// --- Both ways, case 1: the REAL taxonomy is accepted, non-vacuously ---------

test("the live exit-code taxonomy is conformant, and the read is non-vacuous", () => {
  // Enumerate the LIVE source at test time — never a hand-listed array. A key
  // added to or removed from `exitCodes` changes this input automatically.
  const live: Record<string, number> = Object.fromEntries(
    Object.entries(exitCodes).map(([key, code]) => [key, code]),
  );

  // Positive control: the check read the whole table (8 entries), not a slice.
  expect(Object.keys(live).length).toBe(8);
  expect(Object.keys(GOLDEN_TAXONOMY).length).toBe(8);

  // Exact equality, asserted two ways so neither side can pass by accident.
  expect(live).toEqual(GOLDEN_TAXONOMY);
  expect(findViolations(live, GOLDEN_TAXONOMY)).toEqual([]);
});

// --- Both ways, cases 2–6: each deliberate violation is REFUSED ---------------

test("an empty/vacuous enumeration is refused, never passed", () => {
  // An empty live registry and an empty golden map are both vacuous.
  expect(findViolations({}, {})).toEqual([{ kind: "vacuous" }]);
  expect(findViolations(exitCodes, {})).toEqual([{ kind: "vacuous" }]);
});

test("a corrupted entry is refused", () => {
  // The spec's demonstrated corruption: map `indeterminate` onto 6.
  const corrupted = { ...GOLDEN_TAXONOMY, indeterminate: 6 };
  expect(findViolations(exitCodes, corrupted)).toEqual([
    { kind: "value", key: "indeterminate", expected: 6, actual: 7 },
  ]);
});

test("a missing entry is refused", () => {
  // The spec's demonstrated missing entry: delete one key from the golden map.
  const { indeterminate: _dropped, ...missingGolden } = GOLDEN_TAXONOMY;
  void _dropped;
  expect(findViolations(exitCodes, missingGolden)).toContainEqual({
    kind: "enumeration",
    missing: [],
    extra: ["indeterminate"],
  });
});

test("an undocumented exit-code collision is refused", () => {
  // Two unrelated types remapped onto one code.
  const live = { usage: 3, notFound: 3 };
  const golden = { usage: 2, notFound: 3 };
  expect(findViolations(live, golden)).toContainEqual({
    kind: "collision",
    code: 3,
    keys: ["notFound", "usage"],
  });
});

test("the ONE documented collision (validation/drift sharing 6) is allowed", () => {
  // The other half of the collision gate: the documented pair must stay green,
  // so the check distinguishes it from an undocumented collision.
  const live = { drift: 6, validation: 6 };
  expect(findViolations(live, live)).toEqual([]);
});

test("an out-of-band code is refused", () => {
  // A type mapped outside the frozen 0–7 band.
  expect(findViolations({ usage: 9 }, { usage: 9 })).toContainEqual({
    kind: "out_of_band",
    key: "usage",
    code: 9,
  });
});
