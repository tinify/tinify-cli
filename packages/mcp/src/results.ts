import type { CallToolResult } from "@modelcontextprotocol/server";
import { formatBytes } from "@tinify/core/bytes";

import { ToolError } from "./errors";
import { NOT_PROCESSED } from "./jobs";
import type { DryRunTotals, JobReport, JobSkip, Totals } from "./jobs";

const SKIP_TEXT: Record<JobSkip["reason"], (n: number) => string> = {
  "would-replace-input": (n) =>
    `${n} skipped: their result would replace the image itself (the same name and format, or an output_dir that leads back to it). Use an output_dir elsewhere, or tinify_compress_in_place to replace originals.`,
  "outside-named-paths": (n) =>
    `${n} skipped: a symlink found in a folder points outside the paths named in the call, so it was left out.`,
  "already-compressed": (n) =>
    `${n} skipped: already compressed by Tinify. Set recompress to redo them.`,
  "result-exists": (n) =>
    `${n} skipped: the result already exists, and tinify_compress never overwrites a file. Choose another output_dir; remove those results only if the user confirms they aren't wanted.`,
  "result-of-input": (n) => `${n} skipped: the result of another image in the call.`,
  ambiguous: (n) =>
    `${n} skipped: with convert best, another image in the call (its "of") has this one's name in another format where the result would go, so either may be the other's earlier result. Leave the one that is a result out of paths.`,
};

const isDryRun = (totals: Totals | DryRunTotals): totals is DryRunTotals =>
  "would_compress" in totals;

function statusLine(report: JobReport): string {
  const id = `Job ${report.job_id}`;
  const dry = report.dry_run ? " (dry run, nothing uploaded)" : "";
  const { totals } = report;
  const done = isDryRun(totals) ? totals.would_compress : totals.compressed + totals.unchanged;
  const processed = done + totals.skipped + totals.failed + totals.not_processed;
  switch (report.status) {
    case "queued":
      return `${id} is queued${dry}.`;
    case "running":
      return `${id} is running${dry}: ${processed} of ${totals.images} images processed.`;
    case "done":
      // A job ends as done even when every image failed: this line says what came of it.
      return isDryRun(totals)
        ? `${id} is done${dry}: ${totals.would_compress} of ${totals.images} images would be compressed.`
        : `${id} is done: ${totals.compressed} of ${totals.images} images compressed.`;
    case "stopped":
      return `${id} was stopped${dry}${report.stopped ? ` (${report.stopped.reason}), ${report.stopped.not_processed} not processed` : ""}.`;
    case "failed":
      return `${id} failed${dry}.`;
  }
}

/** The report as text for the model: every failure and warning in it, so a report page of at most 100 entries bounds it. */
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
  const failures = report.stopped
    ? report.failures.filter((f) => !f.message.startsWith(NOT_PROCESSED))
    : report.failures;
  const notProcessed = totals.not_processed > 0 ? `, ${totals.not_processed} not processed` : "";
  if (isDryRun(totals)) {
    lines.push(
      `${totals.images} images: ${totals.would_compress} would be compressed, ${totals.skipped} skipped, ${totals.failed} failed${notProcessed}.`,
    );
    if (totals.would_compress > 0) {
      lines.push(
        `${totals.would_compress} images would be uploaded, using about ${totals.estimated_compressions} compressions.`,
      );
    }
  } else {
    lines.push(
      `${totals.images} images: ${totals.compressed} compressed, ${totals.unchanged} unchanged, ${totals.skipped} skipped, ${totals.failed} failed${notProcessed}.`,
    );
    if (totals.bytes_before > 0) {
      const percent = Math.round((totals.bytes_saved / totals.bytes_before) * 100);
      // A conversion keeps its result even when it is larger than the original.
      lines.push(
        totals.bytes_saved < 0
          ? `Output grew by ${formatBytes(-totals.bytes_saved)} from ${formatBytes(totals.bytes_before)} (+${-percent}%).`
          : `Saved ${formatBytes(totals.bytes_saved)} of ${formatBytes(totals.bytes_before)} (${percent}%).`,
      );
    }
    if (totals.uploaded > 0) {
      lines.push(
        `${totals.uploaded} images uploaded, using about ${totals.estimated_compressions} compressions.`,
      );
    }
    if (totals.compressions_this_month !== null) {
      lines.push(`Compressions this month: ${totals.compressions_this_month}.`);
    }
  }

  // An image the record knows is copied as it is to an output_dir: written, not left alone.
  let copies = 0;
  const counts = new Map<JobSkip["reason"], number>();
  for (const skip of report.skipped) {
    if (skip.reason === "already-compressed" && skip.output_path !== skip.path) copies++;
    else counts.set(skip.reason, (counts.get(skip.reason) ?? 0) + 1);
  }
  if (copies > 0) {
    const [it, is, was] = copies === 1 ? ["it", "is", "wasn't"] : ["they", "are", "weren't"];
    lines.push(
      report.dry_run
        ? `${copies} would be copied to output_dir as ${it} ${is}: already compressed by Tinify, so ${it} wouldn't be uploaded again.`
        : `${copies} copied to output_dir as ${it} ${is}: already compressed by Tinify, so ${it} ${was} uploaded again.`,
    );
  }
  for (const [reason, n] of counts) lines.push(SKIP_TEXT[reason](n));

  if (failures.length > 0) {
    lines.push("Failures:");
    for (const f of failures) lines.push(`- ${f.path}: ${f.message}`);
  }
  if (report.omitted > 0) {
    lines.push(
      `${report.omitted} more entries are not in this report: call tinify_status with job_id ${report.job_id} and after ${report.next_after} for them.`,
    );
  }
  if (report.not_kept > 0) {
    lines.push(
      `${report.not_kept} more entries weren't kept: the job has too many, and keeps failures first. The totals count them all.`,
    );
  }
  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const w of report.warnings) lines.push(`- ${w}`);
    if (report.more_warnings > 0) lines.push(`…and ${report.more_warnings} more warnings`);
  }
  if (report.error) lines.push(`Error ${report.error.code}: ${report.error.message}`);

  return lines.join("\n");
}

export function toolResult(report: JobReport): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: summaryText(report) }],
    structuredContent: report as unknown as Record<string, unknown>,
  };
  if (report.error) result.isError = true;
  return result;
}

/**
 * The shape of every tool failure: the text `<code>: <message>`, with a stable code. It has
 * no structuredContent: that would have to match the tool's output schema, and SDK v1
 * clients check it even on an error result, throwing where the model should see the error.
 */
export function errorResult(err: unknown): CallToolResult {
  if (!(err instanceof ToolError)) console.error(err); // stderr: the stack isn't lost
  const error =
    err instanceof ToolError
      ? { code: err.code, message: err.message }
      : { code: "internal", message: err instanceof Error ? err.message : String(err) };
  return { isError: true, content: [{ type: "text", text: `${error.code}: ${error.message}` }] };
}
