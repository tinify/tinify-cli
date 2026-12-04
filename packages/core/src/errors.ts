import { relative } from "node:path";

/** Machine-readable reasons for the user errors a front end may want to word itself. */
export type ErrorCode =
  | "path-not-found"
  | "no-images"
  | "output-is-file"
  | "output-not-creatable"
  | "output-not-writable"
  | "no-key"
  | "key-unreadable"
  | "key-rejected"
  | "key-check-failed";

/**
 * An error whose message is written for the user. Library code throws it
 * instead of calling `process.exit`; only `main()` decides how the process ends.
 * `code`, when set, names the reason for callers that don't show `message` as is, and
 * `reason`, when set, is the system's own message about what failed, for them to keep.
 */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly code?: ErrorCode,
    readonly reason?: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

/**
 * A new result's folder doesn't let this process add files, so the result couldn't be
 * written. Only the images going into that folder fail; the others carry on.
 */
export class FolderNotWritableError extends Error {
  constructor(folder: string, code: string) {
    super(`the folder ${folder} is not writable (${code})`);
    this.name = "FolderNotWritableError";
  }
}

/**
 * A result would replace a file other than its own input: one that appeared during the
 * upload, or, with --convert=best, one found once the format is known. tinify never
 * does that; the image fails instead.
 */
export class OutputExistsError extends Error {
  constructor(output: string) {
    super(`${output} already exists; refusing to overwrite it`);
    this.name = "OutputExistsError";
  }
}

/**
 * A result would replace `input`, another input of the run. Found while planning, before
 * any upload, both images are skipped; found after a --convert=best upload, it fails.
 */
export class OutputIsInputError extends OutputExistsError {
  constructor(
    output: string,
    readonly input: string,
  ) {
    super(output);
    this.name = "OutputIsInputError";
  }
}

/**
 * --output leads back to the image itself (it names the image's folder, maybe through a
 * symlink), so its result would replace the original, which --output promises to keep.
 * The image fails before its upload.
 */
export class OutputIsItselfError extends Error {
  constructor() {
    super(
      "not processed: --output leads back to the image itself; leave out --output to compress it in place",
    );
    this.name = "OutputIsItselfError";
  }
}

/**
 * Two inputs would write the same result. The second fails. `output` is the result's
 * full path; `owner` is the first input's full path.
 */
export class OutputCollisionError extends Error {
  constructor(
    readonly output: string,
    readonly owner: string,
  ) {
    super(
      `output collision: ${output} is also the output of ${relative(process.cwd(), owner)}; refusing to overwrite it`,
    );
    this.name = "OutputCollisionError";
  }
}

/**
 * Writing into an existing image failed after it was opened, so it may be damaged.
 * Carries the cause's errno code, so a full disk (ENOSPC, EDQUOT) still stops the run.
 */
export class PartialWriteError extends Error {
  readonly code: string | undefined;

  constructor(cause: Error) {
    super(`the write failed partway, so the image may be damaged (${cause.message})`);
    this.name = "PartialWriteError";
    this.code = (cause as NodeJS.ErrnoException).code;
  }
}

/**
 * An image didn't settle within its deadline (`imageTimeoutMs`). Its upload may have
 * been accepted, so it may have used a credit. File-specific: the run carries on.
 */
export class ImageTimeoutError extends Error {
  constructor() {
    super("timed out; it may have used a credit");
    this.name = "ImageTimeoutError";
  }
}

/**
 * An original changed during its upload, so its result was dropped rather than written
 * over the newer file. The upload used a credit. File-specific: the run carries on.
 */
export class ChangedWhileCompressingError extends Error {
  constructor() {
    super("changed while compressing, so it wasn't replaced; its result was dropped");
    this.name = "ChangedWhileCompressingError";
  }
}
