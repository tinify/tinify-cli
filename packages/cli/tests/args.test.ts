import { describe, expect, test } from "bun:test";

import { CliError } from "@tinify/core/errors";

import { type ParsedArgs, parseArgs } from "../src/index";

const parse = (...args: string[]) => parseArgs(["bun", "tinify", ...args]);

describe("parseArgs", () => {
  test("collects positional args in order", () => {
    expect(parse("a.png", "b.jpg", "dir/").positional).toEqual(["a.png", "b.jpg", "dir/"]);
  });

  test("no args → compress command, no files", () => {
    expect(parse()).toMatchObject({ command: "compress", positional: [] });
  });

  test.each<[string, keyof ParsedArgs]>([
    ["--help", "help"],
    ["-h", "help"],
    ["--version", "version"],
    ["-V", "version"],
    ["--json", "json"],
    ["--no-progress", "no-progress"],
    ["--dry-run", "dry-run"],
    ["--verbose", "verbose"],
    ["-v", "verbose"],
  ])("%s sets %s (default false)", (flag, field) => {
    expect(parse("img.png")[field]).toBe(false);
    expect(parse("img.png", flag)[field]).toBe(true);
  });

  test.each<[string, keyof ParsedArgs, string]>([
    ["--convert=webp", "convert", "webp"],
    ["--output=s3://bucket/path", "output", "s3://bucket/path"],
    ["--output=a=b", "output", "a=b"],
    ["--resize=800x600", "resize", "800x600"],
    ["--method=cover", "method", "cover"],
    ["--concurrency=4", "concurrency", "4"],
  ])("%s → %s", (flag, field, value) => {
    expect(parse("img.png", flag)[field]).toBe(value);
  });

  test("unknown option throws a CliError", () => {
    expect(() => parse("--unknown")).toThrow(CliError);
    expect(() => parse("--unknown")).toThrow("Unknown option '--unknown'");
    expect(() => parse("-x")).toThrow("Unknown option '-x'");
  });

  test("a value can follow its option after a space", () => {
    expect(parse("img.png", "--output", "out")).toMatchObject({
      output: "out",
      positional: ["img.png"],
    });
  });

  test("a missing value, or a value on a flag, throws a CliError", () => {
    expect(() => parse("img.png", "--convert")).toThrow(CliError);
    expect(() => parse("img.png", "--convert")).toThrow("'--convert <value>' argument missing");
    expect(() => parse("img.png", "--json=1")).toThrow("'--json' does not take an argument");
  });

  test("short flags combine", () => {
    expect(parse("img.png", "-vV")).toMatchObject({ verbose: true, version: true });
  });

  test("-- ends option parsing: later words are files, even dashed ones", () => {
    expect(parse("--", "-weird.png", "config")).toMatchObject({
      command: "compress",
      positional: ["-weird.png", "config"],
    });
  });
});

describe("parseArgs — subcommands", () => {
  test("config --key", () => {
    expect(parse("config", "--key=abc123")).toMatchObject({
      command: "config",
      key: "abc123",
    });
  });

  test("register", () => {
    expect(parse("register")).toMatchObject({ command: "register", positional: [] });
  });

  test("version", () => {
    expect(parse("version")).toMatchObject({ command: "version", positional: [] });
    expect(() => parse("version", "photo.png")).toThrow("use ./version");
  });

  test("options may come before the subcommand", () => {
    expect(parse("--verbose", "config", "--key=abc")).toMatchObject({
      command: "config",
      key: "abc",
      verbose: true,
    });
  });

  test("only the first word can be a subcommand", () => {
    expect(parse("photo.png", "config")).toMatchObject({
      command: "compress",
      positional: ["photo.png", "config"],
    });
  });

  test("./config is a path, not the subcommand", () => {
    expect(parse("./config")).toMatchObject({ command: "compress", positional: ["./config"] });
  });

  test("a subcommand with file arguments throws, pointing at ./name", () => {
    expect(() => parse("config", "photo.png")).toThrow("use ./config");
    expect(() => parse("register", "photo.png")).toThrow("use ./register");
  });

  test("--key outside `config` throws instead of being ignored", () => {
    expect(() => parse("photo.png", "--key=abc")).toThrow("--key only works with `tinify config`");
  });

  test("--email/--name are no longer options", () => {
    expect(() => parse("register", "--email=a@b.c")).toThrow("Unknown option '--email'");
    expect(() => parse("register", "--name=x")).toThrow("Unknown option '--name'");
  });
});
