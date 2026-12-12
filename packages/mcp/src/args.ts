import { CONVERT_FORMATS, type ConvertFormat } from "@tinify/core/formats";
import {
  checkResizeDimensions,
  RESIZE_METHOD_NAMES,
  type ResizeMethod,
  type ResizeOptions,
} from "@tinify/core/resize";
import * as z from "zod/v4";

import { ToolError } from "./errors";
import { fullPath } from "./paths";

export type CompressTool = "tinify_compress" | "tinify_compress_in_place";

/** A compress call's arguments, checked: full paths, resize method settled. */
export interface CompressParams {
  tool: CompressTool;
  paths: string[];
  output_dir?: string;
  convert?: ConvertFormat;
  resize?: ResizeOptions;
  include_hidden: boolean;
  recompress: boolean;
  dry_run: boolean;
}

/** Formats that name their own extension, so a result never lands on its input's name by default. */
const FIXED_FORMATS: readonly ConvertFormat[] = ["webp", "avif", "jxl", "jpeg"];

const paths = z
  .array(z.string())
  .min(1)
  .describe("Full paths of the images and folders to compress. `~` is allowed.");

const output_dir = z
  .string()
  .optional()
  .describe(
    "Full path of the folder for the results, keeping subfolders. Required unless convert is webp, avif, jxl or jpeg.",
  );

const convert = z
  .enum(CONVERT_FORMATS as [ConvertFormat, ...ConvertFormat[]])
  .optional()
  .describe(
    "Convert to this format: best (smallest of the formats), webp, avif, jxl or jpeg. With webp, avif, jxl or jpeg and no output_dir, the result goes next to the original under the new extension; best needs an output_dir other than the images' own folder.",
  );

const resize = z
  .object({
    method: z
      .enum(RESIZE_METHOD_NAMES as [ResizeMethod, ...ResizeMethod[]])
      .optional()
      .describe(
        "fit: inside width and height, keeping aspect ratio (default with both). scale: to one dimension (default with one). cover: fill width and height, cropping to the subject. thumb: like cover, but cut away flat background.",
      ),
    width: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Width in pixels, a whole number of 1 or more."),
    height: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Height in pixels, a whole number of 1 or more."),
  })
  .strict()
  .optional()
  .describe(
    "Resize the images. scale takes exactly one of width or height; fit, cover and thumb take both.",
  );

const include_hidden = z
  .boolean()
  .default(false)
  .describe("Include files and folders whose names start with a dot.");

const recompress = z
  .boolean()
  .default(false)
  .describe("Compress again images that the record says are already Tinify results.");

const dry_run = z
  .boolean()
  .default(false)
  .describe("List what would happen. No upload, no credit, no key needed.");

export const compressShape = {
  paths,
  output_dir,
  convert,
  resize,
  include_hidden,
  recompress,
  dry_run,
};

export const compressInPlaceShape = { paths, resize, include_hidden, recompress, dry_run };

export const statusShape = {
  job_id: z
    .string()
    .optional()
    .describe("The job to report on, from a compress result. Defaults to the latest job."),
  after: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe("The entry number the previous report ended at. Returns only later entries."),
};

export const stopShape = {
  job_id: z
    .string()
    .optional()
    .describe("The job to stop, from a compress result. Without one, every job still going."),
};

/** Strict: an unknown argument is refused, never silently dropped. Register these as inputSchema. */
export const compressSchema = z.object(compressShape).strict();
export const compressInPlaceSchema = z.strictObject(compressInPlaceShape, {
  // The SDK refuses unknown arguments with this message before the tool runs.
  error: (issue) =>
    issue.code === "unrecognized_keys" &&
    issue.keys.some((key) => key === "output_dir" || key === "convert")
      ? "tinify_compress_in_place replaces the originals and has no output_dir or convert; use tinify_compress to write results elsewhere or to convert"
      : undefined,
});
export const statusSchema = z.object(statusShape).strict();
export const stopSchema = z.object(stopShape).strict();

const SCHEMAS = {
  tinify_compress: compressSchema,
  tinify_compress_in_place: compressInPlaceSchema,
};

function invalid(message: string): ToolError {
  return new ToolError("invalid-arguments", message);
}

/** Checks a compress call's raw arguments and normalises them. Throws a ToolError naming the parameter. */
export function compressParams(tool: CompressTool, args: unknown): CompressParams {
  const parsed = SCHEMAS[tool].safeParse(args ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue ? [...issue.path] : [];
    if (issue?.code === "unrecognized_keys") path.push(issue.keys[0] ?? "");
    const name = path.join(".");
    const text = issue?.message ?? "invalid";
    throw invalid(name ? `${name}: ${text}` : `arguments: ${text}`);
  }
  const data = parsed.data as {
    paths: string[];
    output_dir?: string;
    convert?: ConvertFormat;
    resize?: { method?: ResizeMethod; width?: number; height?: number };
    include_hidden: boolean;
    recompress: boolean;
    dry_run: boolean;
  };

  const full = data.paths.map((p) => fullPath(p, "paths"));
  const result: CompressParams = {
    tool,
    paths: full,
    include_hidden: data.include_hidden,
    recompress: data.recompress,
    dry_run: data.dry_run,
  };

  if (tool === "tinify_compress") {
    if (data.output_dir !== undefined) result.output_dir = fullPath(data.output_dir, "output_dir");
    if (data.convert !== undefined) result.convert = data.convert;
    if (
      result.output_dir === undefined &&
      (data.convert === undefined || !FIXED_FORMATS.includes(data.convert))
    ) {
      throw invalid(
        data.convert === "best"
          ? "output_dir is required when convert is best; the result's name is only known after the upload"
          : "output_dir is required unless convert is webp, avif, jxl or jpeg; use tinify_compress_in_place to replace the originals",
      );
    }
  }

  if (data.resize !== undefined) result.resize = resizeOptions(data.resize);
  return result;
}

function resizeOptions(r: {
  method?: ResizeMethod;
  width?: number;
  height?: number;
}): ResizeOptions {
  const dims: { width?: number; height?: number } = {};
  if (r.width !== undefined) dims.width = r.width;
  if (r.height !== undefined) dims.height = r.height;
  if (dims.width === undefined && dims.height === undefined) {
    throw invalid("resize needs a width, a height, or both");
  }
  const both = dims.width !== undefined && dims.height !== undefined;
  const method = r.method ?? (both ? "fit" : "scale");
  const check = checkResizeDimensions(method, dims);
  if (check === "needs-both") {
    throw invalid(`resize: method ${method} needs both width and height`);
  }
  if (check === "needs-one") {
    throw invalid(`resize: method ${method} takes exactly one of width or height`);
  }
  return { method, ...dims };
}
