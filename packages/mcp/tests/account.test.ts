import { expect, test } from "bun:test";

import { CliError } from "@tinify/core/errors";
import tinify from "tinify";

import { checkAccount } from "../src/account";
import type { AccountDeps } from "../src/account";

const KEY = "sekrit-key-123";

function deps(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
  extra: Partial<AccountDeps> = {},
): AccountDeps {
  return {
    fetch: (async (url: string, init: RequestInit) => respond(url, init)) as never,
    endpoint: "https://api.example.test",
    userAgent: "TinifyMCP/9.9.9",
    findKey: async () => ({ key: KEY, source: "env" }),
    ...extra,
  };
}
const reply = (status: number, count?: string) =>
  new Response("{}", { status, headers: count ? { "Compression-Count": count } : {} });

test("a working key: source, count, no key in the output", async () => {
  const result = await checkAccount(deps(() => reply(400, "42")));
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    key_source: "TINIFY_API_KEY",
    compressions_this_month: 42,
    monthly_limit_reached: false,
  });
  expect(JSON.stringify(result)).not.toContain(KEY);
});

test("a config key names the config file as its source", async () => {
  const result = await checkAccount(
    deps(() => reply(201, "1"), { findKey: async () => ({ key: KEY, source: "config" }) }),
  );
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    key_source: "~/.config/tinify/config.json",
  });
});

test.each([
  [200, "works"],
  [401, "rejected"],
  [429, "at the limit"],
  [503, "couldn't check"],
])("the text says where the key came from, never the key itself (%p, %s)", async (status) => {
  const env = await checkAccount(deps(() => reply(status, "1")));
  const fromEnv = (env.structuredContent as { message: string }).message;
  expect(fromEnv).toContain("The key comes from the TINIFY_API_KEY environment variable.");
  const config = await checkAccount(
    deps(() => reply(status, "1"), {
      findKey: async () => ({ key: KEY, source: "config" }),
      configFile: "/home/u/.config/tinify/config.json",
    }),
  );
  const fromConfig = (config.structuredContent as { message: string }).message;
  expect(fromConfig).toContain(
    "The key comes from /home/u/.config/tinify/config.json, where the Tinify CLI saves it.",
  );
  for (const result of [env, config]) expect(JSON.stringify(result)).not.toContain(KEY);
});

test("a network error's text says where the key came from too", async () => {
  const result = await checkAccount(
    deps(() => {
      throw new Error("getaddrinfo ENOTFOUND");
    }),
  );
  expect((result.structuredContent as { message: string }).message).toContain(
    "The key comes from the TINIFY_API_KEY environment variable.",
  );
});

test("the content text is the message", async () => {
  const result = await checkAccount(deps(() => reply(400, "3")));
  const report = result.structuredContent as { message: string };
  expect(result.content).toEqual([{ type: "text", text: report.message }]);
});

test("a missing or non-numeric Compression-Count gives null", async () => {
  for (const count of [undefined, "abc"]) {
    const result = await checkAccount(deps(() => reply(400, count)));
    expect(result.structuredContent).toMatchObject({ compressions_this_month: null });
  }
});

test("401: key_works false, says where to get a key", async () => {
  const result = await checkAccount(deps(() => reply(401)));
  expect(result.isError).toBeFalsy();
  const report = result.structuredContent as { key_works: boolean; message: string };
  expect(report.key_works).toBe(false);
  expect(report.message).toContain("https://tinypng.com/developers");
  expect(report.message).toContain("TINIFY_API_KEY");
  expect(JSON.stringify(result)).not.toContain(KEY);
});

/** /shrink answers 429; /keys/<key> answers with the account's paying state, or `keys`. */
const tooMany = (keys: (url: string) => Response) =>
  deps((url) => (url.endsWith("/shrink") ? reply(429, "500") : keys(url)));
const state = (paying: string) =>
  new Response("{}", { status: 200, headers: { "Paying-State": paying } });

test("429 for a free account: works, limit reached", async () => {
  const asked: string[] = [];
  const result = await checkAccount(
    tooMany((url) => {
      asked.push(url);
      return state("free");
    }),
  );
  expect(asked).toEqual([`https://api.example.test/keys/${KEY}`]);
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    monthly_limit_reached: true,
    compressions_this_month: 500,
  });
  expect((result.structuredContent as { message: string }).message).toContain(
    "https://tinypng.com/dashboard/api",
  );
});

test("429 for a paying account: the rate limit, not the monthly limit", async () => {
  const result = await checkAccount(tooMany(() => state("paying")));
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    monthly_limit_reached: false,
    compressions_this_month: 500,
  });
  const { message } = result.structuredContent as { message: string };
  expect(message).toContain("too many requests");
  expect(message).toContain("Try again in a moment.");
  expect(message).not.toContain("monthly limit");
});

test.each([
  ["Tinify doesn't answer the keys request", () => reply(503)],
  ["the paying state is missing", () => reply(200)],
  [
    "the request fails",
    () => {
      throw new Error("getaddrinfo ENOTFOUND");
    },
  ],
])("429, and %s: taken for the monthly limit", async (_, keys) => {
  const result = await checkAccount(tooMany(keys));
  expect(result.structuredContent).toMatchObject({ key_works: true, monthly_limit_reached: true });
});

test("another status: couldn't check, with the status", async () => {
  const result = await checkAccount(deps(() => reply(503)));
  expect(result.isError).toBeFalsy();
  const report = result.structuredContent as { key_works: null; message: string };
  expect(report.key_works).toBeNull();
  expect(report.message).toContain("503");
});

test("a network error: key_works null, not an error result", async () => {
  const result = await checkAccount(
    deps(() => {
      throw new Error("getaddrinfo ENOTFOUND");
    }),
  );
  expect(result.isError).toBeFalsy();
  const report = result.structuredContent as { key_works: null; message: string };
  expect(report.key_works).toBeNull();
  expect(report.message).toContain("ENOTFOUND");
});

test("a request that never answers times out as couldn't check", async () => {
  const result = await checkAccount(
    deps(
      (_url, init) =>
        new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
        }),
      { timeoutMs: 20 },
    ),
  );
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({ key_works: null });
});

test("no key: tool error no-key, telling where to get one", async () => {
  const result = await checkAccount(
    deps(() => reply(400), {
      findKey: async () => {
        throw new CliError("no key", 1, "no-key");
      },
    }),
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { code: "no-key" } });
  expect(JSON.stringify(result)).toContain("https://tinypng.com/developers");
});

test("the request is POST <endpoint>/shrink with Basic auth and the user agent", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  await checkAccount(
    deps(
      (url, init) => {
        seen = { url, init };
        return reply(400);
      },
      { endpoint: "https://api.example.test/" },
    ),
  );
  expect(seen?.url).toBe("https://api.example.test/shrink");
  expect(seen?.init.method).toBe("POST");
  expect(seen?.init.body).toBeUndefined();
  const headers = new Headers(seen?.init.headers);
  expect(headers.get("authorization")).toBe(
    `Basic ${Buffer.from(`api:${KEY}`).toString("base64")}`,
  );
  expect(headers.get("user-agent")).toBe("TinifyMCP/9.9.9");
});

test("it never touches the tinify client", async () => {
  const before = tinify.key;
  await checkAccount(deps(() => reply(400, "1")));
  expect(tinify.key).toBe(before);
});

test.each(["http://api.example.test", "ftp://api.example.test", "not a url"])(
  "an endpoint that isn't https (%p): an error naming TINIFY_API_ENDPOINT, and no request",
  async (endpoint) => {
    let requests = 0;
    const result = await checkAccount(
      deps(
        () => {
          requests++;
          return reply(400, "1");
        },
        { endpoint },
      ),
    );
    expect(requests).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: "internal",
        message: `TINIFY_API_ENDPOINT must be an https:// URL, got: ${endpoint}`,
      },
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
  },
);
