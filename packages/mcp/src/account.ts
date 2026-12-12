import type { CallToolResult } from "@modelcontextprotocol/server";
import { configFile, type KeySource } from "@tinify/core/config";
import { checkApiEndpoint } from "@tinify/core/endpoint";

import { fromCoreError, ToolError } from "./errors";
import type { AccountReport } from "./output";
import { errorResult } from "./results";

export interface AccountDeps {
  fetch: typeof fetch;
  /** TINIFY_API_ENDPOINT or https://api.tinify.com */
  endpoint: string;
  /** TinifyMCP/<version> */
  userAgent: string;
  findKey: () => Promise<{ key: string; source: KeySource }>;
  /** Deadline for the request; default 30 seconds. */
  timeoutMs?: number;
  /** The config file `findKey` reads, named in full in the text. Default: core's. */
  configFile?: string;
}

const KEY_SOURCES: Record<KeySource, AccountReport["key_source"]> = {
  env: "TINIFY_API_KEY",
  config: "~/.config/tinify/config.json",
};

function report(r: AccountReport): CallToolResult {
  return {
    content: [{ type: "text", text: r.message }],
    structuredContent: { ...r },
  };
}

/**
 * Checks the key with a request of its own (`GET /keys/<key>`, which Tinify answers 200
 * for a key it knows and 404 for one it doesn't, with the month's Compression-Count).
 * It never touches the `tinify` client, so it neither waits for a job nor changes the
 * key a job is using.
 */
export async function checkAccount(deps: AccountDeps): Promise<CallToolResult> {
  // The key goes out in the request, so never without TLS: an endpoint that isn't https
  // is refused as the compress tools refuse it, by core's check, before the key is even
  // read.
  try {
    checkApiEndpoint(deps.endpoint);
  } catch (err) {
    return errorResult(new ToolError("internal", (err as Error).message));
  }
  let found: Awaited<ReturnType<AccountDeps["findKey"]>>;
  try {
    found = await deps.findKey();
  } catch (err) {
    const toolError = fromCoreError(err);
    return errorResult(toolError ?? err);
  }
  const { key, source } = found;
  // The text says where the key came from too, never the key: some apps pass the model
  // only the text.
  const where =
    source === "env"
      ? "the TINIFY_API_KEY environment variable"
      : `${deps.configFile ?? configFile()}, where the Tinify CLI saves it`;
  const answer = (r: Omit<AccountReport, "key_source">) =>
    report({
      key_source: KEY_SOURCES[source],
      ...r,
      message: `${r.message} The key comes from ${where}.`,
    });

  let response: Response;
  // The deadline is a plain timer, cleared once the request settles. AbortSignal.timeout's
  // timer doesn't keep the process awake, and under Bun on Windows a request that never
  // answers then waited forever: nothing else was left to wake the event loop.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deps.timeoutMs ?? 30_000);
  try {
    // Resolved as tinify resolves its own requests: a path in the endpoint is dropped.
    const url = new URL(`/keys/${encodeURIComponent(key)}`, deps.endpoint).href;
    response = await deps.fetch(url, {
      headers: { "user-agent": deps.userAgent },
      signal: deadline.signal,
    });
    // The status and headers are the answer; the body isn't needed.
    response.body?.cancel().catch(() => {});
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return answer({
      key_works: null,
      compressions_this_month: null,
      message: `Couldn't check the key: ${reason}. Try again in a moment.`,
    });
  } finally {
    clearTimeout(timer);
  }

  const header = response.headers.get("compression-count");
  const parsed = header === null || header.trim() === "" ? Number.NaN : Number(header);
  const compressions = Number.isFinite(parsed) ? parsed : null;
  const used = compressions === null ? "" : ` ${compressions} compressions used this month.`;
  const status = response.status;

  if (status === 404 || status === 401) {
    return answer({
      key_works: false,
      compressions_this_month: compressions,
      message:
        "Tinify rejected the API key. Get a key at https://tinypng.com/developers and set it as TINIFY_API_KEY in the app's server config.",
    });
  }
  if (status >= 200 && status < 300) {
    return answer({
      key_works: true,
      compressions_this_month: compressions,
      message: `The key works.${used}`,
    });
  }
  return answer({
    key_works: null,
    compressions_this_month: compressions,
    message: `Couldn't check the key: Tinify answered with status ${status}. Try again in a moment.`,
  });
}
