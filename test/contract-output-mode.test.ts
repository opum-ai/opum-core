import { expect, test } from "bun:test";

import {
  selectOutputMode,
  type OutputMode,
} from "../src/contract/output-mode.js";

/**
 * OCORE-4: output-mode precedence, `json > plain > pretty`, with a non-TTY
 * stdout auto-selecting plain (opum-doc command-contract §1). The full flag/TTY
 * matrix is exercised, plus an exhaustiveness pin so a dropped mode fails here
 * rather than in a consumer.
 */

test("--json wins over everything", () => {
  for (const plain of [false, true])
    for (const stdoutIsTty of [false, true])
      expect(selectOutputMode({ json: true, plain, stdoutIsTty })).toBe("json");
});

test("--plain selects plain regardless of TTY", () => {
  for (const stdoutIsTty of [false, true])
    expect(selectOutputMode({ plain: true, stdoutIsTty })).toBe("plain");
});

test("a non-TTY stdout auto-selects plain with no flag", () => {
  expect(selectOutputMode({ stdoutIsTty: false })).toBe("plain");
});

test("pretty is reached only on a TTY with neither flag", () => {
  expect(selectOutputMode({ stdoutIsTty: true })).toBe("pretty");
});

test("exactly the three output modes are reachable", () => {
  const seen = new Set<OutputMode>();
  for (const json of [false, true])
    for (const plain of [false, true])
      for (const stdoutIsTty of [false, true])
        seen.add(selectOutputMode({ json, plain, stdoutIsTty }));
  expect([...seen].sort()).toEqual(["json", "plain", "pretty"]);
});
