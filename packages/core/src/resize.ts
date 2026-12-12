import { CliError } from "./errors";

/**
 * Single source of truth for resize methods: the type, validation, and the
 * --help text all derive from this table.
 *
 * `dims` is what the Tinify API requires: `scale` takes exactly one of width
 * or height; the others need both.
 */
const RESIZE_METHODS = {
  fit: { dims: "both", help: "Fit inside WxH, keep aspect ratio (default for WxH)" },
  scale: { dims: "one", help: "Scale to one dimension (default for Wx or xH)" },
  cover: { dims: "both", help: "Fill WxH, crop to the subject" },
  thumb: { dims: "both", help: "Like cover, but cut away flat background" },
} as const;

export type ResizeMethod = keyof typeof RESIZE_METHODS;

export interface ResizeOptions {
  method: ResizeMethod;
  width?: number;
  height?: number;
}

export const RESIZE_METHOD_NAMES = Object.keys(RESIZE_METHODS) as ResizeMethod[];

export function isResizeMethod(value: string): value is ResizeMethod {
  return Object.hasOwn(RESIZE_METHODS, value);
}

export const RESIZE_HELP = RESIZE_METHOD_NAMES.map(
  (name) => `    ${name.padEnd(6)} ${RESIZE_METHODS[name].help}`,
).join("\n");

export function parseResize(value: string): { width?: number; height?: number } {
  const match = value.match(/^(\d*)x(\d*)$/);
  if (!match || (!match[1] && !match[2])) {
    throw new CliError(`invalid resize format: ${value}. Use WxH, Wx, or xH.`);
  }
  const result: { width?: number; height?: number } = {};
  if (match[1]) result.width = Number.parseInt(match[1], 10);
  if (match[2]) result.height = Number.parseInt(match[2], 10);
  if (result.width === 0 || result.height === 0) {
    throw new CliError(`invalid resize format: ${value}. Dimensions must be at least 1.`);
  }
  return result;
}

/**
 * Whether a method's dimension rule holds: `scale` takes exactly one of width or
 * height, the others need both. Callers word the refusal for their own surface.
 */
export function checkResizeDimensions(
  method: ResizeMethod,
  dims: { width?: number; height?: number },
): "ok" | "needs-both" | "needs-one" {
  const both = dims.width !== undefined && dims.height !== undefined;
  const needs = RESIZE_METHODS[method].dims;
  if (needs === "both" && !both) return "needs-both";
  if (needs === "one" && (both || (dims.width === undefined && dims.height === undefined))) {
    return "needs-one";
  }
  return "ok";
}

/** Parses --resize/--method and rejects combinations the API would refuse for every file. */
export function buildResizeOptions(
  resizeArg: string,
  methodArg: string | undefined,
): ResizeOptions {
  const dims = parseResize(resizeArg);
  const both = dims.width !== undefined && dims.height !== undefined;

  if (methodArg === undefined) {
    return { method: both ? "fit" : "scale", ...dims };
  }
  if (!isResizeMethod(methodArg)) {
    throw new CliError(
      `invalid method: ${methodArg}. Must be one of: ${RESIZE_METHOD_NAMES.join(", ")}`,
    );
  }
  const check = checkResizeDimensions(methodArg, dims);
  if (check === "needs-both") {
    throw new CliError(`--method=${methodArg} needs both width and height, e.g. --resize=800x600`);
  }
  if (check === "needs-one") {
    throw new CliError(
      `--method=${methodArg} takes one dimension, e.g. --resize=800x or --resize=x600`,
    );
  }
  return { method: methodArg, ...dims };
}
