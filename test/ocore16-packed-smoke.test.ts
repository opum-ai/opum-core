import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertManifest } from "../scripts/check-package.mjs";
import {
  assertNodeOnlyTree,
  assertNodeRuntime,
  isAllowedSpecifier,
  scanPackedTree,
  specifiersOf,
  verifyPackedBin,
  verifyPackedTarball,
} from "../scripts/smoke-packed.mjs";
import { candidateTarball } from "./tar-fixtures";

/**
 * OCORE-16: the packed-bytes smoke. Each refusal runs beside a clean fixture
 * accepted in the same file, so a green run means the check accepts good bytes
 * and rejects each bad one. The real packed tarball is the positive control for
 * the exact file list, run by `node scripts/smoke-packed.mjs` in `bun run check`.
 */

const root = join(__dirname, "..");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const CLEAN = 'const fs = require("node:fs");\nconst o = require("./other.js");\n';

function fixture(
  options: { manifest?: Record<string, unknown>; dist?: string; bin?: string } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore16-"));
  made.push(dir);
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", version: "1.2.3", ...options.manifest }),
  );
  writeFileSync(
    join(dir, "bin", "opum.cjs"),
    options.bin ?? 'process.stdout.write("1.2.3\\n");\n',
  );
  writeFileSync(join(dir, "dist", "index.js"), options.dist ?? CLEAN);
  return dir;
}

test("a clean packed tree passes the scan and reports how many JS files it read", () => {
  expect(scanPackedTree(fixture())).toBeGreaterThan(0);
});

test("a declared runtime dependency is refused", () => {
  const dir = fixture({ manifest: { dependencies: { left: "1.0.0" } } });
  expect(() => scanPackedTree(dir)).toThrow("declares dependencies");
});

test("an import of a non-built-in package is refused", () => {
  expect(() => scanPackedTree(fixture({ dist: 'require("left-pad");\n' }))).toThrow(
    '"left-pad"',
  );
  expect(() =>
    scanPackedTree(fixture({ dist: 'require ("left-pad");\n' })),
  ).toThrow('"left-pad"');
  expect(() =>
    scanPackedTree(fixture({ dist: 'import x from "bun:sqlite";\n' })),
  ).toThrow('"bun:sqlite"');
  expect(() => scanPackedTree(fixture({ dist: 'require("test");\n' }))).toThrow(
    '"test"',
  );
});

test("the scan fails closed on what it cannot classify", () => {
  // OCORE-38: each source names its own refusal, so a source that stopped
  // parsing cannot pass on the shared phrase in the parse-error message.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["require(name);\n", "a non-literal require( call"],
    ["import(name);\n", "a non-literal import( call"],
    ["require(`left-${x}`);\n", "a non-literal require( call"],
    ['require("a" + b);\n', "a non-literal require( call"],
    [
      'require("node:module").createRequire(__filename)("x");\n',
      "a createRequire reference",
    ],
    ['module.require("x");\n', "a module reference other than module.exports"],
    ['process.dlopen(m, "x");\n', "a dlopen reference"],
    ['const r = require;\nr("left-pad");\n', "a require reference"],
  ];
  for (const [dist, reason] of cases)
    expect(() => scanPackedTree(fixture({ dist }))).toThrow(reason);
  // Positive control: a literal call is not refused.
  expect(() => scanPackedTree(fixture())).not.toThrow();
  // OCORE-22's AST walk allows a `require` reference only as a literal call's
  // callee, so `require.resolve` now fails closed too.
  expect(() =>
    scanPackedTree(fixture({ dist: CLEAN + 'require.resolve("./other.js");\n' })),
  ).toThrow("a require reference");
});

test("a relative specifier that leaves the package is refused", () => {
  expect(() =>
    scanPackedTree(fixture({ dist: 'require("../../outside.js");\n' })),
  ).toThrow("outside.js");
  expect(() => scanPackedTree(fixture())).not.toThrow();
});

test("the tree must hold exactly the published files", () => {
  // The fixture is not the real package, so the exact-list assertion refuses it.
  expect(() => assertNodeOnlyTree(fixture())).toThrow("expected exactly");
});

test("specifier classification", () => {
  expect(
    specifiersOf('require("a"); import("b"); import c from "d";\nimport "e";'),
  ).toEqual(["a", "b", "d", "e"]);
  const dir = join(tmpdir(), "pkg");
  const file = join(dir, "dist", "x.js");
  expect(isAllowedSpecifier("node:fs", file, dir)).toBe(true);
  expect(isAllowedSpecifier("fs", file, dir)).toBe(true);
  // OCORE-22 round 2: an explicit allowlist refuses every other built-in.
  expect(isAllowedSpecifier("fs/promises", file, dir)).toBe(false);
  expect(isAllowedSpecifier("./y.js", file, dir)).toBe(true);
  expect(isAllowedSpecifier("../../z.js", file, dir)).toBe(false);
  expect(isAllowedSpecifier("bun:test", file, dir)).toBe(false);
  expect(isAllowedSpecifier("test", file, dir)).toBe(false);
});

test("the packed bin check accepts a clean bin and refuses a missing bin, a wrong version and a failing bin", () => {
  expect(() => verifyPackedBin(fixture(), "1.2.3")).not.toThrow();
  expect(() => verifyPackedBin(fixture(), "9.9.9")).toThrow("expected");
  expect(() => verifyPackedBin(fixture({ bin: "process.exit(3);\n" }), "1.2.3")).toThrow(
    "exited 3",
  );
  const noBin = fixture();
  rmSync(join(noBin, "bin", "opum.cjs"));
  expect(() => verifyPackedBin(noBin, "1.2.3")).toThrow("exited");
});

test("the gate refuses to run under Bun", () => {
  // `bun test` runs under Bun, so the refusal must fire here; CI runs the gate itself under Node.
  expect(() => assertNodeRuntime()).toThrow("under Node");
});

test("the strict reader must agree with the packed tarball and the tree tar extracts from it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore16-tar-"));
  made.push(dir);
  const packageDir = join(dir, "package");
  mkdirSync(packageDir);
  const manifest = JSON.stringify({ name: "@opum-ai/core", version: "1.0.0" });
  writeFileSync(join(packageDir, "package.json"), manifest);
  writeFileSync(join(packageDir, "index.js"), "module.exports = 1;\n");
  const tarball = join(dir, "candidate.tgz");
  writeFileSync(tarball, candidateTarball());
  expect(verifyPackedTarball(tarball, packageDir)).toBe(2);
  // The tarball's own manifest and the extracted tree must be the same package.
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@opum-ai/core", version: "2.0.0" }));
  expect(() => verifyPackedTarball(tarball, packageDir)).toThrow("extracted manifest");
  writeFileSync(join(packageDir, "package.json"), manifest);
  // A size disagreement between the reader's header and the extracted file is a refusal too.
  writeFileSync(join(packageDir, "index.js"), "module.exports = 12345;\n");
  expect(() => verifyPackedTarball(tarball, packageDir)).toThrow("but tar extracted 24 bytes");
  writeFileSync(join(packageDir, "index.js"), "module.exports = 1;\n");
  // A file the reader does not see is a disagreement with tar, not a pass.
  writeFileSync(join(packageDir, "extra.js"), "x");
  expect(() => verifyPackedTarball(tarball, packageDir)).toThrow("but tar extracted");
  // Bytes that are not a tarball at all refuse rather than pass on a zero-entry read.
  writeFileSync(tarball, "not a tarball");
  expect(() => verifyPackedTarball(tarball, packageDir)).toThrow("not gzip");
});

test("the smoke gate's main() runs verifyPackedTarball on the packed tarball", () => {
  const source = readFileSync(join(root, "scripts/smoke-packed.mjs"), "utf8");
  const start = source.indexOf("async function main()");
  const end = source.indexOf("\n}\n", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const mainBody = source.slice(start, end);
  expect(mainBody).toMatch(/verifyPackedTarball\(join\(out, entry\.filename\), packageDir\)/);
});

test("the manifest check refuses a wrong license, repository, files list or bin", async () => {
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
  expect(() =>
    assertManifest({
      ...committed,
      bin: { opum: "./bin/opum.cjs", extra: "./bin/x.cjs" },
    }),
  ).toThrow("bin");
});
