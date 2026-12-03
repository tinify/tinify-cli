import { extname } from "node:path";

import tinify from "tinify";

const { Format } = tinify;

/**
 * Single source of truth for image formats. Adding a format is one row here.
 *
 * The media types come from the tinify client, so a format it doesn't know
 * can't be added. `convertTarget` marks what --convert offers: PNG is a valid
 * input but isn't offered as a convert target (the API accepts it; flip the
 * flag to expose it).
 */
const FORMATS = {
  png: { mime: Format.PNG, extensions: [".png"], convertTarget: false, label: "PNG" },
  jpeg: { mime: Format.JPEG, extensions: [".jpg", ".jpeg"], convertTarget: true, label: "JPEG" },
  webp: { mime: Format.WEBP, extensions: [".webp"], convertTarget: true, label: "WebP" },
  avif: { mime: Format.AVIF, extensions: [".avif"], convertTarget: true, label: "AVIF" },
  jxl: { mime: Format.JXL, extensions: [".jxl"], convertTarget: true, label: "JPEG XL" },
} as const;

type FormatName = keyof typeof FORMATS;
type ConvertTarget = {
  [K in FormatName]: (typeof FORMATS)[K]["convertTarget"] extends true ? K : never;
}[FormatName];

/** `best` asks the API for whichever supported format comes out smallest. */
export type ConvertFormat = "best" | ConvertTarget;

const CONVERT_TARGETS = (Object.keys(FORMATS) as FormatName[]).filter(
  (name): name is ConvertTarget => FORMATS[name].convertTarget,
);

export const CONVERT_FORMATS: readonly ConvertFormat[] = ["best", ...CONVERT_TARGETS];

const EXTENSION_MIMES = new Map<string, string>(
  Object.values(FORMATS).flatMap((f) => f.extensions.map((ext) => [ext, f.mime] as const)),
);

/** Every known extension, lowercase, in table order. */
export const IMAGE_EXTENSIONS: readonly string[] = [...EXTENSION_MIMES.keys()];

export function isSupportedImage(filePath: string): boolean {
  return EXTENSION_MIMES.has(extname(filePath).toLowerCase());
}

export function mimeForFile(filePath: string): string {
  return EXTENSION_MIMES.get(extname(filePath).toLowerCase()) ?? "application/octet-stream";
}

export function isConvertFormat(value: string): value is ConvertFormat {
  return (CONVERT_FORMATS as readonly string[]).includes(value);
}

/** The media type sent to the API's convert operation. */
export function convertMime(format: ConvertFormat) {
  return format === "best" ? Format.ANY : FORMATS[format].mime;
}

/**
 * The extension (no dot) a file converted to `mediaType` gets. An input that
 * already has one of the format's extensions keeps its own, case and all, so a
 * .jpeg converted to JPEG is compressed in place. Otherwise the format's first
 * listed extension. Undefined for a media type that isn't a known format.
 */
export function extensionFor(inputPath: string, mediaType: string): string | undefined {
  const format = Object.values(FORMATS).find((f) => f.mime === mediaType);
  if (!format) return undefined;
  const own = extname(inputPath);
  const extensions: readonly string[] = format.extensions;
  if (extensions.includes(own.toLowerCase())) return own.slice(1);
  return format.extensions[0].slice(1);
}

/** Rendered into --help, so the format list can never drift from the code. */
export const CONVERT_HELP = [
  "  best   Smallest format (auto-detected)",
  ...CONVERT_TARGETS.map((name) => `  ${name.padEnd(6)} ${FORMATS[name].label}`),
].join("\n");
