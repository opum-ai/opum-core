import { gzipSync } from "node:zlib";

/**
 * OCORE-55: byte-level ustar fixtures. A real `npm pack` tarball is the accept
 * control in ocore55-candidate-tarball.test.ts; these helpers craft the ambiguous
 * shapes a strict reader must refuse, and the valid shapes it must accept.
 */
export type TarField = {
  name?: string;
  prefix?: string;
  type?: string;
  /** Override the ustar version field (default "00"). */
  version?: string;
  /** Override the six magic bytes (default "ustar\0"). */
  magic?: string;
  /** Override the declared size (default: the content length). */
  size?: number;
  /** Store this checksum value instead of the computed one. */
  badChecksum?: number;
  /** Write this raw text into the checksum field (e.g. a non-octal value). */
  checksumText?: string;
  /** Set the GNU base-256 high bit on the size field. */
  base256Size?: boolean;
};

const octal = (n: number, width: number): string => n.toString(8).padStart(width, "0");

const put = (buf: Buffer, off: number, width: number, str: string): void => {
  Buffer.from(str, "binary").copy(buf, off, 0, Math.min(width, str.length));
};

/** One 512-byte POSIX ustar header with a correct unsigned checksum unless overridden. */
export function tarHeader(o: TarField = {}): Buffer {
  const b = Buffer.alloc(512, 0);
  put(b, 0, 100, o.name ?? "");
  if (o.prefix !== undefined) put(b, 345, 155, o.prefix);
  put(b, 100, 8, `${octal(0o644, 7)}\0`);
  put(b, 108, 8, `${octal(0, 7)}\0`);
  put(b, 116, 8, `${octal(0, 7)}\0`);
  put(b, 124, 12, `${octal(o.size ?? 0, 11)}\0`);
  if (o.base256Size) b[124] = 0x80;
  put(b, 136, 12, `${octal(0, 11)}\0`);
  b.write("        ", 148, "binary");
  b[156] = (o.type ?? "0").charCodeAt(0);
  put(b, 257, 6, o.magic ?? "ustar\0");
  put(b, 263, 2, o.version ?? "00");
  if (o.checksumText !== undefined) {
    put(b, 148, 8, o.checksumText);
    return b;
  }
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += b[index]!;
  put(b, 148, 8, `${octal(o.badChecksum ?? sum, 6)}\0 `);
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
