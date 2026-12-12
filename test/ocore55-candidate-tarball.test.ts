import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { bindCandidateManifest, candidateFilename, readCandidateTarball } from "../scripts/candidate-tarball.mjs";
import { buildCandidateReceipt, sha512Integrity } from "../scripts/candidate-receipt.mjs";
import { isolateNpmEnv } from "../scripts/npm-env.mjs";
import { prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import { candidateTarball, endBlocks, tarEntry, tarHeader, zeroBlock } from "./tar-fixtures";

/**
 * OCORE-55: the candidate receipt binds the name and version read from the
 * tarball's own package.json, and refuses every shape where the strict reader
 * and npm's own reading (node-tar behind pacote) could disagree. The accept
 * control is a REAL `npm pack --ignore-scripts` of @opum-ai/core; every refusal
 * is a real crafted tarball beside it. Each one-line guard is then dropped from
 * the reader's source in turn, and a PREDICTED SUBSET of cases is proved red
 * while the rest keep their refusal.
 */

const root = join(__dirname, "..");
const NAME = "@opum-ai/core";
const VERSION = "1.0.0";
const FILENAME = candidateFilename(NAME, VERSION);
const made: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "ocore55-"));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const MANIFEST = (over: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ name: NAME, version: VERSION, ...over }));
const manifestEntry = (manifest = MANIFEST()) => tarEntry({ name: "package/package.json" }, manifest);
const fileEntry = (name = "package/index.js") => tarEntry({ name }, Buffer.from("x"));
/** Gzip the concatenated blocks: every crafted case is a real gzipped tar. */
const packed = (...parts: Buffer[]) => gzipSync(Buffer.concat(parts));
const validRaw = () => Buffer.concat([manifestEntry(), fileEntry(), endBlocks()]);
const validArchive = () => gzipSync(validRaw());

/** Rewrite a header's stored checksum to a valid octal value that is one too high. */
function corruptChecksum(entry: Buffer): Buffer {
  const copy = Buffer.from(entry);
  const stored = Number.parseInt(copy.subarray(148, 156).toString("latin1").replace(/\0.*$/, "").trim(), 8);
  copy.write(`${(stored + 1).toString(8).padStart(6, "0")}\0 `, 148, "binary");
  return copy;
}

type ReaderCase = { label: string; bytes: Buffer; reason: RegExp; guard: string };

/**
 * Every ambiguous shape the strict reader refuses. Each case is otherwise a
 * valid archive, so its tag is the ONE guard that refuses it (the typeflag
 * cases share one guard by design).
 */
const READER_CASES: ReaderCase[] = [
  { label: "gzip", guard: "gzip", bytes: Buffer.from("this is not a gzip tarball"), reason: /not gzip/ },
  {
    label: "whole-blocks",
    guard: "whole-blocks",
    bytes: gzipSync(Buffer.concat([validRaw(), Buffer.from("abc")])),
    reason: /whole number of 512-byte blocks/,
  },
  {
    label: "data-after-first-zero",
    guard: "data-after-end",
    bytes: packed(manifestEntry(), fileEntry(), zeroBlock(), fileEntry("package/evil.js"), endBlocks()),
    reason: /after its first end-of-archive block/,
  },
  {
    label: "bad-checksum",
    guard: "checksum",
    bytes: packed(manifestEntry(), corruptChecksum(fileEntry()), endBlocks()),
    reason: /fails its checksum/,
  },
  {
    label: "checksum-non-octal",
    guard: "checksum-octal",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/c.js", checksumText: "abcdefgh" }, Buffer.from("x")), endBlocks()),
    reason: /not octal/,
  },
  {
    label: "ustar",
    guard: "ustar",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/gnu.js", magic: "ustar ", version: " \0" }, Buffer.from("x")), endBlocks()),
    reason: /not a POSIX ustar header/,
  },
  {
    label: "pax",
    guard: "typeflag",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/pax", type: "x" }, Buffer.from("pax body")), endBlocks()),
    reason: /pax extended header/,
  },
  {
    label: "gnu-longname",
    guard: "typeflag",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/long", type: "L" }, Buffer.from("long name")), endBlocks()),
    reason: /GNU long name header/,
  },
  {
    label: "directory",
    guard: "typeflag",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/dir", type: "5" }), endBlocks()),
    reason: /a directory/,
  },
  {
    label: "symlink",
    guard: "typeflag",
    bytes: packed(manifestEntry(), tarEntry({ name: "package/link", type: "2" }, Buffer.from("target")), endBlocks()),
    reason: /only regular files/,
  },
  {
    label: "empty-segment",
    guard: "empty-segment",
    bytes: packed(manifestEntry(), fileEntry("package//evil.js"), endBlocks()),
    reason: /empty path segment/,
  },
  {
    label: "dot-segment",
    guard: "dot-segment",
    bytes: packed(manifestEntry(), fileEntry("package/../evil.js"), endBlocks()),
    reason: /has a '\.' or '\.\.' path segment/,
  },
  {
    label: "first-component",
    guard: "first-component",
    bytes: packed(manifestEntry(), fileEntry("other/evil.js"), endBlocks()),
    reason: /single package\/ first component/,
  },
  {
    label: "backslash",
    guard: "backslash",
    bytes: packed(manifestEntry(), fileEntry("package/a\\b.js"), endBlocks()),
    reason: /contains a backslash/,
  },
  {
    label: "two-package-json",
    guard: "one-manifest",
    bytes: packed(manifestEntry(), manifestEntry(), endBlocks()),
    reason: /holds 2 package\/package\.json entries/,
  },
  {
    label: "zero-package-json",
    guard: "one-manifest",
    bytes: packed(fileEntry(), endBlocks()),
    reason: /holds 0 package\/package\.json entries/,
  },
  {
    label: "one-zero-block",
    guard: "two-end-blocks",
    bytes: packed(manifestEntry(), fileEntry(), zeroBlock()),
    reason: /ends with 1 zero block/,
  },
  {
    label: "truncated",
    guard: "truncated",
    bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", size: 4096 }), endBlocks()),
    reason: /runs past the end of the archive/,
  },
  {
    label: "non-octal-size",
    guard: "octal-digits",
    bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", size: Number.NaN }), endBlocks()),
    reason: /not octal/,
  },
  {
    label: "base256-size",
    guard: "octal-base256",
    bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", size: 5, base256Size: true }), endBlocks()),
    reason: /base-256/,
  },
  {
    label: "manifest-not-json",
    guard: "manifest-json",
    bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from("not json")), endBlocks()),
    reason: /not valid JSON/,
  },
  {
    label: "manifest-not-object",
    guard: "manifest-object",
    bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from("[]")), endBlocks()),
    reason: /not a JSON object/,
  },
  {
    label: "manifest-no-name",
    guard: "manifest-name-field",
    bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from(JSON.stringify({ version: VERSION }))), endBlocks()),
    reason: /no non-empty name/,
  },
  {
    label: "manifest-no-version",
    guard: "manifest-version-field",
    bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from(JSON.stringify({ name: NAME }))), endBlocks()),
    reason: /no non-empty version/,
  },
];

type BindingCase = { label: string; manifest: unknown; input: { name: string; version: string; filename: string }; reason: RegExp };

/**
 * Every binding guard, with the other fields already matching so the tag names
 * the one guard that refuses it. The name/version cases pass a filename derived
 * from the MANIFEST, so dropping that one guard accepts the case.
 */
const BINDING_CASES: BindingCase[] = [
  { label: "manifest-present", manifest: undefined, input: { name: NAME, version: VERSION, filename: FILENAME }, reason: /holds no package\/package\.json/ },
  {
    label: "manifest-name",
    manifest: { name: "@opum-ai/tasks", version: VERSION },
    input: { name: NAME, version: VERSION, filename: candidateFilename("@opum-ai/tasks", VERSION) },
    reason: /names .* not/,
  },
  {
    label: "manifest-version",
    manifest: { name: NAME, version: "2.0.0" },
    input: { name: NAME, version: VERSION, filename: candidateFilename(NAME, "2.0.0") },
    reason: /says version/,
  },
  {
    label: "manifest-filename",
    manifest: { name: NAME, version: VERSION },
    input: { name: NAME, version: VERSION, filename: "wrong.tgz" },
    reason: /is named/,
  },
];

test("every ambiguous shape refuses for its own reason, beside the valid shapes", () => {
  // Accept controls: the crafted npm pack shape, a NUL typeflag, and a ustar prefix.
  for (const [label, bytes] of [
    ["crafted", validArchive()],
    ["NUL typeflag", packed(manifestEntry(), tarEntry({ name: "package/nul.js", type: "\0" }, Buffer.from("x")), endBlocks())],
    ["ustar prefix", packed(tarEntry({ name: "package.json", prefix: "package" }, MANIFEST()), fileEntry(), endBlocks())],
  ] as const) {
    expect(readCandidateTarball(bytes).manifest, label).toEqual({ name: NAME, version: VERSION });
  }
  for (const c of READER_CASES) expect(() => readCandidateTarball(c.bytes), c.label).toThrow(c.reason);
});

test("the binding accepts a matching manifest and refuses each mismatch", () => {
  expect(() => bindCandidateManifest({ name: NAME, version: VERSION }, { name: NAME, version: VERSION, filename: FILENAME })).not.toThrow();
  for (const c of BINDING_CASES) expect(() => bindCandidateManifest(c.manifest, c.input), c.label).toThrow(c.reason);
});

test("buildCandidateReceipt refuses a tarball whose own package.json disagrees with the receipt inputs", () => {
  const accept = (bytes: Buffer, over: Record<string, unknown> = {}) => {
    const dir = tmp();
    const file = join(dir, FILENAME);
    writeFileSync(file, bytes);
    return buildCandidateReceipt({
      repository: "opum-ai/opum-core",
      workflowRef: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/ocore-55-test",
      runId: "4242",
      runAttempt: "1",
      ref: "refs/heads/ocore-55-test",
      sha: "a".repeat(40),
      name: NAME,
      version: VERSION,
      tarball: file,
      integrity: sha512Integrity(readFileSync(file)),
      attestationId: "1234567",
      rc: "1",
      ...over,
    });
  };
  // The receipt's identity is the manifest's, proved by reading it back.
  const receipt = accept(validArchive());
  expect(receipt.tarballs[0]!.name).toBe(NAME);
  expect(receipt.tarballs[0]!.version).toBe(VERSION);
  // A manifest naming another package refuses even though the flags and filename match.
  expect(() => accept(candidateTarball({ manifest: { name: "@opum-ai/tasks", version: VERSION } }))).toThrow(/names .* not/);
  // A manifest at another version refuses too.
  expect(() => accept(candidateTarball({ manifest: { name: NAME, version: "0.9.9" } }))).toThrow(/says version/);
});

/** A REAL `npm pack --ignore-scripts` of the release-prepared opum-core package. */
function realPackedTarball(): { bytes: Buffer; path: string; filename: string } {
  const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const release = prepareReleaseManifest(source, VERSION) as { name: string; version: string };
  const packRoot = join(tmp(), "release-copy");
  mkdirSync(packRoot, { recursive: true });
  writeFileSync(join(packRoot, "package.json"), `${JSON.stringify(release, null, 2)}\n`);
  // Copy the declared files that exist; a source-gate run has no dist/ before build,
  // and npm pack tolerates a declared-but-absent directory.
  for (const entry of ["bin", "dist", "LICENSE", "README.md"]) {
    const from = join(root, entry);
    if (existsSync(from)) cpSync(from, join(packRoot, entry), { recursive: true });
  }
  const out = join(tmp(), "packed");
  mkdirSync(out);
  const result = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], {
    cwd: packRoot,
    encoding: "utf8",
    env: isolateNpmEnv(),
  });
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout);
  const [entry] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  expect((entry as { filename?: string })?.filename).toBe(FILENAME);
  const path = join(out, FILENAME);
  return { bytes: readFileSync(path), path, filename: FILENAME };
}

test("a real npm pack --ignore-scripts tarball of @opum-ai/core is accepted and bound into the receipt", () => {
  const packedTarball = realPackedTarball();
  const { manifest, entries } = readCandidateTarball(packedTarball.bytes);
  expect(manifest.name).toBe(NAME);
  expect(manifest.version).toBe(VERSION);
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) expect(entry.name.startsWith("package/")).toBe(true);
  const receipt = buildCandidateReceipt({
    repository: "opum-ai/opum-core",
    workflowRef: "opum-ai/opum-core/.github/workflows/release.yml@refs/heads/ocore-55-test",
    runId: "4242",
    runAttempt: "1",
    ref: "refs/heads/ocore-55-test",
    sha: "a".repeat(40),
    name: NAME,
    version: VERSION,
    tarball: packedTarball.path,
    integrity: sha512Integrity(packedTarball.bytes),
    attestationId: "1234567",
    rc: "1",
  });
  expect(receipt.tarballs[0]).toEqual({
    name: NAME,
    version: VERSION,
    filename: FILENAME,
    integrity: sha512Integrity(packedTarball.bytes),
    attestation_id: "1234567",
  });
});

// --- each guard is load-bearing: drop it from the source and prove the predicted subset red --------

const readerSource = readFileSync(join(root, "scripts/candidate-tarball.mjs"), "utf8");

/** Remove the one-line guard below `// GUARD:<id>` and return the mutant source. */
function dropGuard(source: string, guard: string): string {
  // Match the whole marker line: `checksum` is a prefix of `checksum-octal`, and
  // `manifest-name` of `manifest-name-field`, so a bare indexOf would drop the wrong guard.
  const marker = `// GUARD:${guard}\n`;
  const at = source.indexOf(marker);
  if (at === -1) throw new Error(`the reader source has no ${marker.trim()} marker line`);
  const guardEnd = source.indexOf("\n", at + marker.length);
  if (guardEnd === -1) throw new Error(`the ${marker.trim()} marker has no guard line`);
  return source.slice(0, at + marker.length) + source.slice(guardEnd + 1);
}

async function mutant(guard: string): Promise<Record<string, (a: any, b?: any) => any>> {
  const dir = tmp();
  const file = join(dir, "candidate-tarball.mjs");
  writeFileSync(file, dropGuard(readerSource, guard));
  return import(pathToFileURL(file).href);
}

type Mutation = { guard: string; kind: "reader" | "binding"; predicted: string[] };

const MUTATIONS: Mutation[] = [
  { guard: "gzip", kind: "reader", predicted: ["gzip"] },
  { guard: "whole-blocks", kind: "reader", predicted: ["whole-blocks"] },
  { guard: "data-after-end", kind: "reader", predicted: ["data-after-first-zero"] },
  { guard: "checksum", kind: "reader", predicted: ["bad-checksum"] },
  { guard: "checksum-octal", kind: "reader", predicted: ["checksum-non-octal"] },
  { guard: "ustar", kind: "reader", predicted: ["ustar"] },
  { guard: "typeflag", kind: "reader", predicted: ["pax", "gnu-longname", "directory", "symlink"] },
  { guard: "octal-base256", kind: "reader", predicted: ["base256-size"] },
  { guard: "octal-digits", kind: "reader", predicted: ["non-octal-size"] },
  { guard: "empty-segment", kind: "reader", predicted: ["empty-segment"] },
  { guard: "dot-segment", kind: "reader", predicted: ["dot-segment"] },
  { guard: "first-component", kind: "reader", predicted: ["first-component"] },
  { guard: "backslash", kind: "reader", predicted: ["backslash"] },
  { guard: "truncated", kind: "reader", predicted: ["truncated"] },
  { guard: "two-end-blocks", kind: "reader", predicted: ["one-zero-block"] },
  { guard: "one-manifest", kind: "reader", predicted: ["two-package-json", "zero-package-json"] },
  { guard: "manifest-json", kind: "reader", predicted: ["manifest-not-json"] },
  { guard: "manifest-object", kind: "reader", predicted: ["manifest-not-object"] },
  { guard: "manifest-name-field", kind: "reader", predicted: ["manifest-no-name"] },
  { guard: "manifest-version-field", kind: "reader", predicted: ["manifest-no-version"] },
  { guard: "manifest-present", kind: "binding", predicted: ["manifest-present"] },
  { guard: "manifest-name", kind: "binding", predicted: ["manifest-name"] },
  { guard: "manifest-version", kind: "binding", predicted: ["manifest-version"] },
  { guard: "manifest-filename", kind: "binding", predicted: ["manifest-filename"] },
];

test("dropping each guard makes exactly its predicted subset red, and leaves every other case green", async () => {
  // Clean controls: with every guard in place, each case refuses for its own reason.
  for (const c of READER_CASES) expect(() => readCandidateTarball(c.bytes), c.label).toThrow(c.reason);
  for (const c of BINDING_CASES) expect(() => bindCandidateManifest(c.manifest, c.input), c.label).toThrow(c.reason);
  expect(() => readCandidateTarball(validArchive())).not.toThrow();

  for (const { guard, kind, predicted } of MUTATIONS) {
    const mod = await mutant(guard);
    const cases: Array<ReaderCase | BindingCase> = kind === "reader" ? READER_CASES : BINDING_CASES;
    for (const c of cases) {
      let error: unknown;
      try {
        if (kind === "reader") mod.readCandidateTarball!((c as ReaderCase).bytes);
        else mod.bindCandidateManifest!((c as BindingCase).manifest, (c as BindingCase).input);
      } catch (caught) {
        error = caught;
      }
      const matched = error instanceof Error && c.reason.test(error.message);
      if (predicted.includes(c.label)) expect(matched, `${guard} mutant should make ${c.label} red`).toBe(false);
      else expect(matched, `${guard} mutant should leave ${c.label} refusing for its own reason`).toBe(true);
    }
  }
});
