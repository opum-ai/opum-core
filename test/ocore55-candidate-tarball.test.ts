import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { bindCandidateManifest, candidateFilename, readCandidateTarball } from "../scripts/candidate-tarball.mjs";
import { buildCandidateReceipt, sha512Integrity } from "../scripts/candidate-receipt.mjs";
import { isolateNpmEnv } from "../scripts/npm-env.mjs";
import { prepareReleaseManifest } from "../scripts/prepare-release-manifest.mjs";
import { candidateStagingProblems } from "../scripts/verify-candidate.mjs";
import { candidateTarball, endBlocks, tarEntry, tarHeader, zeroBlock, type TarField } from "./tar-fixtures";

/**
 * OCORE-55: the candidate receipt binds the name and version read from the
 * tarball's own package.json, and refuses every shape where the strict reader
 * and npm's own reading (node-tar 7.5.22 behind pacote) could disagree. The
 * accept controls are crafted canonical archives and a REAL `npm pack` of
 * @opum-ai/core; the refusal cases are crafted byte by byte, and five of them
 * carry a HIDDEN package/package.json in an ordinary entry's body, the attack
 * node-tar's "drop the header, parse the body" behaviour enables.
 *
 * A differential ORACLE runs node-tar itself (from the pinned npm 12.2.3 tree)
 * over the real pack and every accepted fixture: zero warnings and an identical
 * (path, size) list. Each one-line guard is then dropped from the reader's
 * source in turn, and a PREDICTED SUBSET of cases is proved red while the rest
 * keep their refusal.
 */

setDefaultTimeout(60_000);

const root = join(__dirname, "..");
const NAME = "@opum-ai/core";
const VERSION = "1.0.0";
const FILENAME = candidateFilename(NAME, VERSION);
/** npm 12.2.3 is the release path's pinned toolchain (ocore24); it bundles node-tar 7.5.22. */
const NPM_VERSION = "12.2.3";
const NPM_PIN = "sha512-ovmNRRe76Jvcp1E6iOePQ6H9Zr4XMOrqgfaeGNhtRvP3XSl2Lo/a9C1N5/jRlLLrsqCem/omgGdZHpZ5a6yn1Q==";
const TAR_VERSION = "7.5.22";
const REAL_NODE = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();
/** The host's Node version, printed for the record; NOT asserted exactly (CI runs a different Node). */
const NODE_VERSION = spawnSync(REAL_NODE, ["-p", "process.version"], { encoding: "utf8" }).stdout.trim();
/** The resolved node's OWN reported process.execPath, realpathed; the oracle's execReal must equal it. */
const NODE_REAL = realpathSync(spawnSync(REAL_NODE, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim());
/** The oracle's Node floor: package.json engines is >=22 and CI's runner pins node 22. */
const NODE_MAJOR_FLOOR = 22;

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
const nulArchive = () => packed(manifestEntry(), tarEntry({ name: "package/nul.js", type: "\0" }, Buffer.from("x")), endBlocks());
const prefixArchive = () => packed(tarEntry({ name: "package.json", prefix: "package" }, MANIFEST()), fileEntry(), endBlocks());
/** A 155-character prefix: byte 475 is its 131st character, so node-tar reads the long-prefix branch. */
const LONG_PREFIX = "package/" + "a".repeat(147);
const longPrefixArchive = () => packed(manifestEntry(), tarEntry({ name: "long.js", prefix: LONG_PREFIX }, Buffer.from("x")), endBlocks());
/** Exactly 100 characters: the name field has no NUL at all. */
const NAME_100 = "package/" + "b".repeat(92);
const name100Archive = () => packed(manifestEntry(), tarEntry({ name: NAME_100 }, Buffer.from("x")), endBlocks());
/**
 * mode and mtime as all-NUL fields, which node-tar decodes to undefined and
 * tolerates. A real `npm pack` fills both (mode 000644, mtime octal digits), so
 * this is a wider accepted header shape, not one npm emits.
 */
const allNulMetaArchive = () =>
  packed(manifestEntry(), tarEntry({ name: "package/nul-meta.js", modeRaw: "\0".repeat(8), mtimeRaw: "\0".repeat(12) }, Buffer.from("x")), endBlocks());
/**
 * Addendum 3: byte 475 is 0 (the prefix field is 130 bytes wide), and the prefix is
 * "package" + NUL + "\n/sub". A reader that trims at the first NUL sees the manifest
 * "package/package.json"; node-tar's decString drops only the NUL itself (its `.*`
 * does not cross the newline), so the path keeps "\n/sub" and the remaining NUL
 * bytes of the prefix field, and node-tar sees no package/package.json at all. The
 * string-tail guard must refuse it, and dropping that guard accepts a manifest npm
 * would not extract.
 */
const crosslineManifestArchive = () => packed(tarEntry({ name: "package.json", prefixRaw: "package\0\n/sub" }, MANIFEST()), endBlocks());

/** Rewrite a header's stored checksum to a valid octal value that is one too high. */
function corruptChecksum(entry: Buffer): Buffer {
  const copy = Buffer.from(entry);
  const stored = Number.parseInt(copy.subarray(148, 156).toString("latin1").replace(/\0.*$/, "").trim(), 8);
  copy.write(`${(stored + 1).toString(8).padStart(6, "0")}\0 `, 148, "binary");
  return copy;
}

/** A valid hidden package/package.json header + body, 512-byte aligned. */
const hiddenManifest = () => tarEntry({ name: "package/package.json" }, Buffer.from(JSON.stringify({ name: NAME, version: "9.9.9" })));
/** An ordinary file whose BODY is a valid hidden-manifest entry; a non-canonical field drops the outer header in node-tar. */
function hiddenTarball(outer: TarField): Buffer {
  const body = hiddenManifest();
  return packed(manifestEntry(), tarHeader({ name: "package/outer.js", size: body.length, ...outer }), body, endBlocks());
}

type ReaderCase = { label: string; bytes: Buffer; reason: RegExp; guard: string };

/**
 * Every ambiguous or non-canonical shape the strict reader refuses. Each case is
 * otherwise valid, so its tag is the ONE guard that refuses it. The `hidden-*`
 * cases are the node-tar body-smuggling attack: dropping the guard would accept
 * one manifest while npm reads the hidden second one.
 */
const HIDDEN_CASES: ReaderCase[] = [
  { label: "hidden-mode-base256", guard: "number-octal", bytes: hiddenTarball({ modeRaw: "\x81" + "0000000" }), reason: /where a terminator is required/ },
  { label: "hidden-linkname", guard: "linkname", bytes: hiddenTarball({ linkname: "target" }), reason: /carries a linkname/ },
  { label: "hidden-checksum-unterminated", guard: "number-terminator", bytes: hiddenTarball({ checksumStyle: "unterminated" }), reason: /no space or NUL terminator/ },
  { label: "hidden-size-nbsp", guard: "number-digits", bytes: hiddenTarball({ sizeRaw: "  " + "0000001750" }), reason: /has no octal digit/ },
  { label: "hidden-checksum-nbsp", guard: "number-digits", bytes: hiddenTarball({ checksumStyle: "nbsp" }), reason: /has no octal digit/ },
  // The sixth shape: a type-0 entry whose name ends in '/'. node-tar re-types it as a
  // size-0 directory (node-tar 7.5.22 in npm 12.2.3
  // node_modules/tar/dist/commonjs/header.js:123-133), so it reads
  // none of the body and parses that body as the next header. The empty-segment guard
  // refuses it, and this proves it.
  { label: "hidden-name-trailing-slash", guard: "empty-segment", bytes: hiddenTarball({ name: "package/outer/" }), reason: /empty path segment/ },
  // One high-bit case per numeric field, each carrying a hidden manifest, so deleting
  // that field's own canonicalNumber call (field-uid, field-devmaj, ...) is a bypass the
  // mutation test catches. The shared number-octal guard is the first to refuse each;
  // dropping it alone only changes the message (number-digits refuses next).
  { label: "hidden-checksum-base256", guard: "number-octal", bytes: hiddenTarball({ checksumRaw: "\x81" + "0".repeat(7) }), reason: /where a terminator is required/ },
  { label: "hidden-uid-base256", guard: "field-uid", bytes: hiddenTarball({ uidRaw: "\x81" + "0000000" }), reason: /where a terminator is required/ },
  { label: "hidden-gid-base256", guard: "field-gid", bytes: hiddenTarball({ gidRaw: "\x81" + "0000000" }), reason: /where a terminator is required/ },
  { label: "hidden-mtime-base256", guard: "field-mtime", bytes: hiddenTarball({ mtimeRaw: "\x81" + "0".repeat(11) }), reason: /where a terminator is required/ },
  { label: "hidden-devmaj-base256", guard: "field-devmaj", bytes: hiddenTarball({ devmajRaw: "\x81" + "0000000" }), reason: /where a terminator is required/ },
  { label: "hidden-devmin-base256", guard: "field-devmin", bytes: hiddenTarball({ devminRaw: "\x81" + "0000000" }), reason: /where a terminator is required/ },
  { label: "hidden-ctime-base256", guard: "field-ctime", bytes: hiddenTarball({ ctimeRaw: "\x81" + "0".repeat(11) }), reason: /where a terminator is required/ },
];

const READER_CASES: ReaderCase[] = [
  { label: "not-bytes", guard: "bytes", bytes: "not bytes" as unknown as Buffer, reason: /not a byte array/ },
  { label: "gzip", guard: "gzip", bytes: Buffer.from("this is not a gzip tarball"), reason: /not gzip/ },
  { label: "whole-blocks", guard: "whole-blocks", bytes: gzipSync(Buffer.concat([validRaw(), Buffer.from("abc")])), reason: /whole number of 512-byte blocks/ },
  { label: "data-after-first-zero", guard: "data-after-end", bytes: packed(manifestEntry(), fileEntry(), zeroBlock(), fileEntry("package/evil.js"), endBlocks()), reason: /after its first end-of-archive block/ },
  { label: "bad-checksum", guard: "checksum", bytes: packed(manifestEntry(), corruptChecksum(fileEntry()), endBlocks()), reason: /fails its checksum/ },
  { label: "ustar", guard: "ustar", bytes: packed(manifestEntry(), tarEntry({ name: "package/gnu.js", magic: "ustar ", version: " \0" }, Buffer.from("x")), endBlocks()), reason: /not a POSIX ustar header/ },
  { label: "pax", guard: "typeflag", bytes: packed(manifestEntry(), tarEntry({ name: "package/pax", type: "x" }, Buffer.from("pax body")), endBlocks()), reason: /pax extended header/ },
  { label: "gnu-longname", guard: "typeflag", bytes: packed(manifestEntry(), tarEntry({ name: "package/long", type: "L" }, Buffer.from("long name")), endBlocks()), reason: /GNU long name header/ },
  { label: "directory", guard: "typeflag", bytes: packed(manifestEntry(), tarEntry({ name: "package/dir", type: "5" }), endBlocks()), reason: /a directory/ },
  { label: "symlink", guard: "typeflag", bytes: packed(manifestEntry(), tarEntry({ name: "package/link", type: "2" }, Buffer.from("target")), endBlocks()), reason: /only regular files/ },
  { label: "size-all-null", guard: "number-null", bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", sizeRaw: "\0".repeat(12) }), endBlocks()), reason: /is all NUL/ },
  { label: "size-unterminated", guard: "number-terminator", bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", sizeRaw: "000000000001" }), endBlocks()), reason: /no space or NUL terminator/ },
  { label: "non-octal-size", guard: "number-octal", bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", size: Number.NaN }), endBlocks()), reason: /where a terminator is required/ },
  { label: "atime-base256", guard: "number-octal", bytes: packed(manifestEntry(), tarHeader({ name: "package/a.js", atimeRaw: "\x81" + "0".repeat(11) }), endBlocks()), reason: /where a terminator is required/ },
  { label: "mode-tail", guard: "number-tail", bytes: packed(manifestEntry(), tarHeader({ name: "package/m.js", modeRaw: "000644 0" }), endBlocks()), reason: /non-terminator byte after its terminator/ },
  { label: "name-nul-newline", guard: "string-tail", bytes: packed(manifestEntry(), tarEntry({ nameRaw: "package/a\0\npackage/evil.js" }, Buffer.from("x")), endBlocks()), reason: /non-NUL byte after its first NUL/ },
  { label: "prefix-nul-newline", guard: "string-tail", bytes: packed(manifestEntry(), tarEntry({ name: "package/a.js", prefixRaw: "package\0\nx" }, Buffer.from("x")), endBlocks()), reason: /non-NUL byte after its first NUL/ },
  { label: "prefix-nul-newline-crossline", guard: "string-tail", bytes: crosslineManifestArchive(), reason: /non-NUL byte after its first NUL/ },
  { label: "uname-nul-newline", guard: "string-tail", bytes: packed(manifestEntry(), tarEntry({ name: "package/a.js", unameRaw: "user\0\nx" }, Buffer.from("x")), endBlocks()), reason: /non-NUL byte after its first NUL/ },
  { label: "gname-nul-newline", guard: "string-tail", bytes: packed(manifestEntry(), tarEntry({ name: "package/a.js", gnameRaw: "group\0\nx" }, Buffer.from("x")), endBlocks()), reason: /non-NUL byte after its first NUL/ },
  { label: "non-printable-name", guard: "printable", bytes: packed(manifestEntry(), fileEntry("package/a\tb.js"), endBlocks()), reason: /not printable ASCII/ },
  { label: "empty-segment", guard: "empty-segment", bytes: packed(manifestEntry(), fileEntry("package//evil.js"), endBlocks()), reason: /empty path segment/ },
  { label: "dot-segment", guard: "dot-segment", bytes: packed(manifestEntry(), fileEntry("package/../evil.js"), endBlocks()), reason: /has a '\.' or '\.\.' path segment/ },
  { label: "first-component", guard: "first-component", bytes: packed(manifestEntry(), fileEntry("other/evil.js"), endBlocks()), reason: /single package\/ first component/ },
  { label: "backslash", guard: "backslash", bytes: packed(manifestEntry(), fileEntry("package/a\\b.js"), endBlocks()), reason: /contains a backslash/ },
  { label: "trailing-dot", guard: "segment-trailing", bytes: packed(manifestEntry(), fileEntry("package/package.json."), endBlocks()), reason: /ending in '\.' or ' '/ },
  { label: "tilde-segment", guard: "tilde-segment", bytes: packed(manifestEntry(), fileEntry("package/PROGRA~1.js"), endBlocks()), reason: /8\.3 short name/ },
  { label: "case-duplicate", guard: "duplicate-name", bytes: packed(manifestEntry(), fileEntry("package/PACKAGE.JSON"), endBlocks()), reason: /duplicates another entry case-insensitively/ },
  // Two identical manifest entries are also a case-insensitive duplicate, and the N1 guard fires
  // first; either way the archive is refused rather than letting npm's last-one-wins pick one.
  { label: "two-package-json", guard: "duplicate-name", bytes: packed(manifestEntry(), manifestEntry(), endBlocks()), reason: /duplicates another entry case-insensitively/ },
  // A file name that is also a directory prefix of another entry: one path cannot be
  // both a file and a directory, so both entry orders are refused.
  { label: "file-then-directory", guard: "directory-prefix", bytes: packed(manifestEntry(), fileEntry("package/a"), tarEntry({ name: "package/a/b" }, Buffer.from("x")), endBlocks()), reason: /directory prefix/ },
  { label: "directory-then-file", guard: "directory-prefix", bytes: packed(manifestEntry(), tarEntry({ name: "package/a/b" }, Buffer.from("x")), fileEntry("package/a"), endBlocks()), reason: /directory prefix/ },
  { label: "zero-package-json", guard: "one-manifest", bytes: packed(fileEntry(), endBlocks()), reason: /holds 0 package\/package\.json entries/ },
  { label: "one-zero-block", guard: "two-end-blocks", bytes: packed(manifestEntry(), fileEntry(), zeroBlock()), reason: /ends with 1 zero block/ },
  { label: "truncated", guard: "truncated", bytes: packed(manifestEntry(), tarHeader({ name: "package/big.js", size: 4096 }), endBlocks()), reason: /runs past the end of the archive/ },
  { label: "manifest-not-json", guard: "manifest-json", bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from("not json")), endBlocks()), reason: /not valid JSON/ },
  { label: "manifest-not-object", guard: "manifest-object", bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from("[]")), endBlocks()), reason: /not a JSON object/ },
  { label: "manifest-no-name", guard: "manifest-name-field", bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from(JSON.stringify({ version: VERSION }))), endBlocks()), reason: /no non-empty name/ },
  { label: "manifest-no-version", guard: "manifest-version-field", bytes: packed(tarEntry({ name: "package/package.json" }, Buffer.from(JSON.stringify({ name: NAME }))), endBlocks()), reason: /no non-empty version/ },
];

type BindingCase = { label: string; manifest: unknown; input: { name: string; version: string; filename: string }; reason: RegExp };

const BINDING_CASES: BindingCase[] = [
  { label: "manifest-present", manifest: undefined, input: { name: NAME, version: VERSION, filename: FILENAME }, reason: /holds no package\/package\.json/ },
  { label: "manifest-name", manifest: { name: "@opum-ai/tasks", version: VERSION }, input: { name: NAME, version: VERSION, filename: candidateFilename("@opum-ai/tasks", VERSION) }, reason: /names .* not/ },
  { label: "manifest-version", manifest: { name: NAME, version: "2.0.0" }, input: { name: NAME, version: VERSION, filename: candidateFilename(NAME, "2.0.0") }, reason: /says version/ },
  { label: "manifest-filename", manifest: { name: NAME, version: VERSION }, input: { name: NAME, version: VERSION, filename: "wrong.tgz" }, reason: /is named/ },
];

const ACCEPTED: Array<[string, Buffer]> = [
  ["crafted", validArchive()],
  ["NUL typeflag", nulArchive()],
  ["ustar prefix", prefixArchive()],
  // OCORE-56 AC2: the oracle proves the widest shapes a real pack can emit.
  ["all-NUL mode and mtime", allNulMetaArchive()],
  ["155-byte prefix with byte 475 set", longPrefixArchive()],
  ["100-byte name with no NUL", name100Archive()],
];

test("every accepted shape is accepted and every ambiguous shape refuses for its own reason", () => {
  for (const [label, bytes] of ACCEPTED) expect(readCandidateTarball(bytes).manifest, label).toEqual({ name: NAME, version: VERSION });
  for (const c of [...READER_CASES, ...HIDDEN_CASES]) expect(() => readCandidateTarball(c.bytes), c.label).toThrow(c.reason);
});

test("the widened ACCEPTED fixtures carry the exact bytes they claim", () => {
  // A 155-character prefix puts a non-NUL byte at 475, which is node-tar's long-prefix
  // branch; a 100-character name leaves the name field with no NUL to stop at.
  expect(LONG_PREFIX.length).toBe(155);
  expect(tarHeader({ name: "long.js", prefix: LONG_PREFIX })[475]).not.toBe(0);
  expect(NAME_100.length).toBe(100);
  expect(tarHeader({ name: NAME_100 }).subarray(0, 100).indexOf(0)).toBe(-1);
  const allNulMeta = tarHeader({ modeRaw: "\0".repeat(8), mtimeRaw: "\0".repeat(12) });
  expect(allNulMeta.subarray(100, 108).every((byte) => byte === 0)).toBe(true);
  expect(allNulMeta.subarray(136, 148).every((byte) => byte === 0)).toBe(true);
});

/**
 * N10: prove the 64 MiB decompression cap under the REAL Node binary the oracle
 * spawns (a minimal env), not only under Bun, and match the engine's own
 * buffer-too-large text. The same probe reads a valid archive as a positive
 * control, so a probe that cannot accept anything cannot pass by refusing all.
 */
const BOMB_PROBE = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
const [readerPath, bombPath, goodPath] = process.argv.slice(2);
const { readCandidateTarball } = await import(pathToFileURL(readerPath).href);
const host = { node: process.version, bun: process.versions.bun ?? null };
const bomb = readFileSync(bombPath);
let engine = null;
try {
  gunzipSync(bomb, { maxOutputLength: 64 * 1024 * 1024 });
} catch (error) {
  engine = { name: error.name, code: error.code ?? null, message: error.message };
}
let refused = null;
try {
  readCandidateTarball(bomb);
} catch (error) {
  refused = error instanceof Error ? error.message : String(error);
}
let accepted = null;
try {
  accepted = readCandidateTarball(readFileSync(goodPath)).entries.length;
} catch (error) {
  accepted = "error: " + (error instanceof Error ? error.message : String(error));
}
console.log(JSON.stringify({ host, engine, refused, accepted }));
`;

test("a gzip tarball that expands past the decompression limit is refused, under Bun and real Node", () => {
  // 64 MiB of zeros compresses to ~65 KB; the limit must stop it rather than allocate the bomb.
  const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024 + 512));
  expect(() => readCandidateTarball(bomb)).toThrow(/not gzip or expands past/);

  // N10: under REAL_NODE, spawned as the oracle is (a minimal env), the reader's
  // refusal carries the engine's own buffer-too-large message.
  const dir = tmp();
  const bombPath = join(dir, "bomb.tgz");
  writeFileSync(bombPath, bomb);
  const goodPath = join(dir, "good.tgz");
  writeFileSync(goodPath, validArchive());
  const probePath = join(dir, "bomb-probe.mjs");
  writeFileSync(probePath, BOMB_PROBE);
  const run = spawnSync(REAL_NODE, [probePath, join(root, "scripts", "candidate-tarball.mjs"), bombPath, goodPath], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: dir },
  });
  const last = (run.stdout || "").trim().split("\n").pop() ?? "";
  type BombProbe = {
    host: { node: string; bun: string | null };
    engine: { name: string; code: string | null; message: string } | null;
    refused: string | null;
    accepted: number | string | null;
  };
  let seen: BombProbe;
  try {
    seen = JSON.parse(last) as BombProbe;
  } catch {
    throw new Error(`the real-node bomb probe failed: ${run.stdout}${run.stderr}`);
  }
  expect(seen.host.bun).toBeNull();
  if (!seen.engine) throw new Error(`the real-node bomb probe saw no engine error: ${JSON.stringify(seen)}`);
  expect(seen.engine.code).toBe("ERR_BUFFER_TOO_LARGE");
  expect(seen.engine.message).toMatch(/Cannot create a Buffer larger than 67108864 bytes/);
  expect(seen.refused, JSON.stringify(seen)).toContain(seen.engine.message);
  expect(seen.refused).toMatch(/not gzip or expands past/);
  expect(seen.accepted, JSON.stringify(seen)).toBe(2);
});

test("the binding accepts a matching manifest and refuses each mismatch", () => {
  expect(() => bindCandidateManifest({ name: NAME, version: VERSION }, { name: NAME, version: VERSION, filename: FILENAME })).not.toThrow();
  for (const c of BINDING_CASES) expect(() => bindCandidateManifest(c.manifest, c.input), c.label).toThrow(c.reason);
});

test("buildCandidateReceipt refuses a tarball whose own package.json disagrees with the receipt inputs", () => {
  const accept = (bytes: Buffer) => {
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
    });
  };
  const receipt = accept(validArchive());
  expect(receipt.tarballs[0]!.name).toBe(NAME);
  expect(receipt.tarballs[0]!.version).toBe(VERSION);
  expect(() => accept(candidateTarball({ manifest: { name: "@opum-ai/tasks", version: VERSION } }))).toThrow(/names .* not/);
  expect(() => accept(candidateTarball({ manifest: { name: NAME, version: "0.9.9" } }))).toThrow(/says version/);
});

// --- the staging side re-reads the stored manifest (N3) ------------------------------------------

test("verify-candidate re-reads the stored manifest, so a receipt from an old run cannot stage", () => {
  const stage = (bytes: Buffer) => {
    const dir = tmp();
    const tarball = join(dir, FILENAME);
    writeFileSync(tarball, bytes);
    const integrity = sha512Integrity(readFileSync(tarball));
    const receipt = {
      repository: "opum-ai/opum-core",
      workflow: ".github/workflows/release.yml",
      run_id: 4242,
      run_attempt: 1,
      ref: "refs/heads/main",
      sha: "a".repeat(40),
      rc: 1,
      tarballs: [{ name: NAME, version: VERSION, filename: FILENAME, integrity, attestation_id: "1" }],
    };
    return { receipt, input: { tarball, repository: "opum-ai/opum-core", runId: "4242", sha: "b".repeat(40), version: VERSION } };
  };
  const ok = stage(candidateTarball({ name: NAME, version: VERSION }));
  expect(candidateStagingProblems(ok.receipt, ok.input)).toEqual([]);
  // An old receipt, produced when the version came from the flags, names 1.0.0 while the stored
  // tarball's own manifest says 2.0.0: the structural checks pass and the re-read refuses it.
  const mismatch = stage(candidateTarball({ manifest: { name: NAME, version: "2.0.0" } }));
  expect(candidateStagingProblems(mismatch.receipt, mismatch.input).join("\n")).toMatch(/does not bind to the receipt's manifest/);
  // A non-canonical stored tarball (here the hidden-manifest linkname shape) is refused too.
  const weird = stage(hiddenTarball({ linkname: "target" }));
  expect(candidateStagingProblems(weird.receipt, weird.input).join("\n")).toMatch(/does not bind to the receipt's manifest/);
});

// --- a REAL `npm pack --ignore-scripts` of the release-prepared package ----------------------------

let realPack: { bytes: Buffer; path: string; filename: string; npm: string } | null = null;
/**
 * A REAL npm pack of the release-prepared package. N4: `bun test` runs before
 * `bun run build` in the source-gates job, so the built dist/ may be absent (the
 * package-content job's smoke-packed packs the real built tree). Copy it when it
 * exists; otherwise synthesize the nested `dist/` shape so this control still
 * covers nested `package/dist/...` paths.
 */
function realPackedTarball(): { bytes: Buffer; path: string; filename: string; npm: string } {
  if (realPack) return realPack;
  const source = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  const release = prepareReleaseManifest(source, VERSION) as { name: string; version: string };
  const packRoot = join(tmp(), "release-copy");
  mkdirSync(packRoot, { recursive: true });
  writeFileSync(join(packRoot, "package.json"), `${JSON.stringify(release, null, 2)}\n`);
  for (const entry of ["bin", "LICENSE", "README.md"]) {
    const from = join(root, entry);
    if (existsSync(from)) cpSync(from, join(packRoot, entry), { recursive: true });
  }
  const dist = join(root, "dist");
  if (existsSync(dist)) cpSync(dist, join(packRoot, "dist"), { recursive: true });
  else {
    mkdirSync(join(packRoot, "dist", "contract"), { recursive: true });
    writeFileSync(join(packRoot, "dist", "index.js"), "module.exports = {};\n");
    writeFileSync(join(packRoot, "dist", "contract", "envelope.js"), "module.exports = {};\n");
  }
  const out = join(tmp(), "packed");
  mkdirSync(out);
  // OCORE-56 AC1: record the npm this accept control packs with. It is the PATH npm,
  // not necessarily the release path's pinned 12.2.3, so the version is part of the
  // evidence (the node-tar oracle is pinned separately).
  const npmVersion = spawnSync("npm", ["--version"], { encoding: "utf8", env: isolateNpmEnv() }).stdout.trim();
  expect(npmVersion, "the real-pack accept control records the npm it packs with").toMatch(/^\d+\.\d+\.\d+/);
  const result = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", out], { cwd: packRoot, encoding: "utf8", env: isolateNpmEnv() });
  expect(result.status, result.stderr).toBe(0);
  const parsed = JSON.parse(result.stdout);
  const [entry] = Array.isArray(parsed) ? parsed : Object.values(parsed);
  expect((entry as { filename?: string })?.filename).toBe(FILENAME);
  const path = join(out, FILENAME);
  realPack = { bytes: readFileSync(path), path, filename: FILENAME, npm: npmVersion };
  console.log(`real npm pack accept control packed with npm ${npmVersion} under node ${process.version}`);
  return realPack;
}

test("a real npm pack --ignore-scripts tarball of @opum-ai/core is accepted and bound into the receipt", () => {
  const pack = realPackedTarball();
  const { manifest, entries } = readCandidateTarball(pack.bytes);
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
    tarball: pack.path,
    integrity: sha512Integrity(pack.bytes),
    attestationId: "1234567",
    rc: "1",
  });
  expect(receipt.tarballs[0]).toEqual({ name: NAME, version: VERSION, filename: FILENAME, integrity: sha512Integrity(pack.bytes), attestation_id: "1234567" });
  // OCORE-56 (from the opum-tasks#80 review): the builder's REAL output - an empty directory
  // filled by `npm pack --pack-destination` - must satisfy the verifier's strict directory
  // check. The workflow scan pins the builder's text; this pins its bytes, so a builder that
  // ever writes a neighbour file beside the tarball fails here as well as in the scan.
  expect(
    candidateStagingProblems(receipt, {
      tarball: pack.path,
      repository: "opum-ai/opum-core",
      runId: "4242",
      sha: "a".repeat(40),
      version: VERSION,
    }),
  ).toEqual([]);
});

// --- the node-tar ORACLE: what npm's reader actually sees --------------------------------------

let npmRoot: string | null = null;
/**
 * Fetch and extract the release path's pinned npm 12.2.3, whose bundled tar is
 * 7.5.22. node-tar and its dependencies execute as code in the bun test (candidate)
 * job, whose env holds id-token: write; that is no added trust over npm 12.2.3,
 * which already runs with that env in the same job. `oracle` spawns node-tar with
 * a minimal env (PATH and a private HOME) as hygiene, not as an isolation boundary:
 * on Linux a same-uid child may read /proc/<ppid>/environ. The trust claim rests on
 * the sha512-pinned npm 12.2.3 bytes (NPM_PIN).
 */
async function ensureNpmRoot(): Promise<string> {
  if (npmRoot) return npmRoot;
  const res = await fetch(`https://registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz`);
  if (!res.ok) throw new Error(`could not fetch npm ${NPM_VERSION} (${res.status})`);
  const tgz = Buffer.from(await res.arrayBuffer());
  if (`sha512-${createHash("sha512").update(tgz).digest("base64")}` !== NPM_PIN) throw new Error(`the fetched npm ${NPM_VERSION} is not the pinned bytes`);
  const dir = tmp();
  const tgzPath = join(dir, "npm.tgz");
  writeFileSync(tgzPath, tgz);
  const installed = join(dir, "npm");
  mkdirSync(installed, { recursive: true });
  const extract = spawnSync("/usr/bin/tar", ["-xzf", tgzPath, "--strip-components=1", "-C", installed], { encoding: "utf8" });
  if (extract.status !== 0) throw new Error(`could not extract npm ${NPM_VERSION}: ${extract.stderr}`);
  const version = (JSON.parse(readFileSync(join(installed, "node_modules", "tar", "package.json"), "utf8")) as { version: string }).version;
  expect(version, `the pinned npm ${NPM_VERSION} bundles node-tar ${TAR_VERSION}`).toBe(TAR_VERSION);
  npmRoot = installed;
  return installed;
}

const ORACLE_PROBE = `
const fs = require("fs"), path = require("path");
const tarRoot = process.argv[2];
const tar = require(path.join(tarRoot, "node_modules", "tar"));
const tarVersion = JSON.parse(fs.readFileSync(path.join(tarRoot, "node_modules", "tar", "package.json"), "utf8")).version;
const strict = process.argv[3] === "strict";
const host = { node: process.version, execPath: process.execPath, execReal: fs.realpathSync(process.execPath), bun: process.versions.bun ?? null, tar: tarVersion };
const warnings = [], entries = [];
tar.t({ file: process.argv[1], strict, onentry: (e) => entries.push({ path: e.path, size: e.size }), onwarn: (code, message) => warnings.push({ code, message }) })
  .then(() => console.log(JSON.stringify({ ok: true, ...host, warnings, entries })))
  .catch((e) => console.log(JSON.stringify({ ok: false, ...host, warnings, error: String((e && e.message) || e) })));
`;

type OracleResult = {
  ok: boolean;
  node: string;
  execPath: string;
  execReal: string;
  bun: string | null;
  tar: string;
  warnings: Array<{ code: string; message: string }>;
  entries: Array<{ path: string; size: number }>;
  error?: string;
};

/**
 * Addendum 3: under `bun test` the TEST's process.version is Bun's emulated value,
 * so the oracle proves its own host: its execReal must equal the realpath of the
 * resolved node's OWN process.execPath, it must not be Bun, it must clear the >=22
 * floor, and it must load the pinned node-tar. The full version is printed, not
 * pinned: CI's node is a different build from this host's, and an exact assertion
 * would be a host fact.
 */
function expectRealNodeOracle(seen: OracleResult, label: string): void {
  expect(seen.execReal, `${label}: the oracle must be the Node binary the test resolved`).toBe(NODE_REAL);
  expect(seen.bun, `${label}: the oracle must run real Node, not Bun`).toBeNull();
  const major = Number.parseInt(seen.node.replace(/^v/, ""), 10);
  expect(Number.isSafeInteger(major), `${label}: the oracle printed node ${JSON.stringify(seen.node)}`).toBe(true);
  expect(major, `${label}: the oracle's node ${seen.node} is below the >=${NODE_MAJOR_FLOOR} floor`).toBeGreaterThanOrEqual(NODE_MAJOR_FLOOR);
  expect(seen.tar, `${label}: the oracle must load the pinned node-tar`).toBe(TAR_VERSION);
}
/** Run node-tar from the pinned npm tree over `bytes`. strict:true turns any warning into a rejection. */
function oracle(bytes: Buffer, installed: string, strict: boolean): OracleResult {
  const dir = tmp();
  const file = join(dir, "x.tgz");
  writeFileSync(file, bytes);
  const run = spawnSync(REAL_NODE, ["-e", ORACLE_PROBE, "--", file, installed, strict ? "strict" : "lenient"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir } });
  const last = (run.stdout || "").trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(last) as OracleResult;
  } catch {
    throw new Error(`the node-tar oracle failed: ${run.stdout}${run.stderr}`);
  }
}

test("node-tar reads the real pack and every accepted fixture exactly as the reader does, with zero warnings", async () => {
  const installed = await ensureNpmRoot();
  console.log(`node-tar ${TAR_VERSION} oracle under node ${NODE_VERSION}`);
  for (const [label, bytes] of [...ACCEPTED, ["real npm pack", realPackedTarball().bytes]] as Array<[string, Buffer]>) {
    const reader = readCandidateTarball(bytes);
    const seen = oracle(bytes, installed, true);
    expect(seen.ok, `${label}: ${JSON.stringify(seen)}`).toBe(true);
    expectRealNodeOracle(seen, label);
    expect(seen.warnings, label).toEqual([]);
    expect(seen.entries, label).toEqual(reader.entries.map((entry) => ({ path: entry.name, size: entry.size })));
  }
});

test("each hidden-manifest shape is refused by the reader, and node-tar proves it would extract the hidden manifest", async () => {
  const installed = await ensureNpmRoot();
  for (const c of HIDDEN_CASES) {
    expect(() => readCandidateTarball(c.bytes), c.label).toThrow(c.reason);
    const seen = oracle(c.bytes, installed, false);
    expectRealNodeOracle(seen, c.label);
    const manifests = seen.entries.filter((entry) => entry.path === "package/package.json");
    expect(manifests.length, `${c.label}: node-tar should see the real and the hidden manifest`).toBeGreaterThanOrEqual(2);
  }
  // Addendum 3 reject control: strict mode turns one hidden shape's warning into a
  // rejection, so a green strict run over ACCEPTED is not passing on ignored warnings.
  const strictHidden = oracle(HIDDEN_CASES[0]!.bytes, installed, true);
  expectRealNodeOracle(strictHidden, "strict reject control");
  expect(strictHidden.ok, "strict mode must reject a hidden-manifest warning").toBe(false);
});

test("a NUL-then-newline prefix reads as a different path to node-tar, and string-tail is what refuses it", async () => {
  const installed = await ensureNpmRoot();
  const bytes = crosslineManifestArchive();
  expect(() => readCandidateTarball(bytes)).toThrow(/non-NUL byte after its first NUL/);
  // Lenient run: the header is valid, so node-tar keeps the "\n/sub" bytes after the NUL
  // and sees no package/package.json at all - the divergence the guard exists to refuse.
  const seen = oracle(bytes, installed, false);
  expectRealNodeOracle(seen, "crossline prefix");
  expect(seen.ok, JSON.stringify(seen)).toBe(true);
  // node-tar's decString drops only the NUL (its . does not cross the newline), so the
  // path keeps "\n/sub" and the rest of the prefix field. It is not the manifest path the
  // trimmed reader would have seen, and node-tar sees no package/package.json at all.
  const paths = seen.entries.map((entry) => entry.path);
  expect(paths.length, JSON.stringify(paths)).toBe(1);
  expect(paths[0]!.startsWith("package\n/sub"), JSON.stringify(paths[0])).toBe(true);
  expect(paths[0], "node-tar must not see the manifest where the trimmed reader would").not.toContain("package/package.json");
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

type Mutation = { guard: string; kind: "reader" | "binding"; predicted: string[]; bypass: string[]; crash?: string[] };

/**
 * WHAT A MUTATION PROVES, AND WHAT IT DOES NOT (OCORE-56 AC5, addendum 2).
 * Dropping the ONE guard a hidden case names does not always let that case
 * through. The numeric-field checks are layered: dropping the shared
 * `number-octal` guard makes the parse fall through to `number-digits`, so the
 * archive is refused with a DIFFERENT message. That is defence in depth, not a
 * bypass proof. Of the five hidden cases OCORE-55 shipped, FOUR
 * (`hidden-mode-base256`, `hidden-checksum-unterminated`, `hidden-size-nbsp`,
 * `hidden-checksum-nbsp`) stay refused by a sibling guard when their named
 * guard is dropped; only `hidden-linkname` is a true bypass at that layer. The
 * per-field call mutations below (`field-mode` ... `field-ctime`) are the true
 * bypass proofs for a non-canonical numeric field, and
 * `hidden-name-trailing-slash` is a true bypass under `empty-segment`.
 *
 * `predicted` lists the cases that lose their own refusal message when the guard
 * is dropped. Three disjoint subsets of `predicted` are then possible: `bypass`
 * lists the cases the mutant actually ACCEPTS (`error === undefined`); `crash`
 * lists the cases where the mutant throws a TypeError before any sibling guard
 * runs (`gzip` at `tar.length`, `manifest-present` at `manifest.name`); every
 * remaining predicted case stays refused by a sibling guard, and the test asserts
 * an Error is thrown for it that is NOT a TypeError (OCORE-58 N2; OCORE-61 N8).
 */
const MUTATIONS: Mutation[] = [
  { guard: "bytes", kind: "reader", predicted: ["not-bytes"], bypass: [] },
  { guard: "gzip", kind: "reader", predicted: ["gzip"], bypass: [], crash: ["gzip"] },
  { guard: "whole-blocks", kind: "reader", predicted: ["whole-blocks"], bypass: ["whole-blocks"] },
  { guard: "data-after-end", kind: "reader", predicted: ["data-after-first-zero"], bypass: ["data-after-first-zero"] },
  { guard: "checksum", kind: "reader", predicted: ["bad-checksum"], bypass: ["bad-checksum"] },
  { guard: "ustar", kind: "reader", predicted: ["ustar"], bypass: ["ustar"] },
  { guard: "typeflag", kind: "reader", predicted: ["pax", "gnu-longname", "directory", "symlink"], bypass: ["pax", "gnu-longname", "directory", "symlink"] },
  { guard: "number-null", kind: "reader", predicted: ["size-all-null"], bypass: [] },
  { guard: "number-terminator", kind: "reader", predicted: ["hidden-checksum-unterminated", "size-unterminated"], bypass: [] },
  {
    guard: "number-octal",
    kind: "reader",
    predicted: [
      "hidden-mode-base256",
      "non-octal-size",
      "atime-base256",
      "hidden-checksum-base256",
      "hidden-uid-base256",
      "hidden-gid-base256",
      "hidden-mtime-base256",
      "hidden-devmaj-base256",
      "hidden-devmin-base256",
      "hidden-ctime-base256",
    ],
    bypass: [],
  },
  { guard: "number-digits", kind: "reader", predicted: ["hidden-size-nbsp", "hidden-checksum-nbsp"], bypass: [] },
  { guard: "number-tail", kind: "reader", predicted: ["mode-tail"], bypass: ["mode-tail"] },
  { guard: "field-mode", kind: "reader", predicted: ["hidden-mode-base256", "mode-tail"], bypass: ["hidden-mode-base256", "mode-tail"] },
  { guard: "field-uid", kind: "reader", predicted: ["hidden-uid-base256"], bypass: ["hidden-uid-base256"] },
  { guard: "field-gid", kind: "reader", predicted: ["hidden-gid-base256"], bypass: ["hidden-gid-base256"] },
  { guard: "field-mtime", kind: "reader", predicted: ["hidden-mtime-base256"], bypass: ["hidden-mtime-base256"] },
  { guard: "field-devmaj", kind: "reader", predicted: ["hidden-devmaj-base256"], bypass: ["hidden-devmaj-base256"] },
  { guard: "field-devmin", kind: "reader", predicted: ["hidden-devmin-base256"], bypass: ["hidden-devmin-base256"] },
  { guard: "field-atime", kind: "reader", predicted: ["atime-base256"], bypass: ["atime-base256"] },
  { guard: "field-ctime", kind: "reader", predicted: ["hidden-ctime-base256"], bypass: ["hidden-ctime-base256"] },
  { guard: "linkname", kind: "reader", predicted: ["hidden-linkname"], bypass: ["hidden-linkname"] },
  { guard: "string-tail", kind: "reader", predicted: ["name-nul-newline", "prefix-nul-newline", "prefix-nul-newline-crossline", "uname-nul-newline", "gname-nul-newline"], bypass: ["name-nul-newline", "prefix-nul-newline", "prefix-nul-newline-crossline", "uname-nul-newline", "gname-nul-newline"] },
  { guard: "printable", kind: "reader", predicted: ["non-printable-name"], bypass: ["non-printable-name"] },
  { guard: "empty-segment", kind: "reader", predicted: ["empty-segment", "hidden-name-trailing-slash"], bypass: ["empty-segment", "hidden-name-trailing-slash"] },
  { guard: "dot-segment", kind: "reader", predicted: ["dot-segment"], bypass: [] },
  { guard: "first-component", kind: "reader", predicted: ["first-component"], bypass: ["first-component"] },
  { guard: "backslash", kind: "reader", predicted: ["backslash"], bypass: ["backslash"] },
  { guard: "segment-trailing", kind: "reader", predicted: ["trailing-dot"], bypass: ["trailing-dot"] },
  { guard: "tilde-segment", kind: "reader", predicted: ["tilde-segment"], bypass: ["tilde-segment"] },
  { guard: "directory-prefix", kind: "reader", predicted: ["file-then-directory", "directory-then-file"], bypass: ["file-then-directory", "directory-then-file"] },
  { guard: "duplicate-name", kind: "reader", predicted: ["case-duplicate", "two-package-json"], bypass: ["case-duplicate"] },
  { guard: "truncated", kind: "reader", predicted: ["truncated"], bypass: [] },
  { guard: "two-end-blocks", kind: "reader", predicted: ["one-zero-block"], bypass: ["one-zero-block"] },
  { guard: "one-manifest", kind: "reader", predicted: ["zero-package-json"], bypass: ["zero-package-json"] },
  { guard: "manifest-json", kind: "reader", predicted: ["manifest-not-json"], bypass: [] },
  { guard: "manifest-object", kind: "reader", predicted: ["manifest-not-object"], bypass: [] },
  { guard: "manifest-name-field", kind: "reader", predicted: ["manifest-no-name"], bypass: ["manifest-no-name"] },
  { guard: "manifest-version-field", kind: "reader", predicted: ["manifest-no-version"], bypass: ["manifest-no-version"] },
  { guard: "manifest-present", kind: "binding", predicted: ["manifest-present"], bypass: [], crash: ["manifest-present"] },
  { guard: "manifest-name", kind: "binding", predicted: ["manifest-name"], bypass: ["manifest-name"] },
  { guard: "manifest-version", kind: "binding", predicted: ["manifest-version"], bypass: ["manifest-version"] },
  { guard: "manifest-filename", kind: "binding", predicted: ["manifest-filename"], bypass: ["manifest-filename"] },
];

test("dropping each guard makes exactly its predicted subset red, and leaves every other case green", async () => {
  const readerCases = [...READER_CASES, ...HIDDEN_CASES];
  for (const c of readerCases) expect(() => readCandidateTarball(c.bytes), c.label).toThrow(c.reason);
  for (const c of BINDING_CASES) expect(() => bindCandidateManifest(c.manifest, c.input), c.label).toThrow(c.reason);
  expect(() => readCandidateTarball(validArchive())).not.toThrow();

  for (const { guard, kind, predicted, bypass, crash = [] } of MUTATIONS) {
    for (const label of bypass) expect(predicted, `${guard}: a bypass label must be predicted`).toContain(label);
    for (const label of crash) {
      expect(predicted, `${guard}: a crash label must be predicted`).toContain(label);
      expect(bypass, `${guard}: a crash label is not a bypass`).not.toContain(label);
    }
    const mod = await mutant(guard);
    const cases: Array<ReaderCase | BindingCase> = kind === "reader" ? readerCases : BINDING_CASES;
    for (const c of cases) {
      let error: unknown;
      try {
        if (kind === "reader") mod.readCandidateTarball!((c as ReaderCase).bytes);
        else mod.bindCandidateManifest!((c as BindingCase).manifest, (c as BindingCase).input);
      } catch (caught) {
        error = caught;
      }
      const matched = error instanceof Error && c.reason.test(error.message);
      if (predicted.includes(c.label)) {
        expect(matched, `${guard} mutant should make ${c.label} red`).toBe(false);
        if (bypass.includes(c.label))
          expect(error, `${guard} mutant should ACCEPT ${c.label} (a true bypass)`).toBeUndefined();
        else if (crash.includes(c.label))
          expect(error, `${guard} mutant should CRASH ${c.label} with a TypeError`).toBeInstanceOf(TypeError);
        else {
          expect(error, `${guard} mutant should still refuse ${c.label} by a sibling guard`).toBeInstanceOf(Error);
          expect(error, `${guard} mutant should refuse ${c.label} by a sibling guard, not crash with a TypeError`).not.toBeInstanceOf(TypeError);
        }
      } else expect(matched, `${guard} mutant should leave ${c.label} refusing for its own reason`).toBe(true);
    }
  }
});
