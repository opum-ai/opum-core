// OCORE-55: the strict reader for a candidate tarball's own manifest.
//
// A candidate receipt must bind the name and version the TARBALL says it packs,
// not the name and version its caller passed in. The rule opum-doc set for the
// fleet (2026-12-12) is: "a receipt binds the name and version read from the
// tarball's own package.json. It refuses any tarball where the strict reader and
// npm's reading could differ: more than one package.json entry, more than one
// first path component, a bad-checksum header, or data after the first
// end-of-archive block. Refusing the ambiguous shapes beats imitating pacote's
// quirks."
//
// npm's own reading (node-tar through pacote, which extracts with `strip: 1`)
// can disagree with a naive reader in ways this module refuses rather than
// emulates:
//   - pacote takes any first path component, and the LAST entry wins;
//   - node-tar ends the archive only at the SECOND zero block;
//   - node-tar skips a bad-checksum header by 512 bytes and parses its body as
//     the next header.
//
// Only the shape a real `npm pack --ignore-scripts` of @opum-ai/core emits is
// accepted: gzip, POSIX ustar, regular files only (no directory, pax or GNU
// long-name entries), one `package/` first path component, no `.`, `..`,
// empty or backslash segments, exactly one `package/package.json`, two zero
// blocks and nothing but zero padding after them.
//
// Each refusal is a one-line guard marked with `// GUARD:<id>` on the line
// above it, so the tests can drop one guard at a time from this source, import
// the mutant, and prove a PREDICTED SUBSET of cases goes red.
import { gunzipSync } from "node:zlib";

const BLOCK = 512;
/** The regular-file typeflags: ASCII '0' (what npm pack emits) and NUL (legacy tar). */
const TYPE_FILE = 0x30;
const TYPE_FILE_NUL = 0x00;
/** Names for the typeflags this reader refuses, so a refusal says what it saw. */
const TYPE_NAMES = new Map([
  [0x78, "a pax extended header"],
  [0x67, "a pax global header"],
  [0x4c, "a GNU long name header"],
  [0x4b, "a GNU long link header"],
  [0x35, "a directory"],
]);

const fail = (message) => {
  throw new Error(message);
};

/** The tarball filename `npm pack` gives `<scope>/<name>@<version>`. */
export function candidateFilename(name, version) {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/** A NUL-terminated field, decoded as UTF-8. */
function cstring(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return (end === -1 ? raw : raw.subarray(0, end)).toString("utf8");
}

/**
 * Parse an octal header field. A base-256 (GNU) value has the high bit of the
 * first byte set and is refused: this reader accepts only POSIX ustar octal.
 */
function octal(block, offset, width, label) {
  const raw = block.subarray(offset, offset + width);
  // GUARD:octal-base256
  if ((raw[0] & 0x80) !== 0) fail(`${label} uses GNU base-256 encoding, not POSIX ustar octal; refusing`);
  const field = raw.toString("latin1").replace(/\0.*$/, "").trim();
  // GUARD:octal-digits
  if (field !== "" && !/^[0-7]+$/.test(field)) fail(`${label} is ${JSON.stringify(field)}, not octal; refusing`);
  return field === "" ? 0 : Number.parseInt(field, 8);
}

/** The header checksum: the unsigned sum with the checksum field read as spaces. */
function unsignedChecksum(block) {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : block[index];
  return sum;
}

function storedChecksum(block, offset) {
  const field = block.subarray(148, 156).toString("latin1").replace(/\0.*$/, "").trim();
  // GUARD:checksum-octal
  if (!/^[0-7]+$/.test(field)) fail(`the tarball header at offset ${offset} has checksum ${JSON.stringify(field)}, not octal; refusing`);
  return Number.parseInt(field, 8);
}

/** The manifest entry's JSON, or a refusal: it must be an object naming a package. */
function parseManifest(data) {
  let parsed;
  let parseError;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch (error) {
    parseError = error;
  }
  // GUARD:manifest-json
  if (parseError) fail(`the tarball's package/package.json is not valid JSON: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
  // GUARD:manifest-object
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("the tarball's package/package.json is not a JSON object; refusing");
  // GUARD:manifest-name-field
  if (typeof parsed.name !== "string" || parsed.name === "") fail("the tarball's package/package.json has no non-empty name; refusing");
  // GUARD:manifest-version-field
  if (typeof parsed.version !== "string" || parsed.version === "") fail("the tarball's package/package.json has no non-empty version; refusing");
  return parsed;
}

/**
 * Read a candidate tarball's own manifest under the strict rules above. Throws
 * on any shape the strict reader and npm's reading could disagree about.
 */
export function readCandidateTarball(bytes) {
  if (!(bytes instanceof Uint8Array)) fail("the candidate tarball is not a byte array; refusing");
  let tar;
  let gzipError;
  try {
    tar = gunzipSync(bytes);
  } catch (error) {
    gzipError = error;
  }
  // GUARD:gzip
  if (gzipError) fail(`the candidate tarball is not gzip: ${gzipError instanceof Error ? gzipError.message : String(gzipError)}`);
  if (tar.length === 0) fail("the candidate tarball decompresses to no bytes; refusing");
  // GUARD:whole-blocks
  if (tar.length % BLOCK !== 0) fail(`the decompressed candidate tarball is ${tar.length} bytes, not a whole number of 512-byte blocks; refusing`);
  const entries = [];
  let manifest;
  let manifestEntries = 0;
  let zeroBlocks = 0;
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) {
      zeroBlocks += 1;
      offset += BLOCK;
      continue;
    }
    // GUARD:data-after-end
    if (zeroBlocks > 0) fail(`the tarball holds a non-zero block at offset ${offset}, after its first end-of-archive block; refusing`);
    const stored = storedChecksum(header, offset);
    const computed = unsignedChecksum(header);
    // GUARD:checksum
    if (stored !== computed) fail(`the tarball header at offset ${offset} fails its checksum; refusing`);
    // GUARD:ustar
    if (header.subarray(257, 263).toString("latin1") !== "ustar\0" || header.subarray(263, 265).toString("latin1") !== "00") fail(`the tarball header at offset ${offset} is not a POSIX ustar header (magic "ustar\\0", version "00"); refusing`);
    // GUARD:typeflag
    if (header[156] !== TYPE_FILE && header[156] !== TYPE_FILE_NUL) fail(`the tarball entry ${JSON.stringify(cstring(header, 0, 100))} is ${TYPE_NAMES.get(header[156]) ?? `typeflag ${header[156]}`}; only regular files are accepted (npm pack emits no directory, pax or GNU long-name entries)`);
    const size = octal(header, 124, 12, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} size`);
    const prefix = cstring(header, 345, 155);
    const name = prefix === "" ? cstring(header, 0, 100) : `${prefix}/${cstring(header, 0, 100)}`;
    const segments = name.split("/");
    // GUARD:empty-segment
    if (segments.some((segment) => segment === "")) fail(`the tarball entry ${JSON.stringify(name)} has an empty path segment; refusing`);
    // GUARD:dot-segment
    if (segments.some((segment) => segment === "." || segment === "..")) fail(`the tarball entry ${JSON.stringify(name)} has a '.' or '..' path segment; refusing`);
    // GUARD:first-component
    if (segments.length < 2 || segments[0] !== "package") fail(`the tarball entry ${JSON.stringify(name)} is not under the single package/ first component npm pack emits; refusing`);
    // GUARD:backslash
    if (name.includes("\\")) fail(`the tarball entry ${JSON.stringify(name)} contains a backslash, which another platform reads as a path separator; refusing`);
    // GUARD:truncated
    if (offset + BLOCK + Math.ceil(size / BLOCK) * BLOCK > tar.length) fail(`the tarball entry ${JSON.stringify(name)} declares ${size} bytes, which runs past the end of the archive; refusing`);
    const data = tar.subarray(offset + BLOCK, offset + BLOCK + size);
    if (name === "package/package.json") {
      manifest = parseManifest(data);
      manifestEntries += 1;
    }
    entries.push({ name, size });
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  // GUARD:two-end-blocks
  if (zeroBlocks < 2) fail(`the tarball ends with ${zeroBlocks} zero block(s), not the two that mark the end of a tar archive; refusing`);
  // GUARD:one-manifest
  if (manifestEntries !== 1) fail(`the tarball holds ${manifestEntries} package/package.json entries; exactly one is required`);
  return { manifest, entries };
}

/**
 * Bind the receipt's identity to the manifest the tarball actually carries. The
 * receipt names the bytes it shipped, so its name, version and filename must be
 * exactly what the tarball's own package.json says, not what the caller passed.
 */
export function bindCandidateManifest(manifest, { name, version, filename } = {}) {
  // GUARD:manifest-present
  if (manifest === undefined || manifest === null) fail("the candidate tarball holds no package/package.json; refusing");
  // GUARD:manifest-name
  if (manifest.name !== name) fail(`the candidate tarball's package.json names ${JSON.stringify(manifest.name)}, not ${JSON.stringify(name)}; the receipt binds the packed manifest`);
  // GUARD:manifest-version
  if (manifest.version !== version) fail(`the candidate tarball's package.json says version ${JSON.stringify(manifest.version)}, not ${JSON.stringify(version)}; the receipt binds the packed manifest`);
  const expected = candidateFilename(manifest.name, manifest.version);
  // GUARD:manifest-filename
  if (filename !== expected) fail(`the candidate tarball is named ${JSON.stringify(filename)}, not ${JSON.stringify(expected)} for its manifest ${manifest.name}@${manifest.version}; refusing`);
}
