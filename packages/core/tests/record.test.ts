import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { join } from "node:path";

import { loadRecord, recordLine, sha256 } from "../src/record";
import { cleanDir, IS_WINDOWS, tempDir } from "./helpers";

let dir: string;
let file: string;
let warn: ReturnType<typeof mock<(message: string) => void>>;
const hash = (s: string) => sha256(Buffer.from(s));
const fit800 = { method: "fit", width: 800, height: 600 } as const;

beforeEach(() => {
  dir = tempDir();
  file = join(dir, "compressed");
  warn = mock(() => {});
});

afterEach(() => cleanDir(dir));

test("recordLine: settings in fixed order, hash last", () => {
  const h = hash("a");
  expect(recordLine(h, {})).toBe(h);
  expect(recordLine(h, { resize: fit800 })).toBe(`resize=fit:800x600 ${h}`);
  expect(recordLine(h, { convert: "webp", resize: { method: "scale", width: 800 } })).toBe(
    `resize=scale:800x convert=webp ${h}`,
  );
  expect(recordLine(h, { resize: { method: "scale", height: 600 } })).toBe(
    `resize=scale:x600 ${h}`,
  );
});

test("each entry is a newline and its line; a new load reads them back", async () => {
  const rec = await loadRecord(warn, dir);
  await rec.add(hash("a"), {});
  await rec.add(hash("b"), { resize: fit800, convert: "best" });
  expect(readFileSync(file, "utf8")).toBe(
    `\n${hash("a")}\nresize=fit:800x600 convert=best ${hash("b")}`,
  );
  expect((await loadRecord(warn, dir)).has(hash("b"), {})).toBe(true);
  expect(warn).not.toHaveBeenCalled();
});

test("lookups: a plain query matches any settings; resize and best must match", async () => {
  const rec = await loadRecord(warn, dir);
  await rec.add(hash("plain"), {});
  await rec.add(hash("best"), { resize: fit800, convert: "best" });
  expect(rec.has(hash("plain"), {})).toBe(true);
  expect(rec.has(hash("plain"), { resize: fit800 })).toBe(false);
  expect(rec.has(hash("plain"), { convert: "best" })).toBe(false);
  expect(rec.has(hash("best"), {})).toBe(true);
  expect(rec.has(hash("best"), { resize: fit800 })).toBe(true);
  expect(rec.has(hash("best"), { resize: { method: "fit", width: 400, height: 300 } })).toBe(false);
  expect(rec.has(hash("best"), { convert: "best", resize: fit800 })).toBe(true);
  expect(rec.has(hash("other"), {})).toBe(false);
});

test("CRLF lines are read; cut, unknown and malformed lines are ignored", async () => {
  writeFileSync(
    file,
    [
      "",
      `${hash("crlf")}\r`,
      "resize=fit:800x60",
      hash("cut").slice(0, 40),
      `quality=80 ${hash("future")}`,
      `${hash("space")} `,
      `convert=webp resize=fit:1x1 ${hash("order")}`,
      hash("upper").toUpperCase(),
      `resize=fit:x ${hash("nodims")}`,
    ].join("\n"),
  );
  const rec = await loadRecord(warn, dir);
  expect(rec.has(hash("crlf"), {})).toBe(true);
  for (const s of ["future", "space", "order", "upper", "nodims"]) {
    expect(rec.has(hash(s), {})).toBe(false);
  }
  expect(warn).not.toHaveBeenCalled();
});

test("an entry added after a cut-off last line is read on the next load", async () => {
  writeFileSync(file, `\n${hash("a")}\n${hash("b").slice(0, 32)}`);
  await (await loadRecord(warn, dir)).add(hash("c"), {});
  const again = await loadRecord(warn, dir);
  expect(again.has(hash("a"), {})).toBe(true);
  expect(again.has(hash("c"), {})).toBe(true);
});

test("a line already recorded isn't appended again", async () => {
  const rec = await loadRecord(warn, dir);
  await rec.add(hash("a"), {});
  await rec.add(hash("a"), {});
  await (await loadRecord(warn, dir)).add(hash("a"), {});
  expect(readFileSync(file, "utf8")).toBe(`\n${hash("a")}`);
});

test("each entry is one write, synced before close", async () => {
  const realOpen = fsp.open;
  const calls: string[] = [];
  const open = spyOn(fsp, "open").mockImplementation((async (
    ...args: Parameters<typeof fsp.open>
  ) => {
    const handle = await realOpen(...args);
    // Each call is recorded as it starts and as it finishes: one that doesn't wait for
    // the one before starts before that one's "done".
    for (const name of ["write", "sync", "close"] as const) {
      const real = handle[name].bind(handle) as (...a: unknown[]) => Promise<unknown>;
      (handle as unknown as Record<string, unknown>)[name] = async (...a: unknown[]) => {
        calls.push(name);
        const value = await real(...a);
        calls.push(`${name} done`);
        return value;
      };
    }
    return handle;
  }) as typeof fsp.open);
  try {
    const rec = await loadRecord(warn, dir);
    await rec.add(hash("a"), {});
    expect(calls).toEqual(["write", "write done", "sync", "sync done", "close", "close done"]);
  } finally {
    open.mockRestore();
  }
});

test("loading creates nothing; the first entry creates the folder (0700) and file (0600)", async () => {
  const nested = join(dir, "a", "b");
  const rec = await loadRecord(warn, nested);
  expect(existsSync(nested)).toBe(false);
  await rec.add(hash("a"), {});
  if (!IS_WINDOWS) {
    expect(statSync(nested).mode & 0o777).toBe(0o700);
    expect(statSync(join(nested, "compressed")).mode & 0o777).toBe(0o600);
  }
});

test("an unreadable record warns once; nothing is looked up or added", async () => {
  mkdirSync(file); // EISDIR on read
  const rec = await loadRecord(warn, dir);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]![0]).toStartWith(`tinify: can't read ${file} (`);
  await rec.add(hash("a"), {});
  expect(warn).toHaveBeenCalledTimes(1);
  expect(statSync(file).isDirectory()).toBe(true);
});

test("an unwritable record warns once, then stops appending; add never rejects", async () => {
  const blocked = join(dir, "blocked");
  const rec = await loadRecord(warn, blocked);
  writeFileSync(blocked, "a file where the folder should be");
  await rec.add(hash("a"), {});
  await rec.add(hash("b"), {});
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]![0]).toStartWith(
    `tinify: can't write to ${join(blocked, "compressed")} (`,
  );
});

test("two records appending to one file at once lose nothing", async () => {
  const [one, two] = await Promise.all([loadRecord(warn, dir), loadRecord(warn, dir)]);
  await Promise.all(
    Array.from({ length: 200 }, (_, i) => [
      one.add(hash(`1-${i}`), {}),
      two.add(hash(`2-${i}`), {}),
    ]).flat(),
  );
  const all = await loadRecord(warn, dir);
  for (let i = 0; i < 200; i++) {
    expect(all.has(hash(`1-${i}`), {})).toBe(true);
    expect(all.has(hash(`2-${i}`), {})).toBe(true);
  }
});
