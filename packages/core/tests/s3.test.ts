import { describe, expect, test } from "bun:test";

import { CliError } from "../src/errors";
import { s3Credentials } from "../src/s3";

describe("s3Credentials", () => {
  test("reads env, region defaults to us-east-1", () => {
    expect(s3Credentials({ AWS_ACCESS_KEY_ID: "A", AWS_SECRET_ACCESS_KEY: "S" })).toEqual({
      accessKeyId: "A",
      secretAccessKey: "S",
      region: "us-east-1",
    });
  });

  test("missing keys → CliError naming the env vars", () => {
    expect(() => s3Credentials({})).toThrow(CliError);
    expect(() => s3Credentials({})).toThrow("AWS_ACCESS_KEY_ID");
  });
});
