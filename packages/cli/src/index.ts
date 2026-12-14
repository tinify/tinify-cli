import { constants } from "node:os";
import { parseArgs as parseArgv } from "node:util";

import {
  type CompressOptions,
  type CompressSummary,
  compressFiles,
  type UI,
} from "@tinify/core/compress";
import { getApiKey, setApiKey } from "@tinify/core/config";
import { setApiEndpoint } from "@tinify/core/endpoint";
import { CliError } from "@tinify/core/errors";
import { resolveFiles } from "@tinify/core/files";
import { CONVERT_FORMATS, CONVERT_HELP, isConvertFormat } from "@tinify/core/formats";
import { parseOutputTarget } from "@tinify/core/output";
import { type CompressedRecord, loadRecord } from "@tinify/core/record";
import { buildResizeOptions, RESIZE_HELP } from "@tinify/core/resize";
import tinify from "tinify";

import pkg from "../package.json";
import { register } from "./register";
import { createUI, isTTY } from "./ui";

const HELP = `tinify — Compress images using the Tinify API

Usage:
  tinify <files...>                Compress images in place
  tinify <directory>               Compress all images in a directory
  tinify <files> --convert=<fmt>   Convert image format
  tinify version                   Show version

Formats:
${CONVERT_HELP}

Resize:
  --resize=WxH        Resize within width and height
  --resize=Wx         Scale to width
  --resize=xH         Scale to height
  --method=<method>   How to resize (needs --resize):
${RESIZE_HELP}

Options:
  --convert=<fmt>   Convert to format (see above)
  --output=<path>   Output directory or s3://bucket/path/
  --recompress      Compress images tinify already compressed again
  --hidden          Include hidden files and folders when walking a folder
  --concurrency=<n> Images to compress at once, 1 to 60 (default 2)
  --dry-run         Show what would be done, without an API key or API calls
  --json            Force JSON output (default in non-TTY)
  --no-progress     Disable progress bar
  --verbose, -v     Show each step as it happens, without the progress bar
  --version, -V     Show version
  --help, -h        Show this help
  --                Treat everything after this as a file

S3 Upload:
  tinify <files> --output=s3://bucket/path/
  Requires AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY env vars.
  Optional: AWS_REGION (defaults to us-east-1)

Config:
  tinify register              Get a key at https://tinypng.com/developers
  tinify config --key=<key>    Save the key
  export TINIFY_API_KEY=<key>  Or set it in the environment
`;

type Command = "compress" | "config" | "register" | "version";

/** Every option. util.parseArgs rejects any other, a value on a flag, and a missing value. */
const OPTIONS = {
  convert: { type: "string" },
  output: { type: "string" },
  resize: { type: "string" },
  method: { type: "string" },
  concurrency: { type: "string" },
  key: { type: "string" },
  json: { type: "boolean", default: false },
  "no-progress": { type: "boolean", default: false },
  "dry-run": { type: "boolean", default: false },
  recompress: { type: "boolean", default: false },
  hidden: { type: "boolean", default: false },
  verbose: { type: "boolean", short: "v", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "V", default: false },
} as const;

function isCommand(word: string): word is Exclude<Command, "compress"> {
  return word === "config" || word === "register" || word === "version";
}

function parseOptions(args: string[]) {
  try {
    return parseArgv({
      args,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch (err) {
    // ERR_PARSE_ARGS_*: an unknown option, or a value missing or where none belongs.
    if ((err as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliError((err as Error).message);
    }
    throw err;
  }
}

/** The subcommand, the file arguments, and util.parseArgs' values, keyed by option name. */
export type ParsedArgs = ReturnType<typeof parseArgs>;

export function parseArgs(argv: string[]) {
  const { values, positionals, tokens } = parseOptions(argv.slice(2));

  // A subcommand is only recognised as the first word, and not after "--", so it can't
  // swallow a file argument that happens to be called "config", "register" or "version".
  const first = tokens.find((token) => token.kind !== "option");
  const command = first?.kind === "positional" && isCommand(first.value) ? first.value : "compress";
  if (command !== "compress") positionals.shift();

  if (values.key !== undefined && command !== "config") {
    throw new CliError("--key only works with `tinify config`");
  }
  if (command !== "compress" && positionals.length > 0) {
    throw new CliError(
      `\`tinify ${command}\` takes no file arguments. ` +
        `To compress a directory named "${command}", use ./${command}`,
    );
  }
  return { command, positional: positionals, ...values };
}

/**
 * The most images --concurrency compresses at once. Each image in progress holds its input
 * and result in memory, and a connection: on a large folder, more at once runs out of
 * memory or open files, and results already paid for are lost.
 */
const MAX_CONCURRENCY = 60;

/** Turns the compress flags into options, rejecting bad values before any file or network access. */
export function buildCompressOptions(args: ParsedArgs): Omit<CompressOptions, "ui"> {
  const { convert, resize, method, "dry-run": dryRun, recompress, concurrency } = args;
  if (convert !== undefined && !isConvertFormat(convert)) {
    throw new CliError(`invalid format: ${convert}. Must be one of: ${CONVERT_FORMATS.join(", ")}`);
  }
  if (method !== undefined && resize === undefined) {
    throw new CliError("--method requires --resize");
  }
  if (
    concurrency !== undefined &&
    !(/^[1-9]\d*$/.test(concurrency) && Number(concurrency) <= MAX_CONCURRENCY)
  ) {
    throw new CliError(
      `invalid --concurrency: ${concurrency}. Must be a whole number from 1 to ${MAX_CONCURRENCY}`,
    );
  }
  return {
    output: parseOutputTarget(args.output),
    ...(convert !== undefined && { convert }),
    ...(resize !== undefined && { resize: buildResizeOptions(resize, method) }),
    ...(dryRun && { dryRun }),
    ...(recompress && { recompress }),
    ...(concurrency !== undefined && { concurrency: Number(concurrency) }),
  };
}

/** Checks the key with Tinify before any upload. The request does not count as a compression. */
async function validateKey(): Promise<void> {
  try {
    await tinify.validate();
  } catch (err) {
    if (err instanceof tinify.AccountError) {
      throw new CliError(`API key rejected by Tinify: ${err.message}`);
    }
    throw new CliError(`could not validate the API key: ${(err as Error).message}`);
  }
}

export interface Deps {
  getApiKey: typeof getApiKey;
  setApiKey: typeof setApiKey;
  validateKey: () => Promise<void>;
  resolveFiles: typeof resolveFiles;
  compressFiles: typeof compressFiles;
  register: typeof register;
  createUI: typeof createUI;
  setTinifyKey: (key: string) => void;
  isTTY: () => boolean;
  loadRecord: (warn: (message: string) => void) => Promise<CompressedRecord>;
}

const defaultDeps: Deps = {
  getApiKey,
  setApiKey,
  validateKey,
  resolveFiles,
  compressFiles,
  register,
  createUI,
  setTinifyKey: (key) => {
    tinify.appIdentifier = `TinifyCLI/${pkg.version}`;
    tinify.key = key;
  },
  isTTY,
  loadRecord: (warn) => loadRecord(warn),
};

/**
 * Ctrl-C, a plain `kill`, and a closed terminal. On Windows, Ctrl-C arrives as SIGINT and
 * closing the console as SIGHUP; SIGTERM never comes: `taskkill /F` and Stop-Process end
 * a process at once, without a signal.
 */
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Until `remove()`, SIGINT, SIGTERM and SIGHUP abort `controller` instead of ending
 * the process. Signals after the first are ignored while the writes in progress finish,
 * but any of them gives up on the final output (see `writing`).
 */
export function listenForStops(controller: AbortController): {
  /** The first stop signal received: it decides how tinify ends. */
  signal(): NodeJS.Signals | undefined;
  /**
   * Runs `write`, which writes the final output, with a signal that a stop arriving
   * meanwhile aborts: a reader that stopped reading can't keep tinify from ending.
   */
  writing(write: (stop: AbortSignal) => Promise<void>): Promise<void>;
  remove(): void;
} {
  let received: NodeJS.Signals | undefined;
  let output: AbortController | undefined;
  const listeners = STOP_SIGNALS.map((signal) => {
    const listener = () => {
      output?.abort();
      if (received) return;
      received = signal;
      controller.abort();
    };
    process.on(signal, listener);
    return [signal, listener] as const;
  });
  return {
    signal: () => received,
    async writing(write) {
      output = new AbortController();
      try {
        await write(output.signal);
      } finally {
        output = undefined;
      }
    },
    remove() {
      for (const [signal, listener] of listeners) process.removeListener(signal, listener);
    },
  };
}

/** Runs the CLI and returns its exit code. User errors are thrown as CliError. */
export async function run(argv: string[], deps: Deps = defaultDeps): Promise<number> {
  const args = parseArgs(argv);

  if (args.version || args.command === "version") {
    console.log(pkg.version);
    return 0;
  }

  if (args.help) {
    console.log(HELP);
    return 0;
  }

  if (args.command === "register") {
    deps.register();
    return 0;
  }

  if (args.command === "config") {
    if (!args.key) {
      throw new CliError(
        'usage: tinify config --key=<api_key>\nTo compress a directory named "config", use ./config',
      );
    }
    await deps.setApiKey(args.key);
    console.log("API key saved.");
    return 0;
  }

  if (args.positional.length === 0) {
    throw new CliError("usage: tinify <files...> [options]. See tinify --help");
  }

  const options = buildCompressOptions(args);
  const mode = args.json || !deps.isTTY() ? "json" : "tui";
  const ui = deps.createUI(mode, { progress: !args["no-progress"], verbose: args.verbose });
  const { files, failures } = await deps.resolveFiles(
    args.positional,
    (message) => ui.error(message),
    {
      outputDir: options.output.kind === "dir" ? options.output.dir : undefined,
      suggestOutput: options.output.kind === "in-place",
      hidden: args.hidden,
      verbose: (message) => ui.verbose(message),
    },
  );

  if (!args["dry-run"]) {
    setApiEndpoint(process.env.TINIFY_API_ENDPOINT);
    deps.setTinifyKey(await deps.getApiKey());
    await deps.validateKey();
  }
  // The images tinify compressed before. A dry run reads it too, to show what would be
  // skipped. S3 results are never recorded, so an S3 run doesn't read it.
  const record =
    options.output.kind === "s3" ? undefined : await deps.loadRecord((m) => ui.warn(m));

  // Only while compressing: before, nothing is written that a stop would have to wait for.
  // Still listening while the summary is written: a stop then gives up on it, and tinify
  // ends by that signal, even if whoever reads the JSON stopped reading.
  const controller = new AbortController();
  const stops = listenForStops(controller);
  const finish: UI["finish"] = (summary, opts) =>
    stops.writing((stop) => ui.finish(summary, opts, stop));
  let summary: CompressSummary;
  try {
    summary = await deps.compressFiles(files, {
      ...options,
      record,
      ui: { ...ui, finish },
      signal: controller.signal,
      inputFailures: failures,
    });
  } finally {
    stops.remove();
  }
  const signal = stops.signal();
  if (signal) return 128 + constants.signals[signal];
  return summary.failures.length > 0 ? 1 : 0;
}

/**
 * Ends the process once stdout and stderr are flushed. After a stop by a signal, it
 * ends killed by that signal, so a shell loop around tinify stops too: bash only stops
 * a loop when the child died from SIGINT. `process.exit` is the fallback when the
 * signal is ignored (PID 1 in a container), and also ends uploads still in flight.
 * Windows has no such ending: sending itself the signal would end tinify with exit code
 * 1, or throw for SIGHUP. There, the code (128 + the signal's number) is the ending.
 */
function exit(code: number): void {
  process.exitCode = code; // if the process ends before the flush is reported
  let pending = 2;
  const flushed = () => {
    if (--pending > 0) return;
    const signal = STOP_SIGNALS.find((s) => code === 128 + constants.signals[s]);
    if (signal && process.platform !== "win32") {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
    process.exit(code);
  };
  process.stdout.write("", flushed);
  process.stderr.write("", flushed);
}

if (import.meta.main) {
  // Once the terminal is closed, every write to it fails (EIO), and to a pipe whose reader
  // is gone too (EPIPE). Unhandled, that error would end tinify at once, maybe in the
  // middle of writing an image; the output is lost either way.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  run(process.argv).then(exit, (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (message) console.error(`tinify: ${message}`);
    exit(err instanceof CliError ? err.exitCode : 1);
  });
}
