import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { dirname, join } from "node:path";

import { clackMock, IS_WINDOWS, resetClackMock, silenceConsole } from "./helpers";

mock.module("@clack/prompts", () => clackMock);

import type { CompressResult, FileFailure, SkippedFile, SkipReason } from "@tinify/core/compress";
import { CliError } from "@tinify/core/errors";
import { parseOutputTarget } from "@tinify/core/output";
import * as writeFile from "@tinify/core/write-file";

import { createUI, formatResultLine, isTTY, summaryMessage } from "../src/ui";

const inPlace = parseOutputTarget(undefined);
const toS3 = parseOutputTarget("s3://bucket/");
const NO_OUTPUT = { size: null, type: null, width: null, height: null };

/** A full path below the current folder, as resolveFiles makes for a relative argument. */
const here = (...parts: string[]) => join(process.cwd(), ...parts);

/** Compressed in place, unless `overrides` says otherwise. */
function makeResult(overrides: Partial<CompressResult> = {}): CompressResult {
  const path = overrides.path ?? here("photo.png");
  return {
    input: { size: 10_000, type: "image/png" },
    output: { size: 4_000, type: "image/png", width: 800, height: 600 },
    path,
    outputPath: path,
    relativePath: "photo.png",
    ...overrides,
  };
}

const sized = (input: number, output: number) => ({
  input: { size: input, type: "image/png" },
  output: { size: output, type: "image/png", width: 800, height: 600 },
});

describe("formatResultLine", () => {
  test("compressed → sizes and savings", () => {
    expect(formatResultLine(makeResult(sized(8_000, 3_000)), { output: inPlace })).toBe(
      "photo.png  8 KB → 3 KB  (63%)",
    );
  });

  test("converted → new name, sizes and savings", () => {
    const r = makeResult({ outputPath: here("photo.webp"), ...sized(10_000, 2_000) });
    expect(formatResultLine(r, { output: inPlace })).toBe(
      "photo.png → photo.webp  10 KB → 2 KB  (80%)",
    );
  });

  test("converted in a subfolder → keeps the folders in the new name", () => {
    // Relative paths use the OS's separator, as resolveFiles makes them.
    const r = makeResult({
      relativePath: join("sub", "photo.png"),
      path: here("site", "sub", "photo.png"),
      outputPath: here("site", "sub", "photo.webp"),
      ...sized(4_096, 1_024),
    });
    expect(formatResultLine(r, { output: inPlace })).toBe(
      `${join("site", "sub", "photo.png")} → ${join("site", "sub", "photo.webp")}  4 KB → 1 KB  (75%)`,
    );
  });

  test("converted into --output → the path it was written to", () => {
    const r = makeResult({
      relativePath: "a.png",
      path: here("site1", "a.png"),
      outputPath: here("out", "a.webp"),
      ...sized(8_000, 3_000),
    });
    expect(formatResultLine(r, { output: parseOutputTarget("out") })).toBe(
      `${join("site1", "a.png")} → ${join("out", "a.webp")}  8 KB → 3 KB  (63%)`,
    );
  });

  test("a.png in two folders → each line names its image from the current folder", () => {
    // `tinify site1 site2`: both are a.png below their folder.
    const lines = ["site1", "site2"].map((folder) =>
      formatResultLine(
        makeResult({ relativePath: "a.png", path: here(folder, "a.png"), ...sized(8_000, 3_000) }),
        { output: inPlace },
      ),
    );
    expect(lines).toEqual([
      `${join("site1", "a.png")}  8 KB → 3 KB  (63%)`,
      `${join("site2", "a.png")}  8 KB → 3 KB  (63%)`,
    ]);
  });

  test("an image outside the current folder → its full path", () => {
    const outside = join(dirname(process.cwd()), "elsewhere", "a.png");
    const r = makeResult({ relativePath: "a.png", path: outside, ...sized(8_000, 3_000) });
    expect(formatResultLine(r, { output: inPlace })).toBe(`${outside}  8 KB → 3 KB  (63%)`);
  });

  test("written to another folder under the same name → no arrow", () => {
    const r = makeResult({ outputPath: "/out/photo.png", ...sized(8_000, 3_000) });
    expect(formatResultLine(r, { output: inPlace })).toBe("photo.png  8 KB → 3 KB  (63%)");
  });

  test("unchanged → 'already as small as Tinify makes it'", () => {
    const r = makeResult({ unchanged: true, output: { ...sized(10_000, 10_000).output } });
    expect(formatResultLine(r, { output: inPlace })).toBe(
      "photo.png  10 KB  (already as small as Tinify makes it)",
    );
  });

  test("S3 → destination URL, no sizes", () => {
    const r = makeResult({ outputPath: "s3://bucket/photo.png", output: NO_OUTPUT });
    expect(formatResultLine(r, { output: toS3 })).toBe("photo.png → s3://bucket/photo.png");
  });

  test("0-byte input → 0% savings instead of NaN", () => {
    expect(formatResultLine(makeResult(sized(0, 0)), { output: inPlace })).toBe(
      "photo.png  0 B → 0 B  (0%)",
    );
  });

  test("no output size outside a dry run → input size only, never 'null B'", () => {
    const line = formatResultLine(makeResult({ output: NO_OUTPUT }), { output: inPlace });
    expect(line).toBe("photo.png  10 KB");
  });

  describe("dry run", () => {
    const dryRun = true;

    test("→ name and input size", () => {
      const r = makeResult({ output: NO_OUTPUT });
      expect(formatResultLine(r, { dryRun, output: inPlace })).toBe("photo.png  10 KB");
    });

    test("converting → the planned name", () => {
      const r = makeResult({ outputPath: here("photo.jxl"), output: NO_OUTPUT });
      expect(formatResultLine(r, { dryRun, output: inPlace })).toBe("photo.png → photo.jxl  10 KB");
    });

    test("--convert=best → says the API picks the format", () => {
      const r = makeResult({ outputPath: null, output: NO_OUTPUT });
      expect(formatResultLine(r, { dryRun, output: inPlace })).toBe(
        "photo.png → (format chosen by Tinify)  10 KB",
      );
    });

    test("S3 → planned URL and input size", () => {
      const r = makeResult({ outputPath: "s3://bucket/photo.png", output: NO_OUTPUT });
      expect(formatResultLine(r, { dryRun, output: toS3 })).toBe(
        "photo.png → s3://bucket/photo.png  10 KB",
      );
    });

    const toWeb = parseOutputTarget("web");
    test("--output folder → the path it would be written to", () => {
      const r = makeResult({
        outputPath: join(process.cwd(), "web", "photo.png"),
        output: NO_OUTPUT,
      });
      expect(formatResultLine(r, { dryRun, output: toWeb })).toBe(
        `photo.png → ${join("web", "photo.png")}  10 KB`,
      );
    });

    test("--output folder and converting → the converted path", () => {
      const r = makeResult({
        outputPath: join(process.cwd(), "web", "photo.webp"),
        output: NO_OUTPUT,
      });
      expect(formatResultLine(r, { dryRun, output: toWeb })).toBe(
        `photo.png → ${join("web", "photo.webp")}  10 KB`,
      );
    });

    test("--output folder and --convert=best → says the API picks the format", () => {
      const r = makeResult({ outputPath: null, output: NO_OUTPUT });
      expect(formatResultLine(r, { dryRun, output: toWeb })).toBe(
        "photo.png → (format chosen by Tinify)  10 KB",
      );
    });
  });
});

describe("summaryMessage", () => {
  test.each([
    [3, { dryRun: true, output: inPlace }, 0, "[DRY RUN] 3 images would be processed"],
    [2, { output: toS3 }, 0, "2 images uploaded"],
    [
      4,
      { output: inPlace, resize: { method: "fit" as const, width: 800 }, convert: "webp" as const },
      0,
      "4 images resized and converted",
    ],
    [1, { output: inPlace, resize: { method: "fit" as const, width: 800 } }, 0, "1 image resized"],
    [5, { output: inPlace, convert: "avif" as const }, 0, "5 images converted"],
    [2, { output: inPlace }, 5_000, "2 images compressed, saved 5 KB total"],
    [1, { output: inPlace }, 1024, "1 image compressed, saved 1 KB total"],
    [0, { output: inPlace }, 0, "0 images compressed, saved 0 B total"],
  ])("%d images, %o → %s", (count, options, saved, expected) => {
    expect(summaryMessage(count, options, saved)).toBe(expected);
  });
});

describe("isTTY", () => {
  let original: typeof process.stdout.isTTY;
  beforeEach(() => {
    original = process.stdout.isTTY;
  });
  afterEach(() => {
    process.stdout.isTTY = original;
  });

  test("follows process.stdout.isTTY, treating undefined as false", () => {
    process.stdout.isTTY = true;
    expect(isTTY()).toBe(true);
    process.stdout.isTTY = undefined as never;
    expect(isTTY()).toBe(false);
  });
});

describe("JSON mode", () => {
  let consoleSpy: ReturnType<typeof silenceConsole>;
  let stdout: ReturnType<typeof spyOn<typeof writeFile, "writeAll">>;
  const failure: FileFailure = { path: "bad.png", message: "boom" };

  beforeEach(() => {
    consoleSpy = silenceConsole();
    stdout = spyOn(writeFile, "writeAll").mockImplementation(async () => {});
  });
  afterEach(() => {
    consoleSpy.restore();
    stdout.mockRestore();
  });

  /** The JSON finish wrote, as one line, to stdout (fd 1) and nowhere else. */
  const printed = () => {
    expect(stdout).toHaveBeenCalledTimes(1);
    const [fd, text] = stdout.mock.calls[0]!;
    expect(fd).toBe(1);
    expect(text).toEndWith("}\n");
    expect(consoleSpy.log).not.toHaveBeenCalled();
    return JSON.parse(text);
  };

  test("prints nothing until finish", () => {
    const ui = createUI("json", { progress: true });
    ui.start(5);
    ui.onFileComplete(makeResult());
    ui.onFileError("foo.png", new Error("bad"));
    expect(stdout).not.toHaveBeenCalled();
    expect(consoleSpy.log).not.toHaveBeenCalled();
  });

  test("finish prints {results} — no failures key when nothing failed", async () => {
    const r = makeResult();
    await createUI("json", { progress: true }).finish(
      { results: [r], failures: [] },
      { output: inPlace },
    );
    expect(printed()).toEqual({ results: [r] });
  });

  test("dry run adds dryRun: true", async () => {
    const r = makeResult();
    await createUI("json", { progress: true }).finish(
      { results: [r], failures: [] },
      { dryRun: true, output: inPlace },
    );
    expect(printed()).toEqual({ dryRun: true, results: [r] });
  });

  test("failures (including files never processed) are printed as given", async () => {
    const skipped = { path: "c.png", message: "not processed: stopped" };
    await createUI("json", { progress: true }).finish(
      { results: [], failures: [failure, skipped] },
      { output: inPlace },
    );
    expect(printed()).toEqual({ results: [], failures: [failure, skipped] });
  });

  test("skipped is printed after results, only when something was skipped", async () => {
    const skip = {
      path: "/abs/a.png",
      outputPath: "/abs/out/a.png",
      reason: "result-exists" as const,
    };
    await createUI("json", { progress: true }).finish(
      { results: [], failures: [], skipped: [skip] },
      { output: inPlace },
    );
    const json = printed();
    expect(json).toEqual({ results: [], skipped: [skip] });
    expect(Object.keys(json)).toEqual(["results", "skipped"]);
  });

  test("--verbose adds the log, only when there is one", async () => {
    const ui = createUI("json", { progress: true, verbose: true });
    ui.verbose("uploading foo");
    ui.verbose("done");
    await ui.finish({ results: [], failures: [] }, { output: inPlace });
    expect(printed().log).toEqual(["uploading foo", "done"]);

    stdout.mockClear();
    await createUI("json", { progress: true, verbose: true }).finish(
      { results: [], failures: [] },
      { output: inPlace },
    );
    expect(printed()).not.toHaveProperty("log");
  });

  test("without --verbose, verbose messages are dropped", async () => {
    const ui = createUI("json", { progress: true });
    ui.verbose("should not appear");
    await ui.finish({ results: [], failures: [] }, { output: inPlace });
    expect(printed()).not.toHaveProperty("log");
  });

  test("JSON finish: the stop message goes to stderr, the JSON is unchanged", async () => {
    const skipped = { path: "c.png", message: "not processed: interrupted" };
    await createUI("json", { progress: true }).finish(
      { results: [], failures: [skipped], stopped: { reason: "interrupted", notProcessed: 1 } },
      { output: inPlace },
    );
    expect(consoleSpy.error.mock.calls).toEqual([
      ["tinify: interrupted. Stopped; 1 file(s) not processed."],
    ]);
    expect(consoleSpy.error.mock.invocationCallOrder[0]).toBeLessThan(
      stdout.mock.invocationCallOrder[0]!,
    );
    expect(printed()).toEqual({ results: [], failures: [skipped] });
  });

  test("finish hands its stop signal to the writer", async () => {
    const stop = new AbortController().signal;
    await createUI("json", { progress: true }).finish(
      { results: [], failures: [] },
      { output: inPlace },
      stop,
    );
    expect(stdout.mock.calls[0]![2]).toBe(stop);
  });

  test("JSON that can't be written (a full disk) is an error: tinify then exits 1", async () => {
    stdout.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }),
      ),
    );
    const finishing = createUI("json", { progress: true }).finish(
      { results: [], failures: [] },
      { output: inPlace },
    );
    const err = await finishing.catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err.exitCode).toBe(1);
    expect(err.message).toBe("couldn't write the results: ENOSPC: no space left on device, write");
  });

  test("error writes to stderr", () => {
    createUI("json", { progress: true }).error("something broke");
    expect(consoleSpy.error.mock.calls).toEqual([["something broke"]]);
  });

  test("warn goes to stderr", () => {
    createUI("json", { progress: true }).warn("careful");
    expect(consoleSpy.error).toHaveBeenCalledWith("careful");
  });
});

/** The progress bar's own signal listener, and one registered before the bar (tinify's). */
const barOwn = () => {};
const ours = () => {};
/** The progress bar's keypress listener: clack's calls process.exit(0) on Ctrl-C. */
const barKeys = () => {};

/** Gives process.stdin a terminal's isRaw and setRawMode until `restore()`. */
function fakeTerminalStdin() {
  const stdin = process.stdin as unknown as Record<string, unknown>;
  const saved = ["isRaw", "setRawMode"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(stdin, key)] as const,
  );
  let raw = false;
  const setRawMode = mock((mode: boolean) => {
    raw = mode;
    return stdin;
  });
  Object.defineProperty(stdin, "isRaw", { configurable: true, get: () => raw });
  Object.defineProperty(stdin, "setRawMode", { configurable: true, value: setRawMode });
  return {
    setRawMode,
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(stdin, key, descriptor);
        else delete stdin[key];
      }
    },
  };
}

describe("TUI mode", () => {
  const bar = { start: mock(() => {}), advance: mock(() => {}), stop: mock(() => {}) };

  beforeEach(() => {
    resetClackMock();
    for (const fn of Object.values(bar)) fn.mockClear();
    clackMock.progress.mockImplementation(() => bar);
  });

  test("start shows a progress bar sized to the file count", () => {
    createUI("tui", { progress: true }).start(7);
    expect(clackMock.progress).toHaveBeenCalledWith({ max: 7 });
    expect(bar.start).toHaveBeenCalledWith("Compressing...");
  });

  /** Makes the next bar's start() run `onStart`, as clack's adds its own listeners. */
  function barStartDoes(onStart: () => void) {
    clackMock.progress.mockImplementationOnce(() => ({ ...bar, start: mock(onStart) }));
  }
  test("TUI start removes the progress bar's own Ctrl-C handling", () => {
    process.on("SIGINT", ours);
    process.on("SIGTERM", ours);
    barStartDoes(() => {
      process.on("SIGINT", barOwn);
      process.on("SIGTERM", barOwn);
    });
    try {
      createUI("tui", { progress: true }).start(3);
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        expect(process.listeners(signal)).not.toContain(barOwn);
        expect(process.listeners(signal)).toContain(ours);
      }
    } finally {
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        process.removeListener(signal, barOwn);
        process.removeListener(signal, ours);
      }
    }
  });

  // On Windows, process.kill ends the process: it can't send itself a signal.
  test.skipIf(IS_WINDOWS)(
    "after TUI start, a real SIGINT still reaches the remaining listener",
    async () => {
      // Bun resets the OS handler when any SIGINT listener is removed, even with others
      // left: without re-arming, this SIGINT would kill the test process (exit 130).
      const reached = Promise.withResolvers<void>();
      const remaining = mock(() => reached.resolve());
      process.on("SIGINT", remaining);
      barStartDoes(() => process.on("SIGINT", barOwn));
      try {
        createUI("tui", { progress: true }).start(3);
        process.kill(process.pid, "SIGINT");
        await reached.promise;
        expect(remaining).toHaveBeenCalledTimes(1);
      } finally {
        process.removeListener("SIGINT", barOwn);
        process.removeListener("SIGINT", remaining);
      }
    },
  );

  test("TUI start gives Ctrl-C back to the terminal: normal mode, no keypress handling", () => {
    // In raw mode, Ctrl-C is a key, not SIGINT, and the bar's keypress listener exits at once.
    const stdin = fakeTerminalStdin();
    barStartDoes(() => {
      process.stdin.on("keypress", barKeys);
      process.stdin.setRawMode(true);
    });
    try {
      createUI("tui", { progress: true }).start(3);
      expect(process.stdin.isRaw).toBe(false);
      expect(process.stdin.listeners("keypress")).not.toContain(barKeys);
    } finally {
      process.stdin.removeListener("keypress", barKeys);
      stdin.restore();
    }
  });

  test("TUI start leaves a terminal the bar didn't switch to raw mode alone", () => {
    const stdin = fakeTerminalStdin();
    try {
      createUI("tui", { progress: true }).start(3);
      expect(stdin.setRawMode).not.toHaveBeenCalled();
    } finally {
      stdin.restore();
    }
  });

  test("--no-progress → no bar, and completing files is still fine", () => {
    const ui = createUI("tui", { progress: false });
    ui.start(3);
    ui.onFileComplete(makeResult());
    expect(clackMock.progress).not.toHaveBeenCalled();
  });

  test("--verbose → no progress bar", () => {
    createUI("tui", { progress: true, verbose: true }).start(3);
    expect(clackMock.progress).not.toHaveBeenCalled();
  });

  test("completed, failed and skipped files all advance the bar, named from the current folder", () => {
    const ui = createUI("tui", { progress: true });
    ui.start(3);
    ui.onFileComplete(makeResult({ relativePath: "a.png", path: here("site1", "a.png") }));
    ui.onFileError(here("site2", "b.png"), new Error("boom"));
    ui.onFileSkipped({
      path: here("site3", "c.png"),
      outputPath: here("site3", "c.webp"),
      reason: "result-exists",
    });
    expect(bar.advance).toHaveBeenCalledWith(1, join("site1", "a.png"));
    expect(bar.advance).toHaveBeenCalledWith(1, join("site2", "b.png"));
    expect(bar.advance).toHaveBeenCalledWith(1, join("site3", "c.png"));
  });

  test("a file error while the bar is shown is printed after the bar stops", async () => {
    const ui = createUI("tui", { progress: true });
    ui.start(2);
    ui.onFileError("bad.png", new Error("boom"));
    expect(clackMock.log.error).not.toHaveBeenCalled();
    await ui.finish(
      { results: [], failures: [{ path: "bad.png", message: "boom" }] },
      { output: { kind: "in-place" } },
    );
    expect(clackMock.log.error).toHaveBeenCalledWith("tinify: bad.png: boom");
    expect(bar.stop.mock.invocationCallOrder[0]).toBeLessThan(
      clackMock.log.error.mock.invocationCallOrder[0]!,
    );
  });

  test("a held file error comes before the stop message", async () => {
    const ui = createUI("tui", { progress: true });
    ui.start(2);
    ui.onFileError("bad.png", new Error("boom"));
    await ui.finish(
      {
        results: [],
        failures: [failureOf("bad.png"), { path: "b.png", message: "not processed: interrupted" }],
        stopped: { reason: "interrupted", notProcessed: 1 },
      },
      { output: inPlace },
    );
    expect(clackMock.log.error).toHaveBeenCalledTimes(2);
    expect(clackMock.log.error).toHaveBeenNthCalledWith(1, "tinify: bad.png: boom");
    expect(clackMock.log.error).toHaveBeenNthCalledWith(
      2,
      "tinify: interrupted. Stopped; 1 file(s) not processed.",
    );
  });

  test("--no-progress → a file error is printed at once", () => {
    createUI("tui", { progress: false }).onFileError("bad.png", new Error("boom"));
    expect(clackMock.log.error).toHaveBeenCalledWith("tinify: bad.png: boom");
  });

  test("a file error names the image from the current folder", () => {
    createUI("tui", { progress: false }).onFileError(here("site1", "b.png"), new Error("boom"));
    expect(clackMock.log.error).toHaveBeenCalledWith(`tinify: ${join("site1", "b.png")}: boom`);
  });

  test("finish stops the bar, lists results, and totals the savings", () => {
    const ui = createUI("tui", { progress: true });
    ui.start(2);
    const a = makeResult({ relativePath: "a.png", path: here("a.png"), ...sized(1_000, 400) });
    const b = makeResult({ relativePath: "b.png", path: here("b.png"), ...sized(3_000, 1_000) });
    ui.finish({ results: [a, b], failures: [] }, { output: inPlace });

    expect(bar.stop).toHaveBeenCalled();
    expect(clackMock.log.info).toHaveBeenCalledWith(
      "a.png  1000 B → 400 B  (60%)\nb.png  3 KB → 1000 B  (67%)",
    );
    // (1000 - 400) + (3000 - 1000) = 2600 B
    expect(clackMock.log.success).toHaveBeenCalledWith("2 images compressed, saved 3 KB total");
    expect(clackMock.log.warn).not.toHaveBeenCalled();
  });

  test("TUI finish: the stop message comes after the bar stops", () => {
    const ui = createUI("tui", { progress: true });
    ui.start(3);
    ui.finish(
      {
        results: [makeResult()],
        failures: [failureOf("b.png"), failureOf("c.png")],
        stopped: { reason: "interrupted", notProcessed: 2 },
      },
      { output: inPlace },
    );

    expect(clackMock.log.error).toHaveBeenCalledTimes(1);
    expect(clackMock.log.error).toHaveBeenCalledWith(
      "tinify: interrupted. Stopped; 2 file(s) not processed.",
    );
    const [stopped] = clackMock.log.error.mock.invocationCallOrder;
    expect(bar.stop.mock.invocationCallOrder[0]).toBeLessThan(stopped!);
    expect(stopped).toBeLessThan(clackMock.log.info.mock.invocationCallOrder[0]!);
  });

  test("finish reports how many files failed", () => {
    createUI("tui", { progress: false }).finish(
      { results: [], failures: [failureOf("a.png"), failureOf("b.png")] },
      { output: inPlace },
    );
    expect(clackMock.log.warn).toHaveBeenCalledWith("2 files failed");
    expect(clackMock.log.info).not.toHaveBeenCalled();
  });

  test("a skip advances the bar and prints no line of its own", () => {
    const ui = createUI("tui", { progress: true });
    ui.start(1);
    ui.onFileSkipped(skipOf(here("a.png"), "result-exists"));
    expect(bar.advance).toHaveBeenCalledWith(1, "a.png");
    for (const fn of Object.values(clackMock.log)) expect(fn).not.toHaveBeenCalled();
  });

  test("an ambiguous pair warns once, after the bar stops", async () => {
    const ui = createUI("tui", { progress: true });
    ui.start(2);
    const a = skipOf(here("a.png"), "ambiguous", { of: here("a.webp") });
    const b = skipOf(here("a.webp"), "ambiguous", { of: here("a.png") });
    ui.onFileSkipped(a);
    ui.onFileSkipped(b);
    expect(clackMock.log.warn).not.toHaveBeenCalled();
    await ui.finish({ results: [], failures: [], skipped: [a, b] }, { output: inPlace });
    expect(clackMock.log.warn).toHaveBeenCalledTimes(1);
    expect(clackMock.log.warn).toHaveBeenCalledWith(
      "tinify: a.png and a.webp: skipped as ambiguous: under --convert=best either could be the other's result. Delete the one that is, or rename one.",
    );
    expect(bar.stop.mock.invocationCallOrder[0]).toBeLessThan(
      clackMock.log.warn.mock.invocationCallOrder[0]!,
    );
  });

  test("--no-progress: the ambiguous warning prints at once", () => {
    createUI("tui", { progress: false }).onFileSkipped(
      skipOf(here("a.png"), "ambiguous", { of: here("a.webp") }),
    );
    expect(clackMock.log.warn).toHaveBeenCalledTimes(1);
  });

  test("held errors and warnings print in the order they came", async () => {
    const ui = createUI("tui", { progress: true });
    ui.start(2);
    ui.onFileError("bad.png", new Error("boom"));
    ui.warn("careful");
    expect(clackMock.log.warn).not.toHaveBeenCalled();
    expect(clackMock.log.error).not.toHaveBeenCalled();
    await ui.finish({ results: [], failures: [failureOf("bad.png")] }, { output: inPlace });
    const [stopped] = bar.stop.mock.invocationCallOrder;
    const [errored] = clackMock.log.error.mock.invocationCallOrder;
    const [warned] = clackMock.log.warn.mock.invocationCallOrder;
    expect(stopped).toBeLessThan(errored!);
    expect(errored).toBeLessThan(warned!);
  });

  test("finish counts skips per reason, after the compressed line", async () => {
    const skipped = [
      skipOf(here("a.png"), "already-compressed"),
      skipOf(here("b.png"), "already-compressed"),
      skipOf(here("c.png"), "result-exists"),
      skipOf(here("d.png"), "result-of-input", { of: here("x.png") }),
      skipOf(here("e.png"), "ambiguous", { of: here("e.webp") }),
    ];
    await createUI("tui", { progress: false }).finish(
      { results: [makeResult()], failures: [failureOf("f.png")], skipped },
      { output: inPlace },
    );
    const success = clackMock.log.success.mock.invocationCallOrder[0]!;
    const after = (clackMock.log.info.mock.calls as unknown[][]).filter(
      (_, i) => clackMock.log.info.mock.invocationCallOrder[i]! > success,
    );
    expect(after).toEqual([
      ["2 skipped: already compressed (--recompress to redo)"],
      ["1 skipped: result already exists (delete it to redo)"],
      ["1 skipped: the result of another image"],
      ["1 skipped: ambiguous (see the warnings above)"],
    ]);
    const failed = clackMock.log.warn.mock.invocationCallOrder.at(-1)!;
    expect(clackMock.log.warn).toHaveBeenLastCalledWith("1 file failed");
    expect(Math.max(...clackMock.log.info.mock.invocationCallOrder)).toBeLessThan(failed);
  });

  test.each([
    [false, "2 copied to out: already compressed (--recompress to redo)"],
    [true, "2 would be copied to out: already compressed (--recompress to redo)"],
  ])(
    "with --output, images already compressed are copied, and the summary says so (dry run: %p)",
    async (dryRun, line) => {
      const skipped = [
        skipOf(here("a.png"), "already-compressed", { outputPath: here("out", "a.png") }),
        skipOf(here("b.png"), "already-compressed", { outputPath: here("out", "b.png") }),
        skipOf(here("c.png"), "result-exists", { outputPath: here("out", "c.png") }),
      ];
      await createUI("tui", { progress: false }).finish(
        { results: [], failures: [failureOf("f.png")], skipped },
        { output: parseOutputTarget("out"), dryRun },
      );
      expect(clackMock.log.info.mock.calls as unknown[][]).toEqual([
        [line],
        ["1 skipped: result already exists (delete it to redo)"],
      ]);
    },
  );

  test.each([
    ["only copies", 0, "Nothing to compress"],
    ["copies and a skip", 1, "1 image skipped, nothing to compress"],
  ])("%s: copies aren't counted as skipped", async (_, existing, headline) => {
    const copy = (name: string) =>
      skipOf(here(name), "already-compressed", { outputPath: here("out", name) });
    const skipped = [copy("a.png"), copy("b.png")];
    if (existing) skipped.push(skipOf(here("c.png"), "result-exists"));
    await createUI("tui", { progress: false }).finish(
      { results: [], failures: [], skipped },
      { output: parseOutputTarget("out") },
    );
    expect(clackMock.log.success).toHaveBeenCalledWith(headline);
    expect(clackMock.log.info).toHaveBeenCalledWith(
      "2 copied to out: already compressed (--recompress to redo)",
    );
  });

  test.each([
    [1, "1 image skipped, nothing to compress"],
    [3, "3 images skipped, nothing to compress"],
  ])("only skips (%p): says so instead of 0 images compressed", async (n, line) => {
    const skipped = Array.from({ length: n }, (_, i) => skipOf(here(`${i}.png`), "result-exists"));
    await createUI("tui", { progress: false }).finish(
      { results: [], failures: [], skipped },
      { output: inPlace },
    );
    expect(clackMock.log.success).toHaveBeenCalledWith(line);
  });

  test("dry run → summary as a step, not a success", () => {
    createUI("tui", { progress: false }).finish(
      { results: [makeResult({ output: NO_OUTPUT })], failures: [] },
      { dryRun: true, output: inPlace },
    );
    expect(clackMock.log.step).toHaveBeenCalledWith("[DRY RUN] 1 image would be processed");
    expect(clackMock.log.success).not.toHaveBeenCalled();
  });

  test("error → clack.log.error; verbose → stderr only with --verbose", () => {
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      createUI("tui", { progress: true }).error("bad thing");
      expect(clackMock.log.error).toHaveBeenCalledWith("bad thing");

      createUI("tui", { progress: true }).verbose("quiet");
      createUI("tui", { progress: true, verbose: true }).verbose("loud");
      expect(errSpy.mock.calls).toEqual([["loud"]]);
    } finally {
      errSpy.mockRestore();
    }
  });
});

function skipOf(path: string, reason: SkipReason, extra: Partial<SkippedFile> = {}): SkippedFile {
  return { path, outputPath: path, reason, ...extra };
}

function failureOf(path: string): FileFailure {
  return { path, message: "boom" };
}
