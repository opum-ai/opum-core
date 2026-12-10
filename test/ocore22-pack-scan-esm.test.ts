import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

import { EXPECTED_FILES } from "../scripts/check-package.mjs";
import {
  assertNodeOnlyTree,
  isAllowedSpecifier,
  scanPackedTree,
  specifiersOf,
} from "../scripts/smoke-packed.mjs";

/**
 * OCORE-22: the packed scan is a TypeScript AST walk (the Opus review of
 * opum-ai/opum-core#44 replaced the token scanner). Every refusal runs beside a
 * clean control accepted in the same file, so a green suite means the walk both
 * accepts good bytes and rejects each bad form.
 */

const root = join(__dirname, "..");
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ocore22-"));
  made.push(dir);
  return dir;
}

/** A fixture package with exactly the published file list (AC1 control). */
function exactPackage(): string {
  const dir = tempDir();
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

/** A fixture package whose one JS file is `source`. */
function packageWith(source: string): string {
  const dir = tempDir();
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@opum-ai/core", version: "1.0.0" }),
  );
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "index.js"), source);
  return dir;
}

function jsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...jsFilesUnder(path));
    else if (/\.(c|m)?js$/.test(path)) out.push(path);
  }
  return out;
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

test("the walk classifies the static forms it understands", () => {
  expect(
    specifiersOf('require("a");\nimport("b");\nimport c from "d";\nimport "e";\n'),
  ).toEqual(["a", "b", "d", "e"]);
  // Re-export edges are import edges too.
  expect(
    specifiersOf('export { x } from "./x.js";\nexport * from "./y.js";\n'),
  ).toEqual(["./x.js", "./y.js"]);
  // import.meta is a meta property, not a load; prose and a local `from` are
  // not identifiers the walk refuses.
  expect(
    specifiersOf(
      'import.meta.url;\nconst from = 1; // from "x"\nconst s = "import x from \\"y\\"";\n',
    ),
  ).toEqual([]);
});

test("a hidden literal call in a template or behind a regex is still refused", () => {
  for (const source of [
    'const s = `${require("left-pad")}`;\n',
    'const r = /a\\//; require("left-pad");\n',
    'const r = /[/*]/; require("left-pad"); /* */\n',
    'const r = /"/; require("left-pad"); const t = "";\n',
    'const t = `${"`"}`; require("left-pad"); const u = `x`;\n',
  ])
    expect(() => scanPackedTree(packageWith(source))).toThrow('"left-pad"');
});

test("the form the old clause classifier accepted is refused", () => {
  // `import("left-pad"), from` is valid through ASI, so the parser keeps it and
  // the import call's specifier is caught; a real parse error is caught the
  // same way. Either outcome refuses the file.
  expect(() =>
    scanPackedTree(
      packageWith('try { import/**/("left-pad"), from\n"./x.js" } catch {}\n'),
    ),
  ).toThrow('"left-pad"');
  expect(() => scanPackedTree(packageWith("const x = ;\n"))).toThrow(
    "parse error",
  );
});

test("dangerous identifiers, escaped loaders and a foreign hashbang are refused", () => {
  for (const source of [
    'module["re" + "quire"]("left-pad");\n',
    'module.constructor._load("left-pad");\n',
    'const f = arguments[1];\n',
    'eval("req" + "uire")("left-pad");\n',
    'require(name);\n',
    'process.getBuiltinModule("module")["create" + "Require"]("left-pad");\n',
    '#!/usr/bin/env -S node -r left-pad\nrequire("node:fs");\n',
  ])
    expect(() => scanPackedTree(packageWith(source))).toThrow("cannot classify");
});

test("plain CJS, ESM imports, re-exports, import.meta and the allowed hashbang pass", () => {
  expect(() =>
    scanPackedTree(
      packageWith(
        '#!/usr/bin/env node\nconst fs = require("node:fs");\nmodule.exports = { fs };\n',
      ),
    ),
  ).not.toThrow();
  expect(() =>
    scanPackedTree(
      packageWith(
        'import x from "./x.js";\nexport { y } from "./y.js";\nimport.meta.url;\n',
      ),
    ),
  ).not.toThrow();
});

test("every built dist file and bin/opum.cjs pass the scanner", () => {
  // Finding 3: a false refusal shows up here, in bun test, not first in the
  // release package job. In a job whose test step runs before build (CI source
  // gates), build the current source first.
  const dist = join(root, "dist");
  if (!existsSync(join(dist, "index.js"))) {
    const result = spawnSync(
      "node",
      [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  }
  const files = [join(root, "bin", "opum.cjs"), ...jsFilesUnder(dist)];
  expect(files.length).toBeGreaterThanOrEqual(11);
  let specifiers = 0;
  for (const file of files) {
    const label = relative(root, file).split(sep).join("/");
    for (const specifier of specifiersOf(readFileSync(file, "utf8"), label)) {
      specifiers += 1;
      if (!isAllowedSpecifier(specifier, file, root))
        throw new Error(`${label}: ${specifier} is not allowed`);
    }
  }
  expect(specifiers).toBeGreaterThan(0);
});
