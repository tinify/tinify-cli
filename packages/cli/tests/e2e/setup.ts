/**
 * What every e2e test file uses: a fake Tinify API per describe block, and fresh
 * sandboxes to run one build of the CLI in.
 */
import { afterAll, beforeAll, beforeEach, setDefaultTimeout } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { cleanDir, tempDir } from "../helpers";
import { ACCEPTED_KEY, CERT_PATH, type FakeApi, startFakeApi } from "./fake-api";
import {
  type Build,
  builtCli,
  type CliResult,
  runCli,
  type RunOptions,
  startCli,
  startInTerminal,
  type TerminalCli,
} from "./harness";

export interface Sandbox {
  /** A new temp folder; its name contains a space. The CLI runs in it. */
  work: string;
  /** `<work>/home`: the CLI's HOME and USERPROFILE. */
  home: string;
  path(...parts: string[]): string;
  /** Runs this build against the fake, with TINIFY_API_KEY=ACCEPTED_KEY unless `env` overrides it. */
  tinify(
    args: readonly string[],
    env?: Record<string, string | undefined>,
    run?: Pick<RunOptions, "closeStdoutEarly" | "stdoutTo" | "fileSizeLimitKiB">,
  ): Promise<CliResult>;
  /** Like tinify, but returns the running process at once. */
  start(
    args: readonly string[],
    env?: Record<string, string | undefined>,
    run?: Pick<RunOptions, "stdoutTo" | "fileSizeLimitKiB">,
  ): Bun.Subprocess<"ignore", "pipe", "pipe">;
  /** Like start, but in a pseudo-terminal, where the CLI shows its terminal UI. Not on Windows. */
  terminal(args: readonly string[], env?: Record<string, string | undefined>): TerminalCli;
}

export interface E2E {
  build: Build;
  api: FakeApi;
  sandbox(): Sandbox;
}

/**
 * Registers this describe block's hooks: the build (once per test process) and a fake
 * API before its tests, a reset of the fake before each test, and cleanup after.
 */
export function useE2E(build: Build): () => E2E {
  // Each test starts the CLI at least once; Windows is slow to start processes. This is
  // called from every file: Bun applies setDefaultTimeout to the file that calls it, and
  // a module-level call would run only once, in the first file that imports this one.
  setDefaultTimeout(60_000);
  let api: FakeApi | undefined;
  let command: string | undefined;
  const sandboxes: string[] = [];

  beforeAll(async () => {
    command = builtCli()[build];
    api = await startFakeApi();
  }, 180_000);
  beforeEach(() => api?.reset());
  // If the setup failed there is little to clean up, and its error is the one to see.
  afterAll(async () => {
    await api?.close();
    for (const dir of sandboxes) cleanDir(dir);
  });

  function sandbox(): Sandbox {
    const fake = api;
    const cli = command;
    if (!fake || !cli) throw new Error("the e2e setup failed; see the beforeAll error");
    const work = tempDir("tinify e2e-");
    sandboxes.push(work);
    const home = join(work, "home");
    mkdirSync(home);
    const options = (env: Record<string, string | undefined>): RunOptions => ({
      cwd: work,
      home,
      env: {
        TINIFY_API_ENDPOINT: fake.url,
        NODE_EXTRA_CA_CERTS: CERT_PATH,
        TINIFY_API_KEY: ACCEPTED_KEY,
        ...env,
      },
    });
    return {
      work,
      home,
      path: (...parts) => join(work, ...parts),
      tinify: (args, env = {}, run = {}) => runCli(cli, args, { ...run, ...options(env) }),
      start: (args, env = {}, run = {}) => startCli(cli, args, { ...run, ...options(env) }),
      terminal: (args, env = {}) => startInTerminal(cli, args, options(env)),
    };
  }

  return () => {
    if (!api) throw new Error("the e2e setup failed; see the beforeAll error");
    return { build, api, sandbox };
  };
}
