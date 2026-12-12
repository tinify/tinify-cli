import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod/v4";

import {
  compressInPlaceSchema,
  compressParams,
  compressSchema,
  statusSchema,
  stopSchema,
} from "./args";
import type { CompressParams, CompressTool } from "./args";
import { ToolError } from "./errors";
import type { Job, Jobs } from "./jobs";
import { errorResult, toolResult } from "./results";

export interface ServerDeps {
  jobs: Jobs<CompressParams>;
  account: () => Promise<CallToolResult>;
  waitMs: number;
  version: string;
  /** Must be the same clock as the Jobs' `now`: deadlines from one are compared against the other. */
  now?: () => number;
}

/** "40 seconds", "1 second", or "under a second". */
function waitPhrase(waitMs: number): string {
  const seconds = Math.round(waitMs / 1000);
  if (seconds < 1) return "under a second";
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

function texts(waitMs: number) {
  const wait = waitPhrase(waitMs);
  const waitNote =
    `A call waits about ${wait}. If the job is still running it returns the results so far and a job_id: ` +
    "pass it to tinify_status (with next_after as `after`) to keep waiting. Only tinify_stop stops a job; cancelling a call doesn't.";
  const paths = "Paths must be full paths; `~` is allowed.";
  return {
    instructions:
      "Tinify compresses, converts and resizes images with the Tinify API. Compress calls spend credits, and dry_run: true is free. " +
      `tinify_compress writes results to output_dir; tinify_compress_in_place replaces the originals. ${paths} ` +
      `A call waits about ${wait}; if the job isn't finished it returns a job_id, and tinify_status with that job_id and the report's next_after as \`after\` waits for more. ` +
      "Ending a call doesn't stop its job: only tinify_stop does.",
    compress:
      "Compresses images (PNG, JPEG, WebP, AVIF, JPEG XL) with the Tinify API, optionally converting or resizing them, and writes the results to output_dir. " +
      "It spends credits: one per image, or two to resize or convert it (both at once still cost two); a dry run (dry_run: true) is free. " +
      `${paths} ${waitNote}`,
    inPlace:
      "Compresses images (PNG, JPEG, WebP, AVIF, JPEG XL) with the Tinify API and replaces the originals with the results; the originals are gone afterwards. " +
      "It spends credits: one per image, or two to resize it; a dry run (dry_run: true) is free. " +
      `${paths} ${waitNote}`,
    status:
      `Reports on a compress job, waiting about ${wait} for more results if it is still running. ` +
      "Pass the job_id from a compress result (default: the latest job) and its next_after as `after` to get only new entries. " +
      "It spends no credits. Only tinify_stop stops a job.",
    stop:
      `Stops a compress job after the images in progress, waiting about ${wait} for them, and reports what was done. Images not yet started are left alone. ` +
      "Takes the job_id from a compress result. Only this tool stops a job.",
    account:
      "Reports the Tinify account: whether an API key is set and how many compressions this month have been used. It spends no credits.",
  };
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;
type Result = Promise<CallToolResult>;

/** Turns anything a handler throws into the error shape. A handler may ignore its arguments. */
function safe(handler: () => Result): (extra: Extra) => Result;
function safe<A>(handler: (args: A, extra: Extra) => Result): (args: A, extra: Extra) => Result;
function safe(handler: (...args: never[]) => Result) {
  return async (...args: never[]): Result => {
    try {
      return await handler(...args);
    } catch (err) {
      return errorResult(err);
    }
  };
}

export function createServer(deps: ServerDeps): McpServer {
  const { jobs, waitMs } = deps;
  const now = deps.now ?? Date.now;
  const text = texts(waitMs);
  const server = new McpServer(
    { name: "tinify", version: deps.version },
    { instructions: text.instructions },
  );

  // The SDK reports a schema failure (and an unknown tool) as text only. Give it our shape,
  // with a stable code. If the SDK renames this method the override does nothing: the test
  // for it fails, and at runtime the SDK's own text-only error comes back.
  (server as unknown as { createToolError: (message: string) => CallToolResult }).createToolError =
    (message) =>
      errorResult(
        new ToolError(
          "invalid-arguments",
          message.replace(/^MCP error -32602: Input validation error: /, ""),
        ),
      );

  const waitFor = (job: Job, deadline: number, extra: Extra) => {
    // oxlint-disable-next-line no-underscore-dangle -- the protocol's name for it
    const token = extra._meta?.progressToken;
    const onProgress =
      token === undefined
        ? undefined
        : (progress: number, total: number) => {
            // Outside-symlink skips come before the image count is known: no total then.
            // A failed notification must not fail the call.
            extra
              .sendNotification({
                method: "notifications/progress",
                params: { progressToken: token, progress, ...(total > 0 ? { total } : {}) },
              })
              .catch(() => {});
          };
    return jobs.wait(job, deadline, extra.signal, onProgress);
  };

  const compress = (tool: CompressTool) =>
    safe(async (args: z.infer<typeof compressSchema>, extra: Extra) => {
      const deadline = now() + waitMs;
      const params = compressParams(tool, args);
      const job = jobs.submit(params, params.dry_run);
      await waitFor(job, deadline, extra);
      return toolResult(jobs.report(job, 0));
    });

  server.registerTool(
    "tinify_compress",
    {
      title: "Compress images",
      description: text.compress,
      inputSchema: compressSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    compress("tinify_compress"),
  );

  server.registerTool(
    "tinify_compress_in_place",
    {
      title: "Compress images in place",
      description: text.inPlace,
      inputSchema: compressInPlaceSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    compress("tinify_compress_in_place"),
  );

  server.registerTool(
    "tinify_status",
    {
      title: "Job status",
      description: text.status,
      inputSchema: statusSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    safe(async (args: z.infer<typeof statusSchema>, extra: Extra) => {
      const deadline = now() + waitMs;
      const job = jobs.get(args.job_id);
      await waitFor(job, deadline, extra);
      return toolResult(jobs.report(job, args.after));
    }),
  );

  server.registerTool(
    "tinify_stop",
    {
      title: "Stop a job",
      description: text.stop,
      inputSchema: stopSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    // The images in progress finish first, so the stop waits for the job to end, as long
    // as a compress call waits: the report then says what the stop left.
    safe(async (args: z.infer<typeof stopSchema>, extra: Extra) => {
      const deadline = now() + waitMs;
      const job = jobs.stop(args.job_id);
      await waitFor(job, deadline, extra);
      return toolResult(jobs.report(job, 0));
    }),
  );

  server.registerTool(
    "tinify_account",
    {
      title: "Account",
      description: text.account,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safe(() => deps.account()),
  );

  return server;
}
