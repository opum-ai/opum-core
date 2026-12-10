import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EXPECTED_FILES } from "../scripts/check-package.mjs";
import {
  assertNodeOnlyTree,
  scanPackedTree,
  specifiersOf,
} from "../scripts/smoke-packed.mjs";

/**
 * OCORE-22: the gaps the OCORE-16 review of opum-ai/opum-core#18 left open.
 * Every refusal runs beside a clean control accepted in the same file, so a
 * green suite means the scan both accepts good bytes and rejects each bad form.
 */

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function exactPackage(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore22-"));
  made.push(dir);
  for (const file of EXPECTED_FILES) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    const content =
      file === "package.json"
        ? JSON.stringify({ name: "@opum-ai/core", version: "1.0.0" })
        : /\.(c|m)?js$/.test(file)
          ? "module.exports = {};\n"
          : "";
    writeFileSync(path, content);
  }
  return dir;
}

test("a fixture of exactly EXPECTED_FILES is the clean control for the file-list check", () => {
  // AC1: the positive control the OCORE-16 test lacked (it only proved refusal).
  expect(assertNodeOnlyTree(exactPackage())).toBe(11);
});

test("the same exact fixture with one extra file is refused", () => {
  const dir = exactPackage();
  writeFileSync(
    join(dir, "dist", "stale-from-another-branch.js"),
    "module.exports = 1;\n",
  );
  expect(() => assertNodeOnlyTree(dir)).toThrow("expected exactly");
});

test("minified, mid-line and comment-spliced static forms fail closed", () => {
  // Red cases: each cannot be classified, so it must be refused, not passed.
  for (const source of [
    'from"x";\n',
    'import"x";\n',
    'const a = 1; import "x";\n',
    "import/**/(\"x\");\n",
    'export { x } from"y";\n',
  ])
    expect(() => specifiersOf(source)).toThrow("cannot classify");

  // Green controls accepted in the same file: the classified static forms.
  expect(
    specifiersOf('require("a");\nimport("b");\nimport c from "d";\nimport "e";\n'),
  ).toEqual(["a", "b", "d", "e"]);
});

test("re-export edges are classified, so their specifier is checked", () => {
  // `export ... from "x"` and `export * from "x"` are import edges too.
  expect(
    specifiersOf('export { x } from "pkg-a";\nexport * from "pkg-b";\n'),
  ).toEqual(["pkg-a", "pkg-b"]);
  const dir = exactPackage();
  writeFileSync(join(dir, "dist", "cli.js"), 'export * from "left-pad";\n');
  expect(() => scanPackedTree(dir)).toThrow('"left-pad"');
});

test("prose in comments and strings is not a module load, and import.meta is allowed", () => {
  expect(
    specifiersOf('const note = "text from here"; // from a comment\nimport.meta.url;\n'),
  ).toEqual([]);
  expect(specifiersOf('const s = \'from "left-pad"\'; // import "x"\n')).toEqual([]);
  // A `from` that IS code but is not a classified form still fails closed.
  expect(() => specifiersOf("const from = 1;\n")).toThrow("a from reference");
});
