import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { clackMock, resetClackMock, silenceConsole } from "./helpers";

mock.module("@clack/prompts", () => clackMock);

import { browserCommand, register, REGISTER_URL } from "../src/register";

let consoleSpy: ReturnType<typeof silenceConsole>;
let fetchSpy: ReturnType<typeof mock>;
let openUrl: ReturnType<typeof mock<(url: string) => void>>;
let originalIsTTY: typeof process.stdout.isTTY;
let originalFetch: typeof fetch;

beforeEach(() => {
  resetClackMock();
  consoleSpy = silenceConsole();
  openUrl = mock(() => {});
  originalFetch = globalThis.fetch;
  fetchSpy = mock(async () => new Response());
  globalThis.fetch = fetchSpy as never;
  originalIsTTY = process.stdout.isTTY;
  process.stdout.isTTY = false;
});

afterEach(() => {
  process.stdout.isTTY = originalIsTTY;
  globalThis.fetch = originalFetch;
  consoleSpy.restore();
});

test("the URL is the TinyPNG developers page", () => {
  expect(REGISTER_URL).toBe("https://tinypng.com/developers");
});

describe("non-interactive", () => {
  test("prints where to get a key and how to save it, without opening a browser", () => {
    register(openUrl);

    const printed = consoleSpy.log.mock.calls.map(([line]) => line).join("\n");
    expect(printed).toContain("Obtain your API key at https://tinypng.com/developers");
    expect(printed).toContain("tinify config --key=");
    expect(openUrl).not.toHaveBeenCalled();
  });
});

describe("interactive (TTY)", () => {
  beforeEach(() => {
    process.stdout.isTTY = true;
  });

  test("opens the developers page and shows the URL with clack", () => {
    register(openUrl);

    expect(openUrl).toHaveBeenCalledWith("https://tinypng.com/developers");
    expect(clackMock.log.info).toHaveBeenCalledWith(
      "Obtain your API key at https://tinypng.com/developers",
    );
    expect(clackMock.log.step).toHaveBeenCalledWith(
      expect.stringContaining("tinify config --key="),
    );
    expect(consoleSpy.log).not.toHaveBeenCalled();
  });
});

test("never registers on the user's behalf", () => {
  register(openUrl);
  process.stdout.isTTY = true;
  register(openUrl);
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe("browserCommand", () => {
  const url = "https://tinypng.com/developers";

  test.each([
    ["darwin", {}, ["open", [url]]],
    ["win32", {}, ["cmd", ["/c", "start", "", url]]],
    ["linux", { DISPLAY: ":0" }, ["xdg-open", [url]]],
    ["linux", { WAYLAND_DISPLAY: "wayland-0" }, ["xdg-open", [url]]],
    ["freebsd", { DISPLAY: ":0" }, ["xdg-open", [url]]],
    ["linux", {}, null],
  ] as const)("%s with %o → %p", (platform, env, expected) => {
    expect(browserCommand(url, platform, env)).toEqual(expected as never);
  });
});
