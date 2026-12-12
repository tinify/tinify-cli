import { beforeEach, describe, expect, mock, test } from "bun:test";

import { makeTinifyMock } from "./helpers";

const t = makeTinifyMock();
mock.module("tinify", () => t);

import { CliError } from "../src/errors";
import { validateKey } from "../src/key";

beforeEach(() => {
  t.default.validate.mockReset();
});

describe("validateKey", () => {
  test("a valid key resolves", async () => {
    t.default.validate.mockResolvedValue(undefined);
    await expect(validateKey()).resolves.toBeUndefined();
  });

  test("a rejected key: key-rejected, the CLI's message", async () => {
    t.default.validate.mockRejectedValue(
      new t.default.AccountError("Credentials are invalid", 401),
    );
    const err = await validateKey().catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toBe("API key rejected by Tinify: Credentials are invalid");
    expect(err.code).toBe("key-rejected");
  });

  test("a network error: key-check-failed, the CLI's message", async () => {
    t.default.validate.mockRejectedValue(new t.default.ConnectionError("socket hang up"));
    const err = await validateKey().catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toBe("could not validate the API key: socket hang up");
    expect(err.code).toBe("key-check-failed");
  });
});
