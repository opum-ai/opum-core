// OCORE-3: the package-content check. It asserts that the bytes `npm pack`
// would publish are exactly the declared set and that the manifest carries the
// fields the release needs. It writes and publishes nothing: `npm pack
// --dry-run` builds the file list without producing a tarball, and
// `--ignore-scripts` keeps a lifecycle hook from running.
import { execFile as execFileCallback } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { isMain } from "./is-main.mjs";
import { isolateNpmEnv } from "./npm-env.mjs";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * Exactly the files the published package may contain. The `dist/contract/*`,
 * `dist/launcher/*` and `dist/modules/*` entries are compiled `src/` modules
 * (OCORE-4, OCORE-5); every new source module under `src/` appears here too.
 */
export const EXPECTED_FILES = Object.freeze([
  "LICENSE",
  "README.md",
  "bin/opum.cjs",
  "dist/cli.d.ts",
  "dist/cli.js",
  "dist/contract/envelope.d.ts",
  "dist/contract/envelope.js",
  "dist/contract/exit-codes.d.ts",
  "dist/contract/exit-codes.js",
  "dist/contract/index.d.ts",
  "dist/contract/index.js",
  "dist/contract/output-mode.d.ts",
  "dist/contract/output-mode.js",
  "dist/index.d.ts",
  "dist/index.js",
  "dist/installer/commands-answer.d.ts",
  "dist/installer/commands-answer.js",
  "dist/installer/install.d.ts",
  "dist/installer/install.js",
  "dist/installer/package-manager.d.ts",
  "dist/installer/package-manager.js",
  "dist/installer/powershell.d.ts",
  "dist/installer/powershell.js",
  "dist/launcher/presence.d.ts",
  "dist/launcher/presence.js",
  "dist/launcher/start-program.d.ts",
  "dist/launcher/start-program.js",
  "dist/modules/known-modules.d.ts",
  "dist/modules/known-modules.js",
  "dist/setup/agents.d.ts",
  "dist/setup/agents.js",
  "dist/setup/checks.d.ts",
  "dist/setup/checks.js",
  "dist/setup/options.d.ts",
  "dist/setup/options.js",
  "dist/setup/plan.d.ts",
  "dist/setup/plan.js",
  "dist/setup/questions.d.ts",
  "dist/setup/questions.js",
  "dist/setup/run.d.ts",
  "dist/setup/run.js",
  "dist/setup/skills.d.ts",
  "dist/setup/skills.js",
  "dist/setup/texts.d.ts",
  "dist/setup/texts.js",
  "dist/setup/types.d.ts",
  "dist/setup/types.js",
  "package.json",
]);

/** The manifest's `files` allow-list, in its committed order. */
const DECLARED_FILES = Object.freeze(["bin/", "dist/", "LICENSE", "README.md"]);

function sorted(values) {
  return [...values].sort();
}

export function assertFileList(files) {
  const actual = sorted(files);
  const expected = sorted(EXPECTED_FILES);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `the package would contain ${JSON.stringify(actual)}, expected exactly ${JSON.stringify(expected)}`,
    );
  }
}

export function assertManifest(manifest, { release } = {}) {
  if (release === undefined) {
    // OCORE-11: the dev publish guard. The version on dev is not
    // released from dev, so the package must stay `private` there: a manual `npm publish` from
    // dev is then refused instead of pushing an untested build straight to
    // `latest` and skipping the rc path (opum-doc's review of PR opum-ai/opum-core#4).
    // The release workflow (OCORE-17) never edits dev: it removes the flag from a
    // COPY in its package job and re-checks that copy in release mode below.
    if (manifest.private !== true)
      throw new Error(
        `private is ${JSON.stringify(manifest.private)}, expected true on dev (OCORE-11; OCORE-7's release package job removes it from its own copy)`,
      );
  } else {
    // Release mode (OCORE-17): the packed copy must carry no `private` key at
    // all, or npm refuses to publish it, and it must carry the release version.
    if ("private" in manifest)
      throw new Error(
        `private is present (${JSON.stringify(manifest.private)}), expected it removed from the release copy`,
      );
    if (JSON.stringify(manifest.publishConfig) !== JSON.stringify({ access: "public" }))
      throw new Error(
        `publishConfig is ${JSON.stringify(manifest.publishConfig)}, expected exactly {"access":"public"} in the release copy`,
      );
    if (manifest.version !== release)
      throw new Error(
        `version is ${JSON.stringify(manifest.version)}, expected the release version ${JSON.stringify(release)}`,
      );
  }
  const checks = [
    ["name", manifest.name, "@opum-ai/core"],
    ["bin", manifest.bin, { opum: "./bin/opum.cjs" }],
    ["engines.node", manifest.engines?.node, ">=22"],
    ["publishConfig.access", manifest.publishConfig?.access, "public"],
    ["license", manifest.license, "MIT"],
    ["repository.type", manifest.repository?.type, "git"],
    [
      "repository.url",
      manifest.repository?.url,
      "git+https://github.com/opum-ai/opum-core.git",
    ],
    ["files", manifest.files, DECLARED_FILES],
  ];
  for (const [field, actual, expected] of checks)
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(
        `${field} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
      );
}

async function main() {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const flag = process.argv.indexOf("--release");
  const release = flag === -1 ? undefined : process.argv[flag + 1];
  if (flag !== -1 && !release) throw new Error("--release needs a version");
  assertManifest(manifest, { release });

  const { stdout } = await execFile(
    "npm",
    ["pack", "--dry-run", "--ignore-scripts", "--json"],
    { cwd: root, maxBuffer: 8 * 1024 * 1024, env: isolateNpmEnv() },
  );
  const parsed = JSON.parse(stdout);
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const entry = entries.find((candidate) => candidate?.name === manifest.name);
  if (!entry?.files) throw new Error("npm pack reported no file list");
  const files = entry.files.map((file) => file?.path);
  assertFileList(files);

  process.stdout.write(
    `package content OK: ${sorted(files).join(", ")}\n`,
  );
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = await main();
