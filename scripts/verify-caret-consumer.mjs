// OCORE-15: prove that a consumer declaring `@opum-ai/core@^1.0.0` can install
// the PACKED package, require it and typecheck against its shipped declarations
// with `tsc --strict` — and that the same check FAILS when the packed artifact's
// export or declaration is broken. The both-ways proof lives here so one green CI
// run demonstrates both directions; the clean arm is the positive control.
//
// The subject is the bytes a consumer receives, so the check packs and installs
// a real tarball rather than importing src/ or dist/ in place. Every npm child
// gets isolateNpmEnv(), so this never writes the host's ~/.npm.
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { isMain } from "./is-main.mjs";
import { isolateNpmEnv } from "./npm-env.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const CARET_RANGE = "^1.0.0";
/** A plain 1.x.y version; a prerelease or a 2.x does not satisfy ^1.0.0. */
const PLAIN_1X = /^1\.\d+\.\d+$/;

const RUNTIME_SCRIPT = [
  '"use strict";',
  'const pkg = require("@opum-ai/core");',
  'const expected = ["success", "exitCodes", "detectModulePresence"];',
  "const missing = expected.filter((name) => pkg[name] === undefined);",
  "if (missing.length > 0) {",
  "  process.stderr.write(`missing export: ${missing[0]}\\n`);",
  "  process.exit(1);",
  "}",
  'process.stdout.write(`require ok: ${expected.join(", ")}\\n`);',
  "",
].join("\n");

const TYPE_SCRIPT = [
  'import { success, exitCodes, detectModulePresence } from "@opum-ai/core";',
  'import type { ResultEnvelope } from "@opum-ai/core";',
  "",
  'const envelope: ResultEnvelope<{ ok: boolean }> = success("test", { ok: true });',
  "const zero: number = exitCodes.success;",
  'const detected = detectModulePresence("context", { path: "" });',
  "",
  "export const contractCheck = { envelope, zero, detected };",
  "",
].join("\n");

/** A check failure with a message meant for the operator, not a stack trace. */
class CheckError extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new CheckError(message);
}

async function npm(args, cwd) {
  try {
    return await execFile("npm", args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      env: isolateNpmEnv(),
    });
  } catch (error) {
    throw new CheckError(`npm ${args[0]} failed in ${cwd}: ${error.stderr ?? error.message}`);
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Packs the package. A plain 1.x.y source packs the working tree as it is; any
 * other version (a prerelease, a 2.x) is packed from a temp copy whose version
 * is exactly 1.0.0, so the source is never edited and ^1.0.0 is genuinely
 * satisfiable. Returns the tarball path and the version actually packed.
 */
async function pack(work) {
  const source = readJson(join(root, "package.json"));
  let packRoot = root;
  let packedVersion = source.version;
  if (PLAIN_1X.test(source.version)) {
    process.stdout.write(`source version ${source.version} is a plain 1.x.y; packing the working tree\n`);
  } else {
    packRoot = join(work, "package");
    mkdirSync(packRoot, { recursive: true });
    for (const entry of source.files ?? []) {
      cpSync(join(root, entry), join(packRoot, entry), { recursive: true });
    }
    const copy = readJson(join(root, "package.json"));
    copy.version = "1.0.0";
    writeFileSync(join(packRoot, "package.json"), `${JSON.stringify(copy, null, 2)}\n`);
    packedVersion = "1.0.0";
    process.stdout.write(
      `source version ${source.version} is not a plain 1.x.y; packed a copy at ${packedVersion}\n`,
    );
  }

  const { stdout } = await npm(
    ["pack", "--pack-destination", work, "--ignore-scripts", "--json"],
    packRoot,
  );
  const parsed = JSON.parse(stdout);
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const entry = entries[0];
  requireThat(entry?.filename, "npm pack reported no tarball");
  const tarball = join(work, entry.filename);
  requireThat(existsSync(tarball), `packed tarball ${tarball} is missing`);
  return { tarball, packedVersion };
}

/** Writes the consumer that declares the caret range. */
function writeConsumer(work) {
  const consumer = join(work, "consumer");
  mkdirSync(consumer, { recursive: true });
  writeFileSync(
    join(consumer, "package.json"),
    `${JSON.stringify(
      {
        name: "opum-core-caret-consumer",
        version: "0.0.0",
        private: true,
        dependencies: { "@opum-ai/core": CARET_RANGE },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(consumer, "require-consumer.cjs"), RUNTIME_SCRIPT);
  writeFileSync(join(consumer, "consumer.ts"), TYPE_SCRIPT);
  writeFileSync(
    join(consumer, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "ES2022",
          module: "commonjs",
          moduleResolution: "node",
          skipLibCheck: false,
          // The shipped declarations reference NodeJS types (PresenceEnv's
          // platform), so the consumer resolves them from the repository's
          // pinned @types/node rather than needing its own install.
          typeRoots: [join(root, "node_modules", "@types")],
          types: ["node"],
        },
        files: ["consumer.ts"],
      },
      null,
      2,
    )}\n`,
  );
  return consumer;
}

/**
 * Installs the tarball into the consumer and reads the version back. Installed
 * and `npm ls` versions must both equal the packed version: a plain 1.x source
 * installs its own version, a copy installs 1.0.0, and neither may be swapped.
 */
async function install(consumer, tarball, packedVersion) {
  const declared = readJson(join(consumer, "package.json"));
  requireThat(
    declared.dependencies?.["@opum-ai/core"] === CARET_RANGE,
    `the consumer must declare @opum-ai/core ${CARET_RANGE}`,
  );
  await npm(
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--no-package-lock", tarball],
    consumer,
  );

  // npm ls validates the installed tree against the declared range; exit 0 alone
  // is not the assertion, so the reported version is read and compared too.
  const { stdout } = await npm(["ls", "@opum-ai/core", "--json"], consumer);
  const tree = JSON.parse(stdout);
  requireThat(
    !Array.isArray(tree.problems) || tree.problems.length === 0,
    `npm ls reported problems: ${JSON.stringify(tree.problems)}`,
  );
  const listed = tree.dependencies?.["@opum-ai/core"];
  requireThat(listed, "npm ls did not report @opum-ai/core");
  requireThat(listed.invalid !== true, "npm ls marked @opum-ai/core invalid against the caret range");
  requireThat(listed.version === packedVersion, `npm ls reports ${listed.version}, packed ${packedVersion}`);

  const installed = readJson(join(consumer, "node_modules", "@opum-ai", "core", "package.json")).version;
  requireThat(installed === packedVersion, `installed ${installed} is not the packed ${packedVersion}`);
  process.stdout.write(
    `installed @opum-ai/core ${installed} (packed ${packedVersion}) into a consumer declaring ${CARET_RANGE}\n`,
  );
  return installed;
}

function runNode(consumer, args) {
  return spawnSync(process.execPath, args, { cwd: consumer, encoding: "utf8" });
}

function entryPath(consumer, file) {
  return join(consumer, "node_modules", "@opum-ai", "core", "dist", file);
}

/** The clean runtime arm: the required exports must all be present. */
function checkRequire(consumer) {
  const run = runNode(consumer, ["require-consumer.cjs"]);
  requireThat(run.status === 0, `the require check failed: ${run.stdout}${run.stderr}`);
  requireThat(run.stdout.includes("require ok"), "the require check did not report ok");
}

/** The clean type arm: tsc --strict against the shipped declarations must pass. */
function checkTypes(consumer) {
  const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
  requireThat(existsSync(tsc), "typescript is not installed; run `bun install` first");
  const run = spawnSync(process.execPath, [tsc, "-p", join(consumer, "tsconfig.json")], {
    cwd: consumer,
    encoding: "utf8",
  });
  requireThat(run.status === 0, `tsc --strict failed: ${run.stdout}${run.stderr}`);
}

/**
 * Break the runtime export and prove the require arm catches it for its own
 * reason (a non-zero exit is not enough; the message must name the export).
 */
function proveRuntimeMutation(consumer) {
  const file = entryPath(consumer, "index.js");
  const original = readFileSync(file, "utf8");
  try {
    writeFileSync(file, '"use strict";\nmodule.exports = {};\n');
    const run = runNode(consumer, ["require-consumer.cjs"]);
    requireThat(run.status !== 0, "the mutated entry still required successfully; the require arm is not proof");
    requireThat(
      run.stderr.includes("missing export: success"),
      `the require arm failed for the wrong reason: ${run.stderr}`,
    );
  } finally {
    writeFileSync(file, original);
  }
}

/**
 * Break the declarations and prove tsc catches it for its own reason: TS2305
 * naming the missing type, not merely a non-zero exit.
 */
function proveTypesMutation(consumer) {
  const file = entryPath(consumer, "index.d.ts");
  const original = readFileSync(file, "utf8");
  try {
    writeFileSync(file, "export {};\n");
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
    const run = spawnSync(process.execPath, [tsc, "-p", join(consumer, "tsconfig.json")], {
      cwd: consumer,
      encoding: "utf8",
    });
    const output = `${run.stdout}${run.stderr}`;
    requireThat(run.status !== 0, "the declaration mutation still typechecked; tsc is not proof");
    requireThat(output.includes("TS2305"), `tsc did not report TS2305: ${output}`);
    requireThat(output.includes("ResultEnvelope"), `tsc did not name the missing type: ${output}`);
  } finally {
    writeFileSync(file, original);
  }
}

async function main() {
  requireThat(
    existsSync(join(root, "dist", "index.js")),
    "dist/index.js is missing; run `bun run build` first",
  );
  const work = mkdtempSync(join(tmpdir(), "opum-core-caret-"));
  try {
    const { tarball, packedVersion } = await pack(work);
    const consumer = writeConsumer(work);
    await install(consumer, tarball, packedVersion);

    checkRequire(consumer);
    checkTypes(consumer);
    process.stdout.write("clean arm: require and tsc --strict both pass\n");

    proveRuntimeMutation(consumer);
    proveTypesMutation(consumer);
    process.stdout.write("both-ways proof: each mutation was caught for its own reason\n");
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    if (error instanceof CheckError) {
      process.stderr.write(`caret consumer FAILED: ${error.message}\n`);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
