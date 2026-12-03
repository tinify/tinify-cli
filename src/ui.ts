import { basename } from "node:path";

import * as clack from "@clack/prompts";

import { formatBytes } from "./bytes";
import {
  type CompressOptions,
  type CompressResult,
  type CompressSummary,
  isCopy,
  type SkippedFile,
  type SkipReason,
} from "./compress";
import { CliError } from "./errors";
import { displayPath } from "./files";
import { writeAll } from "./write-file";

type SummaryOptions = Pick<CompressOptions, "dryRun" | "output" | "convert" | "resize">;
type LineOptions = Pick<CompressOptions, "dryRun" | "output">;

export interface UI {
  start(fileCount: number): void;
  onFileComplete(result: CompressResult): void;
  /** `filePath` is in full, as in the failure. */
  onFileError(filePath: string, error: Error): void;
  /** An image left as it is, decided before its upload. */
  onFileSkipped(skip: SkippedFile): void;
  /**
   * Shows the summary, written whole before it resolves, unless `stop` is aborted
   * meanwhile: tinify is being stopped, so what isn't written yet is given up.
   */
  finish(summary: CompressSummary, options: SummaryOptions, stop?: AbortSignal): Promise<void>;
  error(message: string): void;
  warn(message: string): void;
  verbose(message: string): void;
}

export function isTTY(): boolean {
  return !!process.stdout.isTTY;
}

function savings(inputSize: number, outputSize: number): number {
  if (!inputSize) return 0;
  return ((inputSize - outputSize) / inputSize) * 100;
}

/** Where the result went, when converting renamed it. */
function renamedTo(r: CompressResult): string | undefined {
  if (r.outputPath === null || basename(r.outputPath) === basename(r.path)) return undefined;
  return displayPath(r.outputPath);
}

export function formatResultLine(r: CompressResult, options: LineOptions): string {
  const name = displayPath(r.path);
  if (options.output.kind === "s3") {
    const line = `${name} → ${r.outputPath}`;
    return options.dryRun ? `${line}  ${formatBytes(r.input.size)}` : line;
  }
  if (options.dryRun) {
    // With --output, the result goes to a folder: show the path it would be written to.
    const to =
      options.output.kind === "dir" && r.outputPath !== null
        ? displayPath(r.outputPath)
        : renamedTo(r);
    const dest = r.outputPath === null ? " → (format chosen by Tinify)" : arrow(to);
    return `${name}${dest}  ${formatBytes(r.input.size)}`;
  }
  if (r.unchanged) {
    return `${name}  ${formatBytes(r.input.size)}  (already as small as Tinify makes it)`;
  }
  const sizes =
    r.output.size === null
      ? formatBytes(r.input.size)
      : `${formatBytes(r.input.size)} → ${formatBytes(r.output.size)}  (${Math.round(savings(r.input.size, r.output.size))}%)`;
  return `${name}${arrow(renamedTo(r))}  ${sizes}`;
}

function arrow(to: string | undefined): string {
  return to === undefined ? "" : ` → ${to}`;
}

export function summaryMessage(count: number, options: SummaryOptions, savedBytes: number): string {
  const img = count === 1 ? "image" : "images";
  if (options.dryRun) return `[DRY RUN] ${count} ${img} would be processed`;
  if (options.output.kind === "s3") return `${count} ${img} uploaded`;
  if (options.resize && options.convert) return `${count} ${img} resized and converted`;
  if (options.resize) return `${count} ${img} resized`;
  if (options.convert) return `${count} ${img} converted`;
  return `${count} ${img} compressed, saved ${formatBytes(savedBytes)} total`;
}

/** Why the run stopped with images left, and how many. */
function stopMessage({ reason, notProcessed }: NonNullable<CompressSummary["stopped"]>): string {
  return `tinify: ${reason}. Stopped; ${notProcessed} file(s) not processed.`;
}

function createJsonUI(isVerbose: boolean): UI {
  const log: string[] = [];
  return {
    start() {},
    onFileComplete() {},
    onFileError() {},
    onFileSkipped() {},
    async finish({ results, failures, skipped = [], stopped }, options, stop) {
      if (stopped) console.error(stopMessage(stopped));
      // One shape always: scripts pipe to `.results[]` without caring whether a
      // file failed, --verbose was passed, or this was a dry run. Written whole before
      // finish resolves: main exits right after.
      const json = JSON.stringify({
        ...(options.dryRun ? { dryRun: true } : {}),
        results,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(isVerbose && log.length > 0 ? { log } : {}),
        ...(failures.length > 0 ? { failures } : {}),
      });
      // Every image is written by now; only the report of them is lost.
      await writeAll(1, `${json}\n`, stop).catch((err: Error) => {
        throw new CliError(`couldn't write the results: ${err.message}`);
      });
    },
    error(message) {
      console.error(message);
    },
    warn(message) {
      console.error(message);
    },
    verbose(message) {
      if (isVerbose) log.push(message);
    },
  };
}

/**
 * Runs `start`, then undoes the progress bar's own handling of Ctrl-C, so that
 * tinify's stops the run (listenForStops in index.ts):
 * - The bar's SIGINT and SIGTERM listeners print "Canceled" and let the run carry on.
 * - The bar puts a terminal in raw mode, where Ctrl-C is a key and sends no SIGINT, and
 *   its keypress listener then calls process.exit(0), without waiting for the writes
 *   in progress. Back in normal mode, the terminal sends SIGINT for Ctrl-C again. Leaving
 *   raw mode now, while the terminal is open, also makes the bar's own switch back a
 *   no-op: once the terminal is closed, that switch fails (EIO) and crashes tinify.
 */
function withoutBarStopHandling(start: () => void): void {
  const before = (["SIGINT", "SIGTERM"] as const).map((signal) => ({
    signal,
    listeners: process.listeners(signal),
  }));
  const keyListeners = process.stdin.listeners("keypress");
  const wasRaw = process.stdin.isRaw;
  start();
  for (const listener of process.stdin.listeners("keypress")) {
    if (!keyListeners.includes(listener)) process.stdin.removeListener("keypress", listener);
  }
  if (process.stdin.isRaw && !wasRaw) process.stdin.setRawMode(false);
  for (const { signal, listeners } of before) {
    const added = process.listeners(signal).filter((l) => !listeners.includes(l));
    if (added.length === 0) continue;
    for (const listener of added) process.removeListener(signal, listener);
    // Bun (1.3.10) resets the OS handler when any listener is removed, even with others
    // left, so the next signal would kill the process. Adding them back, in order,
    // installs it again.
    for (const listener of process.listeners(signal)) {
      process.removeListener(signal, listener);
      process.on(signal, listener as NodeJS.SignalsListener);
    }
  }
}

const ALREADY_COMPRESSED = "already compressed (--recompress to redo)";

const SKIP_SUMMARY: [SkipReason, string][] = [
  ["already-compressed", ALREADY_COMPRESSED],
  ["result-exists", "result already exists (delete it to redo)"],
  ["result-of-input", "the result of another image"],
  ["ambiguous", "ambiguous (see the warnings above)"],
];

function createTuiUI(showProgress: boolean, isVerbose: boolean): UI {
  let bar: ReturnType<typeof clack.progress> | null = null;
  // Error and warning lines printed while the bar draws would land inside it, and its
  // next frame would draw over them: they wait until it stops.
  const held: { level: "error" | "warn"; line: string }[] = [];
  const hold = (level: "error" | "warn", line: string) => {
    if (bar) held.push({ level, line });
    else clack.log[level](line);
  };
  const warnedPairs = new Set<string>();

  return {
    start(fileCount) {
      if (showProgress) {
        const progress = clack.progress({ max: fileCount });
        withoutBarStopHandling(() => progress.start("Compressing..."));
        bar = progress;
      }
    },
    onFileComplete(result) {
      bar?.advance(1, displayPath(result.path));
    },
    onFileError(filePath, err) {
      const shown = displayPath(filePath);
      const line = `tinify: ${shown}: ${err.message}`;
      bar?.advance(1, shown);
      hold("error", line);
    },
    onFileSkipped(skip) {
      bar?.advance(1, displayPath(skip.path));
      if (skip.reason !== "ambiguous" || skip.of === undefined) return;
      // Both images of the pair are skipped: warn once, for the first.
      const key = [skip.path, skip.of].toSorted().join("\0");
      if (warnedPairs.has(key)) return;
      warnedPairs.add(key);
      hold(
        "warn",
        `tinify: ${displayPath(skip.path)} and ${displayPath(skip.of)}: skipped as ambiguous: under --convert=best either could be the other's result. Delete the one that is, or rename one.`,
      );
    },
    async finish({ results, failures, skipped = [], stopped }, options) {
      if (bar) {
        bar.stop();
        bar = null;
      }
      for (const { level, line } of held.splice(0)) clack.log[level](line);
      if (stopped) clack.log.error(stopMessage(stopped));

      let saved = 0;
      for (const r of results) {
        if (r.output.size !== null) saved += r.input.size - r.output.size;
      }

      if (results.length > 0) {
        clack.log.info(results.map((r) => formatResultLine(r, options)).join("\n"));
      }

      const copies = skipped.filter(isCopy).length;
      const skips = skipped.length - copies;
      const onlySkips =
        !options.dryRun && results.length === 0 && failures.length === 0 && skipped.length > 0;
      let msg = summaryMessage(results.length, options, saved);
      if (onlySkips && skips === 0) msg = "Nothing to compress";
      else if (onlySkips)
        msg = `${skips} ${skips === 1 ? "image" : "images"} skipped, nothing to compress`;
      if (options.dryRun) clack.log.step(msg);
      else clack.log.success(msg);
      if (copies > 0) {
        const copied = options.dryRun ? "would be copied" : "copied";
        const to = options.output.kind === "dir" ? ` to ${displayPath(options.output.dir)}` : "";
        clack.log.info(`${copies} ${copied}${to}: ${ALREADY_COMPRESSED}`);
      }
      for (const [reason, text] of SKIP_SUMMARY) {
        const n = skipped.filter((s) => s.reason === reason && !isCopy(s)).length;
        if (n > 0) clack.log.info(`${n} skipped: ${text}`);
      }
      if (failures.length > 0) {
        clack.log.warn(`${failures.length} file${failures.length === 1 ? "" : "s"} failed`);
      }
    },
    error(message) {
      clack.log.error(message);
    },
    warn(message) {
      hold("warn", message);
    },
    verbose(message) {
      if (isVerbose) console.error(message);
    },
  };
}

export function createUI(
  mode: "json" | "tui",
  options: { progress: boolean; verbose?: boolean },
): UI {
  if (mode === "json") return createJsonUI(!!options.verbose);
  // --verbose lines print as they happen, which the bar would draw over.
  return createTuiUI(options.progress && !options.verbose, !!options.verbose);
}
