/**
 * Test images for the e2e tests: a format's magic bytes, then a marker saying which
 * input, generation, type and resize made them, then zero padding. Not real images; the
 * CLI never decodes them, and the fake API reads the marker back.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";

export type ImageFormat = "png" | "jpeg" | "webp" | "avif" | "jxl";

export const MEDIA_TYPE: Record<ImageFormat, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  jxl: "image/jxl",
};

export const EXTENSION: Record<ImageFormat, string> = {
  png: "png",
  jpeg: "jpg",
  webp: "webp",
  avif: "avif",
  jxl: "jxl",
};

const MAGIC: Record<ImageFormat, Buffer> = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  webp: Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP")]),
  avif: Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from("ftypavif")]),
  jxl: Buffer.from([0xff, 0x0a]),
};

const FORMATS = Object.keys(MAGIC) as ImageFormat[];
const TAG = "TINIFY-E2E ";

export interface Marker {
  id: string;
  gen: number;
  type: string;
  resize?: { method: string; width?: number; height?: number };
}

function header(format: ImageFormat, marker: Marker): Buffer {
  return Buffer.concat([MAGIC[format], Buffer.from(`${TAG}${JSON.stringify(marker)}\n`)]);
}

/** The smallest size `makeImage` accepts for this format and marker. */
export function headerSize(format: ImageFormat, marker: Marker): number {
  return header(format, marker).length;
}

export function makeImage(format: ImageFormat, marker: Marker, size: number): Buffer {
  const start = header(format, marker);
  if (size < start.length) {
    throw new Error(`a ${format} image for ${marker.id} needs at least ${start.length} bytes`);
  }
  return Buffer.concat([start, Buffer.alloc(size - start.length)]);
}

/** An input image: generation 0, 4096 bytes unless `size` says otherwise. */
export function testImage(format: ImageFormat, id: string, size = 4096): Buffer {
  return makeImage(format, { id, gen: 0, type: MEDIA_TYPE[format] }, size);
}

/** The format an extension stands for (.jpg and .jpeg are JPEG), case-insensitively. */
export function formatOfPath(path: string): ImageFormat {
  const ext = extname(path).slice(1).toLowerCase();
  const format = ext === "jpg" ? "jpeg" : (ext as ImageFormat);
  if (!FORMATS.includes(format)) throw new Error(`no test image format for ${path}`);
  return format;
}

/** Writes a test image (creating folders), named by its path. Returns the path. */
export function writeImage(
  path: string,
  format: ImageFormat = formatOfPath(path),
  id = basename(path),
  size?: number,
): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, testImage(format, id, size));
  return path;
}

export function sniff(bytes: Uint8Array): ImageFormat | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (offset: number, magic: Buffer) =>
    buf.length >= offset + magic.length &&
    buf.subarray(offset, offset + magic.length).equals(magic);
  if (at(0, MAGIC.png)) return "png";
  if (at(0, MAGIC.jpeg)) return "jpeg";
  if (at(0, Buffer.from("RIFF")) && at(8, Buffer.from("WEBP"))) return "webp";
  if (at(4, Buffer.from("ftypavif"))) return "avif";
  if (at(0, MAGIC.jxl)) return "jxl";
  return undefined;
}

export function readMarker(bytes: Uint8Array): Marker | undefined {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = buf.indexOf(TAG);
  if (start === -1) return undefined;
  const end = buf.indexOf(0x0a, start);
  const json = buf.subarray(start + TAG.length, end === -1 ? undefined : end).toString("utf8");
  try {
    return JSON.parse(json) as Marker;
  } catch {
    return undefined;
  }
}

export function formatOf(mediaType: string): ImageFormat {
  const format = FORMATS.find((f) => MEDIA_TYPE[f] === mediaType);
  if (!format) throw new Error(`no test image format for ${mediaType}`);
  return format;
}
