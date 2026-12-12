/**
 * The files that name the package must agree: package.json (npm), manifest.json (the
 * Claude desktop extension) and server.json (the MCP Registry). A release bumps the
 * version in all of them, so a mismatch here is a missed bump.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { getMcpConfigForManifest } from "@anthropic-ai/mcpb/browser";

import pkg from "../package.json";

const read = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dir, "..", name), "utf8")) as Record<string, any>;
const manifest = read("manifest.json");
const server = read("server.json");

test("manifest.json, server.json and package.json agree on version and name", () => {
  expect(manifest.version).toBe(pkg.version);
  expect(server.version).toBe(pkg.version);
  expect(server.packages[0].version).toBe(pkg.version);
  expect(server.packages[0].identifier).toBe(pkg.name);
  expect(server.repository.subfolder).toBe(pkg.repository.directory);
  // The desktop extension runs on the Node versions the npm package supports.
  expect(manifest.compatibility.runtimes.node).toBe(pkg.engines.node);
});

test("server.json's name equals package.json's mcpName", () => {
  expect(server.name).toBe(pkg.mcpName);
});

// What Claude desktop gives the server, by mcpb's own reference implementation. A setting
// left empty, with no default, would come through as the text "${user_config.api_key}".
const desktopEnv = async (userConfig: Record<string, string> | undefined) =>
  (
    await getMcpConfigForManifest({
      manifest: manifest as never,
      extensionPath: "/ext",
      systemDirs: {},
      userConfig: userConfig as never,
      pathSeparator: "/",
    })
  )?.env;

test.each([
  ["no settings", undefined],
  ["no key", {}],
])("the desktop extension with %s passes an empty key", async (_, userConfig) => {
  expect(await desktopEnv(userConfig)).toEqual({ TINIFY_API_KEY: "" });
});

test("the desktop extension passes the key entered", async () => {
  expect(await desktopEnv({ api_key: "k" })).toEqual({ TINIFY_API_KEY: "k" });
});
