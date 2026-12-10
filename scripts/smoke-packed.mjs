// OCORE-16: the Node-only smoke of the PACKED bytes. `npm pack` builds the real
// tarball, it is extracted into an empty directory, and the extracted bin runs
// under the current Node with an empty PATH (so no Bun, npm or shell helper can
// be found). It also proves the packed tree has no runtime dependency outside
// Node built-ins: the manifest declares none, and the shipped JavaScript loads
// only relative files inside the package and Node built-ins.
// OCORE-22: the scan FAILS CLOSED on the static ESM forms too. A `require(` or
// `import(` it cannot classify as a literal string, a static `from "x"` it
// cannot classify, any `import` or `from` token outside a classified form
// (except `import.meta`), and any `createRequire`, `module.require` or
// `dlopen`, is refused. Comments and string/template contents are masked
// first, so prose cannot trip the token check.
// It publishes nothing and runs no lifecycle script (`--ignore-scripts`).
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { isMain } from "./is-main.mjs";
import { isolateNpmEnv } from "./npm-env.mjs";
import { promisify } from "node:util";

import { assertFileList } from "./check-package.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

const DEPENDENCY_FIELDS = Object.freeze([
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
]);

/** The gate measures Node; under Bun it would measure the wrong runtime. */
export function assertNodeRuntime() {
  if (process.versions.bun !== undefined)
    throw new Error("the packed smoke must run under Node, not Bun");
}

/**
 * A same-length mask of `source`: 1 where a character is inside a comment or a
 * string/template literal, 0 where it is code. Template literals are masked
 * whole (including `${...}` bodies): no shipped module load may hide in one,
 * and the specifier regexes below still read the raw source. The mask lets the
 * token check see code only, so English prose cannot trip it.
 */
function codeMask(source) {
  const mask = new Uint8Array(source.length);
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? source.length : end;
      mask.fill(1, i, stop);
      i = stop;
    } else if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      mask.fill(1, i, stop);
      i = stop;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== ch) {
        j += source[j] === "\\" ? 2 : 1;
      }
      const stop = Math.min(j + 1, source.length);
      mask.fill(1, i, stop);
      i = stop;
    } else {
      i += 1;
    }
  }
  return mask;
}

/**
 * Every module specifier a JS source loads, or a throw when it cannot tell.
 * Literal `require("x")`, `import("x")`, `from "x"` and a line-start bare
 * `import "x"` are returned; any other `require(` / `import(` call, any
 * `import` or `from` token outside a classified form (except `import.meta`),
 * and the escape hatches `createRequire`, `module.require`, `dlopen` and any
 * other `require` reference (an alias) are refused. The minified forms
 * `from"x"`, `import"x"`, a mid-line `import "x"` and a comment spliced between
 * `import` and `(` are therefore refused rather than passed silently.
 */
export function specifiersOf(source) {
  const found = [];
  const mask = codeMask(source);
  const classify = (start, end) => mask.fill(1, start, end);
  const isCode = (index) => mask[index] === 0;

  for (const match of source.matchAll(/\b(require|import)\s*\(/g)) {
    if (!isCode(match.index)) continue;
    const rest = source.slice(match.index + match[0].length);
    const literal = /^\s*(["'])([^"'`\\\n]+)\1\s*\)/.exec(rest);
    if (!literal)
      throw new Error(
        `a non-literal ${match[1]}( call, which the scan cannot classify`,
      );
    found.push(literal[2]);
    classify(match.index, match.index + match[0].length + literal[0].length);
  }
  // `import <clause> from "x"` marks its `import` token; the `from` matcher
  // below records the specifier exactly once.
  for (const match of source.matchAll(/\bimport\b[^;\n]*?\bfrom\s+(["'])/g))
    if (isCode(match.index)) classify(match.index, match.index + "import".length);
  for (const match of source.matchAll(/\bfrom\s+(["'])([^"'`\\\n]+)\1/g)) {
    if (!isCode(match.index)) continue;
    found.push(match[2]);
    classify(match.index, match.index + match[0].length);
  }
  for (const match of source.matchAll(/^\s*import\s+(["'])([^"'`\\\n]+)\1/gm)) {
    if (!isCode(match.index)) continue;
    found.push(match[2]);
    classify(match.index, match.index + match[0].length);
  }
  // `import.meta` is a meta property, not a module load.
  for (const match of source.matchAll(/\bimport\s*\.\s*meta\b/g))
    classify(match.index, match.index + match[0].length);
  for (const match of source.matchAll(/\bimport\b/g))
    if (isCode(match.index))
      throw new Error("an import reference the scan cannot classify");
  for (const match of source.matchAll(/\bfrom\b/g))
    if (isCode(match.index))
      throw new Error("a from reference the scan cannot classify");
  // An aliased require (`const r = require; r("x")`) never matches the call
  // pattern above, so any `require` token that is not a classified literal call
  // or `require.resolve` is refused.
  const withoutLiteralCalls = source.replace(
    /\brequire\s*\(\s*(["'])[^"'`\\\n]+\1\s*\)/g,
    "",
  );
  if (/\brequire\b(?!\s*\.\s*resolve\b)/.test(withoutLiteralCalls))
    throw new Error("a require reference the scan cannot classify");
  if (/\bcreateRequire\b|\bmodule\s*\.\s*require\b|\bdlopen\b/.test(source))
    throw new Error(
      "createRequire, module.require or dlopen, which the scan cannot classify",
    );
  return found;
}

/**
 * A specifier is allowed when it is a Node built-in (never a `bun:` name) or a
 * relative path that resolves inside the package directory.
 */
export function isAllowedSpecifier(specifier, fromFile, packageDir) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const target = resolve(dirname(fromFile), specifier);
    return target === packageDir || target.startsWith(packageDir + sep);
  }
  return !specifier.includes(":") || specifier.startsWith("node:")
    ? isBuiltin(specifier)
    : false;
}

function filesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push(path);
  }
  return out;
}

/**
 * Pure scan of an extracted package directory: no runtime dependency is
 * declared and every JS file loads only allowed specifiers. Returns the number
 * of JS files scanned so a caller can refuse a zero-input pass.
 */
export function scanPackedTree(packageDir) {
  const dir = resolve(packageDir);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const field of DEPENDENCY_FIELDS) {
    const value = manifest[field];
    if (value !== undefined && Object.keys(value).length > 0)
      throw new Error(`the packed manifest declares ${field}`);
  }
  const files = filesUnder(dir).filter((file) => /\.(c|m)?js$/.test(file));
  if (files.length === 0) throw new Error("the packed tree has no JS files");
  for (const file of files)
    for (const specifier of specifiersOf(readFileSync(file, "utf8")))
      if (!isAllowedSpecifier(specifier, file, dir))
        throw new Error(
          `${relative(dir, file)} loads "${specifier}", which is neither a Node built-in nor a file inside the package`,
        );
  return files.length;
}

/**
 * The extracted file list is exactly the published set (the same list
 * check-package.mjs asserts from `npm pack --dry-run`), so both checks measure
 * the same bytes and the scan skips no file; then the tree is scanned.
 */
export function assertNodeOnlyTree(packageDir) {
  const dir = resolve(packageDir);
  assertFileList(
    filesUnder(dir).map((file) => relative(dir, file).split(sep).join("/")),
  );
  return scanPackedTree(dir);
}

/** Run the packed bin with an empty PATH; returns the spawn result. */
export function runPackedBin(packageDir, args) {
  return spawnSync(process.execPath, [join(packageDir, "bin", "opum.cjs"), ...args], {
    cwd: packageDir,
    env: { PATH: "" },
    encoding: "utf8",
  });
}

/** The packed bin must exit 0 and print the manifest version. */
export function verifyPackedBin(packageDir, version) {
  const result = runPackedBin(packageDir, ["--version"]);
  if (result.status !== 0)
    throw new Error(
      `the packed bin exited ${result.status}: ${result.stderr || result.error}`,
    );
  if (result.stdout.trim() !== version)
    throw new Error(
      `the packed bin printed ${JSON.stringify(result.stdout.trim())}, expected ${JSON.stringify(version)}`,
    );
}

async function main() {
  assertNodeRuntime();
  const work = mkdtempSync(join(tmpdir(), "opum-core-smoke-"));
  try {
    const out = join(work, "tarball");
    const extracted = join(work, "extracted");
    mkdirSync(out);
    mkdirSync(extracted);
    const { stdout } = await execFile(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--pack-destination", out],
      { cwd: root, maxBuffer: 8 * 1024 * 1024, env: isolateNpmEnv() },
    );
    const parsed = JSON.parse(stdout);
    const [entry] = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
    if (!entry?.filename) throw new Error("npm pack reported no tarball");
    await execFile("tar", ["-xzf", join(out, entry.filename), "-C", extracted]);
    const packageDir = join(extracted, "package");

    const jsFiles = assertNodeOnlyTree(packageDir);
    const { version } = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    );
    verifyPackedBin(packageDir, version);
    process.stdout.write(
      `packed smoke OK: ${entry.filename}, ${jsFiles} JS files, node ${process.version}, bin printed ${version}\n`,
    );
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
