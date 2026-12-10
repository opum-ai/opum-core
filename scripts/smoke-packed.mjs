// OCORE-16: the Node-only smoke of the PACKED bytes. `npm pack` builds the real
// tarball, it is extracted into an empty directory, and the extracted bin runs
// under the current Node with an empty PATH (so no Bun, npm or shell helper can
// be found). It also proves the packed tree has no runtime dependency outside
// Node built-ins: the manifest declares none, and every `require` and `import`
// specifier in the shipped JavaScript is relative or a Node built-in.
// It publishes nothing and runs no lifecycle script (`--ignore-scripts`).
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { builtinModules } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

const DEPENDENCY_FIELDS = Object.freeze([
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
]);

// Bun lists its own `bun:*` modules in builtinModules; only Node's count here.
const BUILTINS = new Set(
  builtinModules
    .map((name) => name.replace(/^node:/, ""))
    .filter((name) => !name.includes(":")),
);

/** Every `require("x")`, `from "x"` and `import("x")` specifier in a JS source. */
export function specifiersOf(source) {
  const found = [];
  const pattern =
    /\brequire\(\s*["']([^"']+)["']\s*\)|\bfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gm;
  for (const match of source.matchAll(pattern))
    found.push(match[1] ?? match[2] ?? match[3] ?? match[4]);
  return found;
}

export function isAllowedSpecifier(specifier) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) return true;
  const name = specifier.replace(/^node:/, "").split("/")[0];
  if (name.includes(":")) return false;
  return BUILTINS.has(name);
}

function jsFilesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...jsFilesUnder(path));
    else if (/\.(c|m)?js$/.test(entry)) out.push(path);
  }
  return out;
}

/**
 * Pure check of an extracted package directory: no declared runtime dependency
 * and no import of anything but a relative path or a Node built-in. Returns the
 * number of JS files read so a caller can refuse a zero-input pass.
 */
export function assertNodeOnlyTree(packageDir) {
  const manifest = JSON.parse(
    readFileSync(join(packageDir, "package.json"), "utf8"),
  );
  for (const field of DEPENDENCY_FIELDS) {
    const value = manifest[field];
    if (value !== undefined && Object.keys(value).length > 0)
      throw new Error(`the packed manifest declares ${field}`);
  }
  const files = jsFilesUnder(packageDir);
  if (files.length === 0) throw new Error("the packed tree has no JS files");
  for (const file of files)
    for (const specifier of specifiersOf(readFileSync(file, "utf8")))
      if (!isAllowedSpecifier(specifier))
        throw new Error(
          `${file.slice(packageDir.length + 1)} imports "${specifier}", which is neither relative nor a Node built-in`,
        );
  return files.length;
}

/** Run the packed bin with an empty PATH; returns the spawn result. */
export function runPackedBin(packageDir, args) {
  return spawnSync(process.execPath, [join(packageDir, "bin", "opum.cjs"), ...args], {
    cwd: packageDir,
    env: { PATH: "" },
    encoding: "utf8",
  });
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), "opum-core-smoke-"));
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
  const { version } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const result = runPackedBin(packageDir, ["--version"]);
  if (result.status !== 0)
    throw new Error(
      `the packed bin exited ${result.status}: ${result.stderr || result.error}`,
    );
  if (result.stdout.trim() !== version)
    throw new Error(
      `the packed bin printed ${JSON.stringify(result.stdout.trim())}, expected ${JSON.stringify(version)}`,
    );
  process.stdout.write(
    `packed smoke OK: ${entry.filename}, ${jsFiles} JS files, node ${process.version}, bin printed ${version}\n`,
  );
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exitCode = await main();
