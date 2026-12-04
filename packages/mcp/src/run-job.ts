import type { compressFiles } from "@tinify/core/compress";
import type { PrepareDeps } from "@tinify/core/run";
import { prepareRun } from "@tinify/core/run";

import type { PayingState } from "./account";
import type { CompressParams } from "./args";
import { fromCoreError, ToolError } from "./errors";
import type { Job, JobRunner } from "./jobs";
import { jobUI } from "./ui";

export interface RunJobDeps extends PrepareDeps {
  compressFiles: typeof compressFiles;
  imageTimeoutMs: number;
  /** tinify.compressionCount after the job; undefined when unknown. */
  compressionCount: () => number | undefined;
  /** Whether the client's key's account pays, asked after a 429; undefined when unknown. */
  payingState?: () => Promise<PayingState | undefined>;
  /** How long Tinify has to answer the key check, in ms. Default 60 seconds. */
  keyCheckTimeoutMs?: number;
}

const PREFIX = "tinify: ";
const withoutPrefix = (message: string) =>
  message.startsWith(PREFIX) ? message.slice(PREFIX.length) : message;

/**
 * `check`, failing with key-check-failed if it hasn't answered within `ms`.
 * tinify.validate() has no deadline of its own, and a check that never answers would
 * hold the queue.
 */
function withDeadline(check: () => Promise<void>, ms: number): () => Promise<void> {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return () =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new ToolError(
            "key-check-failed",
            `Tinify didn't answer the API key check within ${seconds} seconds, so nothing was compressed. Try again in a moment.`,
          ),
        );
      }, ms);
      Promise.resolve()
        .then(check)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
}

/**
 * `work`'s value, or undefined as soon as one of `signals` aborts. Then `work` carries
 * on unheard: its value, or its error, is dropped.
 */
function unlessAborted<T>(work: Promise<T>, signals: AbortSignal[]): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const unlisten = () => {
      for (const signal of signals) signal.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      unlisten();
      resolve(undefined);
    };
    work.then(
      (value) => {
        unlisten();
        resolve(value);
      },
      (err: unknown) => {
        unlisten();
        reject(err);
      },
    );
    if (signals.some((signal) => signal.aborted)) aborted();
    else for (const signal of signals) signal.addEventListener("abort", aborted, { once: true });
  });
}

/** Runs a compress job: prepares with core, compresses, and feeds the job. */
export function compressJobRunner(deps: RunJobDeps): JobRunner<CompressParams> {
  return async (job: Job, params: CompressParams) => {
    const warn = (message: string) => job.warn(withoutPrefix(message));
    // Resize and convert go to Tinify in one request, which costs one compression more.
    job.costPerImage = params.resize || params.convert ? 2 : 1;
    try {
      // Finding the images and checking the key can take long, or never end (a request
      // that is never answered): tinify_stop and shutdown don't wait for them.
      const preparing = prepareRun(
        {
          inputs: params.paths,
          output:
            params.output_dir === undefined
              ? { kind: "in-place" }
              : { kind: "dir", dir: params.output_dir },
          dryRun: params.dry_run,
          find: {
            outputDir: params.output_dir,
            hidden: params.include_hidden,
            confineSymlinks: true,
            flags: { output: "output_dir", hidden: "include_hidden" },
          },
          warn,
          recordWarn: warn,
        },
        {
          ...deps,
          // The client's key is shared by every job. Once this one is stopped, the next
          // job may have set its own, which a late read of this job's must not replace.
          setTinifyKey: (key) => {
            if (!job.stopSignal.aborted && !job.shutdownSignal.aborted) deps.setTinifyKey(key);
          },
          validateKey: withDeadline(deps.validateKey, deps.keyCheckTimeoutMs ?? 60_000),
        },
      );
      const prepared = await unlessAborted(preparing, [job.stopSignal, job.shutdownSignal]);
      if (prepared === undefined) {
        // No image has started: stopped as a queued job is.
        const reason = job.shutdownSignal.aborted ? "shutdown" : "stopped";
        job.setStopped({ reason, notProcessed: 0 });
        return;
      }
      for (const path of prepared.outside) {
        job.add({
          kind: "skipped",
          skipped: { path, outputPath: path, reason: "outside-named-paths" },
        });
      }
      await deps.compressFiles(prepared.files, {
        output:
          params.output_dir === undefined
            ? { kind: "in-place" }
            : { kind: "dir", dir: params.output_dir },
        convert: params.convert,
        resize: params.resize,
        dryRun: params.dry_run,
        recompress: params.recompress,
        record: prepared.record,
        inputFailures: prepared.failures,
        ui: jobUI(
          job,
          prepared.outside.length,
          params.dry_run ? undefined : deps.compressionCount,
          deps.payingState,
        ),
        signal: job.shutdownSignal,
        gracefulStop: job.stopSignal,
        neverWriteInput: params.tool === "tinify_compress",
        imageTimeoutMs: deps.imageTimeoutMs,
        checkUnchanged: true,
      });
      // A dry run makes no request, so the client's count would be an earlier job's.
      if (!params.dry_run) job.compressionsThisMonth = deps.compressionCount() ?? null;
    } catch (err) {
      if (err instanceof ToolError) throw err;
      const mapped = fromCoreError(err);
      if (mapped) job.fail(mapped);
      else throw err;
    }
  };
}
