/**
 * Compressing, converting and resizing for real, against the fake: what ends up on disk,
 * what reached the API, and what was refused before any upload.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

import { BUILDS, parseReport } from "./harness";
import {
  EXTENSION,
  formatOfPath,
  type ImageFormat,
  MEDIA_TYPE,
  readMarker,
  writeImage,
} from "./images";
import { checkedRun, knownBug, setupOnce } from "./known-bug";
import { IS_ROOT, IS_WINDOWS, OS } from "./os";
import { type Sandbox, useE2E } from "./setup";

const markerAt = (path: string) => readMarker(readFileSync(path));

/** The file at `path` holds the result of input `id`, of media type `type`. */
function expectResult(path: string, id: string, type: string) {
  expect(markerAt(path)).toMatchObject({ id, gen: 1, type });
}

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);
  const uploads = () => e().api.uploads().length;

  describe("inputs", () => {
    test("an image is compressed in place", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const { code, stdout } = await s.tinify([a]);
      expect(code).toBe(0);
      expectResult(a, "a.png", "image/png");
      expect(parseReport(stdout).results[0]?.outputPath).toBe(a);
      expect(uploads()).toBe(1);
    });

    test("files and a folder, walked recursively", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      writeImage(s.path("dir", "b.jpg"));
      writeImage(s.path("dir", "sub", "c.webp"));
      writeFileSync(s.path("dir", "notes.txt"), "notes");
      const { code, stdout, stderr } = await s.tinify([a, s.path("dir")]);
      expect(code).toBe(0);
      expect(parseReport(stdout).results).toHaveLength(3);
      expect(readFileSync(s.path("dir", "notes.txt"), "utf8")).toBe("notes");
      expect(stderr).toBe("");
    });

    test("an unsupported input is a warning; the rest is done", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      writeFileSync(s.path("notes.txt"), "notes");
      const { code, stdout, stderr } = await s.tinify([s.path("notes.txt"), a]);
      expect(code).toBe(0);
      expect(parseReport(stdout).failures).toBeUndefined();
      expect(stderr).toContain("unsupported format");
      expectResult(a, "a.png", "image/png");
    });

    test("a missing input stops the run before anything is uploaded", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      const { code, stdout, stderr } = await s.tinify([a, s.path("out")]);
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(`tinify: ${s.path("out")}: not found`);
      expect(stderr).toContain("tinify: a path you named doesn't exist; nothing was compressed");
      expect(readFileSync(a)).toEqual(before);
      expect(uploads()).toBe(0);
    });

    test.skipIf(IS_WINDOWS || IS_ROOT)(
      "an unreadable folder is a failure; the rest is compressed",
      async () => {
        const s = e().sandbox();
        const a = writeImage(s.path("photos", "a.png"));
        writeImage(s.path("photos", "private", "b.png"));
        chmodSync(s.path("photos", "private"), 0o000);
        try {
          const { code, stdout } = await s.tinify([s.path("photos")]);
          expect(code).toBe(1);
          expect(parseReport(stdout).failures).toEqual([
            { path: s.path("photos", "private"), message: "can't read this folder (EACCES)" },
          ]);
          expectResult(a, "a.png", "image/png");
          expect(uploads()).toBe(1);
        } finally {
          chmodSync(s.path("photos", "private"), 0o755);
        }
      },
    );

    test.skipIf(IS_WINDOWS)("a FIFO named among the inputs is a warning", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      Bun.spawnSync(["mkfifo", s.path("pipe.png")]);
      const { code, stderr } = await s.tinify([s.path("pipe.png"), a]);
      expect(code).toBe(0);
      expect(stderr).toContain("not a file or folder");
    });

    test("the same file twice and overlapping inputs are uploaded once", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const c = writeImage(s.path("dir", "sub", "c.webp"));
      const { code } = await s.tinify([s.path("dir"), s.path("dir", "sub"), c, a, a]);
      expect(code).toBe(0);
      expect(uploads()).toBe(2);
    });

    test("every extension, also in capitals", async () => {
      const s = e().sandbox();
      const names = ["a.png", "b.jpg", "c.jpeg", "d.webp", "e.avif", "f.jxl", "G.PNG", "h.JpEg"];
      const files = names.map((name) => writeImage(s.path(name)));
      const { code, stdout } = await s.tinify(files);
      expect(code).toBe(0);
      expect(parseReport(stdout).results).toHaveLength(8);
      for (const [i, file] of files.entries()) {
        expectResult(file, names[i]!, MEDIA_TYPE[formatOfPath(file)]);
      }
    });

    test("relative paths and trailing separators", async () => {
      const s = e().sandbox();
      writeImage(s.path("images", "a.png"));
      writeImage(s.path("images", "sub", "b.png"));
      const { code, stdout } = await s.tinify([`images${sep}`, `--output=out${sep}`]);
      expect(code).toBe(0);
      expectResult(s.path("out", "a.png"), "a.png", "image/png");
      expectResult(s.path("out", "sub", "b.png"), "b.png", "image/png");
      for (const result of parseReport(stdout).results) expect(isAbsolute(result.path)).toBe(true);
    });
  });

  describe("in place", () => {
    test("the inode is kept: a hard link sees the result", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const keep = s.path("keep.png");
      linkSync(a, keep);
      const ino = statSync(a, { bigint: true }).ino;
      expect((await s.tinify([a])).code).toBe(0);
      expect(statSync(a, { bigint: true }).ino).toBe(ino);
      expectResult(keep, "a.png", "image/png");
    });

    test.skipIf(IS_WINDOWS)("a 0600 image's new files are 0600 too", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      chmodSync(a, 0o600);
      expect((await s.tinify([a, "--convert=webp"])).code).toBe(0);
      expect(statSync(s.path("a.webp")).mode & 0o777).toBe(0o600);
      expect((await s.tinify([a, `--output=${s.path("out")}`])).code).toBe(0);
      expect(statSync(s.path("out", "a.png")).mode & 0o777).toBe(0o600);
    });

    test.skipIf(IS_WINDOWS)("permission bits are kept", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      chmodSync(a, 0o640);
      expect((await s.tinify([a])).code).toBe(0);
      expect(statSync(a).mode & 0o777).toBe(0o640);
    });

    // chmod 444 sets the read-only flag on Windows.
    test.skipIf(IS_ROOT)("a write-protected image is refused before its upload", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      chmodSync(a, 0o444);
      const before = readFileSync(a);
      try {
        const { code, stdout } = await s.tinify([a]);
        expect(code).toBe(1);
        expect(parseReport(stdout).failures?.[0]?.message).toContain("is not writable");
        expect(uploads()).toBe(0);
        expect(readFileSync(a)).toEqual(before);
      } finally {
        chmodSync(a, 0o644);
      }
    });

    test("an image reached through a symlink: the target gets the result, the link stays", async () => {
      const s = e().sandbox();
      const real = writeImage(s.path("real.png"));
      const link = s.path("link.png");
      symlinkSync("real.png", link, "file");
      expect((await s.tinify([link])).code).toBe(0);
      expectResult(real, "real.png", "image/png");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    test("--convert without --output writes next to the original, which stays", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      expect((await s.tinify([a, "--convert=webp"])).code).toBe(0);
      expectResult(s.path("a.webp"), "a.png", "image/webp");
      expect(readFileSync(a)).toEqual(before);
    });
  });

  describe("--output", () => {
    test.each([
      ["--convert=webp", (s: Sandbox) => s.path("a.webp")],
      ["--output", (s: Sandbox) => s.path("out", "a.png")],
    ] as const)(
      "a result's file created during the upload (%s) is refused, and that file kept",
      async (how, target) => {
        const s = e().sandbox();
        const a = writeImage(s.path("a.png"));
        const hold = e().api.hold("a.png");
        const flag = how === "--output" ? `--output=${s.path("out")}` : how;
        const run = s.tinify([a, flag]);
        await hold.arrived;
        writeFileSync(target(s), "someone else's");
        hold.release();
        const { code, stdout } = await run;
        expect(code).toBe(1);
        expect(parseReport(stdout).failures?.[0]?.message).toContain("already exists");
        expect(readFileSync(target(s), "utf8")).toBe("someone else's");
      },
    );

    test("a subfolder named before its folder keeps its place under --output", async () => {
      const s = e().sandbox();
      writeImage(s.path("images", "icons", "logo.png"), "png", "icons/logo.png");
      writeImage(s.path("images", "logo.png"), "png", "logo.png");
      const out = s.path("out");
      const { code } = await s.tinify([
        s.path("images", "icons"),
        s.path("images"),
        `--output=${out}`,
      ]);
      expect(code).toBe(0);
      expectResult(join(out, "icons", "logo.png"), "icons/logo.png", "image/png");
      expectResult(join(out, "logo.png"), "logo.png", "image/png");
    });

    test("... and its key under an S3 folder", async () => {
      const s = e().sandbox();
      writeImage(s.path("images", "icons", "logo.png"));
      writeImage(s.path("images", "logo.png"));
      const { code, stdout } = await s.tinify(
        [s.path("images", "icons"), s.path("images"), "--output=s3://bucket/x/", "--dry-run"],
        { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" },
      );
      expect(code).toBe(0);
      expect(
        parseReport(stdout)
          .results.map((r) => r.outputPath)
          .toSorted(),
      ).toEqual(["s3://bucket/x/icons/logo.png", "s3://bucket/x/logo.png"]);
    });

    test("mirrors subfolders and creates missing folders", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("dir", "a.png"));
      writeImage(s.path("dir", "sub", "b.png"));
      const before = readFileSync(a);
      const out = s.path("out", "x");
      expect((await s.tinify([s.path("dir"), `--output=${out}`])).code).toBe(0);
      expectResult(join(out, "a.png"), "a.png", "image/png");
      expectResult(join(out, "sub", "b.png"), "b.png", "image/png");
      expect(readFileSync(a)).toEqual(before);
    });

    test("images of the same name in two named folders keep their folders", async () => {
      const s = e().sandbox();
      const one = writeImage(s.path("one", "logo.png"), "png", "one");
      const two = writeImage(s.path("two", "logo.png"), "png", "two");
      const out = s.path("out");
      const { code } = await s.tinify([one, two, `--output=${out}`]);
      expect(code).toBe(0);
      expectResult(join(out, "one", "logo.png"), "one", "image/png");
      expectResult(join(out, "two", "logo.png"), "two", "image/png");
    });

    test("naming the folders' shared folder: refused before any upload, originals kept", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("photos", "2024", "a.png"));
      writeImage(s.path("photos", "2025", "b.png"));
      const before = readFileSync(a);
      const { code, stdout } = await s.tinify([
        s.path("photos", "2024"),
        s.path("photos", "2025"),
        `--output=${s.path("photos")}`,
      ]);
      expect(code).toBe(1);
      expect(parseReport(stdout).failures?.[0]?.message).toStartWith(
        "not processed: --output leads back to the image itself",
      );
      expect(uploads()).toBe(0);
      expect(readFileSync(a)).toEqual(before);
    });

    test("naming a file is refused before any upload", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      writeFileSync(s.path("out"), "keep me");
      const { code, stderr } = await s.tinify([a, `--output=${s.path("out")}`]);
      expect(code).toBe(1);
      expect(stderr).toContain("is a file, not a folder");
      expect(uploads()).toBe(0);
      expect(readFileSync(s.path("out"), "utf8")).toBe("keep me");
    });

    test("a relative --output: outputPath is in full, like path", async () => {
      const s = e().sandbox();
      writeImage(s.path("img", "a.png"));
      const first = parseReport((await s.tinify(["img", "--output=out"])).stdout);
      // `path` is in full, from the folder tinify ran in as it sees it (on macOS, /private/var).
      const ranIn = dirname(dirname(first.results[0]?.path ?? ""));
      const result = join(ranIn, "out", "a.png");
      expect(first.results.map((r) => r.outputPath)).toEqual([result]);
      const again = parseReport((await s.tinify(["img", "--output=out"])).stdout);
      expect(again.skipped?.map((r) => r.outputPath)).toEqual([result]);
    });

    test("a different file at a result's path is skipped, not replaced", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      writeImage(s.path("out", "a.png"), "png", "keep me");
      const kept = readFileSync(s.path("out", "a.png"));
      const { code, stdout } = await s.tinify([a, `--output=${s.path("out")}`]);
      expect(code).toBe(0);
      expect(parseReport(stdout).skipped).toEqual([
        { path: a, outputPath: s.path("out", "a.png"), reason: "result-exists" },
      ]);
      expect(uploads()).toBe(0);
      expect(readFileSync(s.path("out", "a.png"))).toEqual(kept);
    });

    test("two inputs with one result: the second is refused, the first is written", async () => {
      const s = e().sandbox();
      const png = writeImage(s.path("a.png"));
      const jpg = writeImage(s.path("a.jpg"));
      const { code, stdout } = await s.tinify([png, jpg, "--convert=webp"]);
      expect(code).toBe(1);
      const { failures } = parseReport(stdout);
      expect(failures).toHaveLength(1);
      expect(failures?.[0]?.path).toBe(jpg);
      expect(failures?.[0]?.message).toContain("output collision");
      expect(uploads()).toBe(1);
      expectResult(s.path("a.webp"), "a.png", "image/webp");
    });

    // On case-insensitive file systems a.webp and A.webp are one file.
    describe.skipIf(OS === "linux")("outputs differing only in case", () => {
      const setup = setupOnce(async () => {
        const s = e().sandbox();
        const { api } = e();
        const files = [writeImage(s.path("a.png")), writeImage(s.path("A.jpg"))];
        const holds = [api.hold("a.png"), api.hold("A.jpg")];
        const run = s.tinify([...files, "--convert=webp"]);
        // Both in flight together, if the CLI lets them be.
        await Promise.race([Promise.all(holds.map((h) => h.arrived)), Bun.sleep(3000)]);
        for (const hold of holds) hold.release();
        // Fixed: the second is refused before its upload. Today it is refused when its new
        // file can't be created, because the first result is there by then, or skipped if
        // that result was there before its upload.
        const report = checkedRun(await run, {
          codes: [0, 1],
          known: /output collision|already exists/,
        });
        return {
          report,
          uploads: api.uploads().length,
          // The one file both names lead to.
          onDisk: markerAt(s.path("a.webp")),
        };
      });

      test("a.png and A.jpg with --convert=webp: one is written, the other refused or skipped", () => {
        const v = setup.get();
        if (!v) return;
        expect(v.report.results).toHaveLength(1);
        expect((v.report.failures?.length ?? 0) + (v.report.skipped?.length ?? 0)).toBe(1);
        // The file holds the result that was reported, not the other one.
        expect(v.onDisk).toMatchObject({
          id: v.report.results[0]?.relativePath,
          gen: 1,
          type: "image/webp",
        });
      });

      knownBug(
        "outputs are compared as case-sensitive strings",
        ["darwin", "win32"],
        "a.png and A.jpg with --convert=webp: the second is refused before its upload",
        () => {
          const v = setup.get();
          if (!v) return;
          expect(v.uploads).toBe(1);
          expect(v.report.failures?.[0]?.message).toContain("output collision");
        },
      );
    });
  });

  describe("--convert", () => {
    test.each(["jpeg", "webp", "avif", "jxl"] as ImageFormat[])("to %s", async (format) => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      const out = s.path("out");
      expect((await s.tinify([a, `--convert=${format}`, `--output=${out}`])).code).toBe(0);
      expectResult(join(out, `a.${EXTENSION[format]}`), "a.png", MEDIA_TYPE[format]);
      expect(readFileSync(a)).toEqual(before);
    });

    test.each(["--convert=webp", "--convert=best"])(
      "%s on a WebP replaces it in place",
      async (flag) => {
        const s = e().sandbox();
        const p = writeImage(s.path("p.webp"));
        const { code, stdout } = await s.tinify([p, flag]);
        expect(code).toBe(0);
        expect(parseReport(stdout).results[0]?.outputPath).toBe(p);
        expectResult(p, "p.webp", "image/webp");
      },
    );

    test.each(["a.jpg", "a.JPEG"])(
      "--convert=jpeg on %s compresses it in place, name unchanged",
      async (name) => {
        const s = e().sandbox();
        const p = writeImage(s.path(name));
        const { code, stdout } = await s.tinify([p, "--convert=jpeg"]);
        expect(code).toBe(0);
        expect(parseReport(stdout).results[0]?.outputPath).toBe(p);
        expectResult(p, name, "image/jpeg");
        expect(readdirSync(s.work).filter((n) => n !== "home")).toEqual([name]);
      },
    );

    test("--convert=best answering JPEG on a PNG writes a.jpg", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      e().api.shape("a.png", { best: "jpeg" });
      const out = s.path("out");
      const { code, stdout } = await s.tinify([a, "--convert=best", `--output=${out}`]);
      expect(code).toBe(0);
      expect(parseReport(stdout).results[0]?.outputPath).toBe(join(out, "a.jpg"));
    });

    test("an S3 key for --convert=jpeg ends in .jpg", async () => {
      const s = e().sandbox();
      const { stdout } = await s.tinify(
        [writeImage(s.path("a.png")), "--output=s3://bucket/x/", "--convert=jpeg", "--dry-run"],
        { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" },
      );
      expect(parseReport(stdout).results[0]?.outputPath).toBe("s3://bucket/x/a.jpg");
    });

    test("best on a PNG takes the extension from the API", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const out = s.path("out");
      const { code, stdout } = await s.tinify([a, "--convert=best", `--output=${out}`]);
      expect(code).toBe(0);
      expect(parseReport(stdout).results[0]?.outputPath).toBe(join(out, "a.webp"));
      const result = e().api.requests.find((r) => r.path.startsWith("/output/"));
      expect(result?.json).toMatchObject({ convert: { type: "*/*" } });
    });
  });

  describe("--resize", () => {
    test.each([
      [["--resize=100x50"], { method: "fit", width: 100, height: 50 }],
      [["--resize=100x"], { method: "scale", width: 100 }],
      [["--resize=x50"], { method: "scale", height: 50 }],
      [["--resize=100x50", "--method=cover"], { method: "cover", width: 100, height: 50 }],
      [["--resize=100x50", "--method=thumb"], { method: "thumb", width: 100, height: 50 }],
      [["--resize=100x50", "--convert=webp"], { method: "fit", width: 100, height: 50 }],
    ] as Array<[string[], { method: string; width?: number; height?: number }]>)(
      "%p reaches the API as %o",
      async (flags, resize) => {
        const s = e().sandbox();
        const a = writeImage(s.path("a.png"));
        const out = s.path("out");
        const { code, stdout } = await s.tinify([a, `--output=${out}`, ...flags]);
        expect(code).toBe(0);
        const result = e().api.requests.find((r) => r.path.startsWith("/output/"));
        expect((result?.json as { resize?: unknown } | undefined)?.resize).toEqual(resize);
        if (flags.includes("--convert=webp")) {
          expect(result?.json).toMatchObject({ convert: { type: "image/webp" } });
        }
        const [report] = parseReport(stdout).results;
        expect(markerAt(report!.outputPath!)?.resize).toEqual(resize);
        expect(report?.output).toMatchObject({
          width: resize.width ?? 800,
          height: resize.height ?? 600,
        });
      },
    );
  });

  describe("--dry-run and output", () => {
    test("--dry-run lists every planned result, writes nothing, needs no key, sends nothing", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("dir", "a.png"));
      writeImage(s.path("dir", "sub", "b.jpg"));
      const before = readFileSync(a);
      const out = s.path("out");
      const { code, stdout } = await s.tinify(
        [s.path("dir"), "--dry-run", "--convert=webp", `--output=${out}`],
        { TINIFY_API_KEY: undefined },
      );
      expect(code).toBe(0);
      const report = parseReport(stdout);
      expect(report.dryRun).toBe(true);
      expect(report.results.map((r) => r.outputPath).toSorted()).toEqual([
        join(out, "a.webp"),
        join(out, "sub", "b.webp"),
      ]);
      expect(e().api.requests).toHaveLength(0);
      expect(existsSync(out)).toBe(false);
      expect(readFileSync(a)).toEqual(before);
    });

    // A real pipe whose reader exits after one byte, so the CLI's next write gets EPIPE.
    test.skipIf(IS_WINDOWS)(
      "a reader that stops early (tinify … | head -c 1) is not an error",
      async () => {
        const s = e().sandbox();
        for (let i = 0; i < 1000; i++) writeImage(s.path("many", `${i}.png`), "png", "x", 200);
        const { code, stderr } = await s.tinify(
          [s.path("many"), "--dry-run"],
          {},
          { stdoutTo: "> >(head -c 1 > /dev/null)" },
        );
        expect(stderr).toBe("");
        expect(code).toBe(0);
      },
    );

    test.skipIf(!IS_WINDOWS)(
      "a reader that stops early (closed early, Windows) is not an error",
      async () => {
        const s = e().sandbox();
        // A report well past the 64 KiB a pipe holds, so the CLI is still writing when the reader goes.
        for (let i = 0; i < 1000; i++) writeImage(s.path("many", `${i}.png`), "png", "x", 200);
        const { code, stderr } = await s.tinify(
          [s.path("many"), "--dry-run"],
          {},
          {
            closeStdoutEarly: true,
          },
        );
        expect(stderr).toBe("");
        expect(code).toBe(0);
      },
    );

    // Bun (1.3.10) loses what is still queued for a pipe when the process exits.
    test.skipIf(IS_WINDOWS)("a report longer than a pipe holds arrives whole", async () => {
      const s = e().sandbox();
      const count = 1000;
      for (let i = 0; i < count; i++) writeImage(s.path("many", `${i}.png`), "png", "x", 200);
      const { code, stdout } = await s.tinify(
        [s.path("many"), "--dry-run"],
        {},
        {
          stdoutTo: "> >(cat)",
        },
      );
      expect(code).toBe(0);
      expect(Buffer.byteLength(stdout)).toBeGreaterThan(64 * 1024);
      expect(parseReport(stdout).results).toHaveLength(count);
    });

    // /dev/full refuses every write with ENOSPC, as a full disk does. Linux only.
    test.skipIf(!existsSync("/dev/full"))(
      "a report that can't be written (a full disk) fails the run, and says so",
      async () => {
        const s = e().sandbox();
        const { code, stdout, stderr } = await s.tinify(
          [writeImage(s.path("a.png")), "--dry-run"],
          {},
          { stdoutTo: "> /dev/full" },
        );
        expect(code).toBe(1);
        expect(stdout).toBe("");
        expect(stderr).toStartWith("tinify: couldn't write the results: ");
        expect(stderr).toContain("ENOSPC");
      },
    );

    test("--json prints the same report", async () => {
      const s = e().sandbox();
      const { code, stdout } = await s.tinify([writeImage(s.path("a.png")), "--json"]);
      expect(code).toBe(0);
      expect(parseReport(stdout).results).toHaveLength(1);
    });

    test("--verbose lines go in the report's log", async () => {
      const s = e().sandbox();
      writeImage(s.path("a.png"));
      // Named as a person types it: the log shows images from the current folder, and on
      // macOS the sandbox's full path, under the /var symlink, doesn't start with it.
      const { stdout } = await s.tinify(["a.png", "--verbose"]);
      const log = parseReport(stdout).log ?? [];
      expect(log.some((line) => line.startsWith("Uploading a.png"))).toBe(true);
      expect(log.some((line) => line.startsWith("Completed a.png"))).toBe(true);
    });
  });

  describe("results without headers", () => {
    test("a larger result without Content-Length leaves the image as it is", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      e().api.shape("a.png", { larger: true, noContentLength: true });
      const { code, stdout } = await s.tinify([a]);
      expect(code).toBe(0);
      expect(readFileSync(a)).toEqual(before);
      expect(parseReport(stdout).results[0]).toMatchObject({
        unchanged: true,
        output: { size: before.length },
      });
    });

    test("missing Image-Width and Image-Height are null in the report", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      e().api.shape("a.png", { noDimensions: true });
      const { stdout } = await s.tinify([a]);
      expect(parseReport(stdout).results[0]?.output).toMatchObject({ width: null, height: null });
    });
  });

  describe("results that aren't smaller", () => {
    test("in place: the image stays as it is, reported unchanged", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      const mtime = statSync(a).mtimeMs;
      e().api.shape("a.png", { larger: true });
      const { code, stdout } = await s.tinify([a]);
      expect(code).toBe(0);
      expect(readFileSync(a)).toEqual(before);
      expect(statSync(a).mtimeMs).toBe(mtime);
      expect(parseReport(stdout).results[0]).toMatchObject({
        unchanged: true,
        output: { size: before.length },
      });
    });

    test("--output: a copy of the original goes there", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      e().api.shape("a.png", { larger: true });
      expect((await s.tinify([a, `--output=${s.path("out")}`])).code).toBe(0);
      expect(readFileSync(s.path("out", "a.png"))).toEqual(readFileSync(a));
    });

    test("--convert to another format: written even though larger", async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      e().api.shape("a.png", { larger: true });
      expect((await s.tinify([a, "--convert=webp"])).code).toBe(0);
      expectResult(s.path("a.webp"), "a.png", "image/webp");
    });

    test.each([
      ["a.jpg", ["--convert=jpeg"]],
      ["b.webp", ["--convert=webp"]],
      ["c.jpg", ["--convert=best"]],
    ])("%s %p, to its own format: the original stays", async (name, flags) => {
      const s = e().sandbox();
      const p = writeImage(s.path(name));
      const before = readFileSync(p);
      e().api.shape(name, { larger: true, best: "jpeg" });
      const { code, stdout } = await s.tinify([p, ...flags]);
      expect(code).toBe(0);
      expect(readFileSync(p)).toEqual(before);
      expect(parseReport(stdout).results[0]).toMatchObject({ unchanged: true });
    });

    test("own format with --resize: written even though larger", async () => {
      const s = e().sandbox();
      const p = writeImage(s.path("a.jpg"));
      e().api.shape("a.jpg", { larger: true });
      expect((await s.tinify([p, "--convert=jpeg", "--resize=100x"])).code).toBe(0);
      expect(markerAt(p)).toMatchObject({ gen: 1 });
    });
  });

  describe.skipIf(IS_WINDOWS)("a write that fails partway", () => {
    // Results are half the upload: big.png's 32 KiB result passes the 8 KiB limit, small.png's 2 KiB doesn't.
    test("in place: that image says it may be damaged; the others are done", async () => {
      const s = e().sandbox();
      const big = writeImage(s.path("big.png"), "png", "big.png", 64 * 1024);
      const small = writeImage(s.path("small.png"), "png", "small.png", 4096);
      const { code, stdout } = await s.tinify([big, small], {}, { fileSizeLimitKiB: 8 });
      expect(code).toBe(1);
      const { results, failures = [] } = parseReport(stdout);
      expect(failures.map((f) => f.path)).toEqual([big]);
      expect(failures[0]!.message).toContain("may be damaged");
      expect(failures[0]!.message).toContain("EFBIG");
      expect(results.map((r) => r.relativePath)).toEqual(["small.png"]);
    });

    test("--output: the partial new file is removed", async () => {
      const s = e().sandbox();
      const big = writeImage(s.path("big.png"), "png", "big.png", 64 * 1024);
      const out = s.path("out");
      const { code, stdout } = await s.tinify(
        [big, `--output=${out}`],
        {},
        { fileSizeLimitKiB: 8 },
      );
      expect(code).toBe(1);
      expect(parseReport(stdout).failures?.[0]?.message).toContain("EFBIG");
      expect(existsSync(join(out, "big.png"))).toBe(false);
    });
  });
});
