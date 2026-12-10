import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertManifest } from "../scripts/check-package.mjs";
import {
  assertNodeOnlyTree,
  isAllowedSpecifier,
  runPackedBin,
  specifiersOf,
} from "../scripts/smoke-packed.mjs";

/**
 * OCORE-16: the packed-bytes smoke. Each refusal runs beside a clean fixture
 * accepted in the same file, so a green run means the check accepts good bytes
 * and rejects each bad one.
 */

const root = join(__dirname, "..");

function fixture(options: {
  manifest?: Record<string, unknown>;
  dist?: string;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore16-"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", version: "1.2.3", ...options.manifest }),
  );
  writeFileSync(
    join(dir, "bin", "opum.cjs"),
    'process.stdout.write("1.2.3\\n");\n',
  );
  writeFileSync(
    join(dir, "dist", "index.js"),
    options.dist ?? 'const fs = require("node:fs");\nconst p = require("../dist/other.js");\n',
  );
  return dir;
}

test("a clean packed tree passes and reports how many JS files it read", () => {
  expect(assertNodeOnlyTree(fixture({}))).toBeGreaterThan(0);
});

test("a declared runtime dependency is refused", () => {
  const dir = fixture({ manifest: { dependencies: { left: "1.0.0" } } });
  expect(() => assertNodeOnlyTree(dir)).toThrow("declares dependencies");
});

test("an import of a non-built-in package is refused", () => {
  const dir = fixture({ dist: 'const x = require("left-pad");\n' });
  expect(() => assertNodeOnlyTree(dir)).toThrow('"left-pad"');
  expect(() =>
    assertNodeOnlyTree(fixture({ dist: 'import x from "bun:sqlite";\n' })),
  ).toThrow('"bun:sqlite"');
});

test("specifier classification", () => {
  expect(specifiersOf('require("a"); import("b"); import c from "d";\nimport "e";')).toEqual(
    ["a", "b", "d", "e"],
  );
  expect(isAllowedSpecifier("node:fs")).toBe(true);
  expect(isAllowedSpecifier("fs/promises")).toBe(true);
  expect(isAllowedSpecifier("./x.js")).toBe(true);
  expect(isAllowedSpecifier("bun:test")).toBe(false);
});

test("the bin runs with an empty PATH, and a failing bin is seen", () => {
  const ok = runPackedBin(fixture({}), ["--version"]);
  expect(ok.status).toBe(0);
  expect(ok.stdout.trim()).toBe("1.2.3");
  const dir = fixture({});
  writeFileSync(join(dir, "bin", "opum.cjs"), "process.exit(3);\n");
  expect(runPackedBin(dir, []).status).toBe(3);
});

test("the manifest check refuses a wrong license, repository or files list", async () => {
  const committed = JSON.parse(
    await Bun.file(join(root, "package.json")).text(),
  ) as Record<string, unknown>;
  expect(() => assertManifest(committed)).not.toThrow();
  expect(() => assertManifest({ ...committed, license: "ISC" })).toThrow("license");
  expect(() =>
    assertManifest({ ...committed, repository: { type: "git", url: "x" } }),
  ).toThrow("repository.url");
  expect(() => assertManifest({ ...committed, files: ["bin/", "dist/"] })).toThrow(
    "files",
  );
});
