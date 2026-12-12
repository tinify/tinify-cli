import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { configFile, findApiKey, getApiKey, setApiKey } from "../src/config";
import { CliError } from "../src/errors";
import { cleanDir, IS_ROOT, IS_WINDOWS, setEnv, tempDir } from "./helpers";

let dir: string;
let restoreEnv: () => void;

beforeEach(() => {
  dir = join(tempDir(), "tinify");
  restoreEnv = setEnv({ TINIFY_API_KEY: undefined });
});

afterEach(() => {
  restoreEnv();
  cleanDir(join(dir, ".."));
});

function writeConfig(content: unknown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(configFile(dir), JSON.stringify(content));
}

describe("getApiKey", () => {
  test("returns TINIFY_API_KEY when set", async () => {
    process.env.TINIFY_API_KEY = "env-key-123";
    expect(await getApiKey(dir)).toBe("env-key-123");
  });

  test("returns api_key from the config file", async () => {
    writeConfig({ api_key: "file-key-456" });
    expect(await getApiKey(dir)).toBe("file-key-456");
  });

  test("reads a config file saved with a UTF-8 BOM and CRLF line ends, as Notepad saves it", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(dir), '﻿{\r\n  "api_key": "notepad-key"\r\n}\r\n');
    expect(await getApiKey(dir)).toBe("notepad-key");
  });

  test("prefers the env var over the config file", async () => {
    process.env.TINIFY_API_KEY = "env-key";
    writeConfig({ api_key: "file-key" });
    expect(await getApiKey(dir)).toBe("env-key");
  });

  test("neither → CliError with setup instructions", async () => {
    const err = await getApiKey(dir).catch((e) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err.message).toContain("TINIFY_API_KEY");
    expect(err.message).toContain("tinypng.com/developers");
  });

  test("config without api_key → CliError", async () => {
    writeConfig({ other: "value" });
    await expect(getApiKey(dir)).rejects.toThrow(CliError);
  });

  test.each([
    ["{", "broken"],
    ["", "empty"],
  ])("a config file that isn't valid JSON (%p, %s) → names the file", async (text) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(dir), text);
    await expect(getApiKey(dir)).rejects.toThrow(
      `can't read the API key from ${configFile(dir)}: it isn't valid JSON`,
    );
  });

  test.skipIf(IS_WINDOWS || IS_ROOT)(
    "an unreadable config file → names the file and the reason",
    async () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(configFile(dir), '{"api_key":"k"}');
      chmodSync(configFile(dir), 0o000);
      await expect(getApiKey(dir)).rejects.toThrow(
        /can't read the API key from .*config\.json: .*EACCES/,
      );
    },
  );
});

describe("setApiKey", () => {
  test("creates the config directory and writes api_key as JSON", async () => {
    await setApiKey("new-key-789", dir);
    expect(JSON.parse(readFileSync(configFile(dir), "utf-8"))).toEqual({ api_key: "new-key-789" });
  });

  test("overwrites an existing key", async () => {
    await setApiKey("first-key", dir);
    await setApiKey("second-key", dir);
    expect(await getApiKey(dir)).toBe("second-key");
  });

  // Windows has no owner-only mode bits; the e2e tests check the key is saved there.
  test.skipIf(IS_WINDOWS)("the key file and its folder are private to the owner", async () => {
    await setApiKey("secret", dir);
    expect(statSync(configFile(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test.skipIf(IS_WINDOWS)("tightens permissions left open by an older version", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    writeFileSync(configFile(dir), "{}", { mode: 0o644 });
    await setApiKey("secret", dir);
    expect(statSync(configFile(dir)).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});

describe("findApiKey", () => {
  test("says where the key came from", async () => {
    const restore = setEnv({ TINIFY_API_KEY: "env-key" });
    expect(await findApiKey(dir)).toEqual({ key: "env-key", source: "env" });
    restore();
    setEnv({ TINIFY_API_KEY: undefined });
    await setApiKey("saved-key", dir);
    expect(await findApiKey(dir)).toEqual({ key: "saved-key", source: "config" });
  });

  test("no key: code no-key; unreadable config: code key-unreadable", async () => {
    setEnv({ TINIFY_API_KEY: undefined });
    expect(await getApiKey(dir).catch((e) => e.code)).toBe("no-key");
    mkdirSync(dir, { recursive: true });
    writeFileSync(configFile(dir), "{not json");
    expect(await getApiKey(dir).catch((e) => e.code)).toBe("key-unreadable");
  });
});
