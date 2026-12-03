/**
 * The commands, the key, argument errors and dry runs, for both builds. Nothing here
 * needs the fake to compress: compress.test.ts does that.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import pkg from "../../package.json";
import { IS_ROOT, IS_WINDOWS, touchFile } from "../helpers";
import { ACCEPTED_KEY, REJECTED_KEY } from "./fake-api";
import { BUILDS, parseReport } from "./harness";
import { writeImage } from "./images";
import { type Sandbox, useE2E } from "./setup";

const AWS = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" };
const NO_KEY = { TINIFY_API_KEY: undefined };

const configFile = (s: Sandbox) => join(s.home, ".config", "tinify", "config.json");

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);

  test("--version, -V and `tinify version` print package.json's version", async () => {
    const s = e().sandbox();
    for (const args of [["--version"], ["-V"], ["version"]]) {
      expect(await s.tinify(args)).toEqual({ code: 0, stdout: `${pkg.version}\n`, stderr: "" });
    }
  });

  test("--help shows usage, the version command and register", async () => {
    const { code, stdout } = await e().sandbox().tinify(["--help"]);
    expect(code).toBe(0);
    for (const text of ["Usage:", "tinify version", "tinify register", "--dry-run"]) {
      expect(stdout).toContain(text);
    }
  });

  test("register without a terminal prints where to get a key and how to save it", async () => {
    expect(await e().sandbox().tinify(["register"])).toEqual({
      code: 0,
      stdout:
        "Obtain your API key at https://tinypng.com/developers\n" +
        "Then save it with: tinify config --key=<key>\n",
      stderr: "",
    });
  });

  test.each([
    [["--frobnicate"], "Unknown option '--frobnicate'"],
    [[], "usage: tinify <files...>"],
    [["a.png", "--convert=tiff"], "invalid format: tiff"],
    [["a.png", "--method=cover"], "--method requires --resize"],
    [["a.png", "--concurrency=0"], "invalid --concurrency: 0"],
    [["register", "--email=a@b.c"], "Unknown option '--email'"],
    [["a.png", "--convert"], "'--convert <value>' argument missing"],
    [["version", "a.png"], "use ./version"],
  ])("%p → exit 1, `tinify: %s` on stderr, nothing on stdout", async (args, message) => {
    const { code, stdout, stderr } = await e().sandbox().tinify(args);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toStartWith("tinify: ");
    expect(stderr).toContain(message);
  });

  test("-- before a folder named config compresses it", async () => {
    const s = e().sandbox();
    touchFile(s.path("config"), "a.png", 10);
    const { code, stdout } = await s.tinify(["--dry-run", "--", "config"]);
    expect(code).toBe(0);
    expect(parseReport(stdout).results).toHaveLength(1);
  });

  test("no API key in the environment or config → exit 1, says how to set one", async () => {
    const s = e().sandbox();
    const { code, stderr } = await s.tinify([touchFile(s.work, "a.png", 10)], NO_KEY);
    expect(code).toBe(1);
    expect(stderr).toContain("no API key found");
    expect(stderr).toContain("tinify config --key=<key>");
  });

  test("a config.json that isn't JSON is named in the error", async () => {
    const s = e().sandbox();
    mkdirSync(dirname(configFile(s)), { recursive: true });
    writeFileSync(configFile(s), "{");
    const { code, stderr } = await s.tinify([touchFile(s.work, "a.png", 10)], NO_KEY);
    expect(code).toBe(1);
    expect(stderr).toContain(`can't read the API key from ${configFile(s)}`);
  });

  test.skipIf(IS_WINDOWS || IS_ROOT)(
    "a config.json that can't be read is named in the error",
    async () => {
      const s = e().sandbox();
      mkdirSync(dirname(configFile(s)), { recursive: true });
      writeFileSync(configFile(s), '{"api_key":"k"}');
      chmodSync(configFile(s), 0o000);
      const { code, stderr } = await s.tinify([touchFile(s.work, "a.png", 10)], NO_KEY);
      expect(code).toBe(1);
      expect(stderr).toContain(`can't read the API key from ${configFile(s)}`);
      expect(stderr).toContain("EACCES");
    },
  );

  test("config --key saves the key in ~/.config/tinify, readable only by you", async () => {
    const s = e().sandbox();
    expect(await s.tinify(["config", "--key=abc123"])).toEqual({
      code: 0,
      stdout: "API key saved.\n",
      stderr: "",
    });
    const file = configFile(s);
    expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ api_key: "abc123" });
    // Windows has no owner-only mode bits; the profile folder is private to its user.
    if (!IS_WINDOWS) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  test("config --key replaces a saved key", async () => {
    const s = e().sandbox();
    await s.tinify(["config", "--key=first"]);
    expect((await s.tinify(["config", "--key=second"])).code).toBe(0);
    expect(JSON.parse(readFileSync(configFile(s), "utf-8"))).toEqual({ api_key: "second" });
  });

  test("TINIFY_API_KEY wins over the config file", async () => {
    const s = e().sandbox();
    const image = touchFile(s.work, "a.png", 10);

    await s.tinify(["config", `--key=${REJECTED_KEY}`]);
    const accepted = await s.tinify([image, "--dry-run"], { TINIFY_API_KEY: ACCEPTED_KEY });
    expect(accepted.code).toBe(0);
    const withEnv = await s.tinify([image], { TINIFY_API_KEY: ACCEPTED_KEY });
    expect(withEnv.stderr).not.toContain("rejected");

    await s.tinify(["config", `--key=${ACCEPTED_KEY}`]);
    const rejected = await s.tinify([image], { TINIFY_API_KEY: REJECTED_KEY });
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("API key rejected by Tinify");
  });

  test("every request names tinify-cli and its version in the User-Agent", async () => {
    const s = e().sandbox();
    const { code } = await s.tinify([writeImage(s.path("a.png"))]);
    expect(code).toBe(0);
    expect(e().api.requests.length).toBeGreaterThan(1);
    for (const r of e().api.requests) {
      expect(r.userAgent).toEndWith(` TinifyCLI/${pkg.version}`);
    }
  });

  test("a rejected key stops the run before anything is uploaded", async () => {
    const s = e().sandbox();
    const { code, stderr } = await s.tinify([touchFile(s.work, "a.png", 10)], {
      TINIFY_API_KEY: REJECTED_KEY,
    });
    expect(code).toBe(1);
    expect(stderr).toContain("API key rejected by Tinify");
    expect(e().api.requests).toHaveLength(1);
    expect(e().api.requests[0]?.bodySize).toBe(0);
  });

  test("a config.json saved by Notepad (BOM, CRLF) is read", async () => {
    const s = e().sandbox();
    const file = configFile(s);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `﻿{\r\n  "api_key": "${REJECTED_KEY}"\r\n}\r\n`);
    const { stderr } = await s.tinify([touchFile(s.work, "a.png", 10)], NO_KEY);
    // Rejected by the fake, so the key was read.
    expect(stderr).toContain("API key rejected by Tinify");
  });

  test("a dry run prints one JSON object with every result, and writes nothing", async () => {
    const s = e().sandbox();
    const images = s.path("images");
    touchFile(images, "a.png", 100);
    touchFile(images, "sub/b.jpg", 200);
    touchFile(images, "notes.txt", 5);
    const out = s.path("out");

    const { code, stdout, stderr } = await s.tinify(
      [images, "--convert=webp", `--output=${out}`, "--dry-run"],
      NO_KEY,
    );

    expect(code).toBe(0);
    expect(stderr).toBe("");
    const report = parseReport(stdout);
    expect(report.dryRun).toBe(true);
    expect(report.results.map((r) => r.outputPath).toSorted()).toEqual([
      join(out, "a.webp"),
      join(out, "sub", "b.webp"),
    ]);
    expect(existsSync(out)).toBe(false);
    expect(e().api.requests).toHaveLength(0);
  });

  test("unsupported inputs are warned about; with no image left, exit 1", async () => {
    const s = e().sandbox();
    const { code, stdout, stderr } = await s.tinify([touchFile(s.work, "a.txt")]);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("unsupported format");
    expect(stderr).toContain("no valid image files found");
  });

  test("--output naming a file is refused, and the file is left alone", async () => {
    const s = e().sandbox();
    const out = s.path("out.txt");
    writeFileSync(out, "keep me");
    const { code, stderr } = await s.tinify([
      touchFile(s.work, "a.png", 10),
      `--output=${out}`,
      "--dry-run",
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("is a file, not a folder");
    expect(readFileSync(out, "utf-8")).toBe("keep me");
  });

  test("S3 output without AWS keys is refused", async () => {
    const s = e().sandbox();
    const { code, stderr } = await s.tinify([
      touchFile(s.work, "a.png", 10),
      "--output=s3://bucket/x/",
    ]);
    expect(code).toBe(1);
    expect(stderr).toContain("AWS_ACCESS_KEY_ID");
    expect(e().api.uploads()).toHaveLength(0);
  });

  test("S3 output to one exact key with several files is refused", async () => {
    const s = e().sandbox();
    const files = [touchFile(s.work, "a.png", 10), touchFile(s.work, "b.png", 10)];
    const { code, stderr } = await s.tinify(
      [...files, "--output=s3://bucket/hero.png", "--dry-run"],
      AWS,
    );
    expect(code).toBe(1);
    expect(stderr).toContain("no trailing slash");
  });

  test("a dry run into an S3 folder lists the keys it would write", async () => {
    const s = e().sandbox();
    const { code, stdout } = await s.tinify([
      touchFile(s.work, "a.png", 10),
      "--output=s3://bucket/assets/",
      "--convert=avif",
      "--dry-run",
    ]);
    expect(code).toBe(0);
    expect(parseReport(stdout).results[0]?.outputPath).toBe("s3://bucket/assets/a.avif");
  });

  test("S3:// in capitals is S3, not a local folder", async () => {
    const s = e().sandbox();
    const { code, stdout } = await s.tinify(
      [touchFile(s.work, "a.png", 10), "--output=S3://bucket/x/", "--dry-run"],
      AWS,
    );
    expect(code).toBe(0);
    expect(parseReport(stdout).results[0]?.outputPath).toBe("s3://bucket/x/a.png");
    expect(existsSync(s.path("S3:"))).toBe(false);
  });
});
