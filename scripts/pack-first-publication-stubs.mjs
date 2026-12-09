// OCORE-2 (DEC-325 option A): the reservation stubs that give the first 1.0.0
// promotion a plain prior `latest`.
//
// A package's FIRST publish sets `latest` whatever dist-tag is used, so staging
// 1.0.0-rc.N onto a name with no prior release leaves an rc on `latest`;
// promotion then refuses a prerelease prior. Publishing 0.0.0 first leaves
// `latest` on a plain release, and the existing promotion path needs no change
// (DEC-325 option A, accepted by the operator 2026-12-09).
//
// This script packages the committed stub sources and prints the operator's
// commands. It publishes nothing: every publish is tier 3, run first-party by
// the operator. It also writes nothing into the repository; tarballs are build
// artefacts and are never committed.
//
// Two assertions make the printed hash a statement about the reviewed bytes:
// the reservation is checked before packing (name, version 0.0.0, no
// dependencies, no `scripts` key at all, so nothing can run at install time),
// and every pack's own file list must be exactly the stub's expected files. A
// `postinstall` or an extra file is refused rather than hashed. Each stub is
// then packed TWICE and the two tarballs compared.
//
// The release set is DATA, not code (OCORE-2). D1 is ruled A (DEC-330):
// @opum-ai/core is a Node-compatible CommonJS package with no platform
// packages, so STUBS holds one row. If the release set ever grows, add the
// rows marked below and nothing else changes: the packer, the runbook table
// and the operator commands all follow the table.
//
// Usage:
//   node scripts/pack-first-publication-stubs.mjs               # fresh temp dir
//   node scripts/pack-first-publication-stubs.mjs --out <dir>   # keep the tarballs

import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const stubsRoot = join(root, "release", "first-publication", "stubs");

export const LAUNCHER = "@opum-ai/core";
export const LAUNCHER_DIRECTORY = "core";
export const RESERVED_VERSION = "0.0.0";

/** DEC-330 D4: the exact notice, kept in step with the stub bin. */
export const LAUNCHER_NOTICE =
  "not released yet; install @opum-ai/lore and @opum-ai/quest";
export const PLATFORM_NOTICE =
  "not released yet; not installable on its own - install @opum-ai/lore and @opum-ai/quest";

/** The only registry this release tooling reads or writes. */
const REGISTRY = "https://registry.npmjs.org/";
export const REGISTRY_PINS = Object.freeze([
  `--registry=${REGISTRY}`,
  `--@opum-ai:registry=${REGISTRY}`,
]);

const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;

/** The files a launcher stub must contain, and the files a platform stub must. */
export const EXPECTED_FILES = Object.freeze({
  launcher: Object.freeze(["README.md", "bin/opum.cjs", "package.json"]),
  platform: Object.freeze(["README.md", "package.json"]),
});

/**
 * The reservation set. Platforms come first and the launcher last, matching
 * the order the module publisher stages in. Adding a name is a row here plus
 * its directory under release/first-publication/stubs/.
 *
 * D1 (DEC-330) rules Core one name, so only the launcher row exists today.
 *
 * @typedef {{ directory: string, kind: "launcher" | "platform" }} StubSpec
 */
export const STUBS = Object.freeze(
  /** @type {StubSpec[]} */ ([
    { directory: LAUNCHER_DIRECTORY, kind: "launcher" },
    // If the release set ever grows to platform packages, add, in this order:
    // { directory: "core-darwin-arm64", kind: "platform" },
    // { directory: "core-darwin-x64", kind: "platform" },
    // { directory: "core-linux-arm64", kind: "platform" },
    // { directory: "core-linux-x64", kind: "platform" },
    // { directory: "core-win32-arm64", kind: "platform" },
    // { directory: "core-win32-x64", kind: "platform" },
  ]),
);

/** Platforms, then the launcher: the order the module publisher stages in. */
export const STUB_DIRECTORIES = Object.freeze(STUBS.map((s) => s.directory));

/**
 * @typedef {{
 *   directory: string,
 *   path: string,
 *   name: string,
 *   version: string,
 *   notice: string,
 *   expectedFiles: readonly string[],
 * }} Stub
 */

/** A shell word, quoted only when it needs to be. */
function shellWord(value) {
  return /^[A-Za-z0-9_./:=@+-]+$/.test(value)
    ? value
    : `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Renders one npm command for the operator to read. This is a PRINTER, not a
 * spawn: the only npm process this script starts is the `npm pack` in pack().
 */
function npmCommand(args) {
  return ["npm", ...args.map(shellWord)].join(" ");
}

export function publishArgs(tarball) {
  return ["publish", tarball, "--access", "public", "--tag", "latest", ...REGISTRY_PINS];
}

export function deprecateArgs(name, notice) {
  return ["deprecate", `${name}@${RESERVED_VERSION}`, notice, ...REGISTRY_PINS];
}

function specFor(directory) {
  return STUBS.find((s) => s.directory === directory);
}

/**
 * Reads one stub's package.json and refuses anything a reserved name must not
 * carry: a different version, dependencies that would pull other packages in,
 * a `scripts` key of any kind (a lifecycle hook would run on the operator's
 * machine), or a name that is not the one its directory is meant to reserve.
 */
export async function readStub(directory, { stubRoot = stubsRoot } = {}) {
  const spec = specFor(directory);
  if (!spec)
    throw new Error(
      `${directory}: not in STUBS; add the row before packing this name`,
    );
  const path = join(stubRoot, directory, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  const expected = `@opum-ai/${directory}`;
  if (manifest.name !== expected)
    throw new Error(
      `${directory}: package name is ${JSON.stringify(manifest.name)}, expected ${JSON.stringify(expected)}`,
    );
  if (manifest.version !== RESERVED_VERSION)
    throw new Error(
      `${directory}: version is ${JSON.stringify(manifest.version)}, expected ${JSON.stringify(RESERVED_VERSION)}`,
    );
  for (const field of ["dependencies", "optionalDependencies", "scripts"])
    if (manifest[field] !== undefined)
      throw new Error(
        `${directory}: ${field} must be absent on a reservation stub, found ${JSON.stringify(manifest[field])}`,
      );
  if (spec.kind === "launcher") {
    const bin = manifest.bin?.opum;
    if (typeof bin !== "string")
      throw new Error(`${directory}: no opum bin is declared`);
    if (!existsSync(join(stubRoot, directory, bin)))
      throw new Error(`${directory}: declared bin ${bin} does not exist`);
  }
  return {
    directory,
    path: join(stubRoot, directory),
    name: manifest.name,
    version: manifest.version,
    notice: spec.kind === "launcher" ? LAUNCHER_NOTICE : PLATFORM_NOTICE,
    expectedFiles: EXPECTED_FILES[spec.kind],
  };
}

/**
 * Packs one stub into `destination`, refusing a tarball whose file list is not
 * exactly the stub's expected files. Returns the tarball, npm's own digest and
 * the file list it was checked against.
 */
export async function pack(stub, destination) {
  // `npm pack` of the working directory, with no positional: every word after
  // the subcommand is a flag, so this can never name a package spec that
  // fetches from the registry. `--ignore-scripts` keeps a lifecycle hook from
  // running even when readStub's refusal was bypassed.
  const { stdout } = await execFile(
    "npm",
    ["pack", "--pack-destination", destination, "--ignore-scripts", "--json"],
    { cwd: stub.path, maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  if (parsed?.error)
    throw new Error(
      `${stub.name}: npm pack failed: ${parsed.error.summary ?? parsed.error.code}`,
    );
  // npm 12 answers with an object keyed by package name; older versions with
  // an array. Accept both rather than assume the version.
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const entry =
    entries.find((candidate) => candidate?.name === stub.name) ?? entries[0];
  if (!entry?.filename)
    throw new Error(`${stub.name}: npm pack reported no filename`);
  const files = (entry.files ?? []).map((file) => file?.path);
  assertFileList(stub, files);
  // mkdtemp can hand back a symlinked path, and a tarball written through it
  // must be read back through the same resolved root.
  const tarball = join(await realpath(destination), entry.filename);
  if (!existsSync(tarball))
    throw new Error(
      `${stub.name}: npm pack reported ${entry.filename} but no tarball is at ${tarball}`,
    );
  return { tarball, integrity: entry.integrity, files };
}

/** The packed file list must be exactly the stub's expected files. */
export function assertFileList(stub, files) {
  const actual = [...files].sort();
  const expected = [...stub.expectedFiles].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `${stub.name}: the tarball holds ${JSON.stringify(actual)}, expected exactly ${JSON.stringify(expected)}`,
    );
}

async function sha512(tarball) {
  const digest = createHash("sha512").update(await readFile(tarball)).digest();
  return {
    hex: digest.toString("hex"),
    integrity: `sha512-${digest.toString("base64")}`,
  };
}

async function main() {
  const outFlag = process.argv.indexOf("--out");
  const requestedOut = outFlag === -1 ? null : process.argv[outFlag + 1];
  if (outFlag !== -1 && !requestedOut) {
    process.stderr.write("--out needs a directory\n");
    return 1;
  }

  const stubs = [];
  for (const directory of STUB_DIRECTORIES)
    stubs.push(await readStub(directory));

  const scratch = await mkdtemp(join(tmpdir(), "opum-core-first-publication-"));
  const out = requestedOut
    ? resolve(root, requestedOut)
    : join(scratch, "tarballs");
  await mkdir(out, { recursive: true });
  const first = await mkdtemp(join(scratch, "pack-a-"));
  const second = await mkdtemp(join(scratch, "pack-b-"));

  const packed = [];
  const problems = [];
  try {
    for (const stub of stubs) {
      const runA = await pack(stub, first);
      const runB = await pack(stub, second);
      const digestA = await sha512(runA.tarball);
      const digestB = await sha512(runB.tarball);
      if (!SHA512_BASE64.test(digestA.integrity.slice("sha512-".length)))
        problems.push(
          `${stub.name}: ${digestA.integrity} is not a sha512 integrity`,
        );
      // The hash this script computes and the hash npm reports must name the
      // same bytes; a disagreement means one of them read something else.
      if (digestA.integrity !== runA.integrity)
        problems.push(
          `${stub.name}: computed ${digestA.integrity} but npm reported ${runA.integrity}`,
        );
      if (digestA.integrity !== digestB.integrity)
        problems.push(
          `${stub.name}: two packs disagreed (${digestA.integrity} vs ${digestB.integrity}); the tarball is not reproducible`,
        );
      const destination = join(
        out,
        runA.tarball.slice(runA.tarball.lastIndexOf("/") + 1),
      );
      packed.push({
        ...stub,
        tarball: destination,
        source: runA.tarball,
        ...digestA,
      });
    }

    if (problems.length > 0) {
      process.stderr.write(`${problems.join("\n")}\n`);
      return 1;
    }

    // Copy each verified tarball to its destination before printing it.
    for (const entry of packed) await copyFile(entry.source, entry.tarball);

    // No npm spawn for the version: `npm run` already exports it, and a bare
    // `npm --version` would be the one npm call in scripts/ that is neither
    // pinned nor provably local.
    const npmVersion =
      process.env.npm_config_user_agent?.match(/npm\/(\S+)/)?.[1];
    process.stdout.write(
      [
        `Packed ${packed.length} reservation stub(s); two runs agree on every sha512.`,
        `Measured with node ${process.version}${npmVersion ? ` and npm ${npmVersion}` : ""}.`,
        "",
        ...packed.map(
          (entry) =>
            `${entry.name}@${entry.version}  ${entry.integrity}  ${entry.tarball}`,
        ),
        "",
        "# Operator commands. Every publish is tier 3: run them first-party.",
        "",
        ...packed.map((entry) => npmCommand(publishArgs(entry.tarball))),
        "",
        "# After each publish, compare the integrity npm prints with the hash above",
        "# before running the next one. Then deprecate every reserved version.",
        "",
        ...packed.map((entry) =>
          npmCommand(deprecateArgs(entry.name, entry.notice)),
        ),
        "",
        "# Verify anonymously: every name must read latest 0.0.0, and the",
        "# published bytes must be the reviewed bytes.",
        ...packed.map(
          (entry) =>
            `curl -fsS 'https://registry.npmjs.org/-/package/${entry.name.replace("/", "%2f")}/dist-tags'`,
        ),
        ...packed.map((entry) =>
          npmCommand([
            "view",
            `${entry.name}@${entry.version}`,
            "dist.integrity",
            ...REGISTRY_PINS,
          ]),
        ),
        "",
      ].join("\n"),
    );
    return 0;
  } finally {
    // The duplicate pack directories go; the tarballs the commands name are
    // the output and stay where the operator can reach them.
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
    if (requestedOut) await rm(scratch, { recursive: true, force: true });
  }
}

// The guard compares REAL paths: invoked through a symlink, `resolve` would
// keep the link in argv[1] while import.meta.url is the realpath, and the
// script would exit 0 having done nothing.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  process.exitCode = await main();
