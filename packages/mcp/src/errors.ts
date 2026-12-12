import { CliError, OutputCollisionError, OutputIsItselfError } from "@tinify/core/errors";

export const TOOL_ERROR_CODES = [
  "relative-path",
  "invalid-arguments",
  "path-not-found",
  "no-images",
  "output-dir-unusable",
  "no-key",
  "key-unreadable",
  "key-rejected",
  "key-check-failed",
  "too-many-requests",
  "write-failed",
  "unknown-job",
  "queue-full",
  "internal",
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

/** An error a tool reports to the model: a stable `code` and a message in tool terms. */
export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

/** Maps core's coded errors to tool errors. Returns undefined for anything else. */
export function fromCoreError(err: unknown): ToolError | undefined {
  if (!(err instanceof CliError)) return undefined;
  // The system's reason, when core kept one: it names the path and what refused it.
  const why = err.reason === undefined ? "" : ` (${err.reason})`;
  switch (err.code) {
    case undefined:
      return undefined;
    case "path-not-found":
      return new ToolError(
        "path-not-found",
        "a path you named doesn't exist; nothing was compressed",
      );
    case "no-images":
      return new ToolError(
        "no-images",
        "no valid image files found in paths; files and folders whose names start with a dot are left out unless include_hidden is true",
      );
    case "output-is-file":
      return new ToolError(
        "output-dir-unusable",
        "output_dir is a file, not a folder; name a folder",
      );
    case "output-not-creatable":
      return new ToolError(
        "output-dir-unusable",
        `output_dir doesn't exist and can't be created${why}; name a folder that can be created`,
      );
    case "output-not-writable":
      return new ToolError(
        "output-dir-unusable",
        `output_dir is not writable${why}; name a folder you can write to`,
      );
    case "no-key":
      return new ToolError(
        "no-key",
        "no API key found. Get a key at https://tinypng.com/developers, then set TINIFY_API_KEY in the app's server config, or run `tinify config --key=<key>`.",
      );
    case "key-unreadable":
      return new ToolError("key-unreadable", err.message);
    case "key-rejected":
      return new ToolError("key-rejected", err.message);
    case "key-check-failed":
      return new ToolError("key-check-failed", err.message);
    default: {
      // A new core ErrorCode fails the typecheck here until it is mapped.
      const unmapped: never = err.code;
      return unmapped;
    }
  }
}

/** The wording of a per-image failure in tool terms. */
export function failureMessage(err: Error): string {
  // In the MCP only under convert best, where output_dir is required: tinify_compress
  // refuses an image whose fixed-format result would replace it before this.
  if (err instanceof OutputIsItselfError) {
    return "output_dir leads back to the image itself, whose result could replace it: choose an output_dir elsewhere, or convert to webp, avif, jxl or jpeg without output_dir to write the result next to the original";
  }
  if (err instanceof OutputCollisionError) {
    return `output collision: ${err.output} is also the result of ${err.owner}; refusing to overwrite it`;
  }
  return err.message;
}
