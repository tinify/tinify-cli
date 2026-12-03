import { describe, expect, test } from "bun:test";

import { setApiEndpoint } from "../src/endpoint";
import { CliError } from "../src/errors";

const DEFAULT = "https://api.tinify.com";

describe("setApiEndpoint", () => {
  test("unset or empty: nothing changes", () => {
    const client = { API_ENDPOINT: DEFAULT };
    setApiEndpoint(undefined, client);
    setApiEndpoint("", client);
    expect(client.API_ENDPOINT).toBe(DEFAULT);
  });

  test("an https URL replaces the endpoint", () => {
    const client = { API_ENDPOINT: DEFAULT };
    setApiEndpoint("https://127.0.0.1:8443", client);
    expect(client.API_ENDPOINT).toBe("https://127.0.0.1:8443");
  });

  test.each(["http://127.0.0.1:1", "not a url", "ftp://x"])("%p is refused", (value) => {
    const client = { API_ENDPOINT: DEFAULT };
    expect(() => setApiEndpoint(value, client)).toThrow(
      new CliError(`TINIFY_API_ENDPOINT must be an https:// URL, got: ${value}`),
    );
    expect(client.API_ENDPOINT).toBe(DEFAULT);
  });
});
