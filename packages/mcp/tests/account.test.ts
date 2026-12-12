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
  const result = await checkAccount(deps(() => reply(200, "42")));
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    key_source: "TINIFY_API_KEY",
    compressions_this_month: 42,
  });
  expect(JSON.stringify(result)).not.toContain(KEY);
});

test("a config key names the config file as its source", async () => {
  const result = await checkAccount(
    deps(() => reply(200, "1"), { findKey: async () => ({ key: KEY, source: "config" }) }),
  );
  expect(result.structuredContent).toMatchObject({
    key_works: true,
    key_source: "~/.config/tinify/config.json",
  });
});

test.each([
  [200, "works"],
  [401, "rejected"],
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
  const result = await checkAccount(deps(() => reply(200, "3")));
  const report = result.structuredContent as { message: string };
  expect(result.content).toEqual([{ type: "text", text: report.message }]);
});

test("a missing or non-numeric Compression-Count gives null", async () => {
  for (const count of [undefined, "abc"]) {
    const result = await checkAccount(deps(() => reply(200, count)));
    expect(result.structuredContent).toMatchObject({ compressions_this_month: null });
  }
});

test.each([404, 401])("%p: key_works false, says where to get a key", async (status) => {
  const result = await checkAccount(deps(() => reply(status)));
  expect(result.isError).toBeFalsy();
  const report = result.structuredContent as { key_works: boolean; message: string };
  expect(report.key_works).toBe(false);
  expect(report.message).toContain("https://tinypng.com/developers");
  expect(report.message).toContain("TINIFY_API_KEY");
  expect(JSON.stringify(result)).not.toContain(KEY);
});

test.each([503, 300])("another status (%p): couldn't check, with the status", async (status) => {
  const result = await checkAccount(deps(() => reply(status)));
  expect(result.isError).toBeFalsy();
  const report = result.structuredContent as { key_works: null; message: string };
  expect(report.key_works).toBeNull();
  expect(report.message).toContain(String(status));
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
    deps(() => reply(200), {
      findKey: async () => {
        throw new CliError("no key", 1, "no-key");
      },
    }),
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const [first] = result.content;
  const text = first?.type === "text" ? first.text : "";
  expect(text).toStartWith("no-key: ");
  expect(text).toContain("https://tinypng.com/developers");
});

test("the request is GET <endpoint>/keys/<key> with the user agent", async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  await checkAccount(
    deps(
      (url, init) => {
        seen = { url, init };
        return reply(200);
      },
      { endpoint: "https://api.example.test/" },
    ),
  );
  expect(seen?.url).toBe(`https://api.example.test/keys/${KEY}`);
  expect(seen?.init.method).toBeUndefined();
  expect(seen?.init.body).toBeUndefined();
  const headers = new Headers(seen?.init.headers);
  expect(headers.get("authorization")).toBeNull();
  expect(headers.get("user-agent")).toBe("TinifyMCP/9.9.9");
});

test("it never touches the tinify client", async () => {
  // tinify's key has only a setter, on its class: one on the object itself sees any write.
  const keys: string[] = [];
  Object.defineProperty(tinify, "key", {
    set: (key: string) => {
      keys.push(key);
    },
    configurable: true,
  });
  try {
    await checkAccount(deps(() => reply(200, "1")));
    expect(keys).toEqual([]);
  } finally {
    Reflect.deleteProperty(tinify, "key");
  }
});

test("an endpoint with a path is checked at /keys on its host, where tinify sends uploads", async () => {
  let url: string | undefined;
  await checkAccount(
    deps(
      (u) => {
        url = u;
        return reply(200, "1");
      },
      { endpoint: "https://proxy.example.test/tinify" },
    ),
  );
  expect(url).toBe(`https://proxy.example.test/keys/${KEY}`);
});

test.each(["http://api.example.test", "ftp://api.example.test", "not a url"])(
  "an endpoint that isn't https (%p): an error naming TINIFY_API_ENDPOINT, and no request",
  async (endpoint) => {
    let requests = 0;
    const result = await checkAccount(
      deps(
        () => {
          requests++;
          return reply(200, "1");
        },
        { endpoint },
      ),
    );
    expect(requests).toBe(0);
    expect(result).toEqual({
      isError: true,
      content: [
        {
          type: "text",
          text: `internal: TINIFY_API_ENDPOINT must be an https:// URL, got: ${endpoint}`,
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
  },
);

test("without a count, the message leaves the count out", async () => {
  for (const headers of [{}, { "Compression-Count": "" }]) {
    const result = await checkAccount(deps(() => new Response("{}", { status: 200, headers })));
    expect(result.structuredContent).toMatchObject({
      compressions_this_month: null,
      message: "The key works. The key comes from the TINIFY_API_KEY environment variable.",
    });
  }
});
