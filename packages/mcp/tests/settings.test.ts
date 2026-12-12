import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { dropUnfilledKey, settings } from "../src/settings";

let warnings: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  warnings = [];
  spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string) => {
    warnings.push(String(chunk));
    return true;
  }) as never);
});
afterEach(() => spy.mockRestore());

test("defaults: 40 s wait, 600 s per image, 4 images at once", () => {
  expect(settings({})).toEqual({ waitMs: 40_000, imageTimeoutMs: 600_000, concurrency: 4 });
  expect(warnings).toEqual([]);
});

test("values come from the environment, in seconds", () => {
  const env = {
    TINIFY_MCP_WAIT_SECONDS: "5",
    TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "1.5",
    TINIFY_MCP_CONCURRENCY: "8",
  };
  expect(settings(env)).toEqual({ waitMs: 5_000, imageTimeoutMs: 1_500, concurrency: 8 });
  expect(warnings).toEqual([]);
});

test.each(["0", "-3", "abc", "Infinity", "NaN", "9999999999", "2147484"])(
  "nonsense %p falls back to the default with one warning",
  (value) => {
    expect(settings({ TINIFY_MCP_WAIT_SECONDS: value }).waitMs).toBe(40_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("TINIFY_MCP_WAIT_SECONDS");
    expect(warnings[0]).toContain(value);
  },
);

test("an empty value counts as unset: the default, no warning", () => {
  expect(settings({ TINIFY_MCP_WAIT_SECONDS: "" }).waitMs).toBe(40_000);
  expect(warnings).toEqual([]);
});

test("the upper bound is the largest setTimeout delay: 2147483 s is accepted, 2147484 is not", () => {
  expect(settings({ TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "2147483" }).imageTimeoutMs).toBe(
    2_147_483_000,
  );
  expect(settings({ TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "2147483.647" }).imageTimeoutMs).toBe(
    2_147_483_647,
  );
  expect(settings({ TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "2147483.648" }).imageTimeoutMs).toBe(
    600_000,
  );
});

test.each(["0", "-1", "1.5", "abc", "10000", "04", " 4"])(
  "concurrency %p falls back to 4 with one warning",
  (value) => {
    expect(settings({ TINIFY_MCP_CONCURRENCY: value }).concurrency).toBe(4);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`TINIFY_MCP_CONCURRENCY=${value}`);
  },
);

test("concurrency: an empty value is the default, and 1 and 9999 are accepted", () => {
  expect(settings({ TINIFY_MCP_CONCURRENCY: "" }).concurrency).toBe(4);
  expect(settings({ TINIFY_MCP_CONCURRENCY: "1" }).concurrency).toBe(1);
  expect(settings({ TINIFY_MCP_CONCURRENCY: "9999" }).concurrency).toBe(9999);
  expect(warnings).toEqual([]);
});

test("a bad image timeout names its own variable", () => {
  settings({ TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "soon" });
  expect(warnings[0]).toContain("TINIFY_MCP_IMAGE_TIMEOUT_SECONDS");
});

test("a key that is an unfilled ${...} placeholder counts as unset", () => {
  const env: NodeJS.ProcessEnv = { TINIFY_API_KEY: "${user_config.api_key}", OTHER: "x" };
  dropUnfilledKey(env);
  expect(env).toEqual({ OTHER: "x" });
});

test.each(["", "abc123", "a${b}"])("the key %p is left as it is", (key) => {
  const env: NodeJS.ProcessEnv = { TINIFY_API_KEY: key };
  dropUnfilledKey(env);
  expect(env).toEqual({ TINIFY_API_KEY: key });
});
