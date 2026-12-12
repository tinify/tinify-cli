import { basename, dirname, extname, join, posix, resolve, sep } from "node:path";

import { CliError, OutputCollisionError, OutputIsInputError } from "./errors";
import type { ResolvedFile } from "./files";

/**
 * Where results go. `--output` is parsed into this once, at the edge; nothing
 * else inspects the raw string. All output path construction lives in this module.
 */
export type OutputTarget =
  | { kind: "in-place" }
  | { kind: "dir"; dir: string }
  | { kind: "s3"; bucket: string; key: string };

export type LocalTarget = Exclude<OutputTarget, { kind: "s3" }>;
export type S3Target = Extract<OutputTarget, { kind: "s3" }>;

const S3_SCHEME = "s3://";

export function parseOutputTarget(output: string | undefined): OutputTarget {
  if (output === undefined) return { kind: "in-place" };
  if (output === "") {
    throw new CliError("--output needs a value: a directory or s3://bucket/path/");
  }
  if (output.slice(0, S3_SCHEME.length).toLowerCase() !== S3_SCHEME)
    return { kind: "dir", dir: output };

  const rest = output.slice(S3_SCHEME.length);
  const slash = rest.indexOf("/");
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const key = slash === -1 ? "" : rest.slice(slash + 1);
  if (!bucket) {
    throw new CliError(`invalid S3 output: ${output}. Expected s3://bucket/path/`);
  }
  return { kind: "s3", bucket, key };
}

/** An empty key or one ending in "/" is a folder: each file's relative path is appended to it. */
export function isS3Folder(target: S3Target): boolean {
  return target.key === "" || target.key.endsWith("/");
}

function withExtension(name: string, ext: string | undefined): string {
  return ext ? `${basename(name, extname(name))}.${ext}` : name;
}

/**
 * The local file a result is written to, in full like the input's path, also when
 * --output is relative. `ext` is the converted format's extension; for
 * `--convert=best` it is only known from the API response.
 */
export function resolveOutputPath(file: ResolvedFile, target: LocalTarget, ext?: string): string {
  const name = withExtension(basename(file.filePath), ext);
  if (target.kind === "in-place") return join(dirname(file.filePath), name);
  return resolve(target.dir, dirname(file.relativePath), name);
}

/** The `bucket/key` path the Tinify store API writes to. */
export function resolveS3Path(file: ResolvedFile, target: S3Target, ext?: string): string {
  if (!isS3Folder(target)) return `${target.bucket}/${target.key}`;
  const rel = file.relativePath.split(sep).join(posix.sep);
  const key = target.key + posix.join(posix.dirname(rel), withExtension(posix.basename(rel), ext));
  return `${target.bucket}/${key}`;
}

export function s3Url(path: string): string {
  return S3_SCHEME + path;
}

/**
 * Tracks which input writes each output. Two inputs can map to one output
 * ("pic.avif" and "pic.jxl" both convert to "pic.webp"); the second claim
 * throws, so no result silently replaces another. Each input owns its own path
 * from the start, so no other input's result can replace it either
 * ("logo.png" converting to an input "logo.webp" throws OutputIsInputError).
 */
export class OutputClaims {
  private readonly owners = new Map<string, string>();

  constructor(inputs: readonly ResolvedFile[] = []) {
    for (const { filePath } of inputs) this.owners.set(resolve(filePath), filePath);
  }

  claim(output: string, file: ResolvedFile): void {
    const key = output.startsWith(S3_SCHEME) ? output : resolve(output);
    const owner = this.owners.get(key);
    if (owner !== undefined && owner !== file.filePath) {
      if (key === resolve(owner)) throw new OutputIsInputError(output, owner);
      throw new OutputCollisionError(output, owner);
    }
    this.owners.set(key, file.filePath);
  }

  /** Gives up `file`'s claim on `output`, its result that will never be written. */
  release(output: string, file: ResolvedFile): void {
    const key = output.startsWith(S3_SCHEME) ? output : resolve(output);
    // Its own path stays its own.
    if (key !== resolve(file.filePath) && this.owners.get(key) === file.filePath) {
      this.owners.delete(key);
    }
  }

  /**
   * Throws OutputCollisionError if another input claimed `output` as its result in this
   * run, without claiming it. A file found there was written by this run, so it isn't an
   * earlier result of `file`.
   */
  checkNotClaimed(output: string, file: ResolvedFile): void {
    const key = output.startsWith(S3_SCHEME) ? output : resolve(output);
    const owner = this.owners.get(key);
    if (owner !== undefined && owner !== file.filePath && key !== resolve(owner)) {
      throw new OutputCollisionError(output, owner);
    }
  }
}
