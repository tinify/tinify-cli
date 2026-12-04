import { expect, test } from "bun:test";
import { resolve, sep } from "node:path";

import { ToolError } from "../src/errors";
import { fullPath } from "../src/paths";

const IS_WINDOWS = process.platform === "win32";

test("~ and ~/photos expand under home", () => {
  // A full path on every system, as homedir() is.
  const home = resolve("/home/u");
  expect(fullPath("~", "paths", home)).toBe(home);
  expect(fullPath("~/photos", "paths", home)).toBe(resolve("/home/u/photos"));
  // A shell reads a doubled slash as one.
  expect(fullPath("~//photos", "paths", home)).toBe(resolve("/home/u/photos"));
});

test("an absolute path is returned resolved", () => {
  const unnormalized = `${resolve("/a")}${sep}b${sep}..${sep}c`;
  expect(fullPath(unnormalized, "paths")).toBe(resolve("/a/c"));
});

test("a relative path is refused, naming the parameter", () => {
  expect(() => fullPath("photos/a.png", "output_dir")).toThrow(
    "output_dir must be a full path, got: photos/a.png",
  );
  try {
    fullPath("photos/a.png", "output_dir");
  } catch (err) {
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("relative-path");
  }
});

test("~user and a lone dot are not full paths", () => {
  expect(() => fullPath("~bob/x", "paths", "/home/u")).toThrow("must be a full path");
  expect(() => fullPath(".", "paths", "/home/u")).toThrow("must be a full path");
});

const w = (value: string, home = "C:\\Users\\u") => fullPath(value, "paths", home, "win32");

test("Windows rules, on any platform: a drive letter or UNC root is full", () => {
  expect(w("C:\\photos\\..\\a")).toBe("C:\\a");
  expect(w("c:/photos")).toBe("c:\\photos");
  expect(w("~")).toBe("C:\\Users\\u");
  expect(w("~\\x")).toBe("C:\\Users\\u\\x");
  expect(w("~/x")).toBe("C:\\Users\\u\\x");
  expect(w("~\\\\x")).toBe("C:\\Users\\u\\x");
  expect(w("\\\\server\\share\\a.png")).toBe("\\\\server\\share\\a.png");
  expect(w("//server/share/a.png")).toBe("\\\\server\\share\\a.png");
});

test.each(["photos\\a.png", "\\photos", "/photos", "/c/Users/u", "C:photos", "\\\\server"])(
  "Windows rules: %p is not a full path",
  (value) => {
    expect(() => fullPath(value, "paths", "C:\\Users\\u", "win32")).toThrow(
      `paths must be a full path, got: ${value}`,
    );
  },
);

test.skipIf(!IS_WINDOWS)("Windows: real platform accepts C:\\ and refuses photos\\a.png", () => {
  expect(fullPath("C:\\photos", "paths")).toBe(resolve("C:\\photos"));
  expect(() => fullPath("photos\\a.png", "paths")).toThrow("must be a full path");
});
