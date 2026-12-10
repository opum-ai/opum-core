// OCORE-16: the Node-only smoke of the PACKED bytes. `npm pack` builds the real
// tarball, it is extracted into an empty directory, and the extracted bin runs
// under the current Node with an empty PATH (so no Bun, npm or shell helper can
// be found). It also proves the packed tree has no runtime dependency outside
// Node built-ins: the manifest declares none, and the shipped JavaScript loads
// only relative files inside the package and Node built-ins. The scan FAILS
// CLOSED: a `require(` or `import(` it cannot classify as a literal string, and
// any `createRequire`, `module.require` or `dlopen`, is refused.
// It publishes nothing and runs no lifecycle script (`--ignore-scripts`).
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { isBuiltin } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
 * Every module specifier a JS source loads, or a throw when it cannot tell.
 * Literal `require("x")`, `import("x")`, `from "x"` and bare `import "x"` are
 * returned; any other `require(` / `import(` call, and the escape hatches
 * `createRequire`, `module.require`, `dlopen` and any other `require` reference
 * (an alias) are refused.
 */
export function specifiersOf(source) {
  const found = [];
  for (const match of source.matchAll(/\b(require|import)\s*\(/g)) {
    const rest = source.slice(match.index + match[0].length);
    const literal = /^\s*(["'])([^"'`\\\n]+)\1\s*\)/.exec(rest);
    if (!literal)
      throw new Error(
        `a non-literal ${match[1]}( call, which the scan cannot classify`,
      );
    found.push(literal[2]);
  }
  for (const match of source.matchAll(/\bfrom\s+(["'])([^"']+)\1/g))
    found.push(match[2]);
  for (const match of source.matchAll(/^\s*import\s+(["'])([^"']+)\1/gm))
    found.push(match[2]);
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
      { cwd: root, maxBuffer: 8 * 1024 * 1024 },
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

// realpath on both sides: through a symlinked path the plain comparison is false and
// the script would exit 0 having checked nothing. A missing path is false, not a throw.
function isMain() {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await main();
