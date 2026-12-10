import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  detectModulePresence,
  envelopeFor,
  exitCodeFor,
  exitCodeForType,
  exitCodes,
  findExecutable,
  OpumError,
  resolveMode,
  success,
  toErrorEnvelope,
  toUncaughtEnvelope,
} from "../src/index.js";

/**
 * OCORE-4: the library barrel `src/index.ts` exports the final frozen surface.
 * P7 (DEC-333 point 7) ratifies presence detection as a public export fed by
 * KNOWN_MODULES — a PATH lookup only, new command first then the legacy alias,
 * never a version comparison. The rest of the class pins the renamed/frozen
 * names (P2, P3, P6) so a barrel regression fails here.
 */

function stub(dir: string, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return path;
}

test("findExecutable and detectModulePresence are exported from the barrel (P7)", () => {
  const dir = mkdtempSync(join(tmpdir(), "opum-barrel-"));
  const env = { path: dir, platform: "linux" as const };

  expect(findExecutable("opum-tasks", env)).toBeNull();

  // Legacy alias only: detection reports it as legacy.
  stub(dir, "quest");
  const legacy = detectModulePresence("tasks", env);
  expect(legacy?.command).toBe("quest");
  expect(legacy?.legacy).toBe(true);
  expect(legacy?.path).toBe(join(dir, "quest"));

  // New command present: it wins over the legacy alias (new-first order).
  stub(dir, "opum-tasks");
  const fresh = detectModulePresence("tasks", env);
  expect(fresh?.command).toBe("opum-tasks");
  expect(fresh?.legacy).toBe(false);
});

test("the frozen contract exports are reachable from the barrel", () => {
  expect(typeof success).toBe("function");
  expect(typeof toErrorEnvelope).toBe("function");
  expect(typeof toUncaughtEnvelope).toBe("function");
  expect(typeof exitCodeFor).toBe("function");
  expect(typeof exitCodeForType).toBe("function");
  expect(typeof envelopeFor).toBe("function");
  expect(typeof resolveMode).toBe("function");
  expect(typeof OpumError).toBe("function");
  expect(exitCodes.indeterminate).toBe(7);
});
