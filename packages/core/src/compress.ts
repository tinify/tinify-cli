import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";

import tinify from "tinify";

import { formatBytes } from "./bytes";
import {
  ChangedWhileCompressingError,
  CliError,
  ImageTimeoutError,
  OutputCollisionError,
  OutputExistsError,
  OutputIsInputError,
  OutputIsItselfError,
} from "./errors";
import { displayPath, realPath, type ResolvedFile } from "./files";
import {
  type ConvertFormat,
  convertMime,
  extensionFor,
  IMAGE_EXTENSIONS,
  mimeForFile,
} from "./formats";
import {
  isS3Folder,
  OutputClaims,
  type OutputTarget,
  resolveOutputPath,
  resolveS3Path,
  type S3Target,
  s3Url,
} from "./output";
import { type CompressedRecord, type RecordQuery, sha256 } from "./record";
import type { ResizeOptions } from "./resize";
import { type S3Credentials, s3Credentials } from "./s3";
import { checkFileWritable, checkFolderWritable, writeInPlace, writeNew } from "./write-file";

export interface CompressOptions {
  output: OutputTarget;
  convert?: ConvertFormat;
  resize?: ResizeOptions;
  dryRun?: boolean;
  /**
   * Skips, before the upload, an image whose result would be written over an input
   * (the same format, or a link to it) instead of replacing it.
   */
  neverWriteInput?: boolean;
  ui: UI;
  /**
   * Interrupts the run: no new image is started, uploads in flight are dropped, and
   * only the writes in progress are waited for. compressFiles never writes after it returns.
   */
  signal?: AbortSignal;
  /**
   * Stops gracefully: no new image is started, an image still in its checks doesn't
   * start its upload, and uploads in flight finish, are written and recorded. What
   * didn't start is "not processed: stopped". `signal` wins: aborting it as well drops
   * the uploads in flight.
   */
  gracefulStop?: AbortSignal;
  /**
   * Must be finite, above 0 and at most 2147483647, or compressFiles throws.
   * A deadline per image, in ms from its start. An image that hasn't settled by then,
   * and isn't being written, fails with ImageTimeoutError and the run moves on. Its
   * request can't be aborted: a late result is thrown away and nothing is written.
   */
  imageTimeoutMs?: number;
  /**
   * For tests: called with an image's work when the run stops waiting for it, at the
   * image's deadline or when the run is interrupted. That work goes on until it reaches
   * a check, where it stops; nothing else waits for it.
   */
  onAbandoned?: (work: Promise<unknown>) => void;
  /** Failures from finding the files (resolveFiles). Reported first, in argument order. */
  inputFailures?: FileFailure[];
  /**
   * The images tinify made before: an input found there is skipped, and every image
   * written locally is added. Without it, nothing is looked up or added.
   */
  record?: CompressedRecord;
  /** Compress images the record knows again; existing results are still skipped. */
  recompress?: boolean;
  /** How many images are compressed at once, 1 or more. Default 2. */
  concurrency?: number;
  /**
   * For callers whose images may be edited while they compress. Each image is uploaded
   * from the bytes read once beforehand, and an original is replaced only if it still
   * holds those bytes, or ChangedWhileCompressingError. Without it, neither is done.
   */
  checkUnchanged?: boolean;
}

export type SummaryOptions = Pick<CompressOptions, "dryRun" | "output" | "convert" | "resize">;

/** How compressFiles reports its progress, and the rest of tinify its messages. */
export interface UI {
  start(fileCount: number): void;
  onFileComplete(result: CompressResult): void;
  /**
   * `filePath` is in full, as in the failure. `afterUpload`: the image failed after its
   * compressed result had arrived (it changed meanwhile, or its write failed), so its
   * upload used credits all the same. An image past its deadline isn't marked: its
   * message already says it may have used a credit.
   */
  onFileError(filePath: string, error: Error, afterUpload?: true): void;
  /** An image left as it is, decided before its upload. */
  onFileSkipped(skip: SkippedFile): void;
  /**
   * Shows the summary, written whole before it resolves, unless `stop` is aborted
   * meanwhile: tinify is being stopped, so what isn't written yet is given up.
   */
  finish(summary: CompressSummary, options: SummaryOptions, stop?: AbortSignal): Promise<void>;
  error(message: string): void;
  warn(message: string): void;
  verbose(message: string): void;
}

/** Mirrors the Tinify API response shape, plus path metadata for CLI use. */
export interface CompressResult {
  input: { size: number; type: string };
  output: {
    size: number | null;
    type: string | null;
    width: number | null;
    height: number | null;
  };
  path: string;
  /**
   * In full, like `path`, or an s3:// URL. Null only in a dry run with --convert=best,
   * where the API picks the extension.
   */
  outputPath: string | null;
  relativePath: string;
  /** Tinify couldn't make the image smaller, so the original was kept as it is. */
  unchanged?: true;
}

export interface FileFailure {
  /** Full, like a result's `path`: the same name in two folders is two failures. */
  path: string;
  message: string;
}

/** Why an image was left as it is, without an upload. */
export type SkipReason =
  | "already-compressed"
  | "result-exists"
  | "result-of-input"
  | "ambiguous"
  | "would-replace-input";

export interface SkippedFile {
  path: string;
  /**
   * Where the image's result is: the existing file, the input itself in place, or the
   * copy with --output.
   */
  outputPath: string;
  reason: SkipReason;
  /** The other input, for `result-of-input` and `ambiguous` only. */
  of?: string;
}

/** An image the record knows, copied as it is to a destination that isn't the image itself. */
export function isCopy(skip: SkippedFile): boolean {
  return skip.reason === "already-compressed" && skip.outputPath !== skip.path;
}

export interface CompressSummary {
  results: CompressResult[];
  failures: FileFailure[];
  /** Images left as they are, in input order. compressFiles always sets it. */
  skipped?: SkippedFile[];
  /** Set when the run stopped with images left: why, and how many weren't processed. */
  stopped?: { reason: string; notProcessed: number };
}

const DEFAULT_CONCURRENCY = 2;

const NO_OUTPUT: CompressResult["output"] = { size: null, type: null, width: null, height: null };

interface Job {
  index: number;
  file: ResolvedFile;
  /** Null when converting locally with --convert=best: the API picks the extension. */
  outputPath: string | null;
  /** Set as its upload starts: from then on, it may have used a credit. */
  uploading: boolean;
  /** Set once its result is being written: an interrupted run waits for it. */
  writing: boolean;
  /** Set when the image's deadline passed: its late result must not be written. */
  abandoned?: boolean;
  /** Set once its compressed result has arrived: it used credits, whatever happens next. */
  arrived?: boolean;
  /** Under --convert=best, the result name it claimed once the API had picked the format. */
  claimed?: string;
  /** Its work, once started: handed to onAbandoned if the run stops waiting for it. */
  work?: Promise<unknown>;
}

/** The run was interrupted before this image's upload or write: it is not processed. */
class InterruptedError extends Error {
  constructor() {
    super("interrupted");
    this.name = "InterruptedError";
  }
}

/**
 * The extension a converted file gets, when known before converting; with
 * `best` the API picks the format.
 */
function knownExtension(
  file: ResolvedFile,
  convert: ConvertFormat | undefined,
): string | undefined {
  return convert && convert !== "best"
    ? extensionFor(file.filePath, convertMime(convert))
    : undefined;
}

function plannedOutputPath(file: ResolvedFile, options: CompressOptions): string | null {
  const target = options.output;
  const ext = knownExtension(file, options.convert);
  if (target.kind === "s3") return s3Url(resolveS3Path(file, target, ext));
  return options.convert === "best" ? null : resolveOutputPath(file, target, ext);
}

/** Rejects S3 runs that could only overwrite each other or fail, before any credit is spent. */
function checkS3Output(target: S3Target, files: ResolvedFile[], options: CompressOptions) {
  if (!isS3Folder(target) && files.length > 1) {
    throw new CliError(
      `--output=${s3Url(`${target.bucket}/${target.key}`)} has no trailing slash, so all ` +
        `${files.length} files would be written to that one key. ` +
        "Add a trailing slash to upload into a folder.",
    );
  }
  if (isS3Folder(target) && options.convert === "best") {
    throw new CliError(
      "--convert=best can't upload to an S3 folder: the file extension is only known after " +
        "converting. Pick a format, e.g. --convert=webp.",
    );
  }
  return options.dryRun ? undefined : s3Credentials();
}

/**
 * Rejects an --output folder that can't take the results, before any credit is spent.
 * A dry run creates nothing: a missing folder is fine, since a real run would create it.
 */
async function checkOutputDir(dir: string, dryRun: boolean): Promise<void> {
  const info = await stat(dir).catch(() => undefined);
  if (info && !info.isDirectory())
    throw new CliError(`--output=${dir} is a file, not a folder`, 1, "output-is-file");
  if (!info) {
    if (dryRun) return;
    await mkdir(dir, { recursive: true }).catch((err: Error) => {
      throw new CliError(
        `--output=${dir} can't be created: ${err.message}`,
        1,
        "output-not-creatable",
        err.message,
      );
    });
  }
  await access(dir, constants.W_OK).catch((err: Error) => {
    throw new CliError(`--output=${dir} is not writable`, 1, "output-not-writable", err.message);
  });
}

/**
 * What is at a local result's path: "in-place" when it is the input itself, "new" when
 * nothing is there yet, "exists" when something else is. The input is recognised by its
 * real path, not its inode number: those lose precision in JS above 2^53, so two files
 * could compare equal. Only a missing path counts as nothing there: a symlink to
 * nothing, or a folder, is something, which "wx" would refuse after the upload. Any
 * other error, such as ENAMETOOLONG, is thrown.
 */
async function findDestination(
  outputPath: string,
  inputPath: string,
): Promise<"in-place" | "new" | "exists"> {
  let existing: string;
  try {
    existing = await realPath(outputPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return (await lstat(outputPath).catch(ignoreMissing)) ? "exists" : "new";
  }
  return existing === (await realPath(inputPath)) ? "in-place" : "exists";
}

/**
 * Refuses a result that would fail its write, after the upload was paid for: in place,
 * the input must be writable; a new file's folder must take it.
 */
async function checkWritable(destination: "in-place" | "new", outputPath: string): Promise<void> {
  if (destination === "in-place") await checkFileWritable(outputPath);
  else await checkFolderWritable(dirname(outputPath));
}

/**
 * --convert=best names the result after the upload, so an earlier result is any image
 * of the input's name in another format at the destination. Only all-lowercase and
 * all-uppercase extensions are probed, and the input's own extension is left out (on a
 * case-insensitive disk it would find the input itself). The first that exists (lstat:
 * a dangling symlink counts) decides. When that is also an input, `isBestResult` says
 * which of the two the record knows as a result; without that, they are ambiguous. One
 * that another input of this run claimed is this run's result, and an output collision.
 */
async function bestSameName(
  file: ResolvedFile,
  checkPath: string,
  inputs: ReadonlySet<string>,
  claims: OutputClaims,
  isBestResult: (path: string) => Promise<boolean>,
): Promise<SkippedFile | undefined> {
  const path = file.filePath;
  const folder = dirname(checkPath);
  const own = extname(checkPath).toLowerCase();
  const stem = basename(checkPath, extname(checkPath));
  for (const ext of IMAGE_EXTENSIONS) {
    if (ext === own) continue;
    for (const form of [ext, ext.toUpperCase()]) {
      const candidate = join(folder, stem + form);
      if (!(await lstat(candidate).catch(ignoreMissing))) continue;
      claims.checkNotClaimed(candidate, file);
      const exists: SkippedFile = { path, outputPath: candidate, reason: "result-exists" };
      if (!inputs.has(resolve(candidate))) return exists;
      const [candidateIsResult, inputIsResult] = await Promise.all([
        isBestResult(candidate),
        isBestResult(path),
      ]);
      if (candidateIsResult && !inputIsResult) return exists;
      if (inputIsResult && !candidateIsResult)
        return { path, outputPath: path, reason: "result-of-input", of: candidate };
      return { path, outputPath: path, reason: "ambiguous", of: candidate };
    }
  }
  return undefined;
}

/**
 * What the record is asked about an input, or undefined when it isn't consulted: with no
 * record, with --recompress, for S3, and when converting to another format (then the
 * result's file decides). A field left out matches any value.
 */
function recordQuery(file: ResolvedFile, options: CompressOptions): RecordQuery | undefined {
  const { convert, resize } = options;
  if (!options.record || options.recompress || options.output.kind === "s3") return undefined;
  if (convert === "best") return { convert: "best", resize };
  if (convert && convertMime(convert) !== mimeForFile(file.filePath)) return undefined;
  return { resize };
}

/** For a `.catch`: a missing path is undefined, any other error is thrown again. */
function ignoreMissing(err: NodeJS.ErrnoException): undefined {
  if (err.code === "ENOENT") return undefined;
  throw err;
}

/** Local write errors that every remaining result would hit too. */
const SHARED_WRITE_ERRORS = new Set(["ENOSPC", "EDQUOT"]);

/** Errors caused by the input file itself. They say nothing about the account or the bucket. */
function isFileSpecific(err: Error): boolean {
  if (
    err instanceof OutputCollisionError ||
    err instanceof OutputExistsError ||
    err instanceof OutputIsItselfError
  )
    return true;
  if (err instanceof ImageTimeoutError || err instanceof ChangedWhileCompressingError) return true;
  if (err instanceof tinify.Error) {
    // 413: too large; 415: not a supported image.
    return err instanceof tinify.ClientError && (err.status === 413 || err.status === 415);
  }
  // Local I/O errors (ENOENT, EACCES, ...) carry an errno code.
  return typeof (err as NodeJS.ErrnoException).code === "string";
}

/**
 * Returns why the run must stop after `err`, or undefined to carry on with the
 * next file. Stopping is for errors every remaining file would hit too.
 */
export function abortReason(err: Error, probingS3 = false): string | undefined {
  if (err instanceof tinify.AccountError) return `Tinify rejected the request: ${err.message}`;
  const { code } = err as NodeJS.ErrnoException;
  if (code !== undefined && SHARED_WRITE_ERRORS.has(code)) {
    return `can't write results (${err.message})`;
  }
  // Wrong S3 settings would fail every upload, at a credit each. Tinify's error can't
  // tell them apart from a problem with this image, so the message names both.
  if (probingS3 && !isFileSpecific(err)) {
    return (
      `first S3 upload failed (${err.message}). If the S3 settings are wrong, fix them; ` +
      "if this image is the problem, rerun without it; or rerun with --output=<dir> to save locally"
    );
  }
  return undefined;
}

/** Values tagged with their input's position, back in input order. */
function byIndex<T>(entries: Array<[number, T]>): T[] {
  return entries.toSorted(([a], [b]) => a - b).map(([, value]) => value);
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/** The --verbose line for a skip. An ambiguous one gets a warning instead. */
function skipLine(skip: SkippedFile, dryRun: boolean): string | undefined {
  const { path, outputPath, reason, of } = skip;
  const shown = displayPath(path);
  switch (reason) {
    case "already-compressed": {
      const why = "already compressed (--recompress to redo)";
      if (!isCopy(skip)) return `skipping ${shown}: ${why}`;
      return `${dryRun ? "would copy" : "copied"} ${shown} to ${displayPath(outputPath)}: ${why}`;
    }
    case "result-exists":
      return `skipping ${shown}: its result ${displayPath(outputPath)} already exists`;
    case "result-of-input":
      return `skipping ${shown}: it's ${displayPath(of ?? "")}'s result`;
    case "would-replace-input":
      return `skipping ${shown}: its result would replace it`;
    case "ambiguous":
      return undefined;
  }
}

async function compressFile(
  job: Job,
  options: CompressOptions,
  claims: OutputClaims,
  inputs: ReadonlySet<string>,
  /** Whether another image's error stopped the run: one it would hit too. */
  stopped: () => boolean,
  s3?: S3Credentials,
): Promise<{ result: CompressResult } | { skip: SkippedFile }> {
  const { file } = job;
  const { filePath, relativePath } = file;
  const shown = displayPath(filePath);
  const { ui } = options;
  const target = options.output;
  const stats = await stat(filePath);
  const inputMode = stats.mode & 0o777;
  const input = { size: stats.size, type: mimeForFile(filePath) };

  // Whatever would only fail the write, after the upload was paid for, fails now: a
  // subfolder that can't be made, or a result that can't be written. A result that is
  // already there is skipped. A dry run makes the same checks, but creates nothing.
  if (target.kind === "dir" && !options.dryRun)
    await mkdir(dirname(resolveOutputPath(file, target)), { recursive: true });
  const { record } = options;
  const query = recordQuery(file, options);
  // Whether the record knows the image at `path` as a --convert=best result. Not
  // --recompress's concern: it redoes recorded images, but existing results still skip.
  const isBestResult = async (path: string) =>
    !!record?.has(sha256(await readFile(path)), { convert: "best", resize: options.resize });
  let destination: "in-place" | "new" | undefined;
  // An image the record knows: skipped, once `copy` is written to its destination when
  // that isn't the input itself.
  let alreadyCompressed: { skip: SkippedFile; copy?: Uint8Array } | undefined;
  // The input's bytes and their hash, once read for the record.
  let original: Uint8Array | undefined;
  let hash: string | undefined;
  if (target.kind !== "s3") {
    // --convert=best: the file name is unknown, but its folder isn't, and an earlier
    // result may be there under any format. A recorded image is copied under its own name.
    const checkPath = job.outputPath ?? resolveOutputPath(file, target);
    const found = await findDestination(checkPath, filePath);
    if (found === "exists") {
      // Unless another image of this run wrote it.
      claims.checkNotClaimed(checkPath, file);
      return { skip: { path: filePath, outputPath: checkPath, reason: "result-exists" } };
    }
    if (found === "in-place" && options.neverWriteInput && job.outputPath !== null)
      return { skip: { path: filePath, outputPath: filePath, reason: "would-replace-input" } };
    if (found === "in-place" && target.kind === "dir") throw new OutputIsItselfError();
    if (job.outputPath === null) {
      const earlier = await bestSameName(file, checkPath, inputs, claims, isBestResult);
      if (earlier) return { skip: earlier };
    }
    // Only an image the checks above let through is read: theirs is the reason
    // reported, even where the record would match too.
    if (query) {
      original = await readFile(filePath);
      hash = sha256(original);
      if (record?.has(hash, query)) {
        alreadyCompressed = {
          skip: { path: filePath, outputPath: checkPath, reason: "already-compressed" },
          copy: found === "new" ? original : undefined,
        };
      }
    }
    // A recorded image in place is never written, so it needn't be writable.
    if (!alreadyCompressed || alreadyCompressed.copy) {
      if (job.outputPath === null) await checkFolderWritable(dirname(checkPath));
      else await checkWritable(found, checkPath);
    }
    if (job.outputPath !== null) destination = found;
  }

  // A recorded image with nothing to write is skipped even now: its result is already
  // there, and a rerun would only skip it again.
  if (alreadyCompressed && (!alreadyCompressed.copy || options.dryRun)) {
    return { skip: alreadyCompressed.skip };
  }

  // An image still in these checks when the run is interrupted or stopped, gracefully or
  // by another image's error, is never uploaded: with N at once, a full disk would
  // otherwise waste up to N - 1 credits.
  if (options.signal?.aborted || options.gracefulStop?.aborted || stopped() || job.abandoned)
    throw new InterruptedError();

  if (alreadyCompressed) {
    // Nothing is uploaded. The copy is the original, like an image Tinify can't shrink,
    // and is written once the abort check above has passed.
    const { skip, copy } = alreadyCompressed;
    if (copy) {
      job.writing = true;
      await writeNew(skip.outputPath, copy, inputMode);
    }
    return { skip };
  }

  if (options.dryRun) {
    ui.verbose(`[dry-run] ${shown} (${formatBytes(input.size)})`);
    return {
      result: {
        input,
        output: NO_OUTPUT,
        path: filePath,
        outputPath: job.outputPath,
        relativePath,
      },
    };
  }

  if (options.checkUnchanged) {
    // The upload and the record's hash use one read, so the check before replacing the
    // original compares against exactly what was compressed.
    original ??= await readFile(filePath);
    hash ??= sha256(original);
    // What is uploaded, and what the result must beat: the file may have changed since
    // its size was read.
    input.size = original.byteLength;
    // The run may have been stopped, or the image's deadline passed, during these reads.
    if (options.signal?.aborted || options.gracefulStop?.aborted || stopped() || job.abandoned)
      throw new InterruptedError();
  }

  const t0 = performance.now();
  ui.verbose(`Uploading ${shown} (${formatBytes(input.size)})`);
  job.uploading = true;
  let source =
    options.checkUnchanged && original ? tinify.fromBuffer(original) : tinify.fromFile(filePath);

  if (options.convert) {
    source = source.convert({ type: convertMime(options.convert) });
    ui.verbose(`Converting ${shown} to ${options.convert}`);
  }

  if (options.resize) {
    const { method, width, height } = options.resize;
    source = source.resize(options.resize);
    ui.verbose(`Resizing ${shown}: ${method} ${width ?? ""}x${height ?? ""}`);
  }

  if (target.kind === "s3") {
    if (!s3) throw new Error("S3 output without credentials");
    const path = resolveS3Path(file, target, knownExtension(file, options.convert));
    ui.verbose(`Storing ${shown} to ${s3Url(path)}`);
    const meta = source.store({
      service: "s3",
      aws_access_key_id: s3.accessKeyId,
      aws_secret_access_key: s3.secretAccessKey,
      region: s3.region,
      path,
    });
    const [width, height] = await Promise.all([meta.width(), meta.height()]);
    // Stored after the run was interrupted: dropped, like any upload still in flight.
    if (options.signal?.aborted) throw new InterruptedError();
    ui.verbose(`Completed ${shown} in ${Math.round(performance.now() - t0)}ms`);
    return {
      result: {
        input,
        output: { size: null, type: null, width: dimension(width), height: dimension(height) },
        path: filePath,
        outputPath: s3Url(path),
        relativePath,
      },
    };
  }

  const result = source.result();
  let outputPath = job.outputPath;
  if (outputPath === null) {
    // --convert=best: the path is only known once the API has picked the format,
    // so these checks can't happen before the upload like the others.
    const mediaType = await result.mediaType();
    job.arrived = true;
    // Past its deadline, or with the run interrupted, the result is never written, so it
    // claims no name: another image's result may need it.
    if (options.signal?.aborted || job.abandoned) throw new InterruptedError();
    const ext = mediaType ? extensionFor(filePath, mediaType) : undefined;
    if (!ext) throw new Error("Tinify did not report the converted format");
    outputPath = resolveOutputPath(file, target, ext);
    claims.claim(outputPath, file);
    job.claimed = outputPath;
    const found = await findDestination(outputPath, filePath);
    // A folder --output that leads back to the image is refused before the
    // upload; here the credit is spent, so it's refused like any file in the way.
    if (
      found === "exists" ||
      (found === "in-place" && (target.kind === "dir" || options.neverWriteInput))
    ) {
      throw new OutputExistsError(outputPath);
    }
    await checkWritable(found, outputPath);
    destination = found;
  }

  const data = await result.toBuffer();
  job.arrived = true;
  const size = data.length;
  const [type, width, height] = await Promise.all([
    result.mediaType(),
    result.width(),
    result.height(),
  ]);
  // An empty body, or a page from something between us and Tinify, must never replace an
  // image or be recorded as one. A cut-off image of the right type isn't caught here.
  if (size === 0 || !type?.startsWith("image/")) {
    throw new Error(
      `Tinify's reply isn't an image (${type ?? "no type"}, ${size} bytes); nothing was written`,
    );
  }

  // Converting to the format the file already has works like compressing.
  const sameFormat =
    !options.convert ||
    (options.convert === "best"
      ? type === input.type
      : convertMime(options.convert) === input.type);
  const unchanged = !options.resize && sameFormat && size >= input.size;
  // The image is recorded as tinify leaves it, before it is written: a line whose
  // write then fails matches nothing, but an image written without its line would be
  // compressed again next time.
  const settings = { resize: options.resize, convert: options.convert };
  // Once the write starts, nothing but the write is left, and an interrupted run waits
  // for it: no image is left half-written. Before that, an interruption drops the result.
  if (options.signal?.aborted) throw new InterruptedError();
  if (job.abandoned) throw new InterruptedError();
  job.writing = true;
  if (unchanged) {
    // Not smaller: the original stays. In place that means writing nothing; elsewhere
    // the new file is a copy of the original.
    original ??= await readFile(filePath);
    await record?.add(hash ?? sha256(original), settings);
    if (destination === "new") await writeNew(outputPath, original, inputMode);
    ui.verbose(`Completed ${shown} in ${Math.round(performance.now() - t0)}ms`);
    return {
      result: {
        input,
        output: {
          size: input.size,
          type: input.type,
          width: dimension(width),
          height: dimension(height),
        },
        path: filePath,
        outputPath,
        relativePath,
        unchanged: true,
      },
    };
  }
  await record?.add(sha256(data), settings);
  // An original edited while it compressed keeps the edit: the result is dropped. The
  // check comes after the record's write, right before the image's own, so an edit
  // saved during either is kept.
  if (options.checkUnchanged && destination === "in-place") {
    const now = await readFile(filePath).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    if (!now || sha256(now) !== hash) throw new ChangedWhileCompressingError();
  }
  if (destination === "in-place") await writeInPlace(outputPath, data);
  else await writeNew(outputPath, data, inputMode);

  ui.verbose(`Completed ${shown} in ${Math.round(performance.now() - t0)}ms`);

  return {
    result: {
      input,
      output: {
        size,
        type: type ?? null,
        width: dimension(width),
        height: dimension(height),
      },
      path: filePath,
      outputPath,
      relativePath,
    },
  };
}

/** tinify parses the API's headers, so a missing one arrives as NaN. */
function dimension(value: number | undefined): number | null {
  return Number.isFinite(value) ? (value as number) : null;
}

export async function compressFiles(
  files: ResolvedFile[],
  options: CompressOptions,
): Promise<CompressSummary> {
  const { ui } = options;
  const target = options.output;
  const timeout = options.imageTimeoutMs;
  if (
    timeout !== undefined &&
    !(Number.isFinite(timeout) && timeout > 0 && timeout <= 2_147_483_647)
  ) {
    throw new Error(
      `imageTimeoutMs must be a number above 0 and at most 2147483647, got ${timeout}`,
    );
  }

  // tinify.fromFile() uploads (and bills) immediately, so everything that can be
  // checked without spending a credit is checked here, before the first file.
  const s3 = target.kind === "s3" ? checkS3Output(target, files, options) : undefined;
  if (target.kind === "dir") await checkOutputDir(target.dir, !!options.dryRun);

  const done: Array<[number, CompressResult]> = [];
  const failed: Array<[number, FileFailure]> = [];
  const skipped: Array<[number, SkippedFile]> = [];
  const fail = (index: number, file: ResolvedFile, err: Error, afterUpload = false) => {
    if (afterUpload) ui.onFileError(file.filePath, err, true);
    else ui.onFileError(file.filePath, err);
    failed.push([index, { path: file.filePath, message: err.message }]);
  };
  const skip = (index: number, entry: SkippedFile) => {
    ui.onFileSkipped(entry);
    const line = skipLine(entry, !!options.dryRun);
    if (line !== undefined) ui.verbose(line);
    skipped.push([index, entry]);
  };

  const inputFailures = options.inputFailures ?? [];
  ui.start(files.length + inputFailures.length);
  for (const f of inputFailures) ui.onFileError(f.path, new Error(f.message));

  const claims = new OutputClaims(files);
  const inputs = new Set(files.map((f) => resolve(f.filePath)));
  const positions = new Map(files.map((file, index) => [file.filePath, index]));
  // Inputs failed or skipped while planning: they get no job.
  const settledEarly = new Set<number>();
  const planned: Job[] = [];
  for (const [index, file] of files.entries()) {
    if (settledEarly.has(index)) continue;
    const outputPath = plannedOutputPath(file, options);
    if (outputPath !== null) {
      try {
        claims.claim(outputPath, file);
      } catch (err) {
        settledEarly.add(index);
        if (err instanceof OutputIsInputError) {
          // Its result is another input, which an earlier run made: neither is compressed.
          skip(index, { path: file.filePath, outputPath, reason: "result-exists" });
          const other = positions.get(err.input);
          if (other !== undefined && !settledEarly.has(other)) {
            settledEarly.add(other);
            skip(other, {
              path: err.input,
              outputPath: err.input,
              reason: "result-of-input",
              of: file.filePath,
            });
          }
        } else {
          fail(index, file, toError(err));
        }
        continue;
      }
    }
    planned.push({ index, file, outputPath, uploading: false, writing: false });
  }
  const jobs = planned.filter((job) => !settledEarly.has(job.index));

  // Tinify only checks the S3 keys, bucket, region and write permission when it
  // stores a result, and the upload before it already used a credit. So uploads
  // go one at a time until one is stored: wrong S3 settings cost one credit, not
  // one per file.
  let probingS3 = s3 !== undefined && !options.dryRun;
  let stopReason: string | undefined;
  // Set once the summary is taken: jobs that settle later change nothing.
  let finished = false;

  // Deadline timers of the jobs still running; none is left behind when the run ends.
  const timers = new Set<ReturnType<typeof setTimeout>>();

  // Never rejects: every error is the image's failure.
  const run = async (job: Job) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const stopped = () => stopReason !== undefined;
      const work = compressFile(job, options, claims, inputs, stopped, s3);
      job.work = work;
      // A result that will never be written gives its name back: another image's result
      // may need it. A write that failed keeps it, as the file may be partly there.
      const unclaim = () => {
        if (job.claimed !== undefined && !job.writing) claims.release(job.claimed, job.file);
      };
      work.catch(unclaim);
      let attempt: Promise<Awaited<typeof work>> = work;
      if (options.imageTimeoutMs !== undefined) {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            // A write in progress finishes; an interrupted run reports it as interrupted.
            if (job.writing || options.signal?.aborted) return;
            job.abandoned = true;
            unclaim();
            options.onAbandoned?.(work);
            reject(new ImageTimeoutError());
          }, options.imageTimeoutMs);
          timers.add(timer);
        });
        attempt = Promise.race([work, deadline]);
      }
      const outcome = await attempt;
      if (finished) return;
      if ("skip" in outcome) {
        skip(job.index, outcome.skip);
        return;
      }
      done.push([job.index, outcome.result]);
      ui.onFileComplete(outcome.result);
      probingS3 = false;
    } catch (e) {
      // An interrupted job records nothing: it is reported as not processed.
      if (finished || e instanceof InterruptedError) return;
      const err = toError(e);
      fail(job.index, job.file, err, job.arrived && !(err instanceof ImageTimeoutError));
      stopReason ??= abortReason(err, probingS3);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timers.delete(timer);
      }
    }
  };

  // The loop sleeps until a job settles or the run is interrupted; both call `wake`.
  // Each sleep is a new promise: racing the jobs and one promise of the abort instead
  // would add a reaction to promises that live on, every turn, and on a huge folder
  // memory would grow with each image.
  let wake: (() => void) | undefined;
  const sleep = () =>
    new Promise<void>((settle) => {
      wake = settle;
    });
  const { signal, gracefulStop, concurrency = DEFAULT_CONCURRENCY } = options;
  const onAbort = () => wake?.();
  signal?.addEventListener("abort", onAbort, { once: true });
  gracefulStop?.addEventListener("abort", onAbort, { once: true });
  const running = new Map<Job, Promise<void>>();
  let next = 0;
  try {
    while (next < jobs.length) {
      if (signal?.aborted) stopReason ??= "interrupted";
      if (gracefulStop?.aborted) stopReason ??= "stopped";
      if (stopReason !== undefined) break;
      if (running.size >= (probingS3 ? 1 : concurrency)) {
        await sleep();
        continue;
      }
      const job = jobs[next++];
      if (!job) break;
      running.set(
        job,
        run(job).finally(() => {
          running.delete(job);
          wake?.();
        }),
      );
    }
    // Every job settles, or the run is interrupted: then only the writes in progress
    // are waited for, not the uploads in flight.
    while (running.size > 0) {
      if (signal?.aborted) break;
      await sleep();
    }
    // Interrupted: the run stops waiting for the jobs that aren't writing.
    for (const [job] of running) if (!job.writing && job.work) options.onAbandoned?.(job.work);
    if (gracefulStop?.aborted) stopReason ??= "stopped";
    // `signal` wins over a graceful stop.
    if (signal?.aborted && (stopReason === undefined || stopReason === "stopped")) {
      stopReason = "interrupted";
    }
    await Promise.all([...running].filter(([job]) => job.writing).map(([, task]) => task));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    gracefulStop?.removeEventListener("abort", onAbort);
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }

  // Started but unsettled: interrupted during its upload if that had begun (it may have
  // used a credit). One that never got that far gets the run's reason, as one never
  // started does: "stopped" after a graceful stop.
  const settled = new Set([...done, ...failed, ...skipped].map(([index]) => index));
  const unsettled = jobs.slice(0, next).filter((job) => !settled.has(job.index));
  const notStarted = jobs.slice(next);
  const reason = stopReason ?? "interrupted";
  const notProcessed = (job: Job, why: string) =>
    failed.push([job.index, { path: job.file.filePath, message: `not processed: ${why}` }]);
  for (const job of unsettled) {
    notProcessed(job, job.uploading ? "interrupted during its upload" : reason);
  }
  for (const job of notStarted) notProcessed(job, reason);

  finished = true;
  const left = unsettled.length + notStarted.length;
  const summary: CompressSummary = {
    results: byIndex(done),
    failures: [...inputFailures, ...byIndex(failed)],
    skipped: byIndex(skipped),
  };
  if (left > 0) summary.stopped = { reason, notProcessed: left };
  await ui.finish(summary, options);
  return summary;
}
