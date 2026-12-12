import { abortReason, failedAfterUpload, type UI } from "@tinify/core/compress";
import tinify from "tinify";

import { failureMessage, ToolError, type ToolErrorCode } from "./errors";
import type { Job } from "./jobs";

/** The code of a job failed by `error`: an account error, or a write error every image would hit. */
function failureCode(error: Error): ToolErrorCode {
  if (!(error instanceof tinify.AccountError)) return "write-failed";
  return error.status === 429 ? "too-many-requests" : "key-rejected";
}

/**
 * Feeds core's progress into a job. `compressionsThisMonth` is the client's count, for a
 * job that fails: unknown in a dry run, which makes no request.
 */
export function jobUI(
  job: Job,
  extraImages = 0,
  compressionsThisMonth?: () => number | undefined,
): UI {
  const failed = new Set<string>();
  // The first error every image would hit, by core's rule, which stops the run with this
  // reason: a rejected key (401), a 429, whose message says whether the monthly limit is
  // reached or the requests came too quickly, or a full disk. It fails the job even when
  // no image was left to stop.
  let fatal: { error: Error; reason: string } | undefined;
  return {
    start: (fileCount) => job.setImageCount(fileCount + extraImages),
    onFileComplete: (result) => job.add({ kind: "result", result }),
    onFileSkipped: (skipped) => job.add({ kind: "skipped", skipped }),
    onFileError(filePath, error) {
      failed.add(filePath);
      job.add({
        kind: "failure",
        failure: { path: filePath, message: failureMessage(error) },
        // Uploaded and compressed, then refused: it used credits all the same.
        ...(failedAfterUpload(error) ? { afterUpload: true as const } : {}),
      });
      const reason = abortReason(error);
      if (reason !== undefined) fatal ??= { error, reason };
    },
    async finish(summary) {
      // Core adds "not processed" failures to the summary without reporting them one by one.
      for (const failure of summary.failures) {
        if (failed.has(failure.path)) continue;
        failed.add(failure.path);
        job.add({ kind: "failure", failure });
      }
      if (summary.stopped) job.setStopped(summary.stopped);
      // Failing ends the job, so it doesn't read as stopped by tinify_stop. The report
      // made then is the call's, so it comes last: it lists every image, and this month's
      // compressions.
      if (fatal) {
        if (compressionsThisMonth) job.compressionsThisMonth = compressionsThisMonth() ?? null;
        job.fail(new ToolError(failureCode(fatal.error), fatal.reason));
      }
    },
    warn: (message) => job.warn(message),
    error: (message) => job.warn(message),
    verbose: () => {},
  };
}
