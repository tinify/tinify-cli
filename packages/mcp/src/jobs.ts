import { randomBytes } from "node:crypto";

import type { CompressResult, FileFailure, SkippedFile, SkipReason } from "@tinify/core/compress";

import { ToolError } from "./errors";
import type { ToolErrorCode } from "./errors";

export type JobStatus = "queued" | "running" | "done" | "stopped" | "failed";
/** Core's skips, plus a walked symlink left out because it points outside the named paths. */
export type JobSkip = Omit<SkippedFile, "reason"> & { reason: SkipReason | "outside-named-paths" };
export type NewEntry =
  | { kind: "result"; result: CompressResult }
  | { kind: "skipped"; skipped: JobSkip }
  /** `afterUpload`: it failed after its compressed result arrived, so it used credits. */
  | { kind: "failure"; failure: FileFailure; afterUpload?: true };

/** What a job did. */
export interface Totals {
  images: number;
  compressed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  /**
   * Images a stop, or an error every image would hit, left before they were done. They
   * are in `failures` as "not processed: <why>", but not counted in `failed`.
   */
  not_processed: number;
  bytes_before: number;
  bytes_after: number;
  bytes_saved: number;
  /**
   * Images uploaded: one per result, and one per image that failed after its compressed
   * result arrived. A timed-out image isn't counted.
   */
  uploaded: number;
  estimated_compressions: number;
  compressions_this_month: number | null;
}

/**
 * What a dry run would do. It uploads nothing, so nothing is compressed, and how much an
 * image would shrink isn't known.
 */
export interface DryRunTotals {
  images: number;
  would_compress: number;
  skipped: number;
  failed: number;
  not_processed: number;
  /** The size of the images that would be compressed. */
  bytes_before: number;
  estimated_compressions: number;
}

export interface JobReport {
  job_id: string;
  status: JobStatus;
  dryRun?: true;
  results: Array<CompressResult & { n: number }>;
  skipped: Array<JobSkip & { n: number }>;
  failures: Array<FileFailure & { n: number }>;
  stopped?: { reason: string; notProcessed: number };
  warnings: string[];
  totals: Totals | DryRunTotals;
  /** Pass as `after` to tinify_status for what comes next. */
  next_after: number;
  /**
   * Entries past the last one in this report, which it leaves out for the cap: a report
   * with next_after as `after` starts with them.
   */
  omitted: number;
  /**
   * Entries after the given `after` that the job didn't keep: past `maxEntries`, they are
   * in the totals only.
   */
  not_kept: number;
  error?: { code: ToolErrorCode; message: string };
}

export interface JobLimits {
  maxJobs: number;
  maxQueued: number;
  keepFinishedMs: number;
  reportCap: number;
  /**
   * The most entries a job keeps, failures first: memory is bounded by the number of
   * jobs, however many images each has. The rest are counted in the totals only.
   */
  maxEntries: number;
  /** The least time between two progress reports to a waiting call, in ms. */
  progressIntervalMs: number;
}
export const DEFAULT_LIMITS: JobLimits = {
  maxJobs: 20,
  maxQueued: 10,
  keepFinishedMs: 3_600_000,
  reportCap: 100,
  maxEntries: 10_000,
  progressIntervalMs: 250,
};

const MAX_WARNINGS = 20;

/**
 * How long a shutdown waits for the running job's writes. The SDK's client kills a server
 * (SIGKILL) 4 seconds after closing its input; a write cut off by that may damage an image.
 */
export const SHUTDOWN_GRACE_MS = 3500;

type Entry = NewEntry & { n: number };

export class Job {
  readonly id = randomBytes(4).toString("hex");
  readonly stopSignal: AbortSignal;
  readonly shutdownSignal: AbortSignal;
  /** Compressions one returned image is estimated to cost: 1, or 2 to resize or convert. */
  costPerImage = 1;
  compressionsThisMonth: number | null = null;

  /**
   * @internal The entries kept, read by Jobs for reports: the failures and the rest apart,
   * each in entry order.
   */
  readonly kept: { failures: Entry[]; others: Entry[] } = { failures: [], others: [] };
  /** @internal */
  readonly warnings: string[] = [];
  /** @internal Warnings past the cap, counted but not kept. */
  droppedWarnings = 0;
  /** @internal */
  stopped?: { reason: string; notProcessed: number };
  /** @internal */
  error?: ToolError;
  /** @internal When the job ended, by Jobs' clock. */
  endedAt = 0;
  /** @internal */
  readonly stopController = new AbortController();
  /** @internal */
  readonly shutdownController = new AbortController();

  private state: JobStatus = "queued";
  private images = 0;
  private counts = { compressed: 0, unchanged: 0, skipped: 0, failed: 0 };
  private bytes = { before: 0, after: 0, estimated: 0 };
  private uploads = 0;
  /** Entries added, kept or not: the latest entry's number. */
  private added = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly dryRun: boolean,
    private readonly now: () => number,
    private readonly maxEntries = DEFAULT_LIMITS.maxEntries,
  ) {
    this.stopSignal = this.stopController.signal;
    this.shutdownSignal = this.shutdownController.signal;
  }

  get status(): JobStatus {
    return this.state;
  }

  /** How many entries have been added so far, kept or not. */
  get entryCount(): number {
    return this.added;
  }

  /** How many images the runner said the job has (0 until it says). */
  get imageCount(): number {
    return this.images;
  }

  setImageCount(images: number): void {
    this.images = images;
  }

  add(entry: NewEntry): void {
    this.keep({ ...entry, n: ++this.added });
    if (entry.kind === "result") {
      const { input, output, unchanged } = entry.result;
      if (unchanged) this.counts.unchanged++;
      else this.counts.compressed++;
      if (this.dryRun) {
        this.bytes.before += input.size;
      } else if (output.size !== null) {
        this.bytes.before += input.size;
        this.bytes.after += unchanged ? input.size : output.size;
      }
      this.uploads++;
      this.bytes.estimated += this.costPerImage;
    } else if (entry.kind === "skipped") {
      this.counts.skipped++;
    } else {
      this.counts.failed++;
      if (entry.afterUpload) {
        this.uploads++;
        this.bytes.estimated += this.costPerImage;
      }
    }
    this.notify();
  }

  /**
   * Keeps at most `maxEntries` entries. Past that, a failure takes the place of the
   * latest other entry kept, so the entries kept are always the failures, then the
   * earliest of the rest. Past that too, the earliest failures stay. An entry not kept
   * is in the totals only.
   */
  private keep(entry: Entry): void {
    const { failures, others } = this.kept;
    if (failures.length + others.length < this.maxEntries) {
      (entry.kind === "failure" ? failures : others).push(entry);
    } else if (entry.kind === "failure" && others.length > 0) {
      others.pop();
      failures.push(entry);
    }
  }

  warn(message: string): void {
    // A stopped job's folder walk may still be running, and its report is final.
    if (this.ended()) return;
    if (this.warnings.length < MAX_WARNINGS) this.warnings.push(message);
    else this.droppedWarnings++;
    this.notify();
  }

  setStopped(stopped: { reason: string; notProcessed: number }): void {
    this.stopped = stopped;
    this.notify();
  }

  fail(error: ToolError): void {
    if (this.ended()) return;
    this.error = error;
    this.end("failed");
  }

  ended(): boolean {
    return this.state === "done" || this.state === "stopped" || this.state === "failed";
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  totals(): Totals | DryRunTotals {
    // Core lists the images a stop or an abort left as failures, "not processed: <why>",
    // and counts them in `stopped`: they're counted apart from the images that failed.
    const notProcessed = this.stopped?.notProcessed ?? 0;
    const failed = Math.max(0, this.counts.failed - notProcessed);
    if (this.dryRun) {
      return {
        images: this.images,
        would_compress: this.counts.compressed,
        skipped: this.counts.skipped,
        failed,
        not_processed: notProcessed,
        bytes_before: this.bytes.before,
        estimated_compressions: this.bytes.estimated,
      };
    }
    return {
      images: this.images,
      ...this.counts,
      failed,
      not_processed: notProcessed,
      bytes_before: this.bytes.before,
      bytes_after: this.bytes.after,
      bytes_saved: this.bytes.before - this.bytes.after,
      uploaded: this.uploads,
      estimated_compressions: this.bytes.estimated,
      compressions_this_month: this.compressionsThisMonth,
    };
  }

  /** @internal */
  begin(): void {
    this.state = "running";
    this.notify();
  }

  /** @internal Moves to a final status once; later calls change nothing. */
  end(status: "done" | "stopped" | "failed"): void {
    if (this.ended()) return;
    this.state = status;
    this.endedAt = this.now();
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A listener's failure must not break the job.
      }
    }
  }
}

export type JobRunner<P> = (job: Job, params: P) => Promise<void>;

export class Jobs<P> {
  private jobs: Job[] = [];
  private readonly params = new Map<Job, P>();
  private current?: { job: Job; promise: Promise<void> };
  private closing = false;

  constructor(
    private readonly run: JobRunner<P>,
    private readonly limits: JobLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  submit(params: P, dryRun: boolean): Job {
    if (this.closing) throw new ToolError("internal", "the server is shutting down");
    this.prune();
    const waiting = this.jobs.filter((j) => j.status === "queued").length;
    if (waiting >= this.limits.maxQueued) {
      throw new ToolError(
        "queue-full",
        `${waiting} jobs are already waiting to run. Wait for them with tinify_status, or stop one with tinify_stop.`,
      );
    }
    const job = new Job(dryRun, this.now, this.limits.maxEntries);
    this.jobs.push(job);
    this.params.set(job, params);
    this.pump();
    return job;
  }

  get(id?: string): Job {
    this.prune();
    const job = id === undefined ? this.jobs.at(-1) : this.jobs.find((j) => j.id === id);
    if (!job && id === undefined) {
      throw new ToolError(
        "unknown-job",
        "there is no job yet. Start one with tinify_compress or tinify_compress_in_place.",
      );
    }
    if (!job) {
      throw new ToolError(
        "unknown-job",
        "that job is unknown or has expired, perhaps because the server restarted. Run the same call with dry_run: true to see what's left, rather than repeating it.",
      );
    }
    return job;
  }

  stop(id: string): Job {
    const job = this.get(id);
    if (job.status === "queued") {
      this.params.delete(job);
      job.stopController.abort();
      job.stopped = { reason: "stopped", notProcessed: 0 };
      job.end("stopped");
    } else if (job.status === "running") {
      job.stopController.abort();
    }
    return job;
  }

  /**
   * Waits until `job` ends, `deadline` passes or `signal` aborts. Meanwhile `onProgress`
   * hears of new entries, at most once per `progressIntervalMs`: a dry run of thousands of
   * images would flood the client. The latest count still goes out, once the interval
   * has passed or as the wait ends, unless `signal` aborted it.
   */
  wait(
    job: Job,
    deadline: number,
    signal?: AbortSignal,
    onProgress?: (done: number, total: number) => void,
  ): Promise<void> {
    if (job.ended() || signal?.aborted || this.now() >= deadline) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let seen = job.entryCount;
      // Set while the interval after a report runs; `unsent` when a count waits for it.
      let cooling: ReturnType<typeof setTimeout> | undefined;
      let unsent = false;
      const send = () => {
        unsent = false;
        onProgress?.(seen, job.imageCount);
        cooling = setTimeout(() => {
          cooling = undefined;
          if (unsent) send();
        }, this.limits.progressIntervalMs);
      };
      const finish = () => {
        clearTimeout(timer);
        clearTimeout(cooling);
        off();
        signal?.removeEventListener("abort", finish);
        if (unsent && !signal?.aborted) onProgress?.(seen, job.imageCount);
        resolve();
      };
      const off = job.onChange(() => {
        if (job.ended()) return finish();
        if (onProgress === undefined || job.entryCount === seen) return;
        seen = job.entryCount;
        if (cooling === undefined) send();
        else unsent = true;
      });
      const timer = setTimeout(finish, Math.max(0, deadline - this.now()));
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  report(job: Job, after: number): JobReport {
    // The entries after `after`, in order, up to the cap. When the cap cuts them off,
    // next_after is the last one shown, so the next report starts with the rest.
    const fresh = [...job.kept.failures, ...job.kept.others]
      .filter((e) => e.n > after)
      .toSorted((a, b) => a.n - b.n);
    const shown = fresh.slice(0, this.limits.reportCap);
    const last = shown.at(-1);
    const nextAfter = shown.length < fresh.length && last ? last.n : job.entryCount;
    const report: JobReport = {
      job_id: job.id,
      status: job.status,
      results: [],
      skipped: [],
      failures: [],
      warnings:
        job.droppedWarnings > 0
          ? [...job.warnings, `…and ${job.droppedWarnings} more warnings`]
          : [...job.warnings],
      totals: job.totals(),
      next_after: nextAfter,
      omitted: fresh.length - shown.length,
      // Entries are numbered 1 to entryCount: those from `after` to next_after that aren't
      // shown weren't kept.
      not_kept: Math.max(0, nextAfter - after - shown.length),
    };
    if (job.dryRun) report.dryRun = true;
    for (const e of shown) {
      if (e.kind === "result") report.results.push({ ...e.result, n: e.n });
      else if (e.kind === "skipped") report.skipped.push({ ...e.skipped, n: e.n });
      else report.failures.push({ ...e.failure, n: e.n });
    }
    if (job.stopped) report.stopped = { ...job.stopped };
    if (job.error) report.error = { code: job.error.code, message: job.error.message };
    return report;
  }

  async shutdown(graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
    this.closing = true;
    for (const job of this.jobs) {
      if (job.status !== "queued") continue;
      this.params.delete(job);
      job.stopped = { reason: "shutdown", notProcessed: 0 };
      job.stopController.abort();
      job.end("stopped");
    }
    const current = this.current;
    if (!current) return;
    current.job.shutdownController.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      current.promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, graceMs);
      }),
    ]);
    clearTimeout(timer);
  }

  private pump(): void {
    if (this.current || this.closing) return;
    const job = this.jobs.find((j) => j.status === "queued");
    if (!job) return;
    const params = this.params.get(job) as P;
    this.params.delete(job);
    job.begin();
    const promise = (async () => {
      // Let `current` be set before the runner can finish, even if it throws at once.
      await Promise.resolve();
      try {
        await this.run(job, params);
      } catch (err) {
        job.fail(
          err instanceof ToolError
            ? err
            : new ToolError("internal", err instanceof Error ? err.message : String(err)),
        );
      }
      const stopped =
        job.stopSignal.aborted || job.shutdownSignal.aborted || job.stopped !== undefined;
      job.end(stopped ? "stopped" : "done");
      this.current = undefined;
      this.pump();
    })();
    this.current = { job, promise };
  }

  private prune(): void {
    const cutoff = this.now() - this.limits.keepFinishedMs;
    this.jobs = this.jobs.filter((j) => !j.ended() || j.endedAt >= cutoff);
    const excess = this.jobs.length - this.limits.maxJobs;
    if (excess > 0) {
      const drop = new Set(
        this.jobs
          .filter((j) => j.ended())
          .toSorted((a, b) => a.endedAt - b.endedAt)
          .slice(0, excess),
      );
      this.jobs = this.jobs.filter((j) => !drop.has(j));
    }
  }
}
