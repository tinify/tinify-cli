import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { formatBytes } from "@tinify/core/bytes";

import { ToolError } from "./errors";
import type { JobReport, JobSkip } from "./jobs";

const MAX_TEXT = 4000;
const MAX_FAILURES = 20;
const MAX_WARNINGS = 3;
const MAX_LINE = 100;

/** How core words the failure of an image a stopped run never processed (compress.ts). */
const NOT_PROCESSED = "not processed: ";

const clip = (text: string, max = MAX_LINE) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const SKIP_TEXT: Record<JobSkip["reason"], (n: number) => string> = {
  "would-replace-input": (n) =>
    `${n} skipped: their result would replace the image itself (the same name and format, or an output_dir that leads back to it). Use an output_dir elsewhere, or tinify_compress_in_place to replace originals.`,
  "outside-named-paths": (n) =>
    `${n} skipped: a symlink found in a folder points outside the paths named in the call, so it was left out.`,
  "already-compressed": (n) =>
    `${n} skipped: already compressed by Tinify. Set recompress to redo them.`,
  "result-exists": (n) =>
    `${n} skipped: the result already exists. tinify_compress never overwrites a file: remove those results, or choose another output_dir.`,
  "result-of-input": (n) => `${n} skipped: the result of another image in the call.`,
  ambiguous: (n) => `${n} skipped: two images in the call would write the same result.`,
};

function statusLine(report: JobReport): string {
  const id = `Job ${report.job_id}`;
  const dry = report.dryRun ? " (dry run, nothing uploaded)" : "";
  const { totals } = report;
  switch (report.status) {
    case "queued":
      return `${id} is queued${dry}.`;
    case "running":
      return `${id} is running${dry}: ${totals.compressed + totals.unchanged + totals.skipped + totals.failed} of ${totals.images} images processed.`;
    case "done":
      return `${id} is done${dry}.`;
    case "stopped":
      return `${id} was stopped${dry}${report.stopped ? ` (${report.stopped.reason}), ${report.stopped.notProcessed} not processed` : ""}.`;
    case "failed":
      return `${id} failed${dry}.`;
  }
}

/** The report as text for the model: bounded to under 4,000 characters, whatever the job's size. */
export function summaryText(report: JobReport): string {
  const { totals } = report;
  const lines = [statusLine(report)];
  if (report.status === "queued" || report.status === "running") {
    lines.push(
      `Still working: call tinify_status with job_id ${report.job_id} and after ${report.next_after}.`,
    );
  }
  // Images a stop left are counted apart from failures, and aren't listed with them: a
  // model could take them for broken images. The structured report keeps them all.
  const notProcessed = report.stopped?.notProcessed ?? 0;
  const failures = report.stopped
    ? report.failures.filter((f) => !f.message.startsWith(NOT_PROCESSED))
    : report.failures;
  const failed = Math.max(0, totals.failed - notProcessed);
  lines.push(
    `${totals.images} images: ${totals.compressed} ${report.dryRun ? "would be compressed" : "compressed"}, ${totals.unchanged} unchanged, ${totals.skipped} skipped, ${failed} failed${notProcessed > 0 ? `, ${notProcessed} not processed` : ""}.`,
  );
  if (!report.dryRun && totals.bytes_before > 0) {
    const percent = Math.round((totals.bytes_saved / totals.bytes_before) * 100);
    lines.push(
      `Saved ${formatBytes(totals.bytes_saved)} of ${formatBytes(totals.bytes_before)} (${percent}%).`,
    );
  }
  if (totals.uploaded > 0) {
    lines.push(
      `${totals.uploaded} images ${report.dryRun ? "would be uploaded" : "uploaded"}, using about ${totals.estimated_compressions} compressions.`,
    );
  }
  if (totals.compressions_this_month !== null) {
    lines.push(`Compressions this month: ${totals.compressions_this_month}.`);
  }

  const counts = new Map<JobSkip["reason"], number>();
  for (const skip of report.skipped) counts.set(skip.reason, (counts.get(skip.reason) ?? 0) + 1);
  for (const [reason, n] of counts) lines.push(SKIP_TEXT[reason](n));

  if (failures.length > 0) {
    lines.push("Failures:");
    for (const f of failures.slice(0, MAX_FAILURES)) {
      lines.push(`- ${clip(`${f.path}: ${f.message}`)}`);
    }
    if (failures.length > MAX_FAILURES) {
      lines.push(`…and ${failures.length - MAX_FAILURES} more`);
    }
  }
  if (report.omitted > 0) {
    lines.push(`${report.omitted} more entries are not in this report.`);
  }
  if (report.not_kept > 0) {
    lines.push(
      `${report.not_kept} more entries weren't kept: the job has too many, and keeps failures first. The totals count them all.`,
    );
  }
  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of report.warnings.slice(0, MAX_WARNINGS)) lines.push(`- ${clip(w)}`);
    // The job's own "…and K more warnings" line stands for K warnings, not one.
    const last = report.warnings.at(-1)?.match(/^…and (\d+) more warnings$/);
    const total = last ? report.warnings.length - 1 + Number(last[1]) : report.warnings.length;
    if (total > MAX_WARNINGS) lines.push(`…and ${total - MAX_WARNINGS} more`);
  }
  if (report.error) lines.push(`Error ${report.error.code}: ${clip(report.error.message, 300)}`);

  const text = lines.join("\n");
  return text.length < MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 2)}…`;
}

export function toolResult(report: JobReport): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: summaryText(report) }],
    structuredContent: report as unknown as Record<string, unknown>,
  };
  if (report.error) result.isError = true;
  return result;
}

/** The shape of every tool failure: a stable code and a message, as data and as text. */
export function errorResult(err: unknown): CallToolResult {
  if (!(err instanceof ToolError)) console.error(err); // stderr: the stack isn't lost
  const error =
    err instanceof ToolError
      ? { code: err.code, message: err.message }
      : { code: "internal", message: err instanceof Error ? err.message : String(err) };
  return {
    isError: true,
    structuredContent: { error },
    content: [{ type: "text", text: `${error.code}: ${error.message}` }],
  };
}
