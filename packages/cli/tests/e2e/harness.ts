/**
 * Builds the CLI the way a release does and runs it as a separate process, on Linux,
 * macOS and Windows, for the e2e tests (tests/e2e) and the integration tests
 * (tests/integration.ts).
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import pkg from "../../package.json";
import { IS_WINDOWS } from "../helpers";

const ROOT = join(import.meta.dir, "..", "..");
/** Where the npm package is installed. The space is on purpose: Windows profiles often have one. */
const INSTALL_DIR = join(ROOT, "dist", "e2e npm");

export type Build = "npm" | "bun";
/** The npm package on Node, and the compiled Bun binary. */
export const BUILDS: Build[] = ["npm", "bun"];

export interface BuiltCli {
  /** The `tinify` command npm installs from the `make npm` tarball. It runs on Node. */
  npm: string;
  /** The compiled Bun binary, from `make build`. */
  bun: string;
}

interface CommandLine {
  cmd: string[];
  windowsVerbatimArguments?: boolean;
}

const quoteForCmd = (part: string) => `"${part.replace(/(\\+)$/, "$1$1")}"`;

/**
 * How to start `command`. On Windows a .cmd file (npm's shims, and npm itself) runs only
 * through cmd.exe, which parses its own command line: every part is double-quoted, and
 * the whole line passed verbatim, as a shell would start it. Node then splits the line by
 * the Windows rules, where backslashes before a quote escape it, so trailing ones are
 * doubled: "out\\" is the argument out\.
 */
function commandLine(command: string, args: readonly string[]): CommandLine {
  if (IS_WINDOWS && /\.cmd$/i.test(command)) {
    const line = [command, ...args].map(quoteForCmd).join(" ");
    return { cmd: ["cmd.exe", "/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
  }
  return { cmd: [command, ...args] };
}

/**
 * How long a build or install may take. The wait blocks the test process, so no test
 * timeout can end it: a command that never ends would hang the whole run.
 */
const EXEC_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Runs `command` in `cwd` until it ends, a Windows .cmd file too; throws with its output
 * if it fails, or is still running after EXEC_TIMEOUT_MS (then it is killed). The MCP
 * server's e2e harness builds and installs its package with it.
 */
export function exec(command: string, args: string[], cwd: string): void {
  const { cmd, windowsVerbatimArguments } = commandLine(command, args);
  const result = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    windowsVerbatimArguments,
    timeout: EXEC_TIMEOUT_MS,
  });
  if (result.exitCode !== 0) {
    const how = result.exitedDueToTimeout
      ? `didn't end within ${EXEC_TIMEOUT_MS / 60_000} minutes`
      : `failed (${result.exitCode})`;
    throw new Error(
      `${[command, ...args].join(" ")} ${how}:\n` +
        `${result.stdout.toString()}\n${result.stderr.toString()}`,
    );
  }
}

let built: BuiltCli | Error | undefined;

/**
 * Runs `make build npm` in packages/cli (into its git-ignored dist/), then installs the packed
 * tarball into `dist/e2e npm`, as `npm install -g @tinify/cli` would. Once per test
 * process: every e2e file shares the result, or the error. Needs make, node and npm, and
 * the npm registry for the package's dependencies.
 */
export function builtCli(): BuiltCli {
  if (built instanceof Error) throw built;
  if (built) return built;
  try {
    built = build();
    return built;
  } catch (err) {
    built = err instanceof Error ? err : new Error(String(err));
    throw built;
  }
}

function build(): BuiltCli {
  const make = Bun.which("make");
  const npm = Bun.which("npm");
  if (!make || !npm || !Bun.which("node")) {
    throw new Error("the e2e tests need make, node and npm on PATH");
  }
  exec(make, ["build", "npm"], ROOT);
  rmSync(INSTALL_DIR, { recursive: true, force: true });
  mkdirSync(INSTALL_DIR, { recursive: true });
  const tarball = join(ROOT, "dist", "npm", `tinify-cli-${pkg.version}.tgz`);
  exec(
    npm,
    ["install", "--global", "--prefix", INSTALL_DIR, "--no-audit", "--no-fund", tarball],
    INSTALL_DIR,
  );
  const cli = {
    npm: IS_WINDOWS ? join(INSTALL_DIR, "tinify.cmd") : join(INSTALL_DIR, "bin", "tinify"),
    bun: join(ROOT, "dist", IS_WINDOWS ? "tinify.exe" : "tinify"),
  };
  for (const path of Object.values(cli)) {
    if (!existsSync(path)) throw new Error(`the build left no ${path}`);
  }
  return cli;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  /** Becomes HOME and USERPROFILE, so the CLI never sees the real user's config. */
  home: string;
  /** Added to the environment; `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Stop reading stdout after its first chunk and close it, as `tinify … | head` does. */
  closeStdoutEarly?: boolean;
  /**
   * A bash redirection for the CLI's stdout, such as `> /dev/full`, or `> >(cat)` for a
   * real pipe, as in `tinify … | jq`: Bun.spawn hands the CLI a socket, which never fills
   * up the way a pipe does. bash execs the CLI, so the process, its pid and how it ended
   * are the CLI's. Needs bash: Linux and macOS only.
   */
  stdoutTo?: string;
  /**
   * `ulimit -f` for the CLI: the largest file it may write, in KiB. A write past it fails
   * with EFBIG. Needs bash: Linux and macOS only.
   */
  fileSizeLimitKiB?: number;
}

/** All of `stream`, or with `closeEarly`, its first chunk, after which it is closed. */
async function readOutput(stream: ReadableStream<Uint8Array>, closeEarly = false): Promise<string> {
  if (!closeEarly) return new Response(stream).text();
  const reader = stream.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(value);
}

/**
 * The CLI's whole environment: PATH, the temp home, what Windows needs to start a
 * program, and `extra`. Never a key or credentials from the outer environment.
 */
function childEnv(home: string, extra: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH ?? process.env.Path ?? "",
    HOME: home,
    USERPROFILE: home,
  };
  if (IS_WINDOWS) {
    const tmp = join(home, "tmp");
    mkdirSync(tmp, { recursive: true });
    Object.assign(env, {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT,
      TEMP: tmp,
      TMP: tmp,
    });
  }
  Object.assign(env, extra);
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/**
 * Starts the CLI and returns at once, its stdout and stderr piped to this process, so the
 * CLI prints JSON. A test that sends it signals or reads its output as it comes uses this;
 * the others use runCli.
 */
export function startCli(
  command: string,
  args: readonly string[],
  { cwd, home, env = {}, stdoutTo, fileSizeLimitKiB }: RunOptions,
): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  let line = commandLine(command, args);
  if (stdoutTo !== undefined || fileSizeLimitKiB !== undefined) {
    if (IS_WINDOWS)
      throw new Error("stdoutTo and fileSizeLimitKiB need bash: Linux and macOS only");
    const script = [
      fileSizeLimitKiB !== undefined ? `ulimit -f ${fileSizeLimitKiB}; ` : "",
      `exec "$@" ${stdoutTo ?? ""}`,
    ].join("");
    line = { cmd: ["bash", "-c", script, "bash", command, ...args] };
  }
  return Bun.spawn(line.cmd, {
    cwd,
    env: childEnv(home, env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsVerbatimArguments: line.windowsVerbatimArguments,
  });
}

/**
 * Runs the CLI without blocking this process, so a fake API in it can answer. stdout is
 * a pipe, so the CLI prints JSON. Past the deadline the process is killed and this throws.
 */
export async function runCli(
  command: string,
  args: readonly string[],
  options: RunOptions,
): Promise<CliResult> {
  const { timeoutMs = 30_000, closeStdoutEarly } = options;
  const proc = startCli(command, args, options);
  const stdout = readOutput(proc.stdout, closeStdoutEarly);
  const stderr = readOutput(proc.stderr);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const outcome = await Promise.race([proc.exited, deadline]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    proc.kill();
    await proc.exited;
    throw new Error(
      `tinify timed out after ${timeoutMs} ms: ${args.join(" ")}\n` +
        `stdout:\n${await stdout}\nstderr:\n${await stderr}`,
    );
  }
  return { code: outcome, stdout: await stdout, stderr: await stderr };
}

/** The CLI running in a pseudo-terminal, as a person runs it: it shows the terminal UI. */
export interface TerminalCli {
  proc: Bun.Subprocess;
  /** Everything printed so far, escape sequences included. */
  output(): string;
  /** Resolves once output() contains `text`; rejects after `ms` (default 10 s). */
  waitFor(text: string, ms?: number): Promise<void>;
  /** Types into the terminal; Ctrl-C is "\x03". */
  type(keys: string): void;
  /** Waits for the process to end, then closes the terminal. */
  ended(): Promise<void>;
}

/**
 * Starts the CLI in a 100×30 pseudo-terminal, with TERM=xterm-256color and never CI:
 * clack draws differently under CI. Once the process ends, the terminal is closed, even
 * if ended() is never called: an open one keeps the test process from exiting. Past
 * `timeoutMs`, ended() kills the process and throws. Linux and macOS only.
 */
export function startInTerminal(
  command: string,
  args: readonly string[],
  { cwd, home, env = {}, timeoutMs = 30_000 }: RunOptions,
): TerminalCli {
  if (IS_WINDOWS) throw new Error("startInTerminal needs a pseudo-terminal: Linux and macOS only");
  const decoder = new TextDecoder();
  let out = "";
  let ptyClosed!: () => void;
  const ptyEnded = new Promise<void>((resolve) => {
    ptyClosed = resolve;
  });
  const proc = Bun.spawn([command, ...args], {
    cwd,
    env: childEnv(home, { TERM: "xterm-256color", ...env, CI: undefined }),
    terminal: {
      cols: 100,
      rows: 30,
      data(_terminal, bytes) {
        out += decoder.decode(bytes, { stream: true });
      },
      // The read side ends once the process and its children let go of the terminal:
      // everything they printed has arrived.
      exit: () => ptyClosed(),
    },
  });
  const closed = proc.exited.then(async () => {
    await Promise.race([ptyEnded, Bun.sleep(1000)]);
    proc.terminal?.close();
  });
  return {
    proc,
    output: () => out,
    waitFor: (text, ms = 10_000) =>
      until(() => out.includes(text), ms, JSON.stringify(text)).catch((err: Error) => {
        throw new Error(`${err.message}; the terminal shows:\n${JSON.stringify(out)}`);
      }),
    type(keys) {
      proc.terminal?.write(keys);
    },
    async ended() {
      if (!(await endsWithin(proc, timeoutMs))) {
        proc.kill();
        await closed;
        throw new Error(
          `tinify timed out after ${timeoutMs} ms: ${args.join(" ")}\n` +
            `the terminal shows:\n${JSON.stringify(out)}`,
        );
      }
      await closed;
    },
  };
}

/** The JSON report the CLI prints when stdout isn't a terminal. */
export interface Report {
  dryRun?: true;
  results: Array<{
    path: string;
    outputPath: string | null;
    relativePath: string;
    unchanged?: true;
    input: { size: number; type: string };
    output: {
      size: number | null;
      type: string | null;
      width: number | null;
      height: number | null;
    };
  }>;
  skipped?: Array<{ path: string; outputPath: string; reason: string; of?: string }>;
  failures?: Array<{ path: string; message: string }>;
  log?: string[];
}

/** Resolves once `condition()` holds, checking every 10 ms; rejects after `ms`. */
export async function until(condition: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** Whether `proc` ends within `ms`. */
export function endsWithin(proc: Bun.Subprocess, ms: number): Promise<boolean> {
  return Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
}

export function parseReport(stdout: string): Report {
  try {
    const report = JSON.parse(stdout);
    if (report && typeof report === "object" && Array.isArray(report.results)) return report;
  } catch {}
  throw new Error(`stdout isn't one JSON report:\n${stdout}`);
}
