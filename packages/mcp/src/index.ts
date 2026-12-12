import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { compressFiles } from "@tinify/core/compress";
import { findApiKey, getApiKey } from "@tinify/core/config";
import { resolveFiles, showFullPaths } from "@tinify/core/files";
import { validateKey } from "@tinify/core/key";
import { loadRecord } from "@tinify/core/record";
import tinify from "tinify";

import pkg from "../package.json";
import { checkAccount } from "./account";
import type { CompressParams } from "./args";
import { DEFAULT_LIMITS, Jobs, SHUTDOWN_GRACE_MS } from "./jobs";
import { compressJobRunner } from "./run-job";
import { createServer } from "./server";
import { dropUnfilledKey, settings } from "./settings";
import { useStderrConsole } from "./stderr-console";

// Imported modules are evaluated first (imports are hoisted); everything after this
// line that uses `console` goes to stderr, because stdout is the protocol stream.
useStderrConsole();
// Messages name files in full, whatever folder the host started this server in.
showFullPaths();
// Before anything reads the key: an unfilled `${user_config.api_key}` is no key.
dropUnfilledKey();

if (process.argv.includes("--version")) {
  process.stdout.write(`${pkg.version}\n`);
  process.exit(0);
}

const { waitMs, imageTimeoutMs, concurrency } = settings();
const jobs = new Jobs<CompressParams>(
  compressJobRunner({
    getApiKey: () => getApiKey(),
    validateKey,
    resolveFiles,
    compressFiles,
    loadRecord: (warn) => loadRecord(warn),
    setTinifyKey: (key) => {
      tinify.appIdentifier = `TinifyMCP/${pkg.version}`;
      tinify.key = key;
    },
    imageTimeoutMs,
    concurrency,
    compressionCount: () => tinify.compressionCount ?? undefined,
  }),
  DEFAULT_LIMITS,
);
const account = () =>
  checkAccount({
    fetch,
    endpoint: process.env.TINIFY_API_ENDPOINT || "https://api.tinify.com",
    userAgent: `TinifyMCP/${pkg.version}`,
    findKey: () => findApiKey(),
  });

const server = createServer({ jobs, account, waitMs, version: pkg.version });
// The SDK's transport ends at a message over 10 MiB, which a long list of paths can pass:
// 32 MiB holds about 300,000. The transport reads a message in time quadratic in its
// size, so the limit stays where that is a few seconds.
const transport = new StdioServerTransport(undefined, undefined, {
  maxBufferSize: 32 * 1024 * 1024,
});

// Ends the server once, at the first of these: the app closing the server's input (the
// SDK's transport doesn't report that), the connection breaking, or a signal to stop.
// Then no new upload or write starts, writes under way finish, and uploads still in
// flight are abandoned. The SDK's client sends SIGTERM 2 seconds after closing the
// server's input, which only lands here again, and SIGKILL 2 seconds after that, which
// would cut a write off. So writes get 3.5 seconds, just under the SIGKILL. A line the
// transport can't parse, which it reports through onerror, isn't a broken connection:
// the SDK skips it and the server carries on.
let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  jobs
    .shutdown(SHUTDOWN_GRACE_MS)
    .catch((err: unknown) => console.error(err))
    .finally(() => process.exit(0));
}
// The app going away breaks the pipes: EPIPE or ECONNRESET, or EOF on Windows. Any other
// error is unexpected, so it goes to stderr before the server ends.
const GONE = new Set(["EPIPE", "ECONNRESET", "EOF"]);
function connectionBroke(err: NodeJS.ErrnoException): void {
  if (!GONE.has(err.code ?? "")) console.error("tinify-mcp: the connection broke:", err);
  shutdown();
}
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.stdin.on("error", connectionBroke);
// Writing to an app that has gone fails (EPIPE); unheard, that error would end the
// process at once, in the middle of a write.
process.stdout.on("error", connectionBroke);
// oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only hook; connect() keeps it and adds its own
transport.onclose = shutdown;
// A message the transport refuses: a line that isn't JSON-RPC, which it skips, or one
// past its limit, after which it closes and the server ends. Either way the reason goes
// to stderr, the app's log of the server.
// oxlint-disable-next-line unicorn/prefer-add-event-listener -- as onclose
transport.onerror = (err) => console.error(`tinify-mcp: ${err.message}`);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, shutdown);

await server.connect(transport);
