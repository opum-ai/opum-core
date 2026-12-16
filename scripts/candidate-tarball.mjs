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
// node-tar (npm's reader; pacote extracts with strip:1 and only logs warnings)
// decides a header is INVALID from fields a reader may never use, or decodes
// them differently, then warns, skips exactly 512 bytes and parses the entry's
// BODY as the next header (node-tar 7.5.22 in npm 12.2.3:
// node_modules/tar/dist/commonjs/header.js:75-183,
// node_modules/tar/dist/commonjs/parse.js:156-202 and 585-608;
// node_modules/pacote/lib/file.js:19-27). A hidden
// `package/package.json` header inside the body of an ordinary entry, after the
// real one, means npm extracts X and then the hidden rc while a naive reader saw
// only X; the last one wins, and no bad checksum is needed. So this reader
// requires a BYTE-CANONICAL header:
//
//   - every numeric field is ASCII octal digits followed by a space or NUL
//     terminator within its own width, with only space or NUL after it (so
//     node-tar's parseInt sees the same bytes); size and checksum must carry
//     digits, while mode, uid, gid, mtime, devmaj, devmin and atime/ctime may be
//     all NUL, which node-tar decodes to undefined and tolerates (real
//     `npm pack --ignore-scripts` emits uid/gid/atime/ctime as all NUL);
//   - a high-bit first byte (GNU base-256) is refused everywhere, so a 0x81
//     that makes node-tar throw "invalid base256" cannot hide a header body;
//   - the linkname is all NUL: a non-empty linkname on a regular file makes
//     node-tar warn "linkpath forbidden" and drop the header;
//   - name, prefix, uname and gname are all NUL after their first NUL, so
//     node-tar's decString (which stops at a newline, not the NUL) cannot read
//     past a NUL and see a different path;
//   - the checksum field is validated within 8 bytes, so node-tar's 12-byte read
//     (which includes the typeflag) cannot take a different value.
//
// Only the shape a real `npm pack --ignore-scripts` of @opum-ai/core emits is
// accepted: gzip, POSIX ustar, regular files only, one `package/` first path
// component, printable-ASCII names with no `.`, `..`, empty or backslash
// segments, no `~` (a Windows 8.3 short-name alias), no case-insensitive or
// trailing-dot/space aliases, exactly one `package/package.json`, two zero
// blocks and nothing non-zero after them. A type-0 entry whose name ends in `/`
// is also refused: node-tar re-types it as a size-0 directory
// (node-tar 7.5.22 in npm 12.2.3
// node_modules/tar/dist/commonjs/header.js:123-133), so its body is parsed as
// the next header — the same hidden manifest shape as a non-canonical field,
// which is why the empty-segment guard covers it and a test proves it.
//
// Each refusal is a one-line guard marked with `// GUARD:<id>` on the line
// above it, so the tests can drop one guard at a time from this source, import
// the mutant, and prove a PREDICTED SUBSET of cases goes red. Every numeric
// field carries its own marker (field-mode, field-uid, ...) as well as the
// shared inner guards in canonicalNumber, so the test can delete one field's
// whole check and show its high-bit case is then accepted.
import { gunzipSync } from "node:zlib";

const BLOCK = 512;
/** Far above the real pack (about 100 KB uncompressed), far below a gzip bomb. */
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const NUL = 0x00;
const SPACE = 0x20;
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

/** A NUL-terminated field, decoded as UTF-8 exactly as node-tar's decString does. */
function cstring(block, offset, length) {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return (end === -1 ? raw : raw.subarray(0, end)).toString("utf8");
}

/**
 * Refuse a string field with a non-NUL byte after its first NUL. node-tar's
 * decString drops the first NUL and the run of non-newline bytes after it, but
 * `.` does not match a newline, so a NUL then a newline leaves the later bytes in
 * the path (N2).
 */
function canonicalString(block, offset, width, label) {
  const end = block.subarray(offset, offset + width).indexOf(0);
  if (end === -1) return;
  // GUARD:string-tail
  for (let index = end + 1; index < width; index += 1) if (block[offset + index] !== NUL) fail(`${label} has a non-NUL byte after its first NUL; node-tar would read past it; refusing`);
}

/**
 * Parse a byte-canonical numeric header field and return its value. ASCII octal
 * digits, then a space or NUL terminator within the field's own width, then only
 * space or NUL. `required` refuses an all-NUL field; the optional metadata fields
 * real npm pack leaves as all NUL decode to undefined in node-tar and are allowed.
 */
function canonicalNumber(block, offset, width, label, required = false) {
  const field = block.subarray(offset, offset + width);
  if (field.every((byte) => byte === NUL)) {
    // GUARD:number-null
    if (required) fail(`${label} is all NUL, but a value is required; refusing`);
    return undefined;
  }
  let end = 0;
  while (end < width && field[end] >= 0x30 && field[end] <= 0x37) end += 1;
  // GUARD:number-terminator
  if (end === width) fail(`${label} has no space or NUL terminator within its ${width}-byte field; node-tar would read a different value; refusing`);
  // GUARD:number-octal
  if (field[end] !== SPACE && field[end] !== NUL) fail(`${label} holds a non-octal byte where a terminator is required; refusing`);
  // GUARD:number-digits
  if (end === 0) fail(`${label} has no octal digit; refusing`);
  // GUARD:number-tail
  for (let index = end + 1; index < width; index += 1) if (field[index] !== SPACE && field[index] !== NUL) fail(`${label} has a non-terminator byte after its terminator; node-tar would read a different value; refusing`);
  return Number.parseInt(field.subarray(0, end).toString("latin1"), 8);
}

/** The header checksum: the unsigned sum with the checksum field read as spaces. */
function unsignedChecksum(block) {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? SPACE : block[index];
  return sum;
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
  // GUARD:bytes
  if (!(bytes instanceof Uint8Array)) fail("the candidate tarball is not a byte array; refusing");
  let tar;
  let gzipError;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
  } catch (error) {
    gzipError = error;
  }
  // GUARD:gzip
  if (gzipError) fail(`the candidate tarball is not gzip or expands past ${MAX_UNCOMPRESSED_BYTES} bytes: ${gzipError instanceof Error ? gzipError.message : String(gzipError)}`);
  // GUARD:whole-blocks
  if (tar.length % BLOCK !== 0) fail(`the decompressed candidate tarball is ${tar.length} bytes, not a whole number of 512-byte blocks; refusing`);
  const entries = [];
  // N9: the directory-prefix check is O(n*depth), not quadratic. seenFiles holds
  // every earlier entry's case-folded name, seenDirectories every directory prefix
  // of an earlier entry's path, so neither check scans the whole entry list.
  const seenFiles = new Set();
  const seenDirectories = new Set();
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
    const stored = canonicalNumber(header, 148, 8, "the header checksum", true);
    const computed = unsignedChecksum(header);
    // GUARD:checksum
    if (stored !== computed) fail(`the tarball header at offset ${offset} fails its checksum; refusing`);
    // GUARD:ustar
    if (header.subarray(257, 263).toString("latin1") !== "ustar\0" || header.subarray(263, 265).toString("latin1") !== "00") fail(`the tarball header at offset ${offset} is not a POSIX ustar header (magic "ustar\\0", version "00"); refusing`);
    // GUARD:typeflag
    if (header[156] !== TYPE_FILE && header[156] !== TYPE_FILE_NUL) fail(`the tarball entry ${JSON.stringify(cstring(header, 0, 100))} is ${TYPE_NAMES.get(header[156]) ?? `typeflag ${header[156]}`}; only regular files are accepted (npm pack emits no directory, pax or GNU long-name entries)`);
    const size = canonicalNumber(header, 124, 12, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} size`, true);
    // Every field node-tar decodes and can throw on: a high-bit byte or garbage makes it
    // drop the header and parse the body as the next header. One GUARD per field, so
    // deleting that field's canonicalNumber call (not just the shared inner guard)
    // lets its high-bit case through and the suite says so.
    // GUARD:field-mode
    canonicalNumber(header, 100, 8, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} mode`);
    // GUARD:field-uid
    canonicalNumber(header, 108, 8, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} uid`);
    // GUARD:field-gid
    canonicalNumber(header, 116, 8, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} gid`);
    // GUARD:field-mtime
    canonicalNumber(header, 136, 12, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} mtime`);
    // GUARD:field-devmaj
    canonicalNumber(header, 329, 8, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} devmaj`);
    // GUARD:field-devmin
    canonicalNumber(header, 337, 8, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} devmin`);
    // GUARD:linkname
    if (header.subarray(157, 257).some((byte) => byte !== NUL)) fail(`the tarball entry ${JSON.stringify(cstring(header, 0, 100))} carries a linkname on a regular file; node-tar refuses it; refusing`);
    canonicalString(header, 0, 100, "the tarball entry name");
    canonicalString(header, 265, 32, "the tarball entry uname");
    canonicalString(header, 297, 32, "the tarball entry gname");
    // byte 475 === 0 is node-tar's "short prefix plus atime/ctime" branch.
    const prefixWidth = header[475] === 0 ? 130 : 155;
    canonicalString(header, 345, prefixWidth, "the tarball entry prefix");
    if (header[475] === 0) {
      // GUARD:field-atime
      canonicalNumber(header, 476, 12, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} atime`);
      // GUARD:field-ctime
      canonicalNumber(header, 488, 12, `the tarball entry ${JSON.stringify(cstring(header, 0, 100))} ctime`);
    }
    const prefix = cstring(header, 345, prefixWidth);
    const name = prefix === "" ? cstring(header, 0, 100) : `${prefix}/${cstring(header, 0, 100)}`;
    // GUARD:printable
    if (!/^[\x20-\x7e]+$/.test(name)) fail(`the tarball entry ${JSON.stringify(name)} is not printable ASCII; refusing`);
    const segments = name.split("/");
    // GUARD:empty-segment
    if (segments.some((segment) => segment === "")) fail(`the tarball entry ${JSON.stringify(name)} has an empty path segment; refusing`);
    // GUARD:dot-segment
    if (segments.some((segment) => segment === "." || segment === "..")) fail(`the tarball entry ${JSON.stringify(name)} has a '.' or '..' path segment; refusing`);
    // GUARD:first-component
    if (segments.length < 2 || segments[0] !== "package") fail(`the tarball entry ${JSON.stringify(name)} is not under the single package/ first component npm pack emits; refusing`);
    // GUARD:backslash
    if (name.includes("\\")) fail(`the tarball entry ${JSON.stringify(name)} contains a backslash, which another platform reads as a path separator; refusing`);
    // GUARD:segment-trailing
    if (segments.some((segment) => segment.endsWith(".") || segment.endsWith(" "))) fail(`the tarball entry ${JSON.stringify(name)} has a segment ending in '.' or ' ', which aliases another name on macOS or Windows; refusing`);
    // A Windows 8.3 short name (PROGRA~1) aliases a different long name, so a segment
    // carrying '~' would let npm extract a file the reader's name list does not show.
    // GUARD:tilde-segment
    if (segments.some((segment) => segment.includes("~"))) fail(`the tarball entry ${JSON.stringify(name)} has a '~' in a path segment, which an 8.3 short name aliases; refusing`);
    const lowered = name.toLowerCase();
    // GUARD:duplicate-name
    if (seenFiles.has(lowered)) fail(`the tarball entry ${JSON.stringify(name)} duplicates another entry case-insensitively; the last one wins in npm; refusing`);
    // One path cannot be both a file and a directory: `package/a` as a file and
    // `package/a/b` as another entry extract inconsistently, so refuse both orders.
    // O(n*depth): seenDirectories holds every directory prefix of an earlier entry
    // (so a later file of that path finds itself there), and seenFiles holds every
    // earlier file (so a later child checks its own parent prefixes).
    const parentDirectories = [];
    for (let slash = lowered.indexOf("/"); slash !== -1; slash = lowered.indexOf("/", slash + 1)) parentDirectories.push(lowered.slice(0, slash));
    // GUARD:directory-prefix
    if (seenDirectories.has(lowered) || parentDirectories.some((directory) => seenFiles.has(directory))) fail(`the tarball entry ${JSON.stringify(name)} is also a directory prefix of another entry; a path cannot be both a file and a directory; refusing`);
    seenFiles.add(lowered);
    for (const directory of parentDirectories) seenDirectories.add(directory);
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
