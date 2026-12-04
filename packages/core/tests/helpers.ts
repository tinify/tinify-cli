import { mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The real media type constants: mocking "tinify" doesn't reach this path.
import Format from "tinify/lib/tinify/Format";

import type { UI } from "../src/compress";
import type { ResolvedFile } from "../src/files";

/** Stand-ins for tinify's error classes, with the same hierarchy and `status` field. */
class TinifyError extends Error {
  constructor(
    message = "",
    readonly status?: number,
  ) {
    super(message);
  }
}
class AccountError extends TinifyError {}
class ClientError extends TinifyError {}
class ServerError extends TinifyError {}
class ConnectionError extends TinifyError {}

export function makeTinifyMock() {
  const meta = {
    width: mock(() => Promise.resolve(800)),
    height: mock(() => Promise.resolve(600)),
  };
  const result = {
    extension: mock(() => Promise.resolve("webp")),
    toBuffer: mock(() => Promise.resolve(new Uint8Array(1000))),
    size: mock(() => Promise.resolve(1000)),
    width: mock(() => Promise.resolve(800)),
    height: mock(() => Promise.resolve(600)),
    mediaType: mock(() => Promise.resolve("image/png")),
  };
  const source = {
    convert: mock(() => source),
    resize: mock(() => source),
    result: mock(() => result),
    store: mock((_opts?: unknown) => meta),
  };
  return {
    default: {
      key: "",
      fromFile: mock((_path?: string) => source),
      fromBuffer: mock((_data?: Uint8Array) => source),
      validate: mock(() => Promise.resolve()),
      Format,
      Error: TinifyError,
      AccountError,
      ClientError,
      ServerError,
      ConnectionError,
    },
    source,
    result,
    meta,
  };
}

/** Sets environment variables; the returned function restores them, deleting any that were unset. */
export function setEnv(vars: Record<string, string | undefined>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  applyEnv(vars);
  return () => applyEnv(saved);
}

// `process.env.X = undefined` would store the string "undefined", so unset values are deleted.
function applyEnv(values: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export const IS_WINDOWS = process.platform === "win32";
export const IS_ROOT = process.getuid?.() === 0;

export function tempDir(prefix = "tinify-cli-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanDir(dir: string) {
  rmSync(dir, { recursive: true, force: true });
}

/** Creates `dir/name` (and its parent folders) filled with `size` zero bytes. */
export function touchFile(dir: string, name: string, size = 0): string {
  const filePath = join(dir, name);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.alloc(size));
  return filePath;
}

/** A file on disk, as resolveFiles would report it for an input directory `dir`. */
export function imageFile(dir: string, name: string, size = 1000): ResolvedFile {
  return { filePath: touchFile(dir, name, size), relativePath: name };
}

export function mockUI(): UI {
  return {
    start: mock(() => {}),
    onFileComplete: mock(() => {}),
    onFileError: mock(() => {}),
    onFileSkipped: mock(() => {}),
    finish: mock(async () => {}),
    error: mock(() => {}),
    warn: mock(() => {}),
    verbose: mock(() => {}),
  };
}
