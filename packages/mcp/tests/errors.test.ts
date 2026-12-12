import { expect, test } from "bun:test";

import { CliError, OutputCollisionError, OutputIsItselfError } from "@tinify/core/errors";
import type { ErrorCode } from "@tinify/core/errors";

import { ToolError, failureMessage, fromCoreError } from "../src/errors";

const ALL_CODES: ErrorCode[] = [
  "path-not-found",
  "no-images",
  "output-is-file",
  "output-not-creatable",
  "output-not-writable",
  "no-key",
  "key-unreadable",
  "key-rejected",
  "key-check-failed",
];

test.each([
  ["no-key", "no-key"],
  ["output-not-writable", "output-dir-unusable"],
  ["output-is-file", "output-dir-unusable"],
  ["output-not-creatable", "output-dir-unusable"],
  ["no-images", "no-images"],
  ["path-not-found", "path-not-found"],
  ["key-unreadable", "key-unreadable"],
  ["key-rejected", "key-rejected"],
  ["key-check-failed", "key-check-failed"],
])("core %s → %s", (core, tool) => {
  const err = fromCoreError(new CliError("x --output y", 1, core as ErrorCode));
  expect(err).toBeInstanceOf(ToolError);
  expect(err?.code).toBe(tool as never);
});

test("no-key tells how to get and set a key", () => {
  const msg = fromCoreError(new CliError("x", 1, "no-key"))?.message;
  expect(msg).toContain("https://tinypng.com/developers");
  expect(msg).toContain("TINIFY_API_KEY");
  expect(msg).toContain("tinify config --key=<key>");
});

test("errors without a code, and other errors, are not mapped", () => {
  expect(fromCoreError(new CliError("plain"))).toBeUndefined();
  expect(fromCoreError(new Error("boom"))).toBeUndefined();
  expect(fromCoreError("nope")).toBeUndefined();
  expect(fromCoreError(Object.assign(new Error("EACCES: x"), { code: "EACCES" }))).toBeUndefined();
});

test("no images: the text says dot-named files and folders need include_hidden", () => {
  expect(fromCoreError(new CliError("no valid image files found", 1, "no-images"))?.message).toBe(
    "no valid image files found in paths; files and folders whose names start with a dot are left out unless include_hidden is true",
  );
});

// Core's real messages for each code (config.ts, key.ts, files.ts, compress.ts).
const REAL_MESSAGES: Record<ErrorCode, string> = {
  "path-not-found": "a path you named doesn't exist; nothing was compressed",
  "no-images": "no valid image files found",
  "output-is-file": "--output=/x is a file, not a folder",
  "output-not-creatable": "--output=/x can't be created",
  "output-not-writable": "--output=/x is not writable",
  "no-key":
    "no API key found. Set one of:\n  export TINIFY_API_KEY=<key>\n  tinify config --key=<key>",
  "key-unreadable":
    "can't read the API key from /home/a/.config/tinify/config.json: it isn't valid JSON",
  "key-rejected": "API key rejected by Tinify: Credentials are invalid",
  "key-check-failed": "could not validate the API key: connect ECONNREFUSED",
};

test("no message mentions a CLI flag", () => {
  for (const code of ALL_CODES) {
    const msg = fromCoreError(new CliError(REAL_MESSAGES[code], 1, code))?.message ?? "";
    // The one command named is the separate `tinify config` command, which the brief words as is.
    expect(msg.replace("`tinify config --key=<key>`", "")).not.toMatch(/--\w/);
  }
});

test("key messages pass through unchanged, even with -- in a path", () => {
  const raw =
    "can't read the API key from /home/a--b/.config/tinify/config.json: it isn't valid JSON";
  expect(fromCoreError(new CliError(raw, 1, "key-unreadable"))?.message).toBe(raw);
});

test("output_dir problems are worded with the parameter", () => {
  const msg = fromCoreError(new CliError("--output=/x is a file", 1, "output-is-file"))?.message;
  expect(msg).toBe("output_dir is a file, not a folder; name a folder");
});

test("output_dir problems keep the system's reason", () => {
  const mkdir = "EACCES: permission denied, mkdir '/x/out'";
  const created = fromCoreError(
    new CliError(`--output=/x/out can't be created: ${mkdir}`, 1, "output-not-creatable", mkdir),
  );
  expect(created?.code).toBe("output-dir-unusable");
  expect(created?.message).toBe(
    `output_dir doesn't exist and can't be created (${mkdir}); name a folder that can be created`,
  );
  const access = "EROFS: read-only file system, access '/x/out'";
  const writable = fromCoreError(
    new CliError("--output=/x/out is not writable", 1, "output-not-writable", access),
  );
  expect(writable?.message).toBe(
    `output_dir is not writable (${access}); name a folder you can write to`,
  );
  // Without a reason, as before.
  expect(fromCoreError(new CliError("x", 1, "output-not-writable"))?.message).toBe(
    "output_dir is not writable; name a folder you can write to",
  );
});

test("an output collision names both images in full", () => {
  const err = new OutputCollisionError("/out/a.png", "/in/x/a.png");
  const msg = failureMessage(err);
  expect(msg).toBe(
    "output collision: /out/a.png is also the result of /in/x/a.png; refusing to overwrite it",
  );
  expect(msg).not.toMatch(/--\w/);
});

test("an output that leads back to the image (convert best) says to choose another output_dir", () => {
  expect(failureMessage(new OutputIsItselfError())).toBe(
    "output_dir leads back to the image itself, whose result could replace it: choose an output_dir elsewhere, or convert to webp, avif, jxl or jpeg without output_dir to write the result next to the original",
  );
});

test("other failures keep their message", () => {
  expect(failureMessage(new Error("timed out"))).toBe("timed out");
});
