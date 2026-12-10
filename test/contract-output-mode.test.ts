import { expect, test } from "bun:test";

import {
  resolveMode,
  type ModeInputs,
  type OutputMode,
} from "../src/contract/output-mode.js";

/**
 * OCORE-4: output-mode precedence, `json > plain > pretty`, with a non-TTY
 * stdout auto-selecting plain (opum-doc command-contract §1). The full flag/TTY
 * matrix is exercised, plus an exhaustiveness pin so a dropped mode fails here
 * rather than in a consumer.
 *
 * DEC-333 point 6: the names are the spec-cited `resolveMode`, `ModeInputs` and
 * `isTTY`. Mutating the resolver to read a different field name reddens these.
 */

// A compile-time pin that `ModeInputs` exists with an `isTTY` field (point 6).
const _inputsShape: ModeInputs = { json: true, plain: false, isTTY: true };
void _inputsShape;

test("--json wins over everything", () => {
  for (const plain of [false, true])
    for (const isTTY of [false, true])
      expect(resolveMode({ json: true, plain, isTTY })).toBe("json");
});

test("--plain selects plain regardless of TTY", () => {
  for (const isTTY of [false, true])
    expect(resolveMode({ plain: true, isTTY })).toBe("plain");
});

test("a non-TTY stdout auto-selects plain with no flag", () => {
  expect(resolveMode({ isTTY: false })).toBe("plain");
});

test("pretty is reached only on a TTY with neither flag", () => {
  expect(resolveMode({ isTTY: true })).toBe("pretty");
});

test("exactly the three output modes are reachable", () => {
  const seen = new Set<OutputMode>();
  for (const json of [false, true])
    for (const plain of [false, true])
      for (const isTTY of [false, true])
        seen.add(resolveMode({ json, plain, isTTY }));
  expect([...seen].sort()).toEqual(["json", "plain", "pretty"]);
});
