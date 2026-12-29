// OCORE-16: the Node-only smoke of the PACKED bytes. `npm pack` builds the real
// tarball, it is extracted into an empty directory, and the extracted bin runs
// under the current Node with an empty PATH (so no Bun, npm or shell helper can
// be found). It also proves the packed tree has no runtime dependency outside
// Node built-ins: the manifest declares none, and the shipped JavaScript loads
// only relative files inside the package and Node built-ins.
//
// OCORE-22: the scan is a TypeScript AST walk, not a token scanner. Each file is
// parsed with ts.createSourceFile; a parse error is refused. Allowed are
// ImportDeclaration and ExportDeclaration with a StringLiteral module specifier,
// a call `import("x")` or `require("x")` with exactly one StringLiteral
// argument, and `import.meta`. Every other Identifier whose decoded text is
// require, eval, arguments, createRequire, getBuiltinModule, dlopen, _load,
// Function, mainModule, caller or callee is refused, as is any `module`
// reference other than `module.exports` (a locally bound `module` is a plain
// variable, and an element access on `module` is refused even then). A
// top-level `var module` outside
// every function is refused because it aliases the CommonJS wrapper's own
// `module` rather than creating a binding. An `import x = require("y")`
// declaration is refused. A hashbang other than exactly `#!/usr/bin/env node`
// is refused. Every specifier is checked with isAllowedSpecifier, an explicit
// allowlist of the Node built-ins the shipped dist actually loads. The scan
// guards against undeclared and accidental loads; it cannot stop a deliberately
// obfuscated one while child_process is allowed, so code review is the control
// for that. Comments and string contents are never identifiers, so prose cannot
// trip the walk.
//
// The parser is the `typescript` devDependency. Both jobs that run this script
// (ci.yml package-content and release.yml's package job) run `bun install`
// first, so it is present; if it cannot be loaded this module throws rather
// than skipping the scan.
//
// It publishes nothing and runs no lifecycle script (`--ignore-scripts`).
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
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
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { isMain } from "./is-main.mjs";
import { isolateNpmEnv } from "./npm-env.mjs";

import { assertFileList } from "./check-package.mjs";
import { readCandidateTarball } from "./candidate-tarball.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** The typescript entry point of the repository's own install. */
export function resolveTypescriptPath(projectRoot = root) {
  return createRequire(join(projectRoot, "package.json")).resolve("typescript");
}

/** Refuse a typescript resolved from outside the repository's install. */
export function assertTypescriptUnder(projectRoot, resolvedPath) {
  const prefix = join(resolve(projectRoot), "node_modules") + sep;
  if (!resolve(resolvedPath).startsWith(prefix))
    throw new Error(
      `typescript resolved to ${resolvedPath}, outside ${prefix}; the packed smoke must use the repository's own install`,
    );
  return resolvedPath;
}

function typescriptLoadError(error) {
  return new Error(
    `the packed smoke needs the typescript devDependency from this repository's install, and it could not be loaded: ${error instanceof Error ? error.message : String(error)}. Run the repository install before this check; it must not be skipped.`,
  );
}

/** The typescript entry point the scan loaded, under the repository's install. */
export const typescriptPath = (() => {
  try {
    return assertTypescriptUnder(root, resolveTypescriptPath(root));
  } catch (error) {
    throw typescriptLoadError(error);
  }
})();

let ts;
try {
  ts = (await import(pathToFileURL(typescriptPath).href)).default;
} catch (error) {
  throw typescriptLoadError(error);
}

const DEPENDENCY_FIELDS = Object.freeze([
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
]);

/** Names that are refused wherever they appear as an Identifier. */
const DENIED_IDENTIFIERS = Object.freeze([
  "require",
  "eval",
  "arguments",
  "createRequire",
  "getBuiltinModule",
  "dlopen",
  "_load",
  "Function",
  "mainModule",
  "caller",
  "callee",
]);

/** The Node built-ins the shipped dist actually loads, in both spellings. */
const ALLOWED_SPECIFIERS = Object.freeze([
  "node:child_process",
  "node:fs",
  "node:os",
  "node:path",
  "node:readline",
  "node:util",
  "child_process",
  "fs",
  "os",
  "path",
  "readline",
  "util",
]);

/** The one hashbang the packed bin may carry. */
const ALLOWED_HASHBANG = "#!/usr/bin/env node";

/** The gate measures Node; under Bun it would measure the wrong runtime. */
export function assertNodeRuntime() {
  if (process.versions.bun !== undefined)
    throw new Error("the packed smoke must run under Node, not Bun");
}

function isFunctionLike(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

/** Names bound by a declaration (Identifier or a nested binding pattern). */
function bindingNames(name, into) {
  if (ts.isIdentifier(name)) into.add(name.text);
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
    for (const element of name.elements)
      if (ts.isBindingElement(element)) bindingNames(element.name, into);
}

/** Names bound by an import clause. */
function importNames(node, into) {
  const clause = node.importClause;
  if (clause === undefined) return;
  if (clause.name !== undefined) into.add(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings)) into.add(bindings.name.text);
  else for (const element of bindings.elements) into.add(element.name.text);
}

/**
 * The parse diagnostics of a parsed file, refusing a typescript that no longer
 * exposes them rather than treating a missing list as a clean parse.
 */
export function parseDiagnosticsOf(file, label) {
  if (!Array.isArray(file.parseDiagnostics))
    throw new Error(
      `${label}: typescript no longer exposes parseDiagnostics; refusing`,
    );
  return file.parseDiagnostics;
}

/**
 * Every module specifier a JS source loads, with its offset, or a throw when
 * the scan cannot classify the file. `label` names the file in errors.
 */
function scanSource(source, label) {
  const firstLineEnd = source.indexOf("\n");
  const firstLine = (
    firstLineEnd === -1 ? source : source.slice(0, firstLineEnd)
  ).replace(/\r$/, "");
  if (firstLine.startsWith("#!") && firstLine !== ALLOWED_HASHBANG)
    throw new Error(
      `${label}:1: a hashbang other than ${ALLOWED_HASHBANG} the scan cannot classify`,
    );

  const file = ts.createSourceFile(
    label,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const diagnostics = parseDiagnosticsOf(file, label);
  if (diagnostics.length > 0) {
    const position = Math.max(0, diagnostics[0].start ?? 0);
    throw new Error(
      `${label}:${position}: a parse error, so the scan cannot classify the file`,
    );
  }

  const found = [];
  const scopes = [new Set()];
  let functionDepth = 0;
  const allowed = new Set();
  const current = () => scopes[scopes.length - 1];
  const isDeclared = (name) => scopes.some((scope) => scope.has(name));
  const at = (node) => Math.max(0, node.getStart(file));
  const refuse = (node, reason) => {
    throw new Error(`${label}:${at(node)}: ${reason}`);
  };

  const visit = (node) => {
    let pushed = false;
    let functionScope = false;
    if (isFunctionLike(node)) {
      const scope = new Set();
      for (const parameter of node.parameters)
        bindingNames(parameter.name, scope);
      if (ts.isFunctionExpression(node) && node.name !== undefined)
        scope.add(node.name.text);
      scopes.push(scope);
      pushed = true;
      functionScope = true;
      functionDepth += 1;
    }
    // A block scopes its own let/const/class/function bindings. Pushing a scope
    // that is too small can only cause a false refusal, never a pass, so every
    // block-scoping node gets one before its bindings are registered.
    if (
      !pushed &&
      (ts.isBlock(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isCatchClause(node) ||
        ts.isCaseBlock(node) ||
        ts.isClassLike(node))
    ) {
      scopes.push(new Set());
      pushed = true;
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined)
      current().add(node.name.text);
    if (ts.isClassDeclaration(node) && node.name !== undefined)
      current().add(node.name.text);
    if (ts.isVariableDeclaration(node)) {
      const names = new Set();
      bindingNames(node.name, names);
      if (
        names.has("module") &&
        functionDepth === 0 &&
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.BlockScoped) === 0
      )
        refuse(
          node,
          "a var module outside any function aliases the CommonJS wrapper's module, which the scan cannot classify",
        );
      for (const name of names) current().add(name);
    }
    if (ts.isCatchClause(node) && node.variableDeclaration !== undefined)
      bindingNames(node.variableDeclaration.name, current());
    if (ts.isImportDeclaration(node)) importNames(node, current());

    if (ts.isImportEqualsDeclaration(node))
      refuse(node, "an import = declaration the scan cannot classify");

    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier !== undefined) {
        if (!ts.isStringLiteral(specifier))
          refuse(
            node,
            "a module specifier that is not a string literal the scan cannot classify",
          );
        found.push({ text: specifier.text, pos: at(specifier) });
      }
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const dynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const literalRequire = ts.isIdentifier(callee) && callee.text === "require";
      if (dynamicImport || literalRequire) {
        const [argument, ...extra] = node.arguments;
        if (
          extra.length > 0 ||
          argument === undefined ||
          !ts.isStringLiteral(argument)
        )
          refuse(
            node,
            `a non-literal ${dynamicImport ? "import" : "require"}( call, which the scan cannot classify`,
          );
        found.push({ text: argument.text, pos: at(argument) });
        allowed.add(callee);
      }
    } else if (ts.isIdentifier(node)) {
      if (!allowed.has(node)) {
        if (node.text === "module") {
          const parent = node.parent;
          const isExports =
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === node &&
            parent.name.text === "exports";
          const isElementAccess =
            ts.isElementAccessExpression(parent) && parent.expression === node;
          if (!isExports) {
            if (isElementAccess)
              refuse(node, "an element access on module the scan cannot classify");
            if (!isDeclared("module"))
              refuse(
                node,
                "a module reference other than module.exports the scan cannot classify",
              );
          }
        } else if (DENIED_IDENTIFIERS.includes(node.text)) {
          refuse(node, `a ${node.text} reference the scan cannot classify`);
        }
      }
    }

    ts.forEachChild(node, visit);
    if (functionScope) functionDepth -= 1;
    if (pushed) scopes.pop();
  };
  visit(file);
  return found;
}

/**
 * Every module specifier a JS source loads, or a throw when the scan cannot
 * classify it. `label` names the source in an error.
 */
export function specifiersOf(source, label = "<source>") {
  return scanSource(source, label).map((specifier) => specifier.text);
}

/** The packed tree's JS file list, exactly as `npm pack` lays it out. */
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
 * A specifier is allowed when it is one of the Node built-ins the shipped dist
 * actually loads (ALLOWED_SPECIFIERS, in both spellings) or a relative path that
 * resolves inside the package directory.
 */
export function isAllowedSpecifier(specifier, fromFile, packageDir) {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const target = resolve(dirname(fromFile), specifier);
    return target === packageDir || target.startsWith(packageDir + sep);
  }
  return ALLOWED_SPECIFIERS.includes(specifier);
}

/** Scan one JS file, refusing an unclassified or disallowed specifier. */
export function scanFile(file, packageDir) {
  const dir = resolve(packageDir);
  const label = relative(dir, file).split(sep).join("/");
  const specifiers = scanSource(readFileSync(file, "utf8"), label);
  for (const { text, pos } of specifiers)
    if (!isAllowedSpecifier(text, file, dir))
      throw new Error(
        `${label}:${pos}: loads "${text}", which is neither an allowed Node built-in nor a file inside the package`,
      );
  return specifiers.length;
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
  for (const file of files) scanFile(file, dir);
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

/** `opum setup --help` from the packed files must print the usage and exit 0. */
export function verifyPackedSetupHelp(packageDir) {
  const result = runPackedBin(packageDir, ["setup", "--help"]);
  if (result.status !== 0 || !result.stdout.startsWith("Usage: opum setup [options]\n"))
    throw new Error(`the packed bin's setup --help exited ${result.status}: ${result.stderr || result.stdout || result.error}`);
}

/**
 * OCORE-56 AC1: the strict candidate-tarball reader must accept the tarball
 * `npm pack` produced from the REAL built tree, and see exactly the files `tar`
 * extracted from it, at the sizes it wrote. A pax, directory or long-name shape
 * in real output, or a reader/npm disagreement about a path or a size, refuses
 * here — per PR, before candidate time — rather than only over a synthesised
 * `dist/` fixture.
 */
export function verifyPackedTarball(tarball, packageDir) {
  const { manifest, entries } = readCandidateTarball(readFileSync(tarball));
  const extracted = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  if (manifest.name !== extracted.name || manifest.version !== extracted.version)
    throw new Error(
      `the strict reader read ${manifest.name}@${manifest.version} from the packed tarball, but the extracted manifest is ${extracted.name}@${extracted.version}`,
    );
  const readerPaths = entries.map((entry) => entry.name).sort();
  const extractedFiles = filesUnder(packageDir);
  const extractedPaths = extractedFiles
    .map((file) => `package/${relative(packageDir, file).split(sep).join("/")}`)
    .sort();
  if (readerPaths.length !== extractedPaths.length || readerPaths.some((path, index) => path !== extractedPaths[index]))
    throw new Error(`the strict reader sees [${readerPaths}], but tar extracted [${extractedPaths}]`);
  const readerSizes = new Map(entries.map((entry) => [entry.name, entry.size]));
  for (const file of extractedFiles) {
    const path = `package/${relative(packageDir, file).split(sep).join("/")}`;
    const actual = statSync(file).size;
    if (readerSizes.get(path) !== actual)
      throw new Error(`the strict reader reads ${readerSizes.get(path)} bytes for ${path}, but tar extracted ${actual} bytes`);
  }
  return entries.length;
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
    const { stdout: npmOut } = await execFile("npm", ["--version"], { env: isolateNpmEnv() });
    const npmVersion = npmOut.trim();
    await execFile("tar", ["-xzf", join(out, entry.filename), "-C", extracted]);
    const packageDir = join(extracted, "package");

    // OCORE-56 AC1: the strict reader runs on the tarball packed from the REAL built
    // dist (not the synthesised fixture bun test covers), and must see what tar extracted.
    const readerEntries = verifyPackedTarball(join(out, entry.filename), packageDir);
    const jsFiles = assertNodeOnlyTree(packageDir);
    const { version } = JSON.parse(
      readFileSync(join(packageDir, "package.json"), "utf8"),
    );
    verifyPackedBin(packageDir, version);
    verifyPackedSetupHelp(packageDir);
    process.stdout.write(
      `packed smoke OK: ${entry.filename}, ${jsFiles} JS files, ${readerEntries} reader entries, node ${process.version}, npm ${npmVersion}, bin printed ${version}\n`,
    );
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
