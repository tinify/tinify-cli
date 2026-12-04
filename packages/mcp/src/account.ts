import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { configFile, type KeySource } from "@tinify/core/config";
import { setApiEndpoint } from "@tinify/core/endpoint";

import { fromCoreError, ToolError } from "./errors";
import { errorResult } from "./results";

export interface AccountReport {
  /** null: couldn't check. */
  key_works: boolean | null;
  key_source: "TINIFY_API_KEY" | "~/.config/tinify/config.json";
  compressions_this_month: number | null;
  monthly_limit_reached: boolean;
  message: string;
}

export interface TinifyRequestDeps {
  fetch: typeof fetch;
  /** TINIFY_API_ENDPOINT or https://api.tinify.com */
  endpoint: string;
  /** TinifyMCP/<version> */
  userAgent: string;
  /** Deadline for the request; default 30 seconds. */
  timeoutMs?: number;
}

export interface AccountDeps extends TinifyRequestDeps {
  findKey: () => Promise<{ key: string; source: KeySource }>;
  /** The config file `findKey` reads, named in full in the text. Default: core's. */
  configFile?: string;
}

/** Tinify counts an account that is behind on payment as free. */
export type PayingState = "free" | "paying";

/**
 * Asks Tinify whether the key's account pays, with `GET /keys/<key>`, which spends no
 * credit and isn't rate limited. Undefined when Tinify doesn't say. This tells what a
 * 429 means: a free account has used this month's compressions, while a paying
 * account, which has no monthly limit, sent requests too quickly.
 */
export async function payingState(
  deps: TinifyRequestDeps,
  key: string,
): Promise<PayingState | undefined> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deps.timeoutMs ?? 30_000);
  try {
    const response = await deps.fetch(
      `${deps.endpoint.replace(/\/$/, "")}/keys/${encodeURIComponent(key)}`,
      { headers: { "user-agent": deps.userAgent }, signal: deadline.signal },
    );
    const state = response.ok ? response.headers.get("paying-state") : null;
    // The answer is in the headers; the body isn't needed.
    response.body?.cancel().catch(() => {});
    return state === "free" || state === "paying" ? state : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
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
 * Checks the key with a request of its own (`POST /shrink` with no body, which Tinify
 * answers 400 for a good key, without using a credit). It never touches the `tinify`
 * client, so it neither waits for a job nor changes the key a job is using.
 */
export async function checkAccount(deps: AccountDeps): Promise<CallToolResult> {
  // The key goes out as Basic authentication, so never without TLS: an endpoint that
  // isn't https is refused as the compress tools refuse it, by core's check (here on a
  // stand-in client), before the key is even read.
  try {
    setApiEndpoint(deps.endpoint, { API_ENDPOINT: "" });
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
    response = await deps.fetch(`${deps.endpoint.replace(/\/$/, "")}/shrink`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`api:${key}`).toString("base64")}`,
        "user-agent": deps.userAgent,
      },
      signal: deadline.signal,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return answer({
      key_works: null,
      compressions_this_month: null,
      monthly_limit_reached: false,
      message: `Couldn't check the key: ${reason}. Try again in a moment.`,
    });
  } finally {
    clearTimeout(timer);
  }

  // The status and headers are the answer; the body isn't needed.
  response.body?.cancel().catch(() => {});
  const header = response.headers.get("compression-count");
  const parsed = header === null || header.trim() === "" ? Number.NaN : Number(header);
  const compressions = Number.isFinite(parsed) ? parsed : null;
  const used = compressions === null ? "" : ` ${compressions} compressions used this month.`;
  const status = response.status;

  if (status === 401) {
    return answer({
      key_works: false,
      compressions_this_month: compressions,
      monthly_limit_reached: false,
      message:
        "Tinify rejected the API key. Get a key at https://tinypng.com/developers and set it as TINIFY_API_KEY in the app's server config.",
    });
  }
  if (status === 429) {
    if ((await payingState(deps, key)) === "paying") {
      return answer({
        key_works: true,
        compressions_this_month: compressions,
        monthly_limit_reached: false,
        message: `The key works, but Tinify got too many requests from it just now.${used} Try again in a moment.`,
      });
    }
    return answer({
      key_works: true,
      compressions_this_month: compressions,
      monthly_limit_reached: true,
      message: `The key works, but the monthly limit is reached.${used} Compressions resume next month, or upgrade the plan at https://tinypng.com/dashboard/api.`,
    });
  }
  if (status === 400 || (status >= 200 && status < 300)) {
    return answer({
      key_works: true,
      compressions_this_month: compressions,
      monthly_limit_reached: false,
      message: `The key works.${used}`,
    });
  }
  return answer({
    key_works: null,
    compressions_this_month: compressions,
    monthly_limit_reached: false,
    message: `Couldn't check the key: Tinify answered with status ${status}. Try again in a moment.`,
  });
}
