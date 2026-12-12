import { afterEach, expect, jest, spyOn, test } from "bun:test";

import type { CompressResult } from "@tinify/core/compress";

import { ToolError } from "../src/errors";
import { DEFAULT_LIMITS, Jobs } from "../src/jobs";
import type { Job, JobLimits, NewEntry } from "../src/jobs";
import { summaryText } from "../src/results";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function nth<T>(items: T[], i: number): T {
  const item = items[i];
  if (item === undefined) throw new Error(`no item ${i}`);
  return item;
}
/** One turn of the event loop: the queue moves on, under fake timers too. */
const tick = () => new Promise<void>((r) => setImmediate(r));

// A test that failed under fake timers doesn't leave them on for the next.
afterEach(() => jest.useRealTimers());

/** A runner whose jobs finish when the test says so. */
function harness(limits: JobLimits = DEFAULT_LIMITS) {
  const clock = { t: 1_000_000 };
  const started: Array<{ job: Job; params: string; done: Deferred }> = [];
  const jobs = new Jobs<string>(
    (job, params) => {
      const done = deferred();
      started.push({ job, params, done });
      return done.promise;
    },
    limits,
    () => clock.t,
  );
  return { jobs, started, clock };
}

function result(over: { size?: number | null; input?: number; unchanged?: boolean } = {}) {
  const r: CompressResult = {
    input: { size: over.input ?? 1000, type: "image/png" },
    output: {
      size: over.size === undefined ? 400 : over.size,
      type: "image/png",
      width: 1,
      height: 1,
    },
    path: "/a.png",
    outputPath: "/a.png",
    relativePath: "a.png",
    ...(over.unchanged ? { unchanged: true as const } : {}),
  };
  return { kind: "result", result: r } as NewEntry;
}
const skip = (path: string): NewEntry => ({
  kind: "skipped",
  skipped: { path, outputPath: path, reason: "already-compressed" },
});
const failure = (path: string): NewEntry => ({
  kind: "failure",
  failure: { path, message: "bad" },
});

test("jobs run one at a time, in order", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  const b = jobs.submit("b", false);
  await tick();
  expect(a.id).toMatch(/^[0-9a-f]{8}$/);
  expect(started.map((s) => s.params)).toEqual(["a"]);
  expect(a.status).toBe("running");
  expect(b.status).toBe("queued");
  nth(started, 0).done.resolve();
  await tick();
  expect(a.status).toBe("done");
  expect(started.map((s) => s.params)).toEqual(["a", "b"]);
  expect(b.status).toBe("running");
  nth(started, 1).done.resolve();
  await tick();
  expect(b.status).toBe("done");
  expect(jobs.get()).toBe(b);
});

test("entries are numbered; a report after n returns only newer entries, failures first", async () => {
  const { jobs, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.add(result());
  job.add(failure("/f1"));
  job.add(skip("/s"));
  job.add(failure("/f2"));
  const all = jobs.report(job, 0);
  expect(all.results.map((e) => e.n)).toEqual([1]);
  expect(all.failures.map((e) => e.n)).toEqual([2, 4]);
  expect(all.skipped.map((e) => e.n)).toEqual([3]);
  expect(all.next_after).toBe(4);
  expect(all.omitted).toBe(0);
  const later = jobs.report(job, 2);
  expect(later.results).toEqual([]);
  expect(later.failures.map((e) => e.n)).toEqual([4]);
  expect(later.skipped.map((e) => e.n)).toEqual([3]);
  expect(later.totals.failed).toBe(2);
  expect(later.job_id).toBe(job.id);
  expect(later.status).toBe("running");
  expect("dry_run" in later).toBe(false);
  nth(started, 0).done.resolve();
});

test("a warning after the job ended is dropped: its report is final", async () => {
  const { jobs, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.warn("before");
  nth(started, 0).done.resolve();
  await tick();
  job.warn("after");
  expect(jobs.report(job, 0).warnings).toEqual(["before"]);
});

test("the same after on an unchanged job gives the same report", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", true);
  await tick();
  job.add(result());
  job.add(failure("/f"));
  job.warn("careful");
  const one = jobs.report(job, 0);
  expect(jobs.report(job, 0)).toEqual(one);
  expect(one.dry_run).toBe(true);
  expect(one.warnings).toEqual(["careful"]);
});

test("5,000 entries: a report holds the first 100, and next_after pages through them all", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.setImageCount(5000);
  for (let i = 0; i < 5000; i++) {
    job.add(i === 4999 ? failure("/late") : i % 2 === 0 ? result() : skip("/s"));
  }
  const report = jobs.report(job, 0);
  // the first 100 by n, results (odd n) and skips (even n) interleaved
  expect(report.results.map((e) => e.n)).toEqual(Array.from({ length: 50 }, (_, i) => 2 * i + 1));
  expect(report.skipped.map((e) => e.n)).toEqual(Array.from({ length: 50 }, (_, i) => 2 * i + 2));
  expect(report.failures).toEqual([]);
  expect(report.omitted).toBe(4900);
  expect(report.next_after).toBe(100);
  expect(report.not_kept).toBe(0);
  expect(summaryText(report)).toContain(
    `4900 more entries are not in this report: call tinify_status with job_id ${job.id} and after 100 for them.`,
  );
  expect(report.totals).toMatchObject({
    compressed: 2500,
    skipped: 2499,
    failed: 1,
    images: 5000,
  });
  // Following next_after returns every entry once, the late failure last.
  const seen: number[] = [];
  let after = 0;
  for (let page = 0; page < 60 && after < 5000; page++) {
    const r = jobs.report(job, after);
    seen.push(...[...r.results, ...r.skipped, ...r.failures].map((e) => e.n));
    after = r.next_after;
  }
  expect(seen.toSorted((a, b) => a - b)).toEqual(Array.from({ length: 5000 }, (_, i) => i + 1));
  const last = jobs.report(job, 4900);
  expect(last.failures.map((f) => f.n)).toEqual([5000]);
  expect(last.omitted).toBe(0);
  expect(last.next_after).toBe(5000);
});

test("paging past entries a job didn't keep counts them in not_kept, once", async () => {
  const { jobs } = harness({ ...DEFAULT_LIMITS, maxEntries: 10, reportCap: 4 });
  const job = jobs.submit("a", false);
  await tick();
  job.setImageCount(20);
  for (let i = 0; i < 12; i++) job.add(result());
  for (let i = 0; i < 3; i++) job.add(failure(`/f${i}`));
  for (let i = 0; i < 5; i++) job.add(result());
  // Kept: results 1-7 and failures 13-15.
  const pages = [];
  let after = 0;
  while (after < 20) {
    const r = jobs.report(job, after);
    pages.push({
      n: [...r.results, ...r.failures].map((e) => e.n).toSorted((a, b) => a - b),
      omitted: r.omitted,
      not_kept: r.not_kept,
      next_after: r.next_after,
    });
    after = r.next_after;
  }
  expect(pages).toEqual([
    { n: [1, 2, 3, 4], omitted: 6, not_kept: 0, next_after: 4 },
    { n: [5, 6, 7, 13], omitted: 2, not_kept: 5, next_after: 13 },
    { n: [14, 15], omitted: 0, not_kept: 5, next_after: 20 },
  ]);
});

test("past maxEntries, the images a stop left unprocessed push out no result", async () => {
  const { jobs } = harness({ ...DEFAULT_LIMITS, maxEntries: 10, reportCap: 1000 });
  const job = jobs.submit("a", false);
  await tick();
  job.setImageCount(30);
  for (let i = 0; i < 6; i++) job.add(result());
  job.add(failure("/real"));
  for (let i = 0; i < 23; i++) {
    job.add({ kind: "failure", failure: { path: `/left${i}`, message: "not processed: stopped" } });
  }
  job.setStopped({ reason: "stopped", notProcessed: 23 });
  const report = jobs.report(job, 0);
  expect(report.results.map((e) => e.n)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(report.failures.map((e) => e.n)).toEqual([7, 8, 9, 10]);
  expect(report.not_kept).toBe(20);
});

test("a job keeps at most maxEntries entries, failures first; the totals count them all", async () => {
  const { jobs } = harness({ ...DEFAULT_LIMITS, maxEntries: 10, reportCap: 1000 });
  const job = jobs.submit("a", false);
  await tick();
  job.setImageCount(20);
  for (let i = 0; i < 12; i++) job.add(result());
  for (let i = 0; i < 3; i++) job.add(failure(`/f${i}`));
  for (let i = 0; i < 5; i++) job.add(result());
  const report = jobs.report(job, 0);
  // The failures, then the earliest of the rest.
  expect(report.failures.map((e) => e.n)).toEqual([13, 14, 15]);
  expect(report.results.map((e) => e.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(report.not_kept).toBe(10);
  expect(report.omitted).toBe(0);
  expect(report.next_after).toBe(20);
  expect(report.totals).toMatchObject({ images: 20, compressed: 17, failed: 3, uploaded: 17 });
  expect(summaryText(report)).toContain("10 more entries weren't kept");
  // The cursor and the same report for the same `after` hold for the entries kept.
  expect(jobs.report(job, 0)).toEqual(report);
  const later = jobs.report(job, 5);
  expect(later.results.map((e) => e.n)).toEqual([6, 7]);
  expect(later.failures.map((e) => e.n)).toEqual([13, 14, 15]);
  expect(later.not_kept).toBe(10);
  const last = jobs.report(job, 15);
  expect(last.results).toEqual([]);
  expect(last.failures).toEqual([]);
  expect(last.not_kept).toBe(5);
  expect(jobs.report(job, 20).not_kept).toBe(0);
});

test("past maxEntries, failures alone are kept, the earliest first", async () => {
  const { jobs } = harness({ ...DEFAULT_LIMITS, maxEntries: 3 });
  const job = jobs.submit("a", false);
  await tick();
  job.add(result());
  for (let i = 1; i <= 4; i++) job.add(failure(`/f${i}`));
  const report = jobs.report(job, 0);
  expect(report.results).toEqual([]);
  expect(report.failures.map((e) => e.path)).toEqual(["/f1", "/f2", "/f3"]);
  expect(report.not_kept).toBe(2);
  expect(report.totals).toMatchObject({ compressed: 1, failed: 4 });
});

test("by default a job keeps 10,000 entries", () => {
  expect(DEFAULT_LIMITS.maxEntries).toBe(10_000);
});

test("wait returns at the deadline while the job carries on", async () => {
  const { jobs, clock, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  const progress: Array<[number, number]> = [];
  job.setImageCount(3);
  jest.useFakeTimers();
  let returned = false;
  void jobs
    .wait(job, clock.t + 5, undefined, (d, t) => progress.push([d, t]))
    .then(() => {
      returned = true;
    });
  job.add(result());
  jest.advanceTimersByTime(4);
  await tick();
  expect(returned).toBe(false);
  jest.advanceTimersByTime(1);
  await tick();
  expect(returned).toBe(true);
  expect(progress).toEqual([[1, 3]]);
  expect(job.status).toBe("running");
  nth(started, 0).done.resolve();
});

test("progress is sent at most once per interval; the last count always goes out", async () => {
  const { jobs, clock, started } = harness({ ...DEFAULT_LIMITS, progressIntervalMs: 60_000 });
  const job = jobs.submit("a", false);
  await tick();
  job.setImageCount(5000);
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 600_000, undefined, (d) => progress.push(d));
  for (let i = 0; i < 5000; i++) job.add(result());
  // The first at once; the rest wait for the interval.
  expect(progress).toEqual([1]);
  nth(started, 0).done.resolve();
  await waiting;
  // The job ended: the last count is sent before the wait returns.
  expect(progress).toEqual([1, 5000]);
});

test("within a burst, the latest count goes out when the interval has passed", async () => {
  const { jobs, clock, started } = harness({ ...DEFAULT_LIMITS, progressIntervalMs: 40 });
  const job = jobs.submit("a", false);
  await tick();
  jest.useFakeTimers();
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 600_000, undefined, (d) => progress.push(d));
  job.add(result());
  job.add(result());
  job.add(result());
  expect(progress).toEqual([1]);
  jest.advanceTimersByTime(39);
  expect(progress).toEqual([1]);
  jest.advanceTimersByTime(1);
  expect(progress).toEqual([1, 3]);
  // Sending 3 started another interval. Quiet past it, the next count goes out at once.
  jest.advanceTimersByTime(40);
  job.add(result());
  expect(progress).toEqual([1, 3, 4]);
  // Real timers again for the rest: the test's own timeout applies.
  jest.useRealTimers();
  nth(started, 0).done.resolve();
  await waiting;
  expect(progress).toEqual([1, 3, 4]);
});

test("a wait its caller gave up on sends no last count", async () => {
  const { jobs, clock, started } = harness({ ...DEFAULT_LIMITS, progressIntervalMs: 60_000 });
  const job = jobs.submit("a", false);
  await tick();
  const ac = new AbortController();
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 600_000, ac.signal, (d) => progress.push(d));
  job.add(result());
  job.add(result());
  ac.abort();
  await waiting;
  expect(progress).toEqual([1]);
  nth(started, 0).done.resolve();
});

/** Runs `body` while counting clearTimeout calls and the signal's removeEventListener calls. */
async function watchCleanup(
  signal: AbortSignal,
  body: () => Promise<void>,
): Promise<{ cleared: number; removed: string[] }> {
  const removed: string[] = [];
  const originalRemove = signal.removeEventListener.bind(signal);
  signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
    removed.push(args[0]);
    return originalRemove(...args);
  }) as typeof signal.removeEventListener;
  let cleared = 0;
  const originalClear = globalThis.clearTimeout;
  globalThis.clearTimeout = ((...args: Parameters<typeof originalClear>) => {
    cleared++;
    return originalClear(...args);
  }) as typeof clearTimeout;
  try {
    await body();
  } finally {
    globalThis.clearTimeout = originalClear;
  }
  return { cleared, removed };
}

test.each(["job ends", "deadline passes", "signal aborts"])(
  "wait leaves no timer or listener behind when the %s",
  async (how) => {
    const { jobs, clock, started } = harness();
    const job = jobs.submit("a", false);
    await tick();
    const ac = new AbortController();
    const seen: number[] = [];
    const { cleared, removed } = await watchCleanup(ac.signal, async () => {
      jest.useFakeTimers();
      const waiting = jobs.wait(job, clock.t + 2, ac.signal, (d) => seen.push(d));
      job.add(result());
      expect(seen).toEqual([1]);
      if (how === "job ends") nth(started, 0).done.resolve();
      else if (how === "deadline passes") jest.advanceTimersByTime(2);
      else ac.abort();
      jest.useRealTimers();
      await waiting;
    });
    expect(cleared).toBeGreaterThanOrEqual(1);
    expect(removed).toContain("abort");
    // the onChange listener is gone: later entries don't reach onProgress
    job.add(result());
    job.add(result());
    expect(seen).toEqual([1]);
    nth(started, 0).done.resolve();
  },
);

test("an aborted wait doesn't stop the job", async () => {
  const { jobs, clock, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  const ac = new AbortController();
  const waiting = jobs.wait(job, clock.t + 60_000, ac.signal);
  ac.abort();
  await waiting;
  expect(job.stopSignal.aborted).toBe(false);
  expect(job.status).toBe("running");
  // an already aborted signal resolves at once too
  await jobs.wait(job, clock.t + 60_000, ac.signal);
  nth(started, 0).done.resolve();
});

test("a throwing listener doesn't break the job", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.onChange(() => {
    throw new Error("boom");
  });
  job.add(result());
  expect(jobs.report(job, 0).results.length).toBe(1);
});

test("stop: the running job's stopSignal aborts and it ends 'stopped'; a queued job never runs", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  const b = jobs.submit("b", false);
  const c = jobs.submit("c", false);
  await tick();
  expect(jobs.stop(b.id)).toBe(b);
  expect(b.status).toBe("stopped");
  expect(jobs.report(b, 0).stopped).toEqual({ reason: "stopped", not_processed: 0 });
  jobs.stop(a.id);
  expect(a.stopSignal.aborted).toBe(true);
  expect(a.shutdownSignal.aborted).toBe(false);
  expect(a.status).toBe("running");
  nth(started, 0).done.resolve();
  await tick();
  expect(a.status).toBe("stopped");
  expect(started.map((s) => s.params)).toEqual(["a", "c"]);
  expect(c.status).toBe("running");
  nth(started, 1).done.resolve();
  await tick();
  expect(jobs.stop(c.id)).toBe(c);
  expect(c.status).toBe("done");
  try {
    jobs.stop("nope");
    throw new Error("should throw");
  } catch (err) {
    expect((err as ToolError).code).toBe("unknown-job");
  }
});

test("stop without an id stops every job still going, so repeating it changes nothing", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  const b = jobs.submit("b", false);
  await tick();
  expect(jobs.stop()).toBe(a);
  expect(a.stopSignal.aborted).toBe(true);
  expect(b.status).toBe("stopped");
  // a finishes its images in flight; until it ends, it is still the one reported.
  expect(jobs.stop()).toBe(a);
  nth(started, 0).done.resolve();
  await tick();
  expect(a.status).toBe("stopped");
  // Nothing is still going: the latest job is reported, and nothing else ran.
  expect(jobs.stop()).toBe(b);
  expect(started.length).toBe(1);
});

test("a runner's ToolError fails the job and the report carries it", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  const b = jobs.submit("b", false);
  await tick();
  nth(started, 0).done.reject(new ToolError("no-key", "no key"));
  await tick();
  expect(a.status).toBe("failed");
  expect(jobs.report(a, 0).error).toEqual({ code: "no-key", message: "no key" });
  nth(started, 1).done.reject(new Error("kaboom"));
  await tick();
  expect(jobs.report(b, 0).error).toEqual({ code: "internal", message: "kaboom" });
  expect(b.status).toBe("failed");
});

test("job.fail from the runner sets failed even when the runner returns", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  await tick();
  a.fail(new ToolError("too-many-requests", "limit"));
  nth(started, 0).done.resolve();
  await tick();
  expect(a.status).toBe("failed");
  expect(jobs.report(a, 0).error?.code).toBe("too-many-requests");
});

test("setStopped is reported", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  await tick();
  a.setStopped({ reason: "monthly-limit", notProcessed: 7 });
  nth(started, 0).done.resolve();
  await tick();
  expect(a.status).toBe("stopped");
  expect(jobs.report(a, 0).stopped).toEqual({ reason: "monthly-limit", not_processed: 7 });
});

test("queue-full past maxQueued; unknown-job for a made-up id; expired after keepFinishedMs", async () => {
  const { jobs, started, clock } = harness({ ...DEFAULT_LIMITS, maxQueued: 2 });
  const a = jobs.submit("a", false);
  jobs.submit("b", false);
  jobs.submit("c", false);
  await tick();
  try {
    jobs.submit("d", false);
    throw new Error("should throw");
  } catch (err) {
    expect((err as ToolError).code).toBe("queue-full");
    expect((err as ToolError).message).toContain("2");
    expect((err as ToolError).message).toContain("tinify_status");
    expect((err as ToolError).message).toContain("tinify_stop");
  }
  try {
    jobs.get("deadbeef");
    throw new Error("should throw");
  } catch (err) {
    expect((err as ToolError).code).toBe("unknown-job");
    expect((err as ToolError).message).toContain("restart");
    expect((err as ToolError).message).toContain("dry_run: true");
  }
  // the job ends 1,000 ms after it was submitted: its age counts from the end
  clock.t += 1000;
  nth(started, 0).done.resolve();
  await tick();
  // keepFinishedMs after the submit is still inside keepFinishedMs of the end
  clock.t += DEFAULT_LIMITS.keepFinishedMs - 1000;
  expect(jobs.get(a.id)).toBe(a);
  // keepFinishedMs and a bit after the end, it's gone
  clock.t += 1001;
  expect(() => jobs.get(a.id)).toThrow(ToolError);
  // running and queued jobs never expire
  clock.t += 10 * DEFAULT_LIMITS.keepFinishedMs;
  expect(jobs.get(nth(started, 1).job.id)).toBe(nth(started, 1).job);
});

test("an empty record has no latest job", () => {
  const { jobs } = harness();
  try {
    jobs.get();
    throw new Error("should throw");
  } catch (err) {
    expect((err as ToolError).code).toBe("unknown-job");
    expect((err as ToolError).message).toContain("no job yet");
    expect((err as ToolError).message).toContain("tinify_compress");
    expect((err as ToolError).message).not.toContain("restart");
  }
});

test("the oldest finished jobs beyond maxJobs are dropped", async () => {
  const { jobs, started } = harness({ ...DEFAULT_LIMITS, maxJobs: 2 });
  const made: Job[] = [];
  for (let i = 0; i < 4; i++) {
    made.push(jobs.submit(String(i), false));
    await tick();
    nth(started, i).done.resolve();
    await tick();
  }
  expect(() => jobs.get(nth(made, 0).id)).toThrow(ToolError);
  expect(() => jobs.get(nth(made, 1).id)).toThrow(ToolError);
  expect(jobs.get(nth(made, 2).id)).toBe(nth(made, 2));
  expect(jobs.get(nth(made, 3).id)).toBe(nth(made, 3));
});

test("shutdown aborts the running job's shutdownSignal and ends queued jobs", async () => {
  const { jobs, started } = harness();
  const a = jobs.submit("a", false);
  const b = jobs.submit("b", false);
  await tick();
  const down = jobs.shutdown();
  expect(a.shutdownSignal.aborted).toBe(true);
  expect(b.status).toBe("stopped");
  expect(jobs.report(b, 0).stopped?.reason).toBe("shutdown");
  expect(() => jobs.submit("c", false)).toThrow("the server is shutting down");
  nth(started, 0).done.resolve();
  await down;
  expect(started.length).toBe(1);
  expect(a.status).toBe("stopped");
});

test("shutdown waits for the running job however long its writes take: exiting would cut one off", async () => {
  const { jobs, started } = harness();
  jobs.submit("a", false);
  await tick();
  // No deadline: shutdown sets no timer and ends only with the job. Real timers, as under
  // Bun's fake ones a test that hangs is never timed out.
  const timer = spyOn(globalThis, "setTimeout");
  try {
    let down = false;
    void jobs.shutdown().then(() => {
      down = true;
    });
    await tick();
    expect(timer).not.toHaveBeenCalled();
    expect(down).toBe(false);
    nth(started, 0).done.resolve();
    await tick();
    expect(down).toBe(true);
  } finally {
    timer.mockRestore();
  }
});

test("totals: bytes and estimated compressions add up from results; unchanged counted apart", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.costPerImage = 2;
  job.compressionsThisMonth = 42;
  job.add(result({ input: 1000, size: 400 }));
  job.add(result({ input: 500, size: 500, unchanged: true }));
  job.add(result({ input: 900, size: null }));
  job.add(skip("/s"));
  job.add(failure("/f"));
  const t = jobs.report(job, 0).totals;
  expect(t).toEqual({
    images: 0,
    compressed: 2,
    unchanged: 1,
    skipped: 1,
    failed: 1,
    not_processed: 0,
    bytes_before: 1500,
    bytes_after: 900,
    bytes_saved: 600,
    uploaded: 3,
    estimated_compressions: 6,
    compressions_this_month: 42,
  });
});

test("a failure after its result arrived counts as uploaded, at the estimated cost", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", false);
  await tick();
  job.costPerImage = 2;
  job.add({
    kind: "failure",
    failure: { path: "/changed", message: "changed" },
    afterUpload: true,
  });
  job.add(failure("/f"));
  const report = jobs.report(job, 0);
  expect(report.totals).toMatchObject({ failed: 2, uploaded: 1, estimated_compressions: 2 });
  // The report's entries are the failures as they were, with nothing added.
  expect(report.failures).toEqual([
    { n: 1, path: "/changed", message: "changed" },
    { n: 2, path: "/f", message: "bad" },
  ]);
});

test("a runner that throws synchronously fails its job and doesn't jam the queue", async () => {
  const clock = { t: 0 };
  const seen: string[] = [];
  const jobs = new Jobs<string>(
    (_job, params) => {
      seen.push(params);
      if (params === "bad") throw new Error("sync boom");
      return Promise.resolve();
    },
    DEFAULT_LIMITS,
    () => clock.t,
  );
  const bad = jobs.submit("bad", false);
  const good = jobs.submit("good", false);
  await tick();
  expect(bad.status).toBe("failed");
  expect(jobs.report(bad, 0).error).toEqual({ code: "internal", message: "sync boom" });
  expect(good.status).toBe("done");
  expect(seen).toEqual(["bad", "good"]);
  await jobs.shutdown();
});

test("a stopped queued job's params are released", async () => {
  const { jobs, started, clock } = harness({ ...DEFAULT_LIMITS, keepFinishedMs: 10 });
  jobs.submit("a", false);
  const b = jobs.submit("b", false);
  const c = jobs.submit("c", false);
  await tick();
  const held = () => (Reflect.get(jobs, "params") as Map<unknown, unknown>).size;
  expect(held()).toBe(2);
  jobs.stop(b.id);
  expect(held()).toBe(1);
  const down = jobs.shutdown();
  expect(c.status).toBe("stopped");
  expect(held()).toBe(0);
  clock.t += 100;
  expect(() => jobs.get(b.id)).toThrow(ToolError);
  nth(started, 0).done.resolve();
  await down;
});

test("warnings are capped at 20 with a count of the rest", async () => {
  const { jobs } = harness();
  const job = jobs.submit("a", false);
  await tick();
  for (let i = 1; i <= 25; i++) job.warn(`w${i}`);
  const report = jobs.report(job, 0);
  expect(report.warnings.length).toBe(20);
  expect(report.warnings[0]).toBe("w1");
  expect(report.warnings[19]).toBe("w20");
  expect(report.more_warnings).toBe(5);
  job.warn("w26");
  expect(jobs.report(job, 0).more_warnings).toBe(6);
});

test("a job that wasn't stopped has no stopped in its report", async () => {
  const { jobs, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  nth(started, 0).done.resolve();
  await tick();
  expect(job.status).toBe("done");
  expect(jobs.report(job, 0)).not.toHaveProperty("stopped");
});

test("pruning past maxJobs never drops a running or queued job", async () => {
  const { jobs, started } = harness({ ...DEFAULT_LIMITS, maxJobs: 2 });
  const first = jobs.submit("0", false);
  await tick();
  nth(started, 0).done.resolve();
  await tick();
  const second = jobs.submit("1", false);
  await tick();
  nth(started, 1).done.resolve();
  await tick();
  const running = jobs.submit("2", false);
  await tick();
  const queued = jobs.submit("3", false);
  expect(jobs.get(running.id)).toBe(running);
  expect(jobs.get(queued.id)).toBe(queued);
  expect(() => jobs.get(first.id)).toThrow(ToolError);
  expect(() => jobs.get(second.id)).toThrow(ToolError);
});

test("past maxJobs, the job that ended first is dropped, not the one submitted first", async () => {
  const { jobs, started, clock } = harness({ ...DEFAULT_LIMITS, maxJobs: 2 });
  const a = jobs.submit("a", false);
  await tick();
  const b = jobs.submit("b", false);
  jobs.stop(b.id); // ends while queued, before a
  clock.t += 10;
  nth(started, 0).done.resolve();
  await tick();
  jobs.submit("c", false);
  expect(jobs.get(a.id)).toBe(a);
  expect(() => jobs.get(b.id)).toThrow(ToolError);
});

test("under maxJobs, no finished job is dropped", async () => {
  const { jobs, started } = harness({ ...DEFAULT_LIMITS, maxJobs: 3 });
  const a = jobs.submit("a", false);
  await tick();
  nth(started, 0).done.resolve();
  await tick();
  const b = jobs.submit("b", false);
  await tick();
  nth(started, 1).done.resolve();
  await tick();
  expect(jobs.get(a.id)).toBe(a);
  expect(jobs.get(b.id)).toBe(b);
});

test("a wait sends progress only when entries were added", async () => {
  const { jobs, clock, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 600_000, undefined, (d) => progress.push(d));
  job.warn("a warning is not an entry");
  nth(started, 0).done.resolve();
  await waiting;
  expect(progress).toEqual([]);
});

test("a wait that has returned sends no more progress", async () => {
  const { jobs, clock, started } = harness();
  const job = jobs.submit("a", false);
  await tick();
  jest.useFakeTimers();
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 5, undefined, (d) => progress.push(d));
  jest.advanceTimersByTime(5);
  await waiting;
  job.add(result());
  nth(started, 0).done.resolve();
  await tick();
  expect(job.status).toBe("done");
  expect(progress).toEqual([]);
});

test("a wait that ended with a count unsent sends it once, not again later", async () => {
  const { jobs, clock, started } = harness({ ...DEFAULT_LIMITS, progressIntervalMs: 40 });
  const job = jobs.submit("a", false);
  await tick();
  jest.useFakeTimers();
  const progress: number[] = [];
  const waiting = jobs.wait(job, clock.t + 100, undefined, (d) => progress.push(d));
  job.add(result());
  job.add(result());
  nth(started, 0).done.resolve();
  await waiting;
  expect(progress).toEqual([1, 2]);
  // `finish` leaves `unsent` set: only the cleared timers keep the 2 from going out again.
  jest.advanceTimersByTime(1000);
  expect(progress).toEqual([1, 2]);
});
