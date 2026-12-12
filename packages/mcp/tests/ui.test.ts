import { expect, test } from "bun:test";

import tinify from "tinify";

import { DEFAULT_LIMITS, Jobs } from "../src/jobs";
import { summaryText } from "../src/results";
import { jobUI } from "../src/ui";

const noSpace = () =>
  Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
const NO_SPACE = "can't write results (ENOSPC: no space left on device, write)";
// As the client makes it: the typings' constructor differs from the runtime's.
const tooMany = () =>
  Object.assign(new tinify.AccountError("Too many requests (HTTP 429/TooManyRequests)"), {
    status: 429,
  });

/**
 * Runs one job through jobUI as core would: each failing image's error, in order, then
 * the summary, with `stopped` when the run stopped with images left.
 */
async function run(errors: Error[], stopped?: { reason: string; notProcessed: number }) {
  const jobs = new Jobs<string>(async (job) => {
    const ui = jobUI(job);
    const paths = errors.map((_, i) => `/${i}.png`);
    ui.start(paths.length + (stopped?.notProcessed ?? 0));
    errors.forEach((error, i) => ui.onFileError(paths[i]!, error));
    await ui.finish(
      {
        results: [],
        skipped: [],
        failures: errors.map((error, i) => ({ path: paths[i]!, message: error.message })),
        ...(stopped && { stopped }),
      },
      { output: { kind: "in-place" } },
    );
  }, DEFAULT_LIMITS);
  const job = jobs.submit("a", false);
  await jobs.wait(job, Date.now() + 1000);
  return jobs.report(job, 0);
}

test("a run core stopped for a full disk fails with write-failed and core's reason", async () => {
  const report = await run([noSpace()], { reason: NO_SPACE, notProcessed: 2 });
  expect(report.status).toBe("failed");
  expect(report.error).toEqual({ code: "write-failed", message: NO_SPACE });
  expect(report.stopped).toEqual({ reason: NO_SPACE, not_processed: 2 });
  // The failed image and the two a stopped run left.
  expect(report.totals.images).toBe(3);
  expect(summaryText(report)).toContain(NO_SPACE);
});

test("a full disk on the last image fails the job too, with no images left to stop", async () => {
  const report = await run([noSpace()]);
  expect(report.status).toBe("failed");
  expect(report.error).toEqual({ code: "write-failed", message: NO_SPACE });
});

test("the first fatal error names the failure: a full disk, then a 429 on an image in flight", async () => {
  const report = await run([noSpace(), tooMany()], { reason: NO_SPACE, notProcessed: 1 });
  expect(report.error).toEqual({ code: "write-failed", message: NO_SPACE });
});

test("a 429, then a full disk: too-many-requests with Tinify's message", async () => {
  const report = await run([tooMany(), noSpace()]);
  expect(report.error).toEqual({
    code: "too-many-requests",
    message: "Tinify rejected the request: Too many requests (HTTP 429/TooManyRequests)",
  });
});

test("an image's own failure doesn't fail the job", async () => {
  const report = await run([new Error("Image could not be decoded")]);
  expect(report.status).toBe("done");
  expect(report.error).toBeUndefined();
});

test.each(["stopped", "interrupted"])(
  "a stop someone asked for (%p) is no failure",
  async (reason) => {
    const report = await run([], { reason, notProcessed: 2 });
    expect(report.status).toBe("stopped");
    expect(report.error).toBeUndefined();
  },
);

test("core's warnings and errors during a run become the job's warnings", async () => {
  const jobs = new Jobs<string>(async (job) => {
    const ui = jobUI(job);
    ui.warn("a warning");
    ui.error("an error");
  }, DEFAULT_LIMITS);
  const job = jobs.submit("a", false);
  await jobs.wait(job, Date.now() + 1000);
  expect(jobs.report(job, 0).warnings).toEqual(["a warning", "an error"]);
});
