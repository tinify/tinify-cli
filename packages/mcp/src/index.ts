import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { compressFiles } from "@tinify/core/compress";
import { findApiKey, getApiKey } from "@tinify/core/config";
import { resolveFiles } from "@tinify/core/files";
import { validateKey } from "@tinify/core/key";
import { loadRecord } from "@tinify/core/record";
import tinify from "tinify";

import pkg from "../package.json";
import { checkAccount } from "./account";
import type { CompressParams } from "./args";
import { DEFAULT_LIMITS, Jobs } from "./jobs";
import { compressJobRunner } from "./run-job";
import { serve } from "./serve";
import { createServer } from "./server";
import { dropUnfilledKey, settings } from "./settings";
import { useStderrConsole } from "./stderr-console";

// Imported modules are evaluated first (imports are hoisted); everything after this
// line that uses `console` goes to stderr, because stdout is the protocol stream.
useStderrConsole();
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

// The SDK's transport ends at a message over 10 MiB, which a long list of paths can pass:
// 32 MiB holds about 300,000. The transport reads a message in time quadratic in its
// size, so the limit stays where that is a few seconds.
const transport = new StdioServerTransport(undefined, undefined, {
  maxBufferSize: 32 * 1024 * 1024,
});

// Ends the server once, at the first of these: the app closing the server's input, the
// connection breaking, or a signal to stop. Then no new upload or write starts, uploads
// still in flight are abandoned, and the server exits once the writes under way finish,
// however long they take: exiting sooner would cut one off. The SDK's client sends
// SIGTERM 2 seconds after closing the server's input, which only lands here again, and
// SIGKILL 2 seconds after that; on Windows the SIGTERM itself ends the process at once.
// A line that isn't JSON is skipped without a word; a JSON line that isn't JSON-RPC is reported
// through onError and skipped; a message past the limit is reported and ends the server.
let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  jobs
    .shutdown()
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
process.stdin.on("error", connectionBroke);
// Writing to an app that has gone fails (EPIPE); unheard, that error would end the
// process at once, in the middle of a write.
process.stdout.on("error", connectionBroke);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, shutdown);

// The transport ends the connection when the server's input ends or closes: onClose.
serve(() => createServer({ jobs, account, waitMs, version: pkg.version }), {
  transport,
  onClose: shutdown,
  // The transport reports the app going away too (EPIPE on stdout): that stays quiet.
  // Anything else goes to stderr, the app's log of the server.
  onError: (err: NodeJS.ErrnoException) => {
    if (!GONE.has(err.code ?? "")) console.error(`tinify-mcp: ${err.message}`);
  },
});
