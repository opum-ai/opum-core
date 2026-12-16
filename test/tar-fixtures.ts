import { gzipSync } from "node:zlib";

/**
 * OCORE-55: byte-level ustar fixtures. A real `npm pack` tarball is the accept
 * control in ocore55-candidate-tarball.test.ts; these helpers craft the ambiguous
 * and non-canonical shapes a strict reader must refuse, and the canonical shapes
 * it must accept. Raw-field options exist so a test can put an exact byte where a
 * canonical octal digit belongs.
 */
export type TarField = {
  name?: string;
  /** Raw bytes for the 100-byte name field (e.g. to embed a NUL and a newline). */
  nameRaw?: string;
  prefix?: string;
  /** Raw bytes for the 155-byte prefix field (e.g. to embed a NUL and a newline). */
  prefixRaw?: string;
  /** Raw bytes for the 32-byte uname / gname fields. */
  unameRaw?: string;
  gnameRaw?: string;
  /** Raw bytes for the 8-byte devmaj / devmin fields. */
  devmajRaw?: string;
  devminRaw?: string;
  type?: string;
  /** Override the ustar version field (default "00"). */
  version?: string;
  /** Override the six magic bytes (default "ustar\0"). */
  magic?: string;
  /** Override the declared size (default: the content length). */
  size?: number;
  /** Raw bytes for the 12-byte size field. */
  sizeRaw?: string;
  /** Raw bytes for the 8-byte mode / uid / gid fields. */
  modeRaw?: string;
  uidRaw?: string;
  gidRaw?: string;
  /** Raw bytes for the 12-byte mtime field. */
  mtimeRaw?: string;
  /** Store this checksum value instead of the computed one. */
  badChecksum?: number;
  /**
   * Raw bytes for the 8-byte checksum field (written last, after the computed
   * checksum would have been), e.g. a high-bit first byte no octal reader accepts.
   */
  checksumRaw?: string;
  /**
   * A non-canonical checksum field: "unterminated" writes the correct sum as 8
   * octal digits with no terminator, "nbsp" writes a space and U+00A0 before it.
   */
  checksumStyle?: "unterminated" | "nbsp";
  /** Raw bytes for the 100-byte linkname field (empty/NUL means none). */
  linkname?: string;
  /** Raw bytes for the 12-byte atime / ctime fields (only read when byte 475 is 0). */
  atimeRaw?: string;
  ctimeRaw?: string;
};

const octal = (n: number, width: number): string => n.toString(8).padStart(width, "0");

const put = (buf: Buffer, off: number, width: number, str: string): void => {
  Buffer.from(str, "binary").copy(buf, off, 0, Math.min(width, str.length));
};

/** One 512-byte POSIX ustar header with a correct unsigned checksum unless overridden. */
export function tarHeader(o: TarField = {}): Buffer {
  const b = Buffer.alloc(512, 0);
  put(b, 0, 100, o.nameRaw ?? o.name ?? "");
  if (o.prefixRaw !== undefined) put(b, 345, 155, o.prefixRaw);
  else if (o.prefix !== undefined) put(b, 345, 155, o.prefix);
  put(b, 100, 8, o.modeRaw ?? `${octal(0o644, 7)}\0`);
  put(b, 108, 8, o.uidRaw ?? `${octal(0, 7)}\0`);
  put(b, 116, 8, o.gidRaw ?? `${octal(0, 7)}\0`);
  put(b, 124, 12, o.sizeRaw ?? `${octal(o.size ?? 0, 11)}\0`);
  put(b, 136, 12, o.mtimeRaw ?? `${octal(0, 11)}\0`);
  b.write("        ", 148, "binary");
  b[156] = (o.type ?? "0").charCodeAt(0);
  put(b, 157, 100, o.linkname ?? "");
  put(b, 257, 6, o.magic ?? "ustar\0");
  put(b, 263, 2, o.version ?? "00");
  put(b, 265, 32, o.unameRaw ?? "");
  put(b, 297, 32, o.gnameRaw ?? "");
  put(b, 329, 8, o.devmajRaw ?? "");
  put(b, 337, 8, o.devminRaw ?? "");
  if (o.atimeRaw !== undefined) put(b, 476, 12, o.atimeRaw);
  if (o.ctimeRaw !== undefined) put(b, 488, 12, o.ctimeRaw);
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += b[index]!;
  if (o.checksumRaw !== undefined) put(b, 148, 8, o.checksumRaw);
  else if (o.checksumStyle === "unterminated") put(b, 148, 8, octal(sum, 8));
  else if (o.checksumStyle === "nbsp") put(b, 148, 8, `  ${octal(sum, 6)}`);
  else put(b, 148, 8, `${octal(o.badChecksum ?? sum, 6)}\0 `);
  return b;
}

const tarPad = (content: Buffer): Buffer =>
  content.length % 512 === 0 ? content : Buffer.concat([content, Buffer.alloc(512 - (content.length % 512))]);

/** A header plus its padded content. */
export function tarEntry(o: TarField, content: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([tarHeader({ ...o, size: o.size ?? content.length }), tarPad(content)]);
}

export function zeroBlock(): Buffer {
  return Buffer.alloc(512, 0);
}

/** The two zero blocks that mark the end of a tar archive. */
export function endBlocks(): Buffer {
  return Buffer.concat([zeroBlock(), zeroBlock()]);
}

/**
 * A valid gzip ustar tarball carrying package/package.json plus a second file.
 * This is the accept shape the crafted refusal cases sit beside.
 */
export function candidateTarball(
  o: { name?: string; version?: string; manifest?: Record<string, unknown>; extra?: Buffer } = {},
): Buffer {
  const manifest = Buffer.from(
    JSON.stringify(o.manifest ?? { name: o.name ?? "@opum-ai/core", version: o.version ?? "1.0.0" }),
  );
  const raw = Buffer.concat([
    tarEntry({ name: "package/package.json" }, manifest),
    tarEntry({ name: "package/index.js" }, Buffer.from("module.exports = 1;\n")),
    o.extra ?? Buffer.alloc(0),
    endBlocks(),
  ]);
  return gzipSync(raw);
}
