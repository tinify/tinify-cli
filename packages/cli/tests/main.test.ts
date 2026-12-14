import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { CompressOptions } from "@tinify/core/compress";
import { CliError } from "@tinify/core/errors";
import type { ResolvedFile } from "@tinify/core/files";
import type { CompressedRecord } from "@tinify/core/record";

import { type Deps, run } from "../src/index";
import { mockUI, setEnv, silenceConsole } from "./helpers";

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    getApiKey: mock(async () => "fake-key"),
    setApiKey: mock(async () => {}),
    validateKey: mock(async () => {}),
    resolveFiles: mock(async () => ({
      files: [{ filePath: "/abs/a.png", relativePath: "a.png" }],
      failures: [],
    })),
    compressFiles: mock(async () => ({ results: [], failures: [] })),
    register: mock(() => {}),
    createUI: mock(() => mockUI()),
    setTinifyKey: mock(() => {}),
    isTTY: mock(() => false),
    loadRecord: mock(async () => ({}) as CompressedRecord),
    ...overrides,
  };
}

const argv = (...args: string[]) => ["bun", "tinify", ...args];

/** The options run() handed to compressFiles. */
function compressOptions(deps: Deps): CompressOptions {
  return (deps.compressFiles as ReturnType<typeof mock>).mock.calls[0]![1] as CompressOptions;
}

let consoleSpy: ReturnType<typeof silenceConsole>;
beforeEach(() => {
  consoleSpy = silenceConsole();
});
afterEach(() => consoleSpy.restore());

describe("global flags", () => {
  test("--version prints the version and does nothing else", async () => {
    const deps = makeDeps();
    expect(await run(argv("a.png", "--version"), deps)).toBe(0);
    expect(consoleSpy.log.mock.calls[0]![0]).toMatch(/^\d+\.\d+\.\d+/);
    expect(deps.compressFiles).not.toHaveBeenCalled();
  });

  test("`tinify version` prints the version and does nothing else", async () => {
    const deps = makeDeps();
    expect(await run(argv("version"), deps)).toBe(0);
    expect(consoleSpy.log.mock.calls).toEqual([[expect.stringMatching(/^\d+\.\d+\.\d+/)]]);
    expect(deps.compressFiles).not.toHaveBeenCalled();
  });

  test("--help prints usage, including every resize method", async () => {
    expect(await run(argv("--help"), makeDeps())).toBe(0);
    const help = consoleSpy.log.mock.calls[0]![0] as string;
    expect(help).toContain("Compress images");
    expect(help).toContain("--help, -h");
    for (const method of ["fit", "scale", "cover", "thumb"]) expect(help).toContain(method);
    expect(help).toContain("--recompress      Compress images tinify already compressed again");
    expect(help).toContain("--hidden          Include hidden files and folders");
  });

  test("no files → usage CliError", async () => {
    await expect(run(argv(), makeDeps())).rejects.toThrow(
      new CliError("usage: tinify <files...> [options]. See tinify --help"),
    );
  });
});

describe("register", () => {
  test("points to the developers page and needs no key", async () => {
    const deps = makeDeps();
    expect(await run(argv("register"), deps)).toBe(0);
    expect(deps.register).toHaveBeenCalled();
    expect(deps.getApiKey).not.toHaveBeenCalled();
  });

  test("--help mentions register and the developers page", async () => {
    await run(argv("--help"), makeDeps());
    const help = consoleSpy.log.mock.calls[0]![0] as string;
    expect(help).toContain("tinify register");
    expect(help).toContain("https://tinypng.com/developers");
  });
});

describe("config", () => {
  test("without --key → CliError that also explains ./config", async () => {
    const deps = makeDeps();
    await expect(run(argv("config"), deps)).rejects.toThrow("use ./config");
    expect(deps.setApiKey).not.toHaveBeenCalled();
  });

  test("--key saves the key", async () => {
    const deps = makeDeps();
    expect(await run(argv("config", "--key=mykey"), deps)).toBe(0);
    expect(deps.setApiKey).toHaveBeenCalledWith("mykey");
    expect(consoleSpy.log).toHaveBeenCalledWith("API key saved.");
  });
});

describe("argument errors come before any key lookup or file access", () => {
  test.each([
    [["--convert=tiff"], "invalid format: tiff"],
    [["--resize=800x", "--method=stretch"], "invalid method: stretch"],
    [["--method=cover"], "--method requires --resize"],
    [["--resize=abc"], "invalid resize format"],
    [["--resize=800x", "--method=cover"], "needs both width and height"],
    [["--resize=800x600", "--method=scale"], "takes one dimension"],
    [["--output=s3://"], "invalid S3 output"],
    [["--concurrency=0"], "invalid --concurrency: 0"],
    [["--concurrency=-1"], "invalid --concurrency: -1"],
    [["--concurrency=1.5"], "invalid --concurrency: 1.5"],
    [["--concurrency=two"], "invalid --concurrency: two"],
    [["--concurrency="], "invalid --concurrency: "],
    [["--concurrency=61"], "invalid --concurrency: 61. Must be a whole number from 1 to 60"],
    [[`--concurrency=${"9".repeat(400)}`], "Must be a whole number from 1 to 60"],
  ])("%p → %s", async (flags, message) => {
    const deps = makeDeps();
    await expect(run(argv("a.png", ...flags), deps)).rejects.toThrow(message);
    expect(deps.getApiKey).not.toHaveBeenCalled();
    expect(deps.resolveFiles).not.toHaveBeenCalled();
  });
});

describe("compressing", () => {
  test("resolves files, then loads, sets and validates the key, then compresses", async () => {
    const calls: string[] = [];
    const track =
      <T>(name: string, value: T) =>
      async () => {
        calls.push(name);
        return value;
      };
    const deps = makeDeps({
      resolveFiles: mock(
        track("resolveFiles", {
          files: [{ filePath: "/abs/a.png", relativePath: "a.png" }],
          failures: [],
        }),
      ),
      getApiKey: mock(track("getApiKey", "fake-key")),
      validateKey: mock(track("validateKey", undefined)),
      compressFiles: mock(track("compressFiles", { results: [], failures: [] })),
    });

    await run(argv("a.png"), deps);

    expect(calls).toEqual(["resolveFiles", "getApiKey", "validateKey", "compressFiles"]);
    expect(deps.setTinifyKey).toHaveBeenCalledWith("fake-key");
  });

  test("a rejected key stops the run before any upload", async () => {
    const deps = makeDeps({
      validateKey: mock(async () => {
        throw new CliError("API key rejected by Tinify: Credentials are invalid");
      }),
    });
    await expect(run(argv("a.png"), deps)).rejects.toThrow("API key rejected");
    expect(deps.compressFiles).not.toHaveBeenCalled();
  });

  test("--dry-run needs no key and makes no API call", async () => {
    const deps = makeDeps();
    await run(argv("a.png", "--dry-run"), deps);
    expect(deps.getApiKey).not.toHaveBeenCalled();
    expect(deps.validateKey).not.toHaveBeenCalled();
    expect(compressOptions(deps).dryRun).toBe(true);
  });

  test.each([
    [[], { kind: "in-place" }],
    [["--output=out/sub"], { kind: "dir", dir: "out/sub" }],
    [["--output=s3://bucket/path/"], { kind: "s3", bucket: "bucket", key: "path/" }],
  ])("%p → output target %o", async (flags, expected) => {
    const deps = makeDeps();
    await run(argv("a.png", ...flags), deps);
    expect(compressOptions(deps).output).toEqual(expected as never);
  });

  test("--convert and --resize are passed through", async () => {
    const deps = makeDeps();
    await run(argv("a.png", "--convert=webp", "--resize=800x600", "--method=cover"), deps);
    expect(compressOptions(deps)).toMatchObject({
      convert: "webp",
      resize: { method: "cover", width: 800, height: 600 },
    });
  });

  test("--recompress is passed through; without it, it's left out", async () => {
    const deps = makeDeps();
    await run(argv("a.png", "--recompress"), deps);
    expect(compressOptions(deps).recompress).toBe(true);
    const plain = makeDeps();
    await run(argv("a.png"), plain);
    expect(compressOptions(plain).recompress).toBeUndefined();
  });

  test("--concurrency is passed through as a number; without it, it's left out", async () => {
    const deps = makeDeps();
    await run(argv("a.png", "--concurrency=5"), deps);
    expect(compressOptions(deps).concurrency).toBe(5);
    const most = makeDeps();
    await run(argv("a.png", "--concurrency=60"), most);
    expect(compressOptions(most).concurrency).toBe(60);
    const plain = makeDeps();
    await run(argv("a.png"), plain);
    expect(compressOptions(plain).concurrency).toBeUndefined();
  });

  test.each([[[]], [["--dry-run"]]])(
    "%p: the record is loaded once and passed on",
    async (flags) => {
      const record = {} as CompressedRecord;
      const deps = makeDeps({ loadRecord: mock(async () => record) });
      await run(argv("a.png", ...flags), deps);
      expect(deps.loadRecord).toHaveBeenCalledTimes(1);
      expect(compressOptions(deps).record).toBe(record);
    },
  );

  test("a warning about the record goes through the UI", async () => {
    const ui = mockUI();
    const deps = makeDeps({
      createUI: mock(() => ui),
      loadRecord: mock(async (warn: (message: string) => void) => {
        warn("tinify: can't read the record");
        return {} as CompressedRecord;
      }),
    });
    await run(argv("a.png"), deps);
    expect(ui.warn).toHaveBeenCalledWith("tinify: can't read the record");
  });

  test("S3 output: no record is loaded", async () => {
    const deps = makeDeps();
    await run(argv("a.png", "--output=s3://bucket/x/"), deps);
    expect(deps.loadRecord).not.toHaveBeenCalled();
    expect(compressOptions(deps).record).toBeUndefined();
  });

  test("warnings about inputs go through the UI", async () => {
    const ui = mockUI();
    const deps = makeDeps({
      createUI: mock(() => ui),
      resolveFiles: mock(async (_inputs: string[], warn: (m: string) => void) => {
        warn("tinify: unsupported format: notes.txt");
        return { files: [{ filePath: "/abs/a.png", relativePath: "a.png" }], failures: [] };
      }),
    });
    await run(argv("a.png", "notes.txt"), deps);
    expect(deps.resolveFiles).toHaveBeenCalledWith(["a.png", "notes.txt"], expect.any(Function), {
      outputDir: undefined,
      suggestOutput: true,
      hidden: false,
      verbose: expect.any(Function),
    });
    expect(ui.error).toHaveBeenCalledWith("tinify: unsupported format: notes.txt");
  });

  test("input failures from resolveFiles reach compressFiles", async () => {
    const failures = [{ path: "x", message: "can't read this folder (EACCES)" }];
    const deps = makeDeps({
      resolveFiles: mock(async () => ({
        files: [{ filePath: "/abs/a.png", relativePath: "a.png" }],
        failures,
      })),
    });
    await run(argv("a.png", "x.png"), deps);
    expect(deps.compressFiles).toHaveBeenCalledWith(
      [{ filePath: "/abs/a.png", relativePath: "a.png" }],
      expect.objectContaining({ inputFailures: failures }),
    );
  });

  test("the --output folder is passed to resolveFiles", async () => {
    const deps = makeDeps();
    await run(argv("photos", "--output=photos/min"), deps);
    expect(deps.resolveFiles).toHaveBeenCalledWith(["photos"], expect.any(Function), {
      outputDir: "photos/min",
      suggestOutput: false,
      hidden: false,
      verbose: expect.any(Function),
    });
  });

  test.each([
    [[], false],
    [["--hidden"], true],
  ])("--hidden is passed to resolveFiles (%p)", async (flags, hidden) => {
    const deps = makeDeps();
    await run(argv("photos", ...flags), deps);
    expect(deps.resolveFiles).toHaveBeenCalledWith(
      ["photos"],
      expect.any(Function),
      expect.objectContaining({ hidden }),
    );
  });

  test.each([
    ["--json on a TTY", ["--json"], true, "json", {}],
    ["a TTY", [], true, "tui", { progress: true }],
    ["no TTY", [], false, "json", {}],
    ["--no-progress", ["--no-progress"], true, "tui", { progress: false }],
    ["--verbose", ["--verbose"], false, "json", { verbose: true }],
  ])("UI for %s", async (_, flags, tty, mode, uiOptions) => {
    const deps = makeDeps({ isTTY: mock(() => tty) });
    await run(argv("a.png", ...flags), deps);
    expect(deps.createUI).toHaveBeenCalledWith(mode, expect.objectContaining(uiOptions));
  });

  test("exit code 1 when any file failed, 0 otherwise", async () => {
    const failing = makeDeps({
      compressFiles: mock(async () => ({
        results: [],
        failures: [{ path: "a.png", message: "boom" }],
      })),
    });
    expect(await run(argv("a.png"), failing)).toBe(1);
    expect(await run(argv("a.png"), makeDeps())).toBe(0);
  });
});

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const listenerCounts = () => STOP_SIGNALS.map((s) => process.listenerCount(s));

/** A compressFiles that runs `during` with the options run() passed, then succeeds. */
function compressing(during: (options: CompressOptions) => void) {
  return mock(async (_files: ResolvedFile[], options: CompressOptions) => {
    during(options);
    return { results: [], failures: [] };
  });
}

/**
 * Deps whose compressFiles runs `during`, then finishes through the UI it was given,
 * where `finishing` runs with the stop signal that finish received.
 */
function finishingDeps(during: () => void, finishing: (stop: AbortSignal) => void) {
  const ui = mockUI();
  ui.finish = mock(async (_summary, _options, stop?: AbortSignal) => finishing(stop!));
  const summary = { results: [], failures: [] };
  return makeDeps({
    createUI: mock(() => ui),
    compressFiles: mock(async (_files: ResolvedFile[], options: CompressOptions) => {
      during();
      await options.ui.finish(summary, options);
      return summary;
    }),
  });
}

describe("stopping", () => {
  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)("%s while compressing aborts the run, and run() returns %d", async (signal, code) => {
    const deps = makeDeps({
      compressFiles: compressing((options) => {
        expect(options.signal!.aborted).toBe(false);
        process.emit(signal, signal);
        expect(options.signal!.aborted).toBe(true);
      }),
    });
    expect(await run(argv("a.png"), deps)).toBe(code);
  });

  test("a second signal while finishing is ignored", async () => {
    const deps = makeDeps({
      compressFiles: compressing(() => {
        process.emit("SIGINT", "SIGINT");
        process.emit("SIGINT", "SIGINT");
        process.emit("SIGTERM", "SIGTERM");
      }),
    });
    expect(await run(argv("a.png"), deps)).toBe(130);
  });

  test("a stop wins over failed images: the exit code is the signal's", async () => {
    const deps = makeDeps({
      compressFiles: mock(async () => {
        process.emit("SIGTERM", "SIGTERM");
        return {
          results: [],
          failures: [{ path: "a.png", message: "not processed: interrupted" }],
        };
      }),
    });
    expect(await run(argv("a.png"), deps)).toBe(143);
  });

  test("a stop while the final output is written gives it up, and run() returns its code", async () => {
    let listening: number[] = [];
    const deps = finishingDeps(
      () => {},
      (stop) => {
        listening = listenerCounts();
        expect(stop.aborted).toBe(false);
        process.emit("SIGTERM", "SIGTERM");
        expect(stop.aborted).toBe(true);
      },
    );
    const before = listenerCounts();

    expect(await run(argv("a.png"), deps)).toBe(143);
    expect(listening).toEqual(before.map((n) => n + 1)); // still listening while it writes
  });

  test("a stop during the run doesn't give up the output; another one while it's written does", async () => {
    const deps = finishingDeps(
      () => process.emit("SIGINT", "SIGINT"),
      (stop) => {
        expect(stop.aborted).toBe(false);
        process.emit("SIGTERM", "SIGTERM");
        expect(stop.aborted).toBe(true);
      },
    );
    // The first signal decides how tinify ends.
    expect(await run(argv("a.png"), deps)).toBe(130);
  });

  test("no listeners while resolving files; none left after the run, even when it throws", async () => {
    const before = listenerCounts();
    const seen: Record<string, number[]> = {};
    const record =
      <T>(name: string, value: T) =>
      async () => {
        seen[name] = listenerCounts();
        return value;
      };
    const deps = makeDeps({
      resolveFiles: mock(
        record("resolveFiles", {
          files: [{ filePath: "/abs/a.png", relativePath: "a.png" }],
          failures: [],
        }),
      ),
      validateKey: mock(record("validateKey", undefined)),
      compressFiles: mock(record("compressFiles", { results: [], failures: [] })),
    });

    expect(await run(argv("a.png"), deps)).toBe(0);
    expect(seen).toEqual({
      resolveFiles: before,
      validateKey: before,
      compressFiles: before.map((n) => n + 1),
    });
    expect(listenerCounts()).toEqual(before);

    // A rejected promise, and a throw before any promise.
    for (const compressFiles of [
      mock(async () => {
        throw new Error("boom");
      }),
      mock(() => {
        throw new Error("boom");
      }),
    ]) {
      await expect(run(argv("a.png"), makeDeps({ compressFiles }))).rejects.toThrow("boom");
      expect(listenerCounts()).toEqual(before);
    }
  });
});

describe("TINIFY_API_ENDPOINT", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = setEnv({ TINIFY_API_ENDPOINT: "http://127.0.0.1:1" });
  });
  afterEach(() => restore());

  test("an invalid one doesn't stop --version, --help, config or a dry run", async () => {
    expect(await run(argv("--version"), makeDeps())).toBe(0);
    expect(await run(argv("--help"), makeDeps())).toBe(0);
    expect(await run(argv("config", "--key=k"), makeDeps())).toBe(0);
    expect(await run(argv("a.png", "--dry-run"), makeDeps())).toBe(0);
  });

  test("an invalid one fails a real run before the key is used", async () => {
    const deps = makeDeps();
    await expect(run(argv("a.png"), deps)).rejects.toThrow("must be an https:// URL");
    expect(deps.getApiKey).not.toHaveBeenCalled();
    expect(deps.compressFiles).not.toHaveBeenCalled();
  });
});
