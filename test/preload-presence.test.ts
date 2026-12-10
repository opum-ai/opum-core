import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Fleet finding 8 (loud preload): this file NEVER imports test/fixture-guard.ts. It proves the guard is
 * installed by bunfig's preload, so deleting the preload entry cannot leave the guard "tested" while
 * absent — the guard's own unit tests import it directly and would still pass.
 */
test("the fixture guard is installed by bunfig's preload, not by an import in this file", () => {
  expect((globalThis as Record<symbol, unknown>)[Symbol.for("opum-core.fixtureGuard")]).toBe(true);
  const bunfig = readFileSync(join(__dirname, "..", "bunfig.toml"), "utf8");
  expect(bunfig).toContain('preload = ["./test/fixture-guard.ts"]');
});
