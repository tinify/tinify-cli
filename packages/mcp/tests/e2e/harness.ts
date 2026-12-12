/**
 * Builds the MCP server the way a release does and runs it as a separate process over
 * stdio, as an AI app starts it, on Linux, macOS and Windows, for the e2e tests. The
 * fake Tinify API, test images and trees are the CLI's (packages/cli/tests/e2e).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport as V1StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { endsWithin, exec, until } from "../../../cli/tests/e2e/harness";
import { IS_WINDOWS } from "../../../cli/tests/helpers";
import pkg from "../../package.json";

const ROOT = join(import.meta.dir, "..", "..");
/** Where the npm package is installed. The space is on purpose: Windows profiles often have one. */
const INSTALL_DIR = join(ROOT, "dist", "e2e npm");
/**
 * npm installs only versions published at least this long ago, as `bun install` does
 * (bunfig.toml's minimumReleaseAge): the server's dependencies come from the registry.
 */
const MINIMUM_RELEASE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** The two builds the e2e tests run against. */
export type Build = "npm" | "mcpb";

const builds = new Map<Build, string | Error>();

/**
 * The server's entry for `build`, made once per test process; an error is kept and thrown
 * again. Needs make, node and bun; the npm build also npm and the npm registry, for the
 * package's dependencies.
 *
 * - "npm": runs `make npm` in packages/mcp (into its git-ignored dist/), then installs
 *   the packed tarball into `dist/e2e npm`, as `npm install -g @tinify/mcp` would, and
 *   returns the installed `dist/tinify-mcp.mjs`.
 * - "mcpb": runs `make mcpb` and returns `dist/mcpb/server/index.mjs`, the one file with
 *   every dependency inside that the Claude desktop extension runs.
 */
export function builtServer(build: Build = "npm"): string {
  let result = builds.get(build);
  if (!result) {
    try {
      result = build === "npm" ? buildNpm() : buildMcpb();
    } catch (err) {
      result = err instanceof Error ? err : new Error(String(err));
    }
    builds.set(build, result);
  }
  if (result instanceof Error) throw result;
  return result;
}

/** The packed Claude desktop extension, `dist/tinify-mcp-<version>.mcpb`, built if need be. */
export function builtMcpb(): string {
  builtServer("mcpb");
  return join(ROOT, "dist", `tinify-mcp-${pkg.version}.mcpb`);
}

/**
 * The names of the entries in a zip file, from its central directory (the list at its end),
 * so the tests need no unzip tool.
 */
export function zipEntries(file: string): string[] {
  const zip = readFileSync(file);
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error(`${file} is not a zip file`);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error(`${file}: a bad central directory`);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    names.push(zip.toString("utf8", at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

function requireTools(...names: string[]): string {
  const paths = names.map((name) => Bun.which(name));
  if (paths.some((path) => !path)) {
    throw new Error(`the e2e tests need ${names.join(", ")} on PATH`);
  }
  return paths[0] as string;
}

function buildMcpb(): string {
  const make = requireTools("make", "node", "bun");
  exec(make, ["mcpb"], ROOT);
  const entry = join(ROOT, "dist", "mcpb", "server", "index.mjs");
  if (!existsSync(entry)) throw new Error(`make mcpb left no ${entry}`);
  return entry;
}

function buildNpm(): string {
  const make = requireTools("make", "node", "bun");
  const npm = requireTools("npm");
  exec(make, ["npm"], ROOT);
  rmSync(INSTALL_DIR, { recursive: true, force: true });
  mkdirSync(INSTALL_DIR, { recursive: true });
  const tarball = join(ROOT, "dist", "npm", `tinify-mcp-${pkg.version}.tgz`);
  const before = new Date(Date.now() - MINIMUM_RELEASE_AGE_MS).toISOString();
  exec(
    npm,
    [
      "install",
      "--global",
      "--prefix",
      INSTALL_DIR,
      "--no-audit",
      "--no-fund",
      `--before=${before}`,
      tarball,
    ],
    INSTALL_DIR,
  );
  // A global install puts packages in <prefix>/lib/node_modules, or on Windows in
  // <prefix>/node_modules.
  const modules = IS_WINDOWS
    ? join(INSTALL_DIR, "node_modules")
    : join(INSTALL_DIR, "lib", "node_modules");
  const entry = join(modules, "@tinify", "mcp", "dist", "tinify-mcp.mjs");
  if (!existsSync(entry)) throw new Error(`the install left no ${entry}`);
  return entry;
}

export interface ServerOptions {
  /** The server's working folder. */
  cwd: string;
  /** Becomes HOME and USERPROFILE, so the server never sees the real user's config. */
  home: string;
  /** Added to the environment; `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
}

function node(): string {
  const path = Bun.which("node");
  if (!path) throw new Error("the e2e tests need node on PATH");
  return path;
}

/**
 * The server's whole environment: what the SDK's stdio client passes on by default (PATH
 * and the like, never a key), HOME and USERPROFILE, and `env`.
 */
function serverEnv(home: string, env: Record<string, string | undefined>): Record<string, string> {
  const all: Record<string, string | undefined> = {
    ...getDefaultEnvironment(),
    HOME: home,
    USERPROFILE: home,
    ...env,
  };
  return Object.fromEntries(
    Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export interface Connected {
  client: Client;
  transport: StdioClientTransport;
  /** What the server has written to stderr so far, chunk by chunk. */
  stderr: string[];
}

/**
 * Starts `node <entry>` through the SDK's stdio client, as an AI app does, and connects
 * to it. Close it with `client.close()`: that closes the server's input, and after 2
 * seconds terminates it.
 */
export async function connect(
  entry: string,
  { cwd, home, env = {} }: ServerOptions,
  protocol?: "2026-07-28",
): Promise<Connected> {
  const transport = new StdioClientTransport({
    command: node(),
    args: [entry],
    cwd,
    env: serverEnv(home, env),
    stderr: "pipe",
  });
  const stderr: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));
  const client = new Client(
    { name: "tinify-mcp-e2e", version: "0" },
    protocol === undefined ? {} : { versionNegotiation: { mode: { pin: protocol } } },
  );
  try {
    await client.connect(transport);
  } catch (err) {
    await transport.close();
    throw new Error(`the server didn't start: ${String(err)}\nstderr:\n${stderr.join("")}`, {
      cause: err,
    });
  }
  // The SDK's client checks results against the output schemas only of tools it has listed.
  await client.listTools();
  return { client, transport, stderr };
}

/**
 * Starts `node <entry>` through SDK v1's stdio client (1.32.2), which many AI apps still
 * run, and connects to it. Close it with `client.close()`.
 */
export async function connectV1(
  entry: string,
  { cwd, home, env = {} }: ServerOptions,
): Promise<V1Client> {
  const transport = new V1StdioClientTransport({
    command: node(),
    args: [entry],
    cwd,
    env: serverEnv(home, env),
  });
  const client = new V1Client({ name: "tinify-mcp-e2e-v1", version: "0" });
  await client.connect(transport);
  // It too checks results against the output schemas only of tools it has listed.
  await client.listTools();
  return client;
}

type Message = Record<string, unknown>;

/** The server run by hand: JSON-RPC lines in, raw lines out. */
export interface RawServer {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  /** Every line of stdout so far, and at its end whatever followed the last newline. */
  lines: string[];
  /** Writes `message` as one line of JSON to the server's input; a string as it is. */
  send(message: object | string): void;
  /**
   * Sends `message`. A request (it has an id) resolves with its response once that has
   * arrived, rejecting after `ms`; anything else resolves at once.
   */
  request(message: object | string, ms?: number): Promise<Message | undefined>;
  /** Resolves once stdout and stderr have both ended: `lines` and stderr() are then whole. */
  closed: Promise<void>;
  /** What the server has written to stderr so far. */
  stderr(): string;
}

/** Servers from startServer that haven't ended yet. */
const running = new Set<Bun.Subprocess>();

/**
 * Kills every server startServer started that is still running, and waits for them to
 * end. For afterEach: a test that failed or timed out leaves none behind.
 */
export async function stopServers(): Promise<void> {
  const procs = [...running];
  for (const proc of procs) proc.kill("SIGKILL");
  await Promise.all(procs.map((proc) => proc.exited));
}

/**
 * Starts `node <entry>` with its stdin, stdout and stderr piped to this process. Call
 * stopServers in afterEach.
 */
export function startServer(entry: string, { cwd, home, env = {} }: ServerOptions): RawServer {
  const proc = Bun.spawn([node(), entry], {
    cwd,
    env: serverEnv(home, env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  running.add(proc);
  void proc.exited.then(() => running.delete(proc));
  const lines: string[] = [];
  const responses = new Map<number | string, Message>();
  let errText = "";
  let ended = false;
  const stdoutEnded = (async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = parts.pop() ?? "";
      for (const line of parts) {
        lines.push(line);
        try {
          const message = JSON.parse(line) as Message;
          const id = message.id;
          if ((typeof id === "number" || typeof id === "string") && !("method" in message)) {
            responses.set(id, message);
          }
        } catch {
          // Not JSON: kept in `lines`, for the test to see.
        }
      }
    }
    rest += decoder.decode();
    if (rest !== "") lines.push(rest);
    ended = true;
  })();
  const stderrEnded = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) errText += decoder.decode(chunk, { stream: true });
    errText += decoder.decode();
  })();
  const send = (message: object | string) => {
    proc.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    proc.stdin.flush();
  };
  const failure = (why: string) =>
    new Error(`${why}; stdout:\n${lines.join("\n")}\nstderr:\n${errText}`);
  return {
    proc,
    lines,
    send,
    async request(message, ms = 30_000) {
      send(message);
      const { id } = typeof message === "string" ? {} : (message as { id?: number | string });
      if (id === undefined) return undefined;
      await until(() => responses.has(id) || ended, ms, `the response to request ${id}`).catch(
        (err: Error) => {
          throw failure(err.message);
        },
      );
      const response = responses.get(id);
      if (!response) throw failure(`the server ended without answering request ${id}`);
      return response;
    },
    closed: Promise.all([stdoutEnded, stderrEnded]).then(() => {}),
    stderr: () => errText,
  };
}

/** The `initialize` request and `initialized` notification that open every session. */
export const INITIALIZE: object[] = [
  {
    jsonrpc: "2.0",
    id: "init",
    method: "initialize",
    params: {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "tinify-mcp-e2e", version: "0" },
    },
  },
  { jsonrpc: "2.0", method: "notifications/initialized" },
];

/**
 * Starts the server, writes `requests` one line each (a string as it is), waiting for the
 * response to each request before the next, then closes its input and returns every line
 * it wrote to stdout. Throws if it doesn't end within 10 seconds of its input closing.
 */
export async function rawStdout(
  entry: string,
  requests: Array<object | string>,
  options: ServerOptions,
): Promise<string[]> {
  const server = startServer(entry, options);
  try {
    for (const message of requests) await server.request(message);
    server.proc.stdin.end();
    if (!(await endsWithin(server.proc, 10_000))) {
      throw new Error(
        `the server didn't end within 10 s of its input closing:\n${server.stderr()}`,
      );
    }
    await server.closed;
    return server.lines;
  } finally {
    if (server.proc.exitCode === null && server.proc.signalCode === null) {
      server.proc.kill("SIGKILL");
    }
  }
}
