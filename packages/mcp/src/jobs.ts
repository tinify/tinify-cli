import { randomBytes } from "node:crypto";

import type { CompressResult, FileFailure, SkippedFile, SkipReason } from "@tinify/core/compress";

import { ToolError } from "./errors";
import type { DryRunTotals, JobReport, JobStatus, Totals } from "./output";

export type { DryRunTotals, JobReport, JobStatus, Totals } from "./output";

/** Core's skips, plus a walked symlink left out because it points outside the named paths. */
/** How core words the failure of an image a stopped run never processed (compress.ts). */
export const NOT_PROCESSED = "not processed: ";

export type JobSkip = Omit<SkippedFile, "reason"> & { reason: SkipReason | "outside-named-paths" };
export type NewEntry =
  | { kind: "result"; result: CompressResult }
  | { kind: "skipped"; skipped: JobSkip }
  /** `afterUpload`: it failed after its compressed result arrived, so it used credits. */
  | { kind: "failure"; failure: FileFailure; afterUpload?: true };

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

type Entry = NewEntry & { n: number };

/** A result as a report gives it: snake_case, and only the fields its schema names. */
function resultEntry(r: CompressResult, n: number): JobReport["results"][number] {
  const { input, output } = r;
  return {
    input: { size: input.size, type: input.type },
    output: { size: output.size, type: output.type, width: output.width, height: output.height },
    path: r.path,
    output_path: r.outputPath,
    relative_path: r.relativePath,
    ...(r.unchanged && { unchanged: true as const }),
    n,
  };
}

/** A skip as a report gives it. */
function skipEntry(s: JobSkip, n: number): JobReport["skipped"][number] {
  return {
    path: s.path,
    output_path: s.outputPath,
    reason: s.reason,
    ...(s.of !== undefined && { of: s.of }),
    n,
  };
}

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
   * earliest of the rest. Past that too, the earliest failures stay. An image a stop
   * left unprocessed is no failure of its own: it never takes another entry's place.
   * An entry not kept is in the totals only.
   */
  private keep(entry: Entry): void {
    const { failures, others } = this.kept;
    if (failures.length + others.length < this.maxEntries) {
      (entry.kind === "failure" ? failures : others).push(entry);
    } else if (
      entry.kind === "failure" &&
      !entry.failure.message.startsWith(NOT_PROCESSED) &&
      others.length > 0
    ) {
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

  /**
   * Stops the job `id`. Without one, every job still going, so that the same call again
   * changes nothing more; it returns the job that was running, or else the latest.
   */
  stop(id?: string): Job {
    if (id !== undefined) return this.stopOne(this.get(id));
    const latest = this.get();
    const going = this.jobs.filter((job) => !job.ended());
    for (const job of going) this.stopOne(job);
    return going.find((job) => job.status === "running") ?? latest;
  }

  private stopOne(job: Job): Job {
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
      warnings: [...job.warnings],
      more_warnings: job.droppedWarnings,
      totals: job.totals(),
      next_after: nextAfter,
      omitted: fresh.length - shown.length,
      // Entries are numbered 1 to entryCount: those from `after` to next_after that aren't
      // shown weren't kept.
      not_kept: Math.max(0, nextAfter - after - shown.length),
    };
    if (job.dryRun) report.dry_run = true;
    for (const e of shown) {
      if (e.kind === "result") report.results.push(resultEntry(e.result, e.n));
      else if (e.kind === "skipped") report.skipped.push(skipEntry(e.skipped, e.n));
      else report.failures.push({ path: e.failure.path, message: e.failure.message, n: e.n });
    }
    if (job.stopped) {
      report.stopped = { reason: job.stopped.reason, not_processed: job.stopped.notProcessed };
    }
    if (job.error) report.error = { code: job.error.code, message: job.error.message };
    return report;
  }

  /**
   * Ends the queued jobs and aborts the running one's shutdownSignal, then waits for it
   * with no deadline: once that signal aborts, the job waits only for its writes under way,
   * and giving up on those could leave an image damaged.
   */
  async shutdown(): Promise<void> {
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
    await current.promise;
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
