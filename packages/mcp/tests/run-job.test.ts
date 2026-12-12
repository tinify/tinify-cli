import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

import { compressFiles } from "@tinify/core/compress";
import { CliError } from "@tinify/core/errors";
import { resolveFiles, showFullPaths } from "@tinify/core/files";
import { CompressedRecord } from "@tinify/core/record";

import { cleanDir, IS_ROOT, IS_WINDOWS, makeTinifyMock, tempDir } from "../../core/tests/helpers";

const tinifyMock = makeTinifyMock();
mock.module("tinify", () => tinifyMock);

import { compressParams } from "../src/args";
import type { CompressParams, CompressTool } from "../src/args";
import { DEFAULT_LIMITS, Jobs } from "../src/jobs";
import type { JobReport } from "../src/jobs";
import { summaryText } from "../src/results";
import { compressJobRunner } from "../src/run-job";
import type { RunJobDeps } from "../src/run-job";

beforeAll(() => showFullPaths());
afterAll(() => showFullPaths(false));

let dir: string;
let getApiKey: ReturnType<typeof mock<() => Promise<string>>>;
let setTinifyKey: ReturnType<typeof mock<(key: string) => void>>;
let validateKey: ReturnType<typeof mock<() => Promise<void>>>;
let loadRecord: ReturnType<typeof mock<RunJobDeps["loadRecord"]>>;
let count: number | undefined;

beforeEach(() => {
  dir = tempDir("tinify-mcp-run-");
  tinifyMock.default.fromFile.mockClear();
  tinifyMock.default.fromBuffer.mockClear();
  tinifyMock.result.toBuffer.mockImplementation(() => Promise.resolve(new Uint8Array(1000)));
  getApiKey = mock(() => Promise.resolve("k"));
  setTinifyKey = mock(() => {});
  validateKey = mock(() => Promise.resolve());
  loadRecord = mock(async (warn) => new CompressedRecord(join(dir, "record"), warn));
  count = undefined;
});
afterEach(() => {
  cleanDir(dir);
});

function content(size: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(size).fill(7);
}
function image(name: string, size = 5000): string {
  const path = join(dir, name);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content(size));
  return path;
}
const uploads = () =>
  tinifyMock.default.fromFile.mock.calls.length + tinifyMock.default.fromBuffer.mock.calls.length;

/** Runs a call through a real Jobs and reports as a caller would, right after the wait. */
async function run(
  tool: CompressTool,
  args: Record<string, unknown>,
  overrides: Partial<RunJobDeps> = {},
): Promise<JobReport> {
  const runner = compressJobRunner({
    resolveFiles,
    getApiKey,
    setTinifyKey,
    validateKey,
    loadRecord,
    compressFiles,
    imageTimeoutMs: 10_000,
    compressionCount: () => count,
    ...overrides,
  });
  const jobs = new Jobs<CompressParams>(runner, DEFAULT_LIMITS);
  const params = compressParams(tool, args);
  const job = jobs.submit(params, params.dry_run);
  await jobs.wait(job, Date.now() + 30_000);
  return jobs.report(job, 0);
}

test("tinify_compress writes into output_dir and reports full paths, totals and the estimate", async () => {
  const a = image("a.png");
  const out = join(dir, "out");
  const report = await run("tinify_compress", {
    paths: [a],
    output_dir: out,
    resize: { width: 50 },
  });
  expect(report.status).toBe("done");
  expect(report.error).toBeUndefined();
  expect(report.results).toHaveLength(1);
  expect(report.results[0]?.path).toBe(a);
  expect(report.results[0]?.outputPath).toBe(join(out, "a.png"));
  expect(statSync(join(out, "a.png")).size).toBe(1000);
  expect(report.totals).toMatchObject({
    images: 1,
    compressed: 1,
    bytes_before: 5000,
    bytes_after: 1000,
    bytes_saved: 4000,
    uploaded: 1,
    estimated_compressions: 2,
  });
  expect(new Uint8Array(readFileSync(a))).toEqual(content(5000));
});

test("resizing and converting at once is estimated at two compressions, not three", async () => {
  const report = await run("tinify_compress", {
    paths: [image("a.png")],
    output_dir: join(dir, "out"),
    convert: "webp",
    resize: { width: 50 },
  });
  expect(report.totals).toMatchObject({ compressed: 1, estimated_compressions: 2 });
});

test("tinify_compress never replaces an input: same-format convert is skipped as would-replace-input", async () => {
  const a = image("a.webp");
  const report = await run("tinify_compress", { paths: [a], convert: "webp" });
  expect(report.skipped).toHaveLength(1);
  expect(report.skipped[0]?.reason).toBe("would-replace-input");
  expect(uploads()).toBe(0);
  expect(new Uint8Array(readFileSync(a))).toEqual(content(5000));
  const text = summaryText(report);
  expect(text).toContain("same name and format");
  expect(text).toContain("tinify_compress_in_place");
});

test("an existing result is skipped, and the text says tinify_compress never overwrites", async () => {
  const a = image("a.png");
  const out = join(dir, "out");
  image("out/a.png", 300);
  const report = await run("tinify_compress", { paths: [a], output_dir: out });
  expect(report.skipped.map((s) => s.reason)).toEqual(["result-exists"]);
  expect(uploads()).toBe(0);
  expect(summaryText(report)).toContain("tinify_compress never overwrites a file");
});

test("a dry run's totals say what would happen, and its size, never what it didn't do", async () => {
  count = 9;
  const report = await run("tinify_compress_in_place", {
    paths: [image("a.png"), image("b.png", 3000)],
    dry_run: true,
  });
  expect(report.totals).toEqual({
    images: 2,
    would_compress: 2,
    skipped: 0,
    failed: 0,
    not_processed: 0,
    bytes_before: 8000,
    estimated_compressions: 2,
  });
  const text = summaryText(report);
  expect(text).toContain("2 images: 2 would be compressed, 0 skipped, 0 failed.");
  expect(text).toContain("2 images would be uploaded, using about 2 compressions.");
  expect(text).not.toContain("Compressions this month");
});

test("tinify_compress_in_place replaces originals", async () => {
  const a = image("a.png");
  const report = await run("tinify_compress_in_place", { paths: [a] });
  expect(report.status).toBe("done");
  expect(report.results[0]?.path).toBe(a);
  expect(statSync(a).size).toBe(1000);
});

test("an original changed while compressing counts one upload and one credit", async () => {
  const a = image("a.png");
  tinifyMock.result.toBuffer.mockImplementation(async () => {
    writeFileSync(a, content(3000)); // edited during the upload
    return new Uint8Array(1000);
  });
  const report = await run("tinify_compress_in_place", { paths: [a] });
  expect(report.failures.map((f) => f.message)).toEqual([
    "changed while compressing, so it wasn't replaced; its result was dropped",
  ]);
  expect(report.failures[0]).toEqual({ n: 1, path: a, message: expect.any(String) });
  expect(report.totals).toMatchObject({ failed: 1, uploaded: 1, estimated_compressions: 1 });
  expect(summaryText(report)).toContain("1 images uploaded, using about 1 compressions.");
  expect(new Uint8Array(readFileSync(a))).toEqual(content(3000));
});

test("an upload that fails counts no upload and no credit", async () => {
  tinifyMock.result.toBuffer.mockImplementation(() =>
    Promise.reject(new tinifyMock.default.ClientError("bad image", 400)),
  );
  const report = await run("tinify_compress_in_place", { paths: [image("a.png")] });
  expect(report.totals).toMatchObject({ failed: 1, uploaded: 0, estimated_compressions: 0 });
});

test("a dry run needs no key and uploads nothing", async () => {
  const a = image("a.png");
  const report = await run("tinify_compress_in_place", { paths: [a], dry_run: true });
  expect(report.dryRun).toBe(true);
  expect(report.status).toBe("done");
  expect(getApiKey).not.toHaveBeenCalled();
  expect(uploads()).toBe(0);
  expect(statSync(a).size).toBe(5000);
});

test("an output_dir that can't be created: output-dir-unusable, saying why", async () => {
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "a file");
  const report = await run("tinify_compress", {
    paths: [image("a.png")],
    output_dir: join(blocker, "out"),
  });
  expect(report.error?.code).toBe("output-dir-unusable");
  expect(report.error?.message).toMatch(
    /^output_dir doesn't exist and can't be created \(E[A-Z]+: .+\); /,
  );
  expect(report.error?.message).not.toMatch(/--\w/);
  expect(uploads()).toBe(0);
});

test("no images found: the job fails with no-images", async () => {
  const report = await run("tinify_compress_in_place", { paths: [dir] });
  expect(report.status).toBe("failed");
  expect(report.error?.code).toBe("no-images");
});

test("every image failing: status done, failures listed, no error code", async () => {
  tinifyMock.result.toBuffer.mockImplementation(() =>
    Promise.reject(new tinifyMock.default.ClientError("bad image", 400)),
  );
  const a = image("a.png");
  const b = image("b.png");
  const report = await run("tinify_compress_in_place", { paths: [a, b] });
  expect(report.status).toBe("done");
  expect(report.error).toBeUndefined();
  expect(report.failures.map((f) => f.path).toSorted()).toEqual([a, b]);
  expect(report.totals.failed).toBe(2);
});

const TOO_MANY = "Your monthly limit has been exceeded (HTTP 429/TooManyRequests)";

test("a 429 on the first upload: error too-many-requests with Tinify's message, the rest not processed", async () => {
  tinifyMock.result.toBuffer.mockImplementation(() =>
    Promise.reject(new tinifyMock.default.AccountError(TOO_MANY, 429)),
  );
  const paths = ["a.png", "b.png", "c.png", "d.png"].map((n) => image(n));
  const report = await run("tinify_compress_in_place", { paths });
  expect(report.status).toBe("failed");
  expect(report.error).toEqual({
    code: "too-many-requests",
    message: `Tinify rejected the request: ${TOO_MANY}`,
  });
  expect(report.failures.map((f) => f.path).toSorted()).toEqual(paths.toSorted());
  // The images uploading at the time failed; the rest never started.
  const notProcessed = report.failures.filter((f) => f.message.startsWith("not processed: "));
  expect(notProcessed.length).toBeGreaterThan(0);
  expect(report.totals).toMatchObject({
    failed: 4 - notProcessed.length,
    not_processed: notProcessed.length,
  });
});

test("a key rejected mid-run fails the job with key-rejected; it doesn't read as stopped", async () => {
  const REJECTED = "Credentials are invalid (HTTP 401/Unauthorized)";
  let calls = 0;
  tinifyMock.result.toBuffer.mockImplementation(() =>
    ++calls <= 2
      ? Promise.resolve(new Uint8Array(500))
      : Promise.reject(new tinifyMock.default.AccountError(REJECTED, 401)),
  );
  const paths = ["a.png", "b.png", "c.png", "d.png", "e.png", "f.png"].map((n) => image(n));
  const report = await run("tinify_compress_in_place", { paths });
  expect(report.status).toBe("failed");
  expect(report.error).toEqual({
    code: "key-rejected",
    message: `Tinify rejected the request: ${REJECTED}`,
  });
  expect(report.stopped?.reason).toBe(`Tinify rejected the request: ${REJECTED}`);
  expect(summaryText(report)).toContain("key-rejected");
});

test("the too-many-requests report, made as the wait ends, has this month's compressions", async () => {
  tinifyMock.result.toBuffer.mockImplementation(() =>
    Promise.reject(new tinifyMock.default.AccountError(TOO_MANY, 429)),
  );
  count = 500;
  const report = await run("tinify_compress_in_place", { paths: [image("a.png")] });
  expect(report.error?.code).toBe("too-many-requests");
  expect(report.totals).toMatchObject({ compressions_this_month: 500 });
  expect(summaryText(report)).toContain("Compressions this month: 500.");
});

test("output_dir that is the images' folder: skipped, and the text says to use tinify_compress_in_place", async () => {
  const a = image("a.png");
  const report = await run("tinify_compress", { paths: [a], output_dir: dir });
  expect(report.status).toBe("done");
  expect(report.skipped).toHaveLength(1);
  expect(report.skipped[0]?.reason).toBe("would-replace-input");
  expect(uploads()).toBe(0);
  const text = summaryText(report);
  expect(text).toContain("an output_dir that leads back to it");
  expect(text).toContain("tinify_compress_in_place");
  expect(text).not.toContain("--");
});

test.skipIf(IS_WINDOWS)("an outside symlink is reported as skipped", async () => {
  image("walk/a.png");
  const outside = tempDir("tinify-mcp-outside-");
  try {
    writeFileSync(join(outside, "b.png"), content(5000));
    const link = join(dir, "walk", "link.png");
    symlinkSync(join(outside, "b.png"), link);
    const report = await run("tinify_compress_in_place", { paths: [join(dir, "walk")] });
    expect(report.skipped).toEqual([
      { n: expect.any(Number), path: link, outputPath: link, reason: "outside-named-paths" },
    ]);
    expect(report.results).toHaveLength(1);
    expect(report.totals).toMatchObject({ images: 2, compressed: 1, skipped: 1 });
    expect(summaryText(report)).toContain("points outside the paths named");
  } finally {
    cleanDir(outside);
  }
});

test("messages use full paths even when the working folder is elsewhere", async () => {
  const a = image("a.png");
  const bad = image("bad.png");
  writeFileSync(join(dir, "x.txt"), "text");
  const out = join(dir, "out");
  const elsewhere = tempDir("tinify-mcp-cwd-");
  const before = process.cwd();
  tinifyMock.result.toBuffer.mockImplementation(() => Promise.reject(new Error("boom")));
  try {
    process.chdir(elsewhere);
    const report = await run("tinify_compress", {
      paths: [a, bad, join(dir, "x.txt")],
      output_dir: out,
    });
    expect(report.failures).toHaveLength(2);
    for (const f of report.failures) expect(isAbsolute(f.path)).toBe(true);
    expect(report.warnings.every((w) => !w.startsWith("tinify: "))).toBe(true);
    expect(report.warnings.join("\n")).toContain(join(dir, "x.txt"));
    expect(summaryText(report)).toContain(a);
  } finally {
    process.chdir(before);
    cleanDir(elsewhere);
  }
});

test("a key error stops before any upload: key-rejected", async () => {
  validateKey.mockImplementation(() =>
    Promise.reject(new CliError("API key rejected by Tinify: no", 1, "key-rejected")),
  );
  const report = await run("tinify_compress_in_place", { paths: [image("a.png")] });
  expect(report.status).toBe("failed");
  expect(report.error?.code).toBe("key-rejected");
  expect(uploads()).toBe(0);
});

/** A Jobs whose runner has the test's deps, for tests that drive the queue themselves. */
function queue(overrides: Partial<RunJobDeps> = {}) {
  const runner = compressJobRunner({
    resolveFiles,
    getApiKey,
    setTinifyKey,
    validateKey,
    loadRecord,
    compressFiles,
    imageTimeoutMs: 10_000,
    compressionCount: () => count,
    ...overrides,
  });
  const jobs = new Jobs<CompressParams>(runner, DEFAULT_LIMITS);
  const submit = (paths: string[]) => {
    const params = compressParams("tinify_compress_in_place", { paths });
    return jobs.submit(params, params.dry_run);
  };
  return { jobs, submit };
}
const never = () => new Promise<void>(() => {});

test("a key check that never answers ends at its deadline with key-check-failed", async () => {
  const { jobs, submit } = queue({ validateKey: never, keyCheckTimeoutMs: 50 });
  const job = submit([image("a.png")]);
  await jobs.wait(job, Date.now() + 2000);
  const report = jobs.report(job, 0);
  expect(report.status).toBe("failed");
  expect(report.error?.code).toBe("key-check-failed");
  expect(report.error?.message).toContain("didn't answer");
  expect(report.error?.message).not.toMatch(/--\w/);
  expect(uploads()).toBe(0);
});

test("tinify_stop during a key check that never answers: the job ends stopped, the next runs", async () => {
  // The deadline passes after the stop: the check's late failure is dropped, unheard.
  const { jobs, submit } = queue({ keyCheckTimeoutMs: 300 });
  validateKey.mockImplementationOnce(never);
  const first = submit([image("a.png")]);
  const second = submit([image("b.png")]);
  await until(() => validateKey.mock.calls.length === 1);
  expect(first.status).toBe("running");
  jobs.stop(first.id);
  await jobs.wait(first, Date.now() + 2000);
  expect(first.status).toBe("stopped");
  expect(jobs.report(first, 0).stopped).toEqual({ reason: "stopped", notProcessed: 0 });
  await jobs.wait(second, Date.now() + 2000);
  expect(second.status).toBe("done");
  expect(jobs.report(second, 0).results.map((r) => r.path)).toEqual([join(dir, "b.png")]);
  expect(uploads()).toBe(1);
  await Bun.sleep(400);
});

test("a stopped job's late key read never changes the key the next job set", async () => {
  // As in index.ts: the key goes on the client, which all jobs share.
  setTinifyKey.mockImplementation((key) => {
    tinifyMock.default.key = key;
  });
  const late = Promise.withResolvers<string>();
  getApiKey.mockImplementationOnce(() => late.promise);
  getApiKey.mockImplementationOnce(() => Promise.resolve("next job's key"));
  const { jobs, submit } = queue();
  const first = submit([image("a.png")]);
  const second = submit([image("b.png")]);
  await until(() => getApiKey.mock.calls.length === 1);
  jobs.stop(first.id);
  await jobs.wait(second, Date.now() + 2000);
  expect(second.status).toBe("done");
  expect(tinifyMock.default.key).toBe("next job's key");
  // The stopped job's read answers only now, after the next job set its key.
  late.resolve("stopped job's key");
  await Bun.sleep(20);
  expect(tinifyMock.default.key).toBe("next job's key");
  expect(setTinifyKey.mock.calls.map((c) => c[0])).toEqual(["next job's key"]);
});

test("after a shutdown, a late key read sets no key", async () => {
  const late = Promise.withResolvers<string>();
  getApiKey.mockImplementationOnce(() => late.promise);
  const { jobs, submit } = queue();
  const job = submit([image("a.png")]);
  await until(() => getApiKey.mock.calls.length === 1);
  await jobs.shutdown(1000);
  expect(job.status).toBe("stopped");
  late.resolve("k");
  await Bun.sleep(20);
  expect(setTinifyKey).not.toHaveBeenCalled();
});

test("shutdown during a key check that never answers ends the job at once", async () => {
  let checking = false;
  const { jobs, submit } = queue({
    validateKey: () => {
      checking = true;
      return never();
    },
  });
  const job = submit([image("a.png")]);
  await until(() => checking);
  const t0 = Date.now();
  await jobs.shutdown(3000);
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(job.status).toBe("stopped");
  expect(jobs.report(job, 0).stopped).toEqual({ reason: "shutdown", notProcessed: 0 });
});

/** Waits for `condition`, checking every few milliseconds, for up to 2 seconds. */
async function until(condition: () => boolean): Promise<void> {
  const end = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

test("an unexpected error fails the job as internal", async () => {
  loadRecord.mockImplementation(() => Promise.reject(new Error("disk on fire")));
  const report = await run("tinify_compress_in_place", { paths: [image("a.png")] });
  expect(report.error).toEqual({ code: "internal", message: "disk on fire" });
});

test("compressions this month comes from the client after the job", async () => {
  count = 7;
  const report = await run("tinify_compress_in_place", { paths: [image("a.png")] });
  expect(report.totals).toMatchObject({ compressions_this_month: 7 });
  count = undefined;
  const again = await run("tinify_compress_in_place", { paths: [image("b.png")] });
  expect(again.totals).toMatchObject({ compressions_this_month: null });
});

test("two jobs in a row: the key is read again and the record reloaded for each", async () => {
  getApiKey.mockImplementationOnce(() => Promise.resolve("k1"));
  getApiKey.mockImplementationOnce(() => Promise.resolve("k2"));
  await run("tinify_compress_in_place", { paths: [image("a.png")] });
  await run("tinify_compress_in_place", { paths: [image("b.png")] });
  expect(setTinifyKey.mock.calls.map((c) => c[0])).toEqual(["k1", "k2"]);
  expect(loadRecord).toHaveBeenCalledTimes(2);
  expect(existsSync(join(dir, "a.png"))).toBe(true);
});

test.skipIf(IS_WINDOWS || IS_ROOT)(
  "working in the images' own folder: warnings and the text still carry full paths",
  async () => {
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    const before = process.cwd();
    try {
      process.chdir(dir);
      // No image is left, so the warning about the unreadable folder is all there is.
      const report = await run("tinify_compress", {
        paths: [locked],
        output_dir: join(dir, "out"),
      });
      expect(report.error?.code).toBe("no-images");
      expect(report.warnings.join("\n")).toContain(locked);
      expect(summaryText(report)).toContain(locked);
    } finally {
      process.chdir(before);
      chmodSync(locked, 0o700);
    }
  },
);
