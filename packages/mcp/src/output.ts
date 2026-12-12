/**
 * What the tools return, as the schemas they declare. The SDK checks every successful
 * result against its tool's schema, and apps may too, so these names are a contract.
 * They are snake_case, like the arguments.
 */
import * as z from "zod/v4";

import { TOOL_ERROR_CODES } from "./errors";

const JOB_STATUSES = ["queued", "running", "done", "stopped", "failed"] as const;

/** Core's skip reasons, and a symlink left out because it points outside the named paths. */
const SKIP_REASONS = [
  "already-compressed",
  "result-exists",
  "result-of-input",
  "ambiguous",
  "would-replace-input",
  "outside-named-paths",
] as const;

const n = z.number().describe("The entry's number in its job.");
const notProcessed = z
  .number()
  .describe("Images a stop left. They are in failures, but not counted in failed.");

const totalsSchema = z.object({
  images: z.number(),
  compressed: z.number(),
  unchanged: z.number(),
  skipped: z.number(),
  failed: z.number(),
  not_processed: notProcessed,
  bytes_before: z.number(),
  bytes_after: z.number(),
  bytes_saved: z.number(),
  uploaded: z.number(),
  estimated_compressions: z.number(),
  compressions_this_month: z.number().nullable().describe("null: unknown."),
});

/** A dry run uploads nothing, so nothing is compressed and no size after is known. */
const dryRunTotalsSchema = z.object({
  images: z.number(),
  would_compress: z.number(),
  skipped: z.number(),
  failed: z.number(),
  not_processed: notProcessed,
  bytes_before: z.number().describe("The size of the images that would be compressed."),
  estimated_compressions: z.number(),
});

export const jobReportSchema = z.object({
  job_id: z.string(),
  status: z.enum(JOB_STATUSES),
  dry_run: z.literal(true).optional(),
  results: z.array(
    z.object({
      input: z.object({ size: z.number(), type: z.string() }),
      output: z.object({
        size: z.number().nullable(),
        type: z.string().nullable(),
        width: z.number().nullable(),
        height: z.number().nullable(),
      }),
      path: z.string(),
      output_path: z
        .string()
        .nullable()
        .describe("null in a dry run with convert best: the API picks the format."),
      relative_path: z.string(),
      unchanged: z
        .literal(true)
        .optional()
        .describe("Tinify couldn't make it smaller, so the original was kept."),
      n,
    }),
  ),
  skipped: z.array(
    z.object({
      path: z.string(),
      output_path: z.string(),
      reason: z.enum(SKIP_REASONS),
      of: z.string().optional().describe("The other image, for result-of-input and ambiguous."),
      n,
    }),
  ),
  failures: z.array(z.object({ path: z.string(), message: z.string(), n })),
  stopped: z.object({ reason: z.string(), not_processed: z.number() }).optional(),
  warnings: z.array(z.string()),
  more_warnings: z.number().describe("Warnings past the 20 a job keeps."),
  totals: z.union([totalsSchema, dryRunTotalsSchema]),
  next_after: z.number().describe("Pass as `after` to tinify_status for what comes next."),
  omitted: z.number().describe("Entries past this report's cap: the next report starts with them."),
  not_kept: z.number().describe("Entries the job didn't keep: they are in the totals only."),
  error: z.object({ code: z.enum(TOOL_ERROR_CODES), message: z.string() }).optional(),
});

export const accountReportSchema = z.object({
  key_works: z.boolean().nullable().describe("null: couldn't check."),
  key_source: z.enum(["TINIFY_API_KEY", "~/.config/tinify/config.json"]),
  compressions_this_month: z.number().nullable(),
  message: z.string(),
});

export type JobReport = z.infer<typeof jobReportSchema>;
export type JobStatus = JobReport["status"];
export type Totals = z.infer<typeof totalsSchema>;
export type DryRunTotals = z.infer<typeof dryRunTotalsSchema>;
export type AccountReport = z.infer<typeof accountReportSchema>;
