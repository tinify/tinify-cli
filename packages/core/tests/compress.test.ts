import { afterEach, beforeEach, describe, expect, type Mock, mock, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync as fsRm,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, join } from "node:path";

import {
  cleanDir,
  imageFile,
  IS_ROOT,
  IS_WINDOWS,
  makeTinifyMock,
  mockUI,
  setEnv,
  tempDir,
} from "./helpers";

// compress.ts holds on to this object; tests swap fresh mocks into it.
const tinifyMock = makeTinifyMock();
mock.module("tinify", () => tinifyMock);

import { type CompressOptions, compressFiles, type UI } from "../src/compress";
import { CliError } from "../src/errors";
import { realPath, resolveFiles } from "../src/files";
import { parseOutputTarget } from "../src/output";
import { loadRecord, sha256 } from "../src/record";

const { AccountError, ClientError, ConnectionError } = tinifyMock.default;

/** Whether the temp folder's file system treats Photo and photo as one name. */
const caseInsensitive = (() => {
  const probe = tempDir();
  try {
    writeFileSync(join(probe, "X"), "");
    return existsSync(join(probe, "x"));
  } finally {
    cleanDir(probe);
  }
})();

let t: ReturnType<typeof makeTinifyMock>;
let dir: string;
let ui: ReturnType<typeof mockUI>;
/** The setTimeout spy of holdTimers, if a test made one. */
let timerSpy: Mock<typeof setTimeout> | undefined;

function opts(overrides: Partial<Omit<CompressOptions, "output">> & { output?: string } = {}) {
  const { output, ...rest } = overrides;
  return { ui, output: parseOutputTarget(output), ...rest };
}

/** The record of compressed images in the test's folder, loaded afresh as a new run would. */
const record = () => loadRecord(() => {}, join(dir, "record"));

beforeEach(() => {
  t = makeTinifyMock();
  Object.assign(tinifyMock.default, t.default);
  dir = tempDir();
  ui = mockUI();
});

afterEach(() => {
  // A test that failed while holding timers doesn't leave the spy on for the next.
  timerSpy?.mockRestore();
  timerSpy = undefined;
  cleanDir(dir);
});

describe("local output", () => {
  test.skipIf(IS_WINDOWS)("new files take the input's permissions", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    chmodSync(photo.filePath, 0o600);
    await compressFiles([photo], opts({ convert: "webp" }));
    expect(statSync(join(dir, "photo.webp")).mode & 0o777).toBe(0o600);
    await compressFiles([photo], opts({ output: join(dir, "out") }));
    expect(statSync(join(dir, "out", "photo.png")).mode & 0o777).toBe(0o600);
  });

  test("compresses in place: the API's bytes replace the input, API data is returned", async () => {
    const file = imageFile(dir, "photo.png", 5000);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array([1, 2, 3]));
    t.result.size.mockImplementation(async () => 3);

    const { results, failures } = await compressFiles([file], opts());

    expect(failures).toEqual([]);
    expect(t.default.fromFile).toHaveBeenCalledWith(file.filePath);
    expect([...readFileSync(file.filePath)]).toEqual([1, 2, 3]);
    expect(results).toEqual([
      {
        input: { size: 5000, type: "image/png" },
        output: { size: 3, type: "image/png", width: 800, height: 600 },
        path: file.filePath,
        outputPath: file.filePath,
        relativePath: "photo.png",
      },
    ]);
  });

  test("--output: writes into the folder, keeps structure, leaves the input untouched", async () => {
    const file = imageFile(dir, "sub/photo.png", 5000);
    const out = join(dir, "out");

    const { results } = await compressFiles([file], opts({ output: out }));

    expect(results[0]!.outputPath).toBe(join(out, "sub/photo.png"));
    expect(readFileSync(join(out, "sub/photo.png")).length).toBe(1000);
    expect(readFileSync(file.filePath).length).toBe(5000);
  });

  test("--convert=webp: converts to image/webp and writes photo.webp beside the input", async () => {
    const file = imageFile(dir, "photo.png", 5000);

    const { results } = await compressFiles([file], opts({ convert: "webp" }));

    expect(t.source.convert).toHaveBeenCalledWith({ type: "image/webp" });
    expect(results[0]!.outputPath).toBe(join(dir, "photo.webp"));
    expect(existsSync(join(dir, "photo.webp"))).toBe(true);
    expect(readFileSync(file.filePath).length).toBe(5000);
  });

  test("--convert=jpeg on photo.jpg compresses it in place", async () => {
    const photo = imageFile(dir, "photo.jpg", 5000);
    t.result.mediaType.mockImplementation(async () => "image/jpeg");
    const { results } = await compressFiles([photo], opts({ convert: "jpeg" }));
    expect(results[0]!.outputPath).toBe(photo.filePath);
    expect(readdirSync(dir)).toEqual(["photo.jpg"]);
  });

  test("--convert=jpeg on photo.png writes photo.jpg", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const { results } = await compressFiles([photo], opts({ convert: "jpeg" }));
    expect(results[0]!.outputPath).toBe(join(dir, "photo.jpg"));
  });

  test("--convert=best answering image/jpeg names the file .jpg", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    t.result.mediaType.mockImplementation(async () => "image/jpeg");
    const { results } = await compressFiles([photo], opts({ convert: "best" }));
    expect(results[0]!.outputPath).toBe(join(dir, "photo.jpg"));
  });

  test("--convert=best: asks for any format and names the file by the API's choice", async () => {
    const file = imageFile(dir, "photo.png");
    t.result.mediaType.mockImplementation(async () => "image/avif");

    const { results } = await compressFiles([file], opts({ convert: "best" }));

    expect(t.source.convert).toHaveBeenCalledWith({ type: "*/*" });
    expect(results[0]!.outputPath).toBe(join(dir, "photo.avif"));
  });

  test("--resize is passed through, and chains with --convert", async () => {
    const file = imageFile(dir, "photo.png");
    const resize = { method: "scale" as const, width: 400 };

    await compressFiles([file], opts({ resize, convert: "webp" }));

    expect(t.source.resize).toHaveBeenCalledWith(resize);
    expect(t.source.convert).toHaveBeenCalled();
  });

  test("input type comes from the extension", async () => {
    const { results } = await compressFiles([imageFile(dir, "photo.jpg")], opts());
    expect(results[0]!.input.type).toBe("image/jpeg");
  });
});

describe("output collisions", () => {
  test("two inputs converting to one name: the second fails without being uploaded", async () => {
    const avif = imageFile(dir, "pic.avif");
    const jxl = imageFile(dir, "pic.jxl");
    const out = join(dir, "out");

    const { results, failures } = await compressFiles(
      [avif, jxl],
      opts({ convert: "webp", output: out }),
    );

    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.relativePath)).toEqual(["pic.avif"]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.message).toContain("output collision");
  });

  test("pic.avif and pic.jxl under best: both ambiguous, nothing uploaded, nothing logged", async () => {
    const avif = imageFile(dir, "pic.avif");
    const jxl = imageFile(dir, "pic.jxl");
    const { skipped, failures } = await compressFiles([avif, jxl], opts({ convert: "best" }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      { path: avif.filePath, outputPath: avif.filePath, reason: "ambiguous", of: jxl.filePath },
      { path: jxl.filePath, outputPath: jxl.filePath, reason: "ambiguous", of: avif.filePath },
    ]);
    expect(ui.verbose).not.toHaveBeenCalledWith(expect.stringContaining("skipping"));
  });

  test("--convert=best collisions between folders are caught once the format is known", async () => {
    // a/pic.avif and b/pic.jxl, each named with relativePath "pic.*", into one --output
    const avif = imageFile(join(dir, "a"), "pic.avif");
    const jxl = imageFile(join(dir, "b"), "pic.jxl");
    t.result.mediaType.mockImplementation(async () => "image/webp");
    const { results, failures } = await compressFiles(
      [avif, jxl],
      opts({ convert: "best", output: join(dir, "out") }),
    );
    expect(results).toHaveLength(1);
    expect(failures[0]!.message).toContain("output collision");
    expect(t.result.toBuffer).toHaveBeenCalledTimes(1);
  });

  // With more images than uploads in flight, b/pic.* starts after a/pic.avif's result is
  // written. That file is this run's result for another image, not an earlier result.
  test("--convert=best: a result this run wrote for another image is a collision, not a skip", async () => {
    const avif = imageFile(join(dir, "a"), "pic.avif");
    const other = imageFile(join(dir, "a"), "other.png");
    const jxl = imageFile(join(dir, "b"), "pic.jxl");
    t.result.mediaType.mockImplementation(async () => "image/webp");
    const { results, failures, skipped } = await compressFiles(
      [avif, other, jxl],
      opts({ convert: "best", output: join(dir, "out") }),
    );
    expect(skipped).toEqual([]);
    expect(results.map((r) => r.path)).toEqual([avif.filePath, other.filePath]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.path).toBe(jxl.filePath);
    expect(failures[0]!.message).toContain("output collision");
  });

  test("--convert=best: a result this run wrote under the image's own name is a collision, not a skip", async () => {
    // a/pic.avif becomes out/pic.png, which is where b/pic.png looks for an earlier result
    const avif = imageFile(join(dir, "a"), "pic.avif");
    const other = imageFile(join(dir, "a"), "other.png");
    const png = imageFile(join(dir, "b"), "pic.png");
    t.result.mediaType.mockImplementation(async () => "image/png");
    const { results, failures, skipped } = await compressFiles(
      [avif, other, png],
      opts({ convert: "best", output: join(dir, "out") }),
    );
    expect(skipped).toEqual([]);
    expect(results.map((r) => r.path)).toEqual([avif.filePath, other.filePath]);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.path).toBe(png.filePath);
    expect(failures[0]!.message).toContain("output collision");
  });

  test("IMG_1.JPG and IMG_1.webp under best, no record: both skipped, none uploaded", async () => {
    const jpg = imageFile(dir, "IMG_1.JPG");
    const webp = imageFile(dir, "IMG_1.webp");
    const { skipped } = await compressFiles([jpg, webp], opts({ convert: "best" }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(skipped?.map((s) => s.path)).toEqual([jpg.filePath, webp.filePath]);
    // A case-insensitive disk finds IMG_1.JPG under the name IMG_1.jpg, which isn't an
    // input's name: that side reads result-exists. Either way both are skipped.
    if (!caseInsensitive) expect(skipped?.map((s) => s.reason)).toEqual(["ambiguous", "ambiguous"]);
  });

  test("--convert=best with nothing of the same name: uploaded, even with an uppercase extension", async () => {
    // On a case-insensitive disk, probing PHOTO.jpg would find the input itself.
    await compressFiles([imageFile(dir, "PHOTO.JPG")], opts({ convert: "best" }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
  });

  test("dry run: --convert=best next to an earlier result is reported as a skip", async () => {
    const photo = imageFile(dir, "photo.png");
    writeFileSync(join(dir, "photo.webp"), "earlier");
    const { skipped, results } = await compressFiles(
      [photo],
      opts({ convert: "best", dryRun: true }),
    );
    expect(results).toEqual([]);
    expect(skipped?.[0]?.reason).toBe("result-exists");
  });
});

describe("only the input itself is ever replaced", () => {
  test("--convert next to an existing file: skipped before the upload, the file kept", async () => {
    const photo = imageFile(dir, "photo.png");
    writeFileSync(join(dir, "photo.webp"), "keep me");

    const { results, failures, skipped } = await compressFiles([photo], opts({ convert: "webp" }));

    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      {
        path: join(dir, "photo.png"),
        outputPath: join(dir, "photo.webp"),
        reason: "result-exists",
      },
    ]);
    expect(readFileSync(join(dir, "photo.webp"), "utf-8")).toBe("keep me");
  });

  test("a skip is logged with --verbose, naming the image and its result", async () => {
    const photo = imageFile(dir, "photo.png");
    writeFileSync(join(dir, "photo.webp"), "earlier");
    await compressFiles([photo], opts({ convert: "webp" }));
    expect(ui.onFileSkipped).toHaveBeenCalledTimes(1);
    expect(ui.verbose).toHaveBeenCalledWith(
      `skipping ${photo.filePath}: its result ${join(dir, "photo.webp")} already exists`,
    );
  });

  test.each([
    ["logo.png", "logo.webp"],
    ["logo.webp", "logo.png"],
  ])("inputs %s and %s, --convert=webp: both skipped, nothing uploaded", async (first, second) => {
    const files = [imageFile(dir, first), imageFile(dir, second)];
    const webp = join(dir, "logo.webp");

    const { results, failures, skipped } = await compressFiles(files, opts({ convert: "webp" }));

    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(failures).toEqual([]);
    expect(skipped).toHaveLength(2);
    expect(skipped).toContainEqual({
      path: join(dir, "logo.png"),
      outputPath: webp,
      reason: "result-exists",
    });
    expect(skipped).toContainEqual({
      path: webp,
      outputPath: webp,
      reason: "result-of-input",
      of: join(dir, "logo.png"),
    });
  });

  test("an input that is the result of two others is skipped once, as the first one's", async () => {
    const files = ["a.png", "a.webp", "a.jpg"].map((n) => imageFile(dir, n));
    const webp = join(dir, "a.webp");

    const { failures, skipped } = await compressFiles(files, opts({ convert: "webp" }));

    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      { path: join(dir, "a.png"), outputPath: webp, reason: "result-exists" },
      { path: webp, outputPath: webp, reason: "result-of-input", of: join(dir, "a.png") },
      { path: join(dir, "a.jpg"), outputPath: webp, reason: "result-exists" },
    ]);
    expect(ui.onFileSkipped).toHaveBeenCalledTimes(3);
    expect(ui.verbose).toHaveBeenCalledWith(
      `skipping ${webp}: it's ${join(dir, "a.png")}'s result`,
    );
  });

  test("--output into a folder that already holds the result: skipped before the upload", async () => {
    const photo = imageFile(join(dir, "in"), "photo.png");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "photo.png"), "keep me");

    const { failures, skipped } = await compressFiles([photo], opts({ output: out }));

    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      { path: photo.filePath, outputPath: join(out, "photo.png"), reason: "result-exists" },
    ]);
    expect(readFileSync(join(out, "photo.png"), "utf-8")).toBe("keep me");
  });

  test.each([false, true])(
    "--convert next to a dangling symlink: skipped before the upload (dry run: %p)",
    async (dryRun) => {
      const photo = imageFile(dir, "photo.png");
      const webp = join(dir, "photo.webp");
      symlinkSync(join(dir, "gone.webp"), webp, "file");

      const { results, failures, skipped } = await compressFiles(
        [photo],
        opts({ convert: "webp", dryRun }),
      );

      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(results).toEqual([]);
      expect(failures).toEqual([]);
      expect(skipped).toEqual([
        { path: join(dir, "photo.png"), outputPath: webp, reason: "result-exists" },
      ]);
      expect(lstatSync(webp).isSymbolicLink()).toBe(true);
    },
  );

  test("another file is never taken for the input, even with the same inode number", async () => {
    // Inode numbers above 2^53 lose precision in JS: two files can compare equal.
    const photo = imageFile(join(dir, "in"), "photo.png");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "photo.png"), "keep me");
    const realStat = fsp.stat;
    const stat = spyOn(fsp, "stat").mockImplementation((async (
      ...args: Parameters<typeof realStat>
    ) => {
      const info = await realStat(...args);
      info.dev = 1;
      info.ino = 1;
      return info;
    }) as typeof realStat);
    try {
      const { failures, skipped } = await compressFiles([photo], opts({ output: out }));

      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(failures).toEqual([]);
      expect(skipped).toEqual([
        { path: photo.filePath, outputPath: join(out, "photo.png"), reason: "result-exists" },
      ]);
      expect(readFileSync(join(out, "photo.png"), "utf-8")).toBe("keep me");
    } finally {
      stat.mockRestore();
    }
  });

  describe.each([false, true])(
    "--output leading back to the image itself (dry run: %p)",
    (dryRun) => {
      const refused = "not processed: --output leads back to the image itself";

      test.each([undefined, "webp"] as const)(
        "naming its own folder: refused before the upload, the original kept (--convert=%p keeps the name)",
        async (convert) => {
          const photo = imageFile(dir, convert ? "photo.webp" : "photo.png", 5000);
          const { failures } = await compressFiles([photo], opts({ output: dir, convert, dryRun }));
          expect(failures).toEqual([
            {
              path: photo.filePath,
              message: expect.stringMatching(/^not processed: --output leads back/),
            },
          ]);
          expect(t.default.fromFile).not.toHaveBeenCalled();
          expect(readFileSync(photo.filePath).length).toBe(5000);
        },
      );

      test("naming its folder through a symlink: refused too", async () => {
        const photo = imageFile(join(dir, "in"), "photo.png", 5000);
        const alias = join(dir, "alias");
        symlinkSync(join(dir, "in"), alias, "dir");
        const { failures } = await compressFiles([photo], opts({ output: alias, dryRun }));
        expect(failures[0]?.message).toStartWith(refused);
        expect(readFileSync(photo.filePath).length).toBe(5000);
      });

      test("--convert=best: refused, as Tinify may pick the image's own format", async () => {
        const photo = imageFile(dir, "photo.png", 5000);
        const { failures } = await compressFiles(
          [photo],
          opts({ output: dir, convert: "best", dryRun }),
        );
        expect(failures[0]?.message).toStartWith(refused);
        expect(t.default.fromFile).not.toHaveBeenCalled();
      });

      test("an image the record knows: refused too, not skipped", async () => {
        const photo = imageFile(dir, "photo.png", 5000);
        await compressFiles([photo], opts({ record: await record() }));
        const { failures, skipped } = await compressFiles(
          [photo],
          opts({ output: dir, dryRun, record: await record() }),
        );
        expect(skipped).toEqual([]);
        expect(failures[0]?.message).toStartWith(refused);
      });
    },
  );

  test("--convert=best: a link to the image made at its result's name during the upload is refused", async () => {
    const photo = imageFile(join(dir, "in"), "photo.png", 5000);
    const before = readFileSync(photo.filePath);
    const out = join(dir, "out");
    const link = join(out, "photo.webp");
    t.result.mediaType.mockImplementation(async () => {
      if (!existsSync(link)) symlinkSync(photo.filePath, link, "file");
      return "image/webp";
    });
    const { results, failures } = await compressFiles(
      [photo],
      opts({ output: out, convert: "best", record: await record() }),
    );
    expect(results).toEqual([]);
    expect(failures).toEqual([
      { path: photo.filePath, message: `${link} already exists; refusing to overwrite it` },
    ]);
    expect(readFileSync(photo.filePath)).toEqual(before);
    expect((await record()).has(sha256(new Uint8Array(1000)), {})).toBe(false);
  });

  test("--output naming the input's folder with --convert to another format: a new file beside it", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const { failures } = await compressFiles([photo], opts({ output: dir, convert: "webp" }));
    expect(failures).toEqual([]);
    expect(readFileSync(photo.filePath).length).toBe(5000);
    expect(existsSync(join(dir, "photo.webp"))).toBe(true);
  });

  test("an input reached through a symlink is written in place: the target gets the result", async () => {
    const real = imageFile(dir, "real.png", 5000);
    const link = join(dir, "link.png");
    symlinkSync(real.filePath, link, "file");

    const { failures } = await compressFiles(
      [{ filePath: link, relativePath: "link.png" }],
      opts(),
    );

    expect(failures).toEqual([]);
    expect(readFileSync(real.filePath).length).toBe(1000);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("--convert=best next to an earlier result: skipped before the upload", async () => {
    const photo = imageFile(dir, "photo.png");
    writeFileSync(join(dir, "photo.avif"), "keep me");
    const { skipped, failures } = await compressFiles([photo], opts({ convert: "best" }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      { path: photo.filePath, outputPath: join(dir, "photo.avif"), reason: "result-exists" },
    ]);
    expect(readFileSync(join(dir, "photo.avif"), "utf-8")).toBe("keep me");
  });

  test("--convert=best --output: an earlier result of any format there skips the image", async () => {
    const photo = imageFile(join(dir, "in"), "photo.png");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "photo.webp"), "earlier");
    const { skipped } = await compressFiles([photo], opts({ convert: "best", output: out }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(skipped?.[0]).toMatchObject({
      outputPath: join(out, "photo.webp"),
      reason: "result-exists",
    });
  });
});

describe("writing the result", () => {
  test("in place keeps the inode; a hard link sees the compressed bytes", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const link = join(dir, "link.png");
    linkSync(photo.filePath, link);
    const ino = statSync(photo.filePath).ino;

    const { failures } = await compressFiles([photo], opts());

    expect(failures).toEqual([]);
    expect(statSync(photo.filePath).ino).toBe(ino);
    expect(readFileSync(link).length).toBe(1000);
  });

  test("an empty reply never replaces the original, and isn't recorded", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const before = readFileSync(photo.filePath);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(0));

    const { results, failures } = await compressFiles([photo], opts({ record: await record() }));

    expect(results).toEqual([]);
    expect(failures).toEqual([
      {
        path: photo.filePath,
        message: "Tinify's reply isn't an image (image/png, 0 bytes); nothing was written",
      },
    ]);
    expect(readFileSync(photo.filePath)).toEqual(before);
    await compressFiles([photo], opts({ record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
  });

  test("a reply that isn't an image writes no file", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const out = join(dir, "out");
    t.result.toBuffer.mockImplementation(async () => new TextEncoder().encode("<html></html>"));
    t.result.mediaType.mockImplementation(async () => "text/html");

    const { failures } = await compressFiles([photo], opts({ output: out }));

    expect(failures).toEqual([
      {
        path: photo.filePath,
        message: "Tinify's reply isn't an image (text/html, 13 bytes); nothing was written",
      },
    ]);
    expect(existsSync(join(out, "photo.png"))).toBe(false);
  });

  test("an output created during the upload is refused, and that file kept", async () => {
    const photo = imageFile(dir, "photo.png");
    const webp = join(dir, "photo.webp");
    t.result.toBuffer.mockImplementation(async () => {
      writeFileSync(webp, "someone else's");
      return new Uint8Array(3);
    });

    const { failures } = await compressFiles([photo], opts({ convert: "webp" }));

    expect(failures).toEqual([
      { path: join(dir, "photo.png"), message: `${webp} already exists; refusing to overwrite it` },
    ]);
    expect(readFileSync(webp, "utf-8")).toBe("someone else's");
  });

  // Windows ignores the read-only flag on folders; the e2e tests deny writes with an ACL there.
  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "a writable image in a read-only folder is compressed in place",
    async () => {
      const locked = join(dir, "locked");
      const photo = imageFile(locked, "photo.png", 5000);
      chmodSync(locked, 0o555);
      try {
        const { failures } = await compressFiles([photo], opts());
        expect(failures).toEqual([]);
        expect(readFileSync(photo.filePath).length).toBe(1000);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "--convert=best into a read-only folder fails before any upload",
    async () => {
      const locked = join(dir, "locked");
      const photo = imageFile(locked, "photo.png");
      chmodSync(locked, 0o555);
      try {
        const { failures } = await compressFiles([photo], opts({ convert: "best" }));
        expect(t.default.fromFile).not.toHaveBeenCalled();
        expect(failures[0]!.message).toBe(`the folder ${locked} is not writable (EACCES)`);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "a folder that won't take results fails only the images going there",
    async () => {
      const locked = join(dir, "locked");
      const a = imageFile(locked, "a.png");
      const b = imageFile(locked, "b.png");
      const c = imageFile(dir, "c.png");
      chmodSync(locked, 0o555);
      try {
        const { failures, results, stopped } = await compressFiles(
          [a, b, c],
          opts({ convert: "webp" }),
        );
        expect(t.default.fromFile).toHaveBeenCalledTimes(1);
        expect(t.default.fromFile).toHaveBeenCalledWith(c.filePath);
        expect(failures).toEqual([
          { path: join(locked, "a.png"), message: `the folder ${locked} is not writable (EACCES)` },
          { path: join(locked, "b.png"), message: `the folder ${locked} is not writable (EACCES)` },
        ]);
        expect(results.map((r) => r.relativePath)).toEqual(["c.png"]);
        expect(stopped).toBeUndefined();
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  test("a read-only drive (EROFS) before the upload fails only that image", async () => {
    const a = imageFile(dir, "a.png");
    const others = ["b.png", "c.png", "d.png"].map((n) => imageFile(dir, n));
    const realAccess = fsp.access;
    const spy = spyOn(fsp, "access").mockImplementation(async (path, mode) => {
      if (path === a.filePath)
        throw Object.assign(new Error("EROFS: read-only"), { code: "EROFS" });
      return realAccess(path, mode);
    });
    try {
      const { failures, results, stopped } = await compressFiles([a, ...others], opts());
      expect(failures).toHaveLength(1);
      expect(failures[0]!.path).toBe(a.filePath);
      expect(failures[0]!.message).not.toStartWith("not processed:");
      expect(results.map((r) => r.relativePath)).toEqual(["b.png", "c.png", "d.png"]);
      expect(stopped).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  // Linux and macOS allow 255 bytes per name; Windows counts UTF-16 units, and its paths
  // have limits of their own. The e2e tests cover long paths there.
  test.skipIf(IS_WINDOWS)(
    "a 255-byte name is compressed in place; a 254-byte .png converts to a 255-byte .webp",
    async () => {
      const long = imageFile(dir, `${"a".repeat(251)}.png`, 5000);
      const inPlace = await compressFiles([long], opts());
      expect(inPlace.failures).toEqual([]);
      expect(readFileSync(long.filePath).length).toBe(1000);

      const name = `${"b".repeat(250)}.png`;
      const converted = await compressFiles([imageFile(dir, name)], opts({ convert: "webp" }));
      expect(converted.failures).toEqual([]);
      expect(existsSync(join(dir, `${"b".repeat(250)}.webp`))).toBe(true);
    },
  );

  test.skipIf(IS_WINDOWS)(
    "a converted name longer than the file system allows fails before the upload",
    async () => {
      const photo = imageFile(dir, `${"c".repeat(251)}.png`);

      const { failures } = await compressFiles([photo], opts({ convert: "webp" }));

      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(failures[0]!.message).toContain("ENAMETOOLONG");
    },
  );

  test.skipIf(!caseInsensitive)(
    "Photo.png and photo.jpg to webp on a case-insensitive disk: one result, the other refused or skipped",
    async () => {
      const files = [imageFile(dir, "Photo.png"), imageFile(dir, "photo.jpg")];

      const { results, failures, skipped } = await compressFiles(files, opts({ convert: "webp" }));

      expect(results).toHaveLength(1);
      // Refused if the first result appeared during its upload, skipped if before it.
      expect(failures.length + (skipped?.length ?? 0)).toBe(1);
      for (const failure of failures) {
        expect(failure.message).toContain("already exists; refusing to overwrite it");
      }
    },
  );
});

/** The API's result is larger than the 1000-byte inputs. */
function larger() {
  t.result.toBuffer.mockImplementation(async () => new Uint8Array(1200).fill(7));
  t.result.size.mockImplementation(async () => 1200);
}

describe("a result that isn't smaller", () => {
  test("a missing Content-Length (size NaN): the bytes decide, so a larger result isn't written", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(1200).fill(7));
    t.result.size.mockImplementation(async () => Number.NaN);
    const { results } = await compressFiles([photo], opts());
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(1000));
    expect(results[0]).toMatchObject({ unchanged: true, output: { size: 1000 } });
  });

  test("output.size is the downloaded bytes' length, whatever the header says", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(600).fill(7));
    t.result.size.mockImplementation(async () => 999);
    const { results } = await compressFiles([photo], opts());
    expect(results[0]!.output.size).toBe(600);
  });

  test("missing dimensions (NaN) are reported as null, locally and on S3", async () => {
    t.result.width.mockImplementation(async () => Number.NaN);
    t.result.height.mockImplementation(async () => Number.NaN);
    const local = await compressFiles([imageFile(dir, "a.png", 1000)], opts());
    expect(local.results[0]!.output).toMatchObject({ width: null, height: null });
    t.meta.width.mockImplementation(async () => Number.NaN);
    t.meta.height.mockImplementation(async () => Number.NaN);
    const restore = setEnv({ AWS_ACCESS_KEY_ID: "k", AWS_SECRET_ACCESS_KEY: "s" });
    try {
      const s3 = await compressFiles(
        [imageFile(dir, "b.png", 1000)],
        opts({ output: "s3://bucket/x/" }),
      );
      expect(s3.results[0]!.output).toMatchObject({ width: null, height: null });
    } finally {
      restore();
    }
  });

  test.each([
    ["photo.jpg", { convert: "jpeg" }, "image/jpeg"],
    ["photo.webp", { convert: "webp" }, "image/webp"],
    ["photo.jpg", { convert: "best" }, "image/jpeg"],
  ] as const)(
    "%s with %o: converting to its own format keeps the original",
    async (name, flags, type) => {
      const photo = imageFile(dir, name, 1000);
      larger();
      t.result.mediaType.mockImplementation(async () => type);
      const { results } = await compressFiles([photo], opts(flags));
      expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(1000));
      expect(results[0]).toMatchObject({ unchanged: true });
    },
  );

  test("own format with --resize: written even when larger", async () => {
    const photo = imageFile(dir, "photo.jpg", 1000);
    larger();
    t.result.mediaType.mockImplementation(async () => "image/jpeg");
    const { results } = await compressFiles(
      [photo],
      opts({ convert: "jpeg", resize: { method: "fit", width: 100, height: 100 } }),
    );
    expect(readFileSync(photo.filePath).length).toBe(1200);
    expect(results[0]!.unchanged).toBeUndefined();
  });

  test("in place: nothing is written; bytes, inode and mtime unchanged", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    const before = statSync(photo.filePath);
    larger();
    const { results, failures } = await compressFiles([photo], opts());
    expect(failures).toEqual([]);
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(1000));
    expect(statSync(photo.filePath).ino).toBe(before.ino);
    expect(statSync(photo.filePath).mtimeMs).toBe(before.mtimeMs);
    expect(results[0]).toMatchObject({
      unchanged: true,
      output: { size: 1000, type: "image/png", width: 800, height: 600 },
    });
  });

  test("the same size is not written either", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    const before = statSync(photo.filePath);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(1000).fill(7));
    t.result.size.mockImplementation(async () => 1000);
    const { results } = await compressFiles([photo], opts());
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(1000));
    expect(statSync(photo.filePath).mtimeMs).toBe(before.mtimeMs);
    expect(results[0]).toMatchObject({ unchanged: true });
  });

  test("--output: a copy of the original goes there", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    writeFileSync(photo.filePath, Buffer.alloc(1000, 3));
    larger();
    const out = join(dir, "out");
    const { results, failures } = await compressFiles([photo], opts({ output: out }));
    expect(failures).toEqual([]);
    expect(readFileSync(join(out, "photo.png"))).toEqual(Buffer.alloc(1000, 3));
    expect(results[0]).toMatchObject({
      unchanged: true,
      outputPath: join(out, "photo.png"),
      output: { size: 1000, type: "image/png" },
    });
  });

  test("--convert or --resize: the result is written even when larger", async () => {
    larger();
    const a = imageFile(dir, "a.png", 1000);
    const b = imageFile(dir, "b.png", 1000);
    const { results } = await compressFiles([a], opts({ convert: "webp" }));
    expect(readFileSync(join(dir, "a.webp")).length).toBe(1200);
    expect(results[0]!.unchanged).toBeUndefined();
    const resized = await compressFiles(
      [b],
      opts({ resize: { method: "fit", width: 100, height: 100 } }),
    );
    expect(readFileSync(b.filePath).length).toBe(1200);
    expect(resized.results[0]!.unchanged).toBeUndefined();
  });
});

describe("dry run", () => {
  test("no API calls and no folders created", async () => {
    const out = join(dir, "not-yet");
    const { results } = await compressFiles(
      [imageFile(dir, "photo.png", 5000)],
      opts({ dryRun: true, output: out }),
    );

    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(existsSync(out)).toBe(false);
    expect(results[0]!.input).toEqual({ size: 5000, type: "image/png" });
    expect(results[0]!.output).toEqual({ size: null, type: null, width: null, height: null });
  });

  test("reports where each result would go", async () => {
    const out = join(dir, "out");
    const file = imageFile(dir, "photo.png");

    const converted = await compressFiles(
      [file],
      opts({ dryRun: true, convert: "jxl", output: out }),
    );
    expect(converted.results[0]!.outputPath).toBe(join(out, "photo.jxl"));

    const best = await compressFiles([file], opts({ dryRun: true, convert: "best" }));
    expect(best.results[0]!.outputPath).toBeNull();
  });

  test("reports a result that already exists, and creates nothing", async () => {
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "photo.png"), "taken");

    const { results, failures, skipped } = await compressFiles(
      [imageFile(dir, "photo.png")],
      opts({ dryRun: true, output: out }),
    );

    expect(results).toEqual([]);
    expect(failures).toEqual([]);
    expect(skipped).toEqual([
      { path: join(dir, "photo.png"), outputPath: join(out, "photo.png"), reason: "result-exists" },
    ]);
    expect(readdirSync(out)).toEqual(["photo.png"]);
    expect(t.default.fromFile).not.toHaveBeenCalled();
  });

  // Windows ignores the read-only flag on folders; the e2e tests deny writes with an ACL there.
  test.skipIf(IS_ROOT || IS_WINDOWS)("reports a folder that won't take results", async () => {
    const locked = join(dir, "locked");
    const photo = imageFile(locked, "photo.png");
    chmodSync(locked, 0o555);
    try {
      const { results, failures } = await compressFiles(
        [photo],
        opts({ dryRun: true, convert: "webp" }),
      );

      expect(results).toEqual([]);
      expect(failures.map((f) => f.path)).toEqual([photo.filePath]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test.skipIf(IS_ROOT)("reports a write-protected input", async () => {
    const photo = imageFile(dir, "photo.png");
    chmodSync(photo.filePath, 0o444);

    const { results, failures } = await compressFiles([photo], opts({ dryRun: true }));

    expect(results).toEqual([]);
    // Windows refuses a read-only file with EPERM.
    expect(failures[0]!.message).toContain(`is not writable (${IS_WINDOWS ? "EPERM" : "EACCES"})`);
  });

  test("reports a subfolder blocked by a file", async () => {
    const input = join(dir, "in");
    const blocked = imageFile(input, "sub/a.png");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "sub"), "a file where a folder should go");

    const { results, failures } = await compressFiles(
      [blocked],
      opts({ dryRun: true, output: out }),
    );

    expect(results).toEqual([]);
    expect(failures.map((f) => f.path)).toEqual([blocked.filePath]);
    // Linux and macOS refuse the path itself (ENOTDIR); Windows calls it missing, and then
    // its folder is found to be a file.
    expect(failures[0]!.message).toContain(IS_WINDOWS ? "sub is not a folder" : "ENOTDIR");
  });
});

describe("local destination is checked before anything is uploaded", () => {
  test("--output that is a file: CliError code output-is-file", async () => {
    const out = join(dir, "out.txt");
    writeFileSync(out, "not a folder");
    const err = await compressFiles([imageFile(dir, "a.png")], opts({ output: out })).catch(
      (e) => e,
    );
    expect(err.code).toBe("output-is-file");
  });

  test("--output that can't be created: CliError code output-not-creatable, with the reason", async () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "a file");
    const err = await compressFiles(
      [imageFile(dir, "a.png")],
      opts({ output: join(blocker, "sub") }),
    ).catch((e) => e);
    expect(err.code).toBe("output-not-creatable");
    expect(err.reason).toStartWith(IS_WINDOWS ? "E" : "ENOTDIR");
    expect(err.message).toBe(`--output=${join(blocker, "sub")} can't be created: ${err.reason}`);
  });

  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "--output that is not writable: CliError code output-not-writable",
    async () => {
      const out = join(dir, "locked");
      mkdirSync(out);
      chmodSync(out, 0o500);
      try {
        const err = await compressFiles([imageFile(dir, "a.png")], opts({ output: out })).catch(
          (e) => e,
        );
        expect(err.code).toBe("output-not-writable");
        expect(err.reason).toStartWith("EACCES");
        expect(err.message).toBe(`--output=${out} is not writable`);
      } finally {
        chmodSync(out, 0o700);
      }
    },
  );

  test.each([false, true])("--output names a file (dry run: %p) → CliError", async (dryRun) => {
    const out = join(dir, "out.txt");
    writeFileSync(out, "not a folder");

    const run = compressFiles([imageFile(dir, "a.png")], opts({ output: out, dryRun }));

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow(`--output=${out}`);
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(ui.start).not.toHaveBeenCalled();
    expect(readFileSync(out, "utf-8")).toBe("not a folder");
  });

  // Windows ignores the read-only flag on folders; the e2e tests deny writes with an ACL there.
  test.skipIf(IS_ROOT || IS_WINDOWS)("--output folder isn't writable → CliError", async () => {
    const out = join(dir, "locked");
    mkdirSync(out);
    chmodSync(out, 0o500);
    try {
      const run = compressFiles([imageFile(dir, "a.png")], opts({ output: out }));
      await expect(run).rejects.toThrow("not writable");
      expect(t.default.fromFile).not.toHaveBeenCalled();
    } finally {
      chmodSync(out, 0o700);
    }
  });

  test("a subfolder blocked by a file fails that image before its upload; the rest go on", async () => {
    const input = join(dir, "in");
    const blocked = imageFile(input, "sub/a.png");
    const fine = imageFile(input, "b.png");
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "sub"), "a file where a folder should go");

    const { results, failures } = await compressFiles([blocked, fine], opts({ output: out }));

    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(t.default.fromFile).toHaveBeenCalledWith(fine.filePath);
    expect(failures.map((f) => f.path)).toEqual([blocked.filePath]);
    expect(results.map((r) => r.relativePath)).toEqual(["b.png"]);
  });

  test.skipIf(IS_ROOT)(
    "a write-protected input is refused before its upload, and left unchanged",
    async () => {
      const photo = imageFile(dir, "photo.png", 100);
      chmodSync(photo.filePath, 0o444);
      const other = imageFile(join(dir, "other"), "b.png");

      const { results, failures } = await compressFiles([photo, other], opts());

      expect(t.default.fromFile).toHaveBeenCalledTimes(1);
      expect(t.default.fromFile).toHaveBeenCalledWith(other.filePath);
      expect(failures).toEqual([
        { path: join(dir, "photo.png"), message: expect.stringContaining("is not writable") },
      ]);
      expect(results.map((r) => r.relativePath)).toEqual(["b.png"]);
      expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(100));
    },
  );

  test.each(["ENOSPC", "EDQUOT"])(
    "%s while writing a result stops the run: the next upload would fail too",
    async (code) => {
      const files = ["a.png", "b.png", "c.png", "d.png"].map((n) => imageFile(dir, n));
      // Once both uploads are under way: an upload already sent still finishes.
      t.result.toBuffer.mockImplementation(async () => {
        await Promise.all([uploadStarted("a.png"), uploadStarted("b.png")]);
        throw Object.assign(new Error(`${code}: can't write`), { code });
      });

      const { failures, stopped } = await compressFiles(files, opts({ output: join(dir, "out") }));

      expect(t.default.fromFile).toHaveBeenCalledTimes(2); // the two already in flight
      expect(failures.at(-1)!.message).toStartWith("not processed: can't write results");
      expect(stopped).toEqual({
        reason: `can't write results (${code}: can't write)`,
        notProcessed: 2,
      });
    },
  );

  test("a full disk stops the images still in their checks before their upload", async () => {
    const files = ["a/x.png", "b/x.png", "c/x.png"].map((n) => imageFile(dir, n));
    const failed = Promise.withResolvers<void>();
    const realMkdir = fsp.mkdir;
    // a's subfolder can't be made; b, beside it, gets past that check only afterwards.
    const mkdir = spyOn(fsp, "mkdir").mockImplementation((async (
      ...args: Parameters<typeof realMkdir>
    ) => {
      const folder = basename(String(args[0]));
      if (folder === "a") {
        failed.resolve();
        throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
      }
      if (folder === "b") {
        await failed.promise;
        await Bun.sleep(1);
      }
      return realMkdir(...args);
    }) as typeof realMkdir);
    try {
      const { failures, stopped } = await compressFiles(files, opts({ output: join(dir, "out") }));

      expect(t.default.fromFile).not.toHaveBeenCalled();
      const reason = "can't write results (ENOSPC: no space left)";
      expect(failures).toEqual([
        { path: join(dir, "a", "x.png"), message: "ENOSPC: no space left" },
        { path: join(dir, "b", "x.png"), message: `not processed: ${reason}` },
        { path: join(dir, "c", "x.png"), message: `not processed: ${reason}` },
      ]);
      expect(stopped).toEqual({ reason, notProcessed: 2 });
    } finally {
      mkdir.mockRestore();
    }
  });

  test("a recorded image still in its checks when the run stops is skipped, not 'not processed'", async () => {
    // Different bytes from b and from Tinify's (fake) result, which only b's are recorded as.
    const a = imageFile(dir, "a.png", 2000);
    const b = imageFile(dir, "b.png", 3000);
    const c = imageFile(dir, "c.png", 2000);
    await compressFiles([b], opts({ record: await record() }));
    t.default.fromFile.mockClear();
    const failed = Promise.withResolvers<void>();
    t.default.fromFile.mockImplementation(() => {
      failed.resolve();
      throw new AccountError("Your monthly limit has been exceeded", 429);
    });
    const realReadFile = fsp.readFile;
    // b's read for the record ends only once a's rejection has stopped the run.
    const readFile = spyOn(fsp, "readFile").mockImplementation((async (
      ...args: Parameters<typeof realReadFile>
    ) => {
      if (String(args[0]) === b.filePath) {
        await failed.promise;
        await Bun.sleep(1);
      }
      return realReadFile(...args);
    }) as typeof realReadFile);
    try {
      const summary = await compressFiles([a, b, c], opts({ record: await record() }));

      expect(t.default.fromFile).toHaveBeenCalledTimes(1);
      expect(summary.skipped).toEqual([
        { path: b.filePath, outputPath: b.filePath, reason: "already-compressed" },
      ]);
      expect(summary.failures.map((f) => f.path)).toEqual([a.filePath, c.filePath]);
      expect(summary.stopped?.notProcessed).toBe(1);
    } finally {
      readFile.mockRestore();
    }
  });
});

describe("S3 output", () => {
  let restoreEnv: () => void;

  beforeEach(() => {
    restoreEnv = setEnv({
      AWS_ACCESS_KEY_ID: "AKID",
      AWS_SECRET_ACCESS_KEY: "SECRET",
      AWS_REGION: "eu-west-1",
    });
  });

  afterEach(() => restoreEnv());

  test("stores each file under the folder key, with the AWS credentials", async () => {
    const file = imageFile(dir, "sub/photo.png");

    const { results } = await compressFiles([file], opts({ output: "s3://mybucket/images/" }));

    expect(t.source.store).toHaveBeenCalledWith({
      service: "s3",
      aws_access_key_id: "AKID",
      aws_secret_access_key: "SECRET",
      region: "eu-west-1",
      path: "mybucket/images/sub/photo.png",
    });
    expect(results[0]!.outputPath).toBe("s3://mybucket/images/sub/photo.png");
    expect(results[0]!.output.size).toBeNull();
  });

  test("converting changes the key's extension", async () => {
    await compressFiles(
      [imageFile(dir, "photo.png")],
      opts({ output: "s3://b/images/", convert: "webp" }),
    );
    expect(t.source.store).toHaveBeenCalledWith(
      expect.objectContaining({ path: "b/images/photo.webp" }),
    );
  });

  test("two inputs with the same name: the second is refused, not overwritten", async () => {
    const a = { ...imageFile(dir, "a/logo.png"), relativePath: "logo.png" };
    const b = { ...imageFile(dir, "b/logo.png"), relativePath: "logo.png" };

    const { failures } = await compressFiles([a, b], opts({ output: "s3://b/x/" }));

    expect(t.source.store).toHaveBeenCalledTimes(1);
    expect(failures[0]!.message).toContain("output collision");
  });

  test("an exact key (no trailing slash) takes a single file", async () => {
    await compressFiles([imageFile(dir, "photo.png")], opts({ output: "s3://b/hero.png" }));
    expect(t.source.store).toHaveBeenCalledWith(expect.objectContaining({ path: "b/hero.png" }));
  });

  test.each([
    ["no trailing slash with several files", { output: "s3://b/hero.png" }, "no trailing slash"],
    ["--convert=best into a folder", { output: "s3://b/x/", convert: "best" as const }, "best"],
  ])("%s → CliError before anything is uploaded", async (_, overrides, message) => {
    const files = [imageFile(dir, "a.png"), imageFile(dir, "b.png")];

    const run = compressFiles(files, opts(overrides));

    await expect(run).rejects.toThrow(CliError);
    await expect(run).rejects.toThrow(message);
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(ui.start).not.toHaveBeenCalled();
  });

  test("missing AWS credentials → CliError before anything is uploaded", async () => {
    restoreEnv();
    restoreEnv = setEnv({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined });

    await expect(
      compressFiles([imageFile(dir, "a.png")], opts({ output: "s3://b/x/" })),
    ).rejects.toThrow("AWS_ACCESS_KEY_ID");
    expect(t.default.fromFile).not.toHaveBeenCalled();
  });

  test("a dry run needs no AWS credentials", async () => {
    restoreEnv();
    restoreEnv = setEnv({ AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined });

    const { results } = await compressFiles(
      [imageFile(dir, "a.png")],
      opts({ output: "s3://bucket/x/", dryRun: true }),
    );
    expect(results[0]!.outputPath).toBe("s3://bucket/x/a.png");
  });

  test("first upload fails on the bucket → stop; the rest are reported as not processed", async () => {
    const files = ["a.png", "b.png", "c.png"].map((n) => imageFile(dir, n));
    t.source.store.mockImplementation(() => {
      throw new ClientError("Access Denied", 403);
    });

    const { results, failures, stopped } = await compressFiles(
      files,
      opts({ output: "s3://b/x/" }),
    );

    const reason =
      "first S3 upload failed (Access Denied). If the S3 settings are wrong, fix them; " +
      "if this image is the problem, rerun without it; or rerun with --output=<dir> to save locally";
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(results).toEqual([]);
    expect(failures).toEqual([
      { path: join(dir, "a.png"), message: "Access Denied" },
      { path: join(dir, "b.png"), message: `not processed: ${reason}` },
      { path: join(dir, "c.png"), message: `not processed: ${reason}` },
    ]);
    expect(stopped).toEqual({ reason, notProcessed: 2 });
    expect(ui.finish).toHaveBeenCalledTimes(1);
  });

  test("first upload fails because of the file itself → try the next, still one at a time", async () => {
    const files = ["broken.png", "b.png", "c.png"].map((n) => imageFile(dir, n));
    t.default.fromFile.mockImplementation((path?: string) => {
      if (path?.endsWith("broken.png")) throw new ClientError("File type is not supported", 415);
      return t.source;
    });

    const { results, failures, stopped } = await compressFiles(
      files,
      opts({ output: "s3://b/x/" }),
    );

    expect(results.map((r) => r.relativePath)).toEqual(["b.png", "c.png"]);
    expect(failures.map((f) => f.path)).toEqual([files[0]!.filePath]);
    expect(stopped).toBeUndefined();
  });

  test("uploads go one at a time until the first succeeds, then two at a time", async () => {
    const files = ["a.png", "b.png", "c.png", "d.png"].map((n) => imageFile(dir, n));
    const begun = imagesBegun(files);
    // Every upload is held until the test answers it, by its image's name.
    const answers = new Map<string, () => void>();
    t.source.store.mockImplementation((options?: unknown) => {
      const stored = Promise.withResolvers<number>();
      answers.set(basename((options as { path: string }).path), () => stored.resolve(800));
      return { width: () => stored.promise, height: () => stored.promise } as never;
    });
    try {
      const run = compressFiles(files, opts({ output: "s3://b/x/" }));
      await uploadStarted("a.png");
      expect(begun.count()).toBe(1); // the second upload only starts after the first succeeded
      answers.get("a.png")!();
      await uploadStarted("b.png");
      expect(begun.count()).toBe(3); // then two at a time: b.png and c.png
      await uploadStarted("c.png");
      answers.get("b.png")!();
      await uploadStarted("d.png");
      expect(begun.count()).toBe(4);
      answers.get("c.png")!();
      answers.get("d.png")!();
      const { results } = await run;
      expect(results).toHaveLength(4);
    } finally {
      begun.restore();
    }
  });

  test("after a successful first upload, later failures don't stop the run", async () => {
    const files = ["a.png", "b.png", "c.png", "d.png"].map((n) => imageFile(dir, n));
    let calls = 0;
    t.source.store.mockImplementation(() => {
      if (++calls === 2) throw new ClientError("boom", 400);
      return t.meta;
    });

    const { results, failures, stopped } = await compressFiles(
      files,
      opts({ output: "s3://b/x/" }),
    );

    expect(t.default.fromFile).toHaveBeenCalledTimes(4);
    expect(results).toHaveLength(3);
    expect(failures).toHaveLength(1);
    expect(stopped).toBeUndefined();
  });
});

describe("errors", () => {
  test("a broken file is reported; the others still complete", async () => {
    const good = imageFile(dir, "good.png");
    const bad = imageFile(dir, "bad.png");
    t.default.fromFile.mockImplementation((p?: string) => {
      if (p === bad.filePath) throw new Error("boom");
      return t.source;
    });

    const { results, failures } = await compressFiles([good, bad], opts());

    expect(results.map((r) => r.relativePath)).toEqual(["good.png"]);
    expect(failures).toEqual([{ path: join(dir, "bad.png"), message: "boom" }]);
    expect(ui.onFileError).toHaveBeenCalledTimes(1);
    expect(ui.onFileComplete).toHaveBeenCalledTimes(1);
  });

  test("b.png broken in two folders: each failure names its own image by its full path", async () => {
    // As resolveFiles finds them for `tinify site1 site2`: both are b.png below their folder.
    const one = imageFile(join(dir, "site1"), "b.png");
    const two = imageFile(join(dir, "site2"), "b.png");
    t.default.fromFile.mockImplementation(() => {
      throw new Error("boom");
    });

    const { failures } = await compressFiles([one, two], opts());

    expect(failures).toEqual([
      { path: one.filePath, message: "boom" },
      { path: two.filePath, message: "boom" },
    ]);
    expect(ui.onFileError).toHaveBeenCalledWith(one.filePath, expect.any(Error));
    expect(ui.onFileError).toHaveBeenCalledWith(two.filePath, expect.any(Error));
  });

  test("an account error (bad key, monthly limit) stops the run", async () => {
    const files = ["a.png", "b.png", "c.png", "d.png"].map((n) => imageFile(dir, n));
    // Once both uploads are under way: an upload already sent still finishes.
    t.result.toBuffer.mockImplementation(async () => {
      await Promise.all([uploadStarted("a.png"), uploadStarted("b.png")]);
      throw new AccountError("Your monthly limit has been exceeded", 429);
    });

    const { results, failures, stopped } = await compressFiles(files, opts());

    // The two uploads already in flight fail; the other two are never sent.
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
    expect(results).toEqual([]);
    expect(failures.map((f) => f.path)).toEqual(files.map((f) => f.filePath));
    expect(failures[3]!.message).toStartWith("not processed: Tinify rejected the request");
    // The stop message comes from finish(), once the progress bar has stopped.
    expect(stopped).toEqual({
      reason: "Tinify rejected the request: Your monthly limit has been exceeded",
      notProcessed: 2,
    });
    expect(ui.error).not.toHaveBeenCalled();
  });
});

describe("concurrency", () => {
  test("keeps two uploads in flight, starting the next as soon as one finishes", async () => {
    const names = ["slow.png", "a.png", "b.png", "c.png"];
    const files = names.map((n) => imageFile(dir, n));
    const begun = imagesBegun(files);
    const answer = holdUploads(...names);
    try {
      const run = compressFiles(files, opts());
      await uploadStarted("slow.png");
      await uploadStarted("a.png");
      expect(begun.count()).toBe(2);
      answer("a.png");
      // slow.png's upload is still in flight. A fixed batch of two would wait for it
      // before starting b.png: the test would time out here.
      await uploadStarted("b.png");
      expect(begun.count()).toBe(3); // two in progress, not three
      answer("b.png");
      await uploadStarted("c.png");
      expect(begun.count()).toBe(4);
      answer("slow.png", "c.png");
      const { results } = await run;
      // Results are reported in input order, not completion order.
      expect(results.map((r) => r.relativePath)).toEqual(["slow.png", "a.png", "b.png", "c.png"]);
    } finally {
      begun.restore();
    }
  });

  test.each([1, 3])("concurrency: %d keeps that many images in progress", async (concurrency) => {
    const files = ["a.png", "b.png", "c.png", "d.png", "e.png"].map((n) => imageFile(dir, n));
    const begun = imagesBegun(files);
    // Every upload is held until the test answers it.
    const answers: Array<() => void> = [];
    let uploadStarts = Promise.withResolvers<void>();
    t.default.fromFile.mockImplementation(() => {
      const answer = Promise.withResolvers<Uint8Array>();
      answers.push(() => answer.resolve(new Uint8Array(1)));
      const started = uploadStarts;
      uploadStarts = Promise.withResolvers<void>();
      started.resolve();
      return {
        ...t.source,
        result: () => ({ ...t.result, toBuffer: () => answer.promise }),
      } as never;
    });
    try {
      const run = compressFiles(files, opts({ concurrency }));
      for (let answered = 0; answered < files.length; answered++) {
        // With `answered` uploads done, this many images are in progress, and no more.
        const inProgress = Math.min(answered + concurrency, files.length);
        while (answers.length < inProgress) await uploadStarts.promise;
        expect(begun.count()).toBe(inProgress);
        answers[answered]!();
      }
      const { results } = await run;
      expect(results).toHaveLength(5);
    } finally {
      begun.restore();
    }
  });
});

/**
 * The uploads of the images named in `held` don't finish until the returned function
 * answers them: those it names, or every one started; the others finish at once.
 */
function holdUploads(...held: string[]): (...names: string[]) => void {
  const answers = new Map<string, () => void>();
  t.default.fromFile.mockImplementation((path?: string) => {
    const name = basename(path ?? "");
    if (!held.includes(name)) return t.source;
    const upload = Promise.withResolvers<Uint8Array>();
    answers.set(name, () => upload.resolve(new Uint8Array(1000)));
    const source = {
      ...t.source,
      result: () => ({ ...t.result, toBuffer: () => upload.promise }),
    };
    return { ...source, convert: () => source } as never;
  });
  return (...names) => {
    for (const name of names.length > 0 ? names : answers.keys()) answers.get(name)!();
  };
}

/** Resolves once the upload of the image named `name` has started. */
async function uploadStarted(name: string): Promise<void> {
  const named = (path?: string) => basename(path ?? "") === name;
  if (t.default.fromFile.mock.calls.some(([path]) => named(path))) return;
  // Not yet: the call that starts it says so.
  const started = Promise.withResolvers<void>();
  const upload = t.default.fromFile.getMockImplementation()!;
  t.default.fromFile.mockImplementation((path?: string) => {
    if (named(path)) started.resolve();
    return upload(path);
  });
  await started.promise;
}

/**
 * The images of `files` begun so far. An image's work stats its file before it awaits
 * anything, and the pool starts images with no await in between: an image started one
 * too many has its stat there at once.
 */
function imagesBegun(files: Array<{ filePath: string }>) {
  const begun = new Set<string>();
  const realStat = fsp.stat;
  const stat = spyOn(fsp, "stat").mockImplementation(((path: string, ...rest: never[]) => {
    if (files.some((f) => f.filePath === path)) begun.add(path);
    return realStat(path, ...rest);
  }) as never);
  return { count: () => begun.size, restore: () => stat.mockRestore() };
}

/**
 * Holds back the timers of `ms` milliseconds, the image deadline the test sets: they are
 * never scheduled, and the test runs one with `fire` where its deadline would pass. Every
 * other timer runs as usual.
 */
function holdTimers(ms: number) {
  const realSetTimeout = globalThis.setTimeout;
  const held: Array<() => void> = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== ms) return realSetTimeout(fn, delay, ...args);
    held.push(() => fn(...args));
    return {}; // a handle only ever cleared
  }) as never);
  timerSpy = spy;
  return {
    /** How many timers of `ms` were asked for so far. */
    count: () => held.length,
    /** Runs the `i`th of them, as if its time had passed. */
    fire: (i = 0) => held[i]!(),
    restore: () => spy.mockRestore(),
  };
}

describe("the record", () => {
  test("compressed in place, run again: skipped without an upload; edited: compressed again", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    const after = readFileSync(photo.filePath);
    const second = await compressFiles([photo], opts({ record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(second.results).toEqual([]);
    expect(second.skipped).toEqual([
      { path: photo.filePath, outputPath: photo.filePath, reason: "already-compressed" },
    ]);
    expect(readFileSync(photo.filePath)).toEqual(after);
    writeFileSync(photo.filePath, Buffer.alloc(5000, 7));
    await compressFiles([photo], opts({ record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
  });

  test("an image Tinify couldn't shrink is recorded, and skipped next time", async () => {
    const photo = imageFile(dir, "photo.png", 1000);
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(1200).fill(7));
    await compressFiles([photo], opts({ record: await record() }));
    await compressFiles([photo], opts({ record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
  });

  test("--resize: the same resize skips, plain compress after it skips, another resize uploads", async () => {
    const fit = { method: "fit", width: 100, height: 100 } as const;
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ resize: fit, record: await record() }));
    await compressFiles([photo], opts({ resize: fit, record: await record() }));
    await compressFiles([photo], opts({ record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    await compressFiles(
      [photo],
      opts({ resize: { method: "fit", width: 50, height: 50 }, record: await record() }),
    );
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
  });

  test("--convert=best twice in place: the record tells the result apart, no ambiguity", async () => {
    t.result.mediaType.mockImplementation(async () => "image/webp");
    const png = imageFile(dir, "photo.png", 5000);
    await compressFiles([png], opts({ convert: "best", record: await record() }));
    const webp = { filePath: join(dir, "photo.webp"), relativePath: "photo.webp" };
    const second = await compressFiles(
      [png, webp],
      opts({ convert: "best", record: await record() }),
    );
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(second.skipped).toEqual([
      { path: png.filePath, outputPath: webp.filePath, reason: "result-exists" },
      {
        path: webp.filePath,
        outputPath: webp.filePath,
        reason: "result-of-input",
        of: png.filePath,
      },
    ]);
  });

  test("--convert=best with --recompress: the record still tells the result apart", async () => {
    t.result.mediaType.mockImplementation(async () => "image/webp");
    const png = imageFile(dir, "photo.png", 5000);
    await compressFiles([png], opts({ convert: "best", record: await record() }));
    const webp = { filePath: join(dir, "photo.webp"), relativePath: "photo.webp" };
    const second = await compressFiles(
      [png, webp],
      opts({ convert: "best", recompress: true, record: await record() }),
    );
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(second.skipped).toEqual([
      { path: png.filePath, outputPath: webp.filePath, reason: "result-exists" },
      {
        path: webp.filePath,
        outputPath: webp.filePath,
        reason: "result-of-input",
        of: png.filePath,
      },
    ]);
  });

  test("--convert to another format doesn't consult the record", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    await compressFiles([photo], opts({ convert: "webp", record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
  });

  test("--recompress uploads a recorded image again, and still never replaces another file", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    await compressFiles([photo], opts({ recompress: true, record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
    writeFileSync(join(dir, "photo.webp"), "keep me");
    const { skipped } = await compressFiles(
      [photo],
      opts({ convert: "webp", recompress: true, record: await record() }),
    );
    expect(skipped?.[0]?.reason).toBe("result-exists");
    expect(readFileSync(join(dir, "photo.webp"), "utf-8")).toBe("keep me");
  });

  test("--output: a recorded image is copied there without an upload", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    const out = join(dir, "out");
    const { skipped } = await compressFiles([photo], opts({ output: out, record: await record() }));
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(out, "photo.png"))).toEqual(readFileSync(photo.filePath));
    expect(skipped).toEqual([
      { path: photo.filePath, outputPath: join(out, "photo.png"), reason: "already-compressed" },
    ]);
    expect(ui.verbose).toHaveBeenCalledWith(
      `copied ${photo.filePath} to ${join(out, "photo.png")}: already compressed (--recompress to redo)`,
    );
  });

  test("--output, dry run: a recorded image would be copied there", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    const out = join(dir, "out");
    await compressFiles([photo], opts({ output: out, dryRun: true, record: await record() }));
    expect(existsSync(out)).toBe(false);
    expect(ui.verbose).toHaveBeenCalledWith(
      `would copy ${photo.filePath} to ${join(out, "photo.png")}: already compressed (--recompress to redo)`,
    );
  });

  test("the line is appended before the image is written", async () => {
    const photo = imageFile(dir, "photo.png");
    const webp = join(dir, "photo.webp");
    t.result.toBuffer.mockImplementation(async () => {
      writeFileSync(webp, "someone else's"); // the write will fail with EEXIST
      return new Uint8Array([1, 2, 3]);
    });
    const { failures } = await compressFiles(
      [photo],
      opts({ convert: "webp", record: await record() }),
    );
    expect(failures).toHaveLength(1);
    expect((await record()).has(sha256(new Uint8Array([1, 2, 3])), {})).toBe(true);
  });

  test.skipIf(IS_ROOT)("a recorded read-only image in place is skipped, not failed", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    chmodSync(photo.filePath, 0o444);
    const { failures, skipped } = await compressFiles([photo], opts({ record: await record() }));
    expect(failures).toEqual([]);
    expect(skipped?.[0]?.reason).toBe("already-compressed");
  });

  test("a dry run reads the record and creates nothing", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ dryRun: true, record: await record() }));
    expect(existsSync(join(dir, "record"))).toBe(false);
    await compressFiles([photo], opts({ record: await record() }));
    const dry = await compressFiles([photo], opts({ dryRun: true, record: await record() }));
    expect(dry.skipped?.[0]?.reason).toBe("already-compressed");
    expect(t.default.fromFile).toHaveBeenCalledTimes(1);
  });

  test("S3: the record is neither read nor written", async () => {
    const restoreEnv = setEnv({
      AWS_ACCESS_KEY_ID: "AKID",
      AWS_SECRET_ACCESS_KEY: "SECRET",
      AWS_REGION: "eu-west-1",
    });
    try {
      const photo = imageFile(dir, "photo.png", 5000);
      for (let run = 0; run < 2; run++) {
        await compressFiles([photo], opts({ output: "s3://bucket/x/", record: await record() }));
      }
      expect(t.default.fromFile).toHaveBeenCalledTimes(2);
      expect(existsSync(join(dir, "record"))).toBe(false);
    } finally {
      restoreEnv();
    }
  });

  test("a record that can't be written warns once; every image is still compressed", async () => {
    const blocked = join(dir, "blocked");
    const warn = mock(() => {});
    const rec = await loadRecord(warn, blocked);
    writeFileSync(blocked, "not a folder");
    const files = ["a.png", "b.png", "c.png"].map((n) => imageFile(join(dir, "in"), n, 5000));
    const { results, failures, stopped } = await compressFiles(files, opts({ record: rec }));
    expect(results).toHaveLength(3);
    expect(failures).toEqual([]);
    expect(stopped).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("graceful stop", () => {
  const compressedBytes = new Uint8Array(1000);
  let stop: AbortController;
  let controller: AbortController;

  beforeEach(() => {
    stop = new AbortController();
    controller = new AbortController();
  });

  test("images uploading finish, are written and recorded; the rest are not processed", async () => {
    const [a, b, c] = ["a.png", "b.png", "c.png"].map((n) => imageFile(dir, n, 5000));
    const inputs = [a!, b!, c!].map((f) => readFileSync(f.filePath));
    const releaseUploads = holdUploads("a.png", "b.png");
    const run = compressFiles(
      [a!, b!, c!],
      opts({ gracefulStop: stop.signal, record: await record() }),
    );
    await uploadStarted("a.png");
    await uploadStarted("b.png");
    stop.abort();
    releaseUploads();
    const summary = await run;

    expect(summary.results.map((r) => basename(r.path))).toEqual(["a.png", "b.png"]);
    expect(readFileSync(a!.filePath)).toEqual(Buffer.from(compressedBytes));
    expect(readFileSync(b!.filePath)).toEqual(Buffer.from(compressedBytes));
    expect(readFileSync(c!.filePath)).toEqual(inputs[2]!);
    const recorded = await record();
    expect(recorded.has(sha256(compressedBytes), {})).toBe(true);
    for (const input of inputs) expect(sha256(input)).not.toEqual(sha256(compressedBytes));
    expect(summary.failures).toEqual([{ path: c!.filePath, message: "not processed: stopped" }]);
    expect(summary.stopped).toEqual({ reason: "stopped", notProcessed: 1 });
    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
  });

  test("an abort of `signal` after a graceful stop drops uploads in flight, as before", async () => {
    const files = ["a.png", "b.png", "c.png"].map((n) => imageFile(dir, n));
    const releaseUploads = holdUploads("a.png", "b.png");
    const run = compressFiles(
      files,
      opts({ gracefulStop: stop.signal, signal: controller.signal, record: await record() }),
    );
    await uploadStarted("a.png");
    await uploadStarted("b.png");
    stop.abort();
    // The run takes the stop in promise reactions alone: after one turn of the event loop,
    // it has, and waits for the uploads in flight.
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    const summary = await run;
    releaseUploads();

    expect(summary.results).toEqual([]);
    expect(summary.failures.map((f) => f.message)).toEqual([
      "not processed: interrupted during its upload",
      "not processed: interrupted during its upload",
      "not processed: interrupted",
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 3 });
  });

  test("an image still in its checks when the stop comes doesn't start its upload: not processed: stopped", async () => {
    const photo = imageFile(dir, "photo.png");
    const checking = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const realAccess = fsp.access;
    const access = spyOn(fsp, "access").mockImplementation((path, mode) => {
      if (path !== photo.filePath) return realAccess(path, mode);
      checking.resolve();
      return checked.promise;
    });
    try {
      const run = compressFiles([photo], opts({ gracefulStop: stop.signal }));
      await checking.promise;
      stop.abort();
      checked.resolve();
      const summary = await run;
      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(summary.failures).toEqual([
        { path: photo.filePath, message: "not processed: stopped" },
      ]);
      expect(summary.stopped).toEqual({ reason: "stopped", notProcessed: 1 });
    } finally {
      access.mockRestore();
    }
  });

  test("a recorded image still in its checks at the stop is skipped, not 'not processed'", async () => {
    // Different bytes from b and from the (fake) result, which only b's are recorded as.
    const a = imageFile(dir, "a.png", 2000);
    const b = imageFile(dir, "b.png", 3000);
    await compressFiles([b], opts({ record: await record() }));
    t.default.fromFile.mockClear();
    const stopped = Promise.withResolvers<void>();
    const realReadFile = fsp.readFile;
    const readFile = spyOn(fsp, "readFile").mockImplementation((async (
      ...args: Parameters<typeof realReadFile>
    ) => {
      if (String(args[0]) === b.filePath) await stopped.promise;
      return realReadFile(...args);
    }) as typeof realReadFile);
    try {
      const run = compressFiles(
        [a, b],
        opts({ gracefulStop: stop.signal, record: await record() }),
      );
      await uploadStarted("a.png");
      stop.abort();
      stopped.resolve();
      const summary = await run;
      expect(t.default.fromFile).toHaveBeenCalledTimes(1);
      expect(summary.results.map((r) => basename(r.path))).toEqual(["a.png"]);
      expect(summary.skipped).toEqual([
        { path: b.filePath, outputPath: b.filePath, reason: "already-compressed" },
      ]);
      expect(summary.failures).toEqual([]);
      expect(summary.stopped).toBeUndefined();
    } finally {
      readFile.mockRestore();
    }
  });
});

describe("the deadline per image", () => {
  const compressedBytes = new Uint8Array(1000);

  /** A.png's upload answers when `answer` is called; the others answer at once. */
  function hangA(): { answer: () => void } {
    const upload = Promise.withResolvers<Uint8Array>();
    t.default.fromFile.mockImplementation((path?: string) => {
      if (basename(path ?? "") !== "a.png") return t.source;
      const source = {
        ...t.source,
        result: () => ({ ...t.result, toBuffer: () => upload.promise }),
      };
      return { ...source, convert: () => source } as never;
    });
    return { answer: () => upload.resolve(compressedBytes) };
  }

  test("an upload that never answers fails at its deadline; the next image goes on", async () => {
    const [a, b] = ["a.png", "b.png"].map((n) => imageFile(dir, n, 5000));
    hangA();
    const deadline = holdTimers(200);
    try {
      const run = compressFiles([a!, b!], opts({ imageTimeoutMs: 200, concurrency: 1 }));
      await uploadStarted("a.png");
      expect(deadline.count()).toBe(1);
      expect(ui.onFileError).not.toHaveBeenCalled();
      deadline.fire();
      const summary = await run;
      expect(summary.failures).toEqual([
        { path: a!.filePath, message: "timed out; it may have used a credit" },
      ]);
      expect(summary.results.map((r) => basename(r.path))).toEqual(["b.png"]);
      expect(summary.stopped).toBeUndefined();
    } finally {
      deadline.restore();
    }
  });

  test("a result arriving after the deadline is not written", async () => {
    const a = imageFile(dir, "a.png", 5000);
    const before = readFileSync(a.filePath);
    const late = hangA();
    const open = spyOn(fsp, "open");
    const deadline = holdTimers(100);
    let work: Promise<unknown> | undefined;
    try {
      const run = compressFiles([a], opts({ imageTimeoutMs: 100, onAbandoned: (w) => (work = w) }));
      await uploadStarted("a.png");
      expect(deadline.count()).toBe(1);
      deadline.fire();
      const summary = await run;
      late.answer();
      // The abandoned work stops at a check: it ends interrupted, not with a result.
      await expect(work).rejects.toThrow("interrupted");
      expect(summary.failures.map((f) => f.message)).toEqual([
        "timed out; it may have used a credit",
      ]);
      expect(open.mock.calls.filter(([path]) => path === a.filePath)).toEqual([]);
      expect(readFileSync(a.filePath)).toEqual(before);
    } finally {
      open.mockRestore();
      deadline.restore();
    }
  });

  test("an image whose checks outlast its deadline is never uploaded", async () => {
    const a = imageFile(dir, "a.png", 5000);
    const checking = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const realAccess = fsp.access;
    const access = spyOn(fsp, "access").mockImplementation((path, mode) => {
      if (path !== a.filePath) return realAccess(path, mode);
      checking.resolve();
      return checked.promise;
    });
    const deadline = holdTimers(100);
    let work: Promise<unknown> | undefined;
    try {
      const run = compressFiles([a], opts({ imageTimeoutMs: 100, onAbandoned: (w) => (work = w) }));
      await checking.promise;
      expect(deadline.count()).toBe(1);
      deadline.fire();
      const summary = await run;
      checked.resolve();
      // The abandoned work stops at a check: it ends interrupted, not with a result.
      await expect(work).rejects.toThrow("interrupted");
      expect(summary.failures.map((f) => f.message)).toEqual([
        "timed out; it may have used a credit",
      ]);
      expect(t.default.fromFile).not.toHaveBeenCalled();
    } finally {
      access.mockRestore();
      deadline.restore();
    }
  });

  test("--convert=best: an image past its deadline gives its result name back", async () => {
    const avif = imageFile(join(dir, "a"), "pic.avif");
    const jxl = imageFile(join(dir, "b"), "pic.jxl");
    const out = join(dir, "out", "pic.webp");
    // a/pic.avif has claimed out/pic.webp, the format now known, when the check of that
    // path stalls.
    let formatKnown = false;
    t.result.mediaType.mockImplementation(async () => {
      formatKnown = true;
      return "image/webp";
    });
    const checking = Promise.withResolvers<void>();
    const checked = Promise.withResolvers<void>();
    const realLstat = fsp.lstat;
    let stalled = false;
    const lstat = spyOn(fsp, "lstat").mockImplementation(((
      ...args: Parameters<typeof realLstat>
    ) => {
      if (args[0] !== out || !formatKnown || stalled) return realLstat(...args);
      stalled = true;
      checking.resolve();
      return checked.promise.then(() => realLstat(...args));
    }) as never);
    const deadline = holdTimers(100);
    try {
      const run = compressFiles(
        [avif, jxl],
        opts({ convert: "best", output: join(dir, "out"), imageTimeoutMs: 100, concurrency: 1 }),
      );
      await checking.promise;
      deadline.fire();
      const { results, failures } = await run;
      checked.resolve();
      expect(failures.map((f) => [f.path, f.message])).toEqual([
        [avif.filePath, "timed out; it may have used a credit"],
      ]);
      expect(results.map((r) => [r.path, r.outputPath])).toEqual([[jxl.filePath, out]]);
    } finally {
      lstat.mockRestore();
      deadline.restore();
    }
  });

  test("--convert=best: an image whose download fails gives its result name back", async () => {
    const avif = imageFile(join(dir, "a"), "pic.avif");
    const jxl = imageFile(join(dir, "b"), "pic.jxl");
    const out = join(dir, "out", "pic.webp");
    t.result.mediaType.mockImplementation(async () => "image/webp");
    t.result.toBuffer.mockImplementationOnce(() => Promise.reject(new Error("download failed")));
    const { results, failures } = await compressFiles(
      [avif, jxl],
      opts({ convert: "best", output: join(dir, "out"), concurrency: 1 }),
    );
    expect(failures).toEqual([{ path: avif.filePath, message: "download failed" }]);
    expect(results.map((r) => [r.path, r.outputPath])).toEqual([[jxl.filePath, out]]);
  });

  test("a write already in progress at the deadline finishes", async () => {
    const a = imageFile(dir, "a.png", 5000);
    const realOpen = fsp.open;
    const writing = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const open = spyOn(fsp, "open").mockImplementation((async (
      ...args: Parameters<typeof realOpen>
    ) => {
      if (args[0] === a.filePath) {
        writing.resolve();
        await proceed.promise;
      }
      return realOpen(...args);
    }) as typeof realOpen);
    const deadline = holdTimers(200);
    try {
      const run = compressFiles([a], opts({ imageTimeoutMs: 200 }));
      await writing.promise;
      expect(deadline.count()).toBe(1);
      deadline.fire();
      proceed.resolve();
      const summary = await run;
      expect(summary.failures).toEqual([]);
      expect(summary.results.map((r) => basename(r.path))).toEqual(["a.png"]);
      expect(readFileSync(a.filePath)).toEqual(Buffer.from(compressedBytes));
    } finally {
      open.mockRestore();
      deadline.restore();
    }
  });

  test("a graceful stop doesn't wait for a stuck upload past its deadline", async () => {
    const [a, b] = ["a.png", "b.png"].map((n) => imageFile(dir, n, 5000));
    hangA();
    const stop = new AbortController();
    const deadline = holdTimers(200);
    try {
      const run = compressFiles(
        [a!, b!],
        opts({ imageTimeoutMs: 200, concurrency: 1, gracefulStop: stop.signal }),
      );
      await uploadStarted("a.png");
      stop.abort();
      expect(deadline.count()).toBe(1);
      // The stop waits for the upload in flight until its deadline, not past it.
      deadline.fire();
      const summary = await run;
      expect(summary.failures).toEqual([
        { path: a!.filePath, message: "timed out; it may have used a credit" },
        { path: b!.filePath, message: "not processed: stopped" },
      ]);
      expect(summary.stopped).toEqual({ reason: "stopped", notProcessed: 1 });
    } finally {
      deadline.restore();
    }
  });

  test("an interrupted run leaves no deadline timer behind", async () => {
    const a = imageFile(dir, "a.png", 5000);
    hangA();
    const controller = new AbortController();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const made: unknown[] = [];
    const cleared: unknown[] = [];
    const set = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      const handle = realSet(fn, ms);
      if (ms === 123_456) made.push(handle);
      return handle;
    }) as never);
    const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: never) => {
      cleared.push(handle);
      return realClear(handle);
    }) as never);
    try {
      const run = compressFiles([a], opts({ imageTimeoutMs: 123_456, signal: controller.signal }));
      await uploadStarted("a.png");
      controller.abort();
      const summary = await run;
      expect(summary.stopped?.reason).toBe("interrupted");
      expect(made).toHaveLength(1);
      for (const handle of made) expect(cleared).toContain(handle);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });

  test("under convert best, a result past its deadline claims no name another image needs", async () => {
    const [a, b] = ["hero.jpg", "hero.webp"].map((n) => imageFile(dir, n, 5000));
    // hero.jpg's format is answered late, and only once hero.webp's upload is in.
    const late = Promise.withResolvers<string>();
    let abandoned: Promise<unknown> | undefined;
    const upload = t.default.fromFile.getMockImplementation()!;
    t.default.fromFile.mockImplementation((path?: string) => {
      if (basename(path ?? "") !== "hero.jpg") return upload(path);
      const source = {
        ...t.source,
        result: () => ({ ...t.result, mediaType: () => late.promise }),
      };
      return { ...source, convert: () => source } as never;
    });
    t.result.mediaType.mockImplementation(async () => {
      late.resolve("image/avif");
      await abandoned?.catch(() => {});
      return "image/avif";
    });
    const deadline = holdTimers(200);
    try {
      const run = compressFiles(
        [a!, b!],
        opts({
          convert: "best",
          output: join(dir, "out"),
          imageTimeoutMs: 200,
          concurrency: 1,
          onAbandoned: (work) => (abandoned = work),
        }),
      );
      await uploadStarted("hero.jpg");
      deadline.fire();
      const summary = await run;
      expect(summary.failures).toEqual([
        { path: a!.filePath, message: "timed out; it may have used a credit" },
      ]);
      expect(summary.results.map((r) => r.outputPath)).toEqual([join(dir, "out", "hero.avif")]);
      expect(existsSync(join(dir, "out", "hero.avif"))).toBe(true);
    } finally {
      deadline.restore();
    }
  });

  test("an imageTimeoutMs out of range is a caller error before any work", async () => {
    const a = imageFile(dir, "a.png", 5000);
    for (const bad of [Infinity, 0, -1, NaN, 2_147_483_648]) {
      await expect(compressFiles([a], opts({ imageTimeoutMs: bad }))).rejects.toThrow(
        "imageTimeoutMs must be",
      );
    }
    expect(t.default.fromFile).not.toHaveBeenCalled();
  });
});

describe("stopping", () => {
  const realOpen = fsp.open;
  let controller: AbortController;
  /** Every file opened for writing. */
  let open: Mock<typeof fsp.open>;

  beforeEach(() => {
    controller = new AbortController();
    open = spyOn(fsp, "open");
  });

  afterEach(() => open.mockRestore());

  test("an abort stops at once: images still uploading are never written later, the rest are not processed", async () => {
    const files = ["a.png", "b.png", "c.png"].map((n) => imageFile(dir, n));
    const releaseUploads = holdUploads("b.png", "c.png");
    open.mockImplementationOnce(async (...args) => {
      await uploadStarted("b.png"); // a.webp is written once b.png is uploading
      return realOpen(...args);
    });
    ui.onFileComplete = mock(() => controller.abort()); // a.png is done

    const dropped: Array<Promise<unknown>> = [];
    const summary = await compressFiles(
      files,
      opts({ convert: "webp", signal: controller.signal, onAbandoned: (w) => dropped.push(w) }),
    );
    releaseUploads();
    // b.png's work, which the run stopped waiting for, ends at a check: it writes nothing.
    expect(dropped).toHaveLength(1);
    await expect(dropped[0]).rejects.toThrow("interrupted");

    expect(existsSync(join(dir, "b.webp"))).toBe(false);
    expect(existsSync(join(dir, "c.webp"))).toBe(false);
    expect(open.mock.calls.map(([path]) => path)).toEqual([join(dir, "a.webp")]);
    expect(summary.failures).toEqual([
      { path: join(dir, "b.png"), message: "not processed: interrupted during its upload" },
      { path: join(dir, "c.png"), message: "not processed: interrupted" },
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 2 });
    expect(ui.onFileComplete).toHaveBeenCalledTimes(1);
    expect(ui.onFileError).not.toHaveBeenCalled();
  });

  test("an abort waits for a write already in progress", async () => {
    const files = ["a.png", "b.png"].map((n) => imageFile(dir, n));
    const releaseUploads = holdUploads("b.png");
    const data = new Uint8Array(1000).fill(7);
    t.result.toBuffer.mockImplementation(async () => data);
    open.mockImplementationOnce(async (...args) => {
      await uploadStarted("b.png");
      controller.abort(); // while a.webp is being written and b.png is uploading
      return realOpen(...args);
    });

    const summary = await compressFiles(
      files,
      opts({ convert: "webp", signal: controller.signal }),
    );
    const written = readFileSync(join(dir, "a.webp"));
    releaseUploads();

    expect(written).toEqual(Buffer.from(data));
    expect(summary.results.map((r) => r.relativePath)).toEqual(["a.png"]);
    expect(summary.failures).toEqual([
      { path: join(dir, "b.png"), message: "not processed: interrupted during its upload" },
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 1 });
    // Once the write starts, nothing but the write is left to wait for.
    const writeStarted = open.mock.invocationCallOrder[0]!;
    for (const fetch of [t.result.mediaType, t.result.width, t.result.height]) {
      expect(fetch.mock.invocationCallOrder[0]).toBeLessThan(writeStarted);
    }
  });

  test("an abort while a recorded image is copied to --output waits for the copy; it counts as skipped", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    await compressFiles([photo], opts({ record: await record() }));
    const recorded = await record();
    open.mockImplementationOnce(async (...args) => {
      controller.abort(); // the copy has started: it is finished, not dropped
      return realOpen(...args);
    });
    const out = join(dir, "out");
    const summary = await compressFiles(
      [photo],
      opts({ output: out, signal: controller.signal, record: recorded }),
    );
    expect(controller.signal.aborted).toBe(true);
    expect(readFileSync(join(out, "photo.png"))).toEqual(readFileSync(photo.filePath));
    expect(summary.skipped?.map((s) => s.reason)).toEqual(["already-compressed"]);
    expect(summary.failures).toEqual([]);
  });

  test("a write that fails after the abort doesn't change why the run stopped", async () => {
    const files = ["a.png", "b.png"].map((n) => imageFile(dir, n));
    const releaseUploads = holdUploads("b.png");
    open.mockImplementationOnce(async () => {
      await uploadStarted("b.png");
      controller.abort(); // as a.webp's write starts, which then finds the disk full
      throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
    });

    const summary = await compressFiles(
      files,
      opts({ convert: "webp", signal: controller.signal }),
    );
    releaseUploads();

    expect(summary.failures).toEqual([
      { path: join(dir, "a.png"), message: "ENOSPC: no space left" },
      { path: join(dir, "b.png"), message: "not processed: interrupted during its upload" },
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 1 });
  });

  test("an image skipped before an abort is skipped, not 'not processed'", async () => {
    const a = imageFile(dir, "a.png");
    writeFileSync(join(dir, "a.webp"), "earlier");
    const b = imageFile(dir, "b.png");
    const releaseUploads = holdUploads("b.png");
    const skipped = Promise.withResolvers<void>();
    ui.onFileSkipped = mock(() => skipped.resolve());
    const run = compressFiles([a, b], opts({ convert: "webp", signal: controller.signal }));
    await uploadStarted("b.png");
    await skipped.promise;
    controller.abort();
    const summary = await run;
    releaseUploads();
    expect(summary.skipped).toEqual([
      { path: a.filePath, outputPath: join(dir, "a.webp"), reason: "result-exists" },
    ]);
    expect(summary.failures).toEqual([
      { path: b.filePath, message: "not processed: interrupted during its upload" },
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 1 });
  });

  test("aborted before the run: nothing is uploaded, every image is not processed", async () => {
    const files = ["a.png", "b.png"].map((n) => imageFile(dir, n));
    const stat = spyOn(fsp, "stat");
    controller.abort();
    try {
      const summary = await compressFiles(files, opts({ signal: controller.signal }));

      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled(); // no image is even started
      expect(summary.results).toEqual([]);
      expect(summary.failures).toEqual([
        { path: join(dir, "a.png"), message: "not processed: interrupted" },
        { path: join(dir, "b.png"), message: "not processed: interrupted" },
      ]);
      expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 2 });
    } finally {
      stat.mockRestore();
    }
  });

  test.each([false, true])(
    "an image still in its checks when the run is interrupted goes no further (dry run: %p)",
    async (dryRun) => {
      const photo = imageFile(dir, "photo.png");
      const checking = Promise.withResolvers<void>();
      const checked = Promise.withResolvers<void>();
      const realAccess = fsp.access;
      const access = spyOn(fsp, "access").mockImplementation((path, mode) => {
        if (path !== photo.filePath) return realAccess(path, mode);
        checking.resolve();
        return checked.promise; // photo.png is writable, once the test says so
      });
      try {
        const dropped: Array<Promise<unknown>> = [];
        const run = compressFiles(
          [photo],
          opts({ dryRun, signal: controller.signal, onAbandoned: (w) => dropped.push(w) }),
        );
        await checking.promise;
        controller.abort();
        checked.resolve();
        const summary = await run;
        // photo.png's work, which the run stopped waiting for, ends at a check: no upload.
        expect(dropped).toHaveLength(1);
        await expect(dropped[0]).rejects.toThrow("interrupted");

        expect(t.default.fromFile).not.toHaveBeenCalled();
        expect(summary.results).toEqual([]);
        expect(summary.failures).toEqual([
          { path: join(dir, "photo.png"), message: "not processed: interrupted" },
        ]);
        expect(ui.verbose).not.toHaveBeenCalled();
      } finally {
        access.mockRestore();
      }
    },
  );

  test("an image whose upload had started is 'interrupted during its upload'; one still in its checks is 'interrupted'", async () => {
    const a = imageFile(dir, "a.png");
    const b = imageFile(dir, "b.png");
    t.result.toBuffer.mockImplementation(() => new Promise(() => {})); // a's download never ends
    let releaseB!: () => void;
    const bHeld = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const realRealpath = fsp.realpath as (...args: unknown[]) => Promise<string>;
    const spy = spyOn(fsp, "realpath").mockImplementation((async (
      p: unknown,
      ...rest: unknown[]
    ) => {
      if (p === b.filePath) await bHeld; // b waits in checkDestination
      return realRealpath(p, ...rest);
    }) as never);
    try {
      const run = compressFiles([a, b], opts({ signal: controller.signal }));
      await uploadStarted("a.png");
      controller.abort();
      const summary = await run;
      expect(summary.failures).toEqual([
        { path: join(dir, "a.png"), message: "not processed: interrupted during its upload" },
        { path: join(dir, "b.png"), message: "not processed: interrupted" },
      ]);
    } finally {
      releaseB();
      spy.mockRestore();
    }
  });

  test("an abort while every slot is uploading returns at once; uploads settling later change nothing", async () => {
    // Larger than the late result: written, were it not dropped.
    const files = ["a.png", "b.png", "c.png"].map((n) => imageFile(dir, n, 5000));
    const uploads: Array<PromiseWithResolvers<Uint8Array<ArrayBuffer>>> = [];
    t.result.toBuffer.mockImplementation(() => {
      const upload = Promise.withResolvers<Uint8Array<ArrayBuffer>>();
      if (uploads.push(upload) === 2) controller.abort(); // both slots are uploading
      return upload.promise;
    });

    const dropped: Array<Promise<unknown>> = [];
    const summary = await compressFiles(
      files,
      opts({ signal: controller.signal, onAbandoned: (w) => dropped.push(w) }),
    );
    uploads[0]!.reject(new ConnectionError("connection reset"));
    uploads[1]!.resolve(new Uint8Array(1000));
    // The work of both, which the run stopped waiting for, has ended: one with its upload's
    // error, the other at a check before the write. Which image got which upload varies.
    expect(dropped).toHaveLength(2);
    const ends = await Promise.allSettled(dropped);
    expect(
      ends.map((end) => end.status === "rejected" && (end.reason as Error).message).toSorted(),
    ).toEqual(["connection reset", "interrupted"]);

    expect(t.default.fromFile).toHaveBeenCalledTimes(2);
    expect(summary.failures).toEqual([
      { path: join(dir, "a.png"), message: "not processed: interrupted during its upload" },
      { path: join(dir, "b.png"), message: "not processed: interrupted during its upload" },
      { path: join(dir, "c.png"), message: "not processed: interrupted" },
    ]);
    expect(summary.stopped).toEqual({ reason: "interrupted", notProcessed: 3 });
    expect(open).not.toHaveBeenCalled();
    expect(ui.onFileError).not.toHaveBeenCalled();
    expect(ui.onFileComplete).not.toHaveBeenCalled();
    expect(ui.finish).toHaveBeenCalledTimes(1);
  });

  test("an S3 upload that finishes after an interrupted run returns is dropped silently", async () => {
    const restoreEnv = setEnv({
      AWS_ACCESS_KEY_ID: "AKID",
      AWS_SECRET_ACCESS_KEY: "SECRET",
      AWS_REGION: "eu-west-1",
    });
    const stored = Promise.withResolvers<number>();
    t.source.store.mockImplementation(() => {
      controller.abort(); // while photo.png is being stored
      return { width: () => stored.promise, height: () => stored.promise } as never;
    });
    try {
      const dropped: Array<Promise<unknown>> = [];
      const summary = await compressFiles(
        [imageFile(dir, "photo.png")],
        opts({
          output: "s3://b/x/",
          signal: controller.signal,
          onAbandoned: (w) => dropped.push(w),
        }),
      );
      stored.resolve(800);
      // photo.png's work, which the run stopped waiting for, has ended.
      expect(dropped).toHaveLength(1);
      await Promise.allSettled(dropped);

      expect(summary.failures).toEqual([
        { path: join(dir, "photo.png"), message: "not processed: interrupted during its upload" },
      ]);
      expect(ui.verbose).not.toHaveBeenCalledWith(expect.stringContaining("Completed"));
      expect(ui.onFileComplete).not.toHaveBeenCalled();
    } finally {
      restoreEnv();
    }
  });
});

describe("UI calls", () => {
  test("start, onFileComplete, then finish with results, failures, skips and options", async () => {
    const options = opts({ convert: "webp" });
    await compressFiles([imageFile(dir, "photo.png")], options);

    expect(ui.start).toHaveBeenCalledWith(1);
    expect(ui.onFileComplete).toHaveBeenCalledTimes(1);
    expect(ui.finish).toHaveBeenCalledWith(
      {
        results: [expect.objectContaining({ relativePath: "photo.png" })],
        failures: [],
        skipped: [],
      },
      options,
    );
  });

  test("input failures come first in failures, through ui.onFileError", async () => {
    const a = imageFile(dir, "a.png", 1000);
    const summary = await compressFiles([a], {
      ...opts(),
      inputFailures: [{ path: "private", message: "can't read this folder (EACCES)" }],
    });
    expect(summary.failures).toEqual([
      { path: "private", message: "can't read this folder (EACCES)" },
    ]);
    // The progress bar counts them too: each one advances it.
    expect(ui.start).toHaveBeenCalledWith(2);
    expect(ui.onFileError).toHaveBeenCalledWith(
      "private",
      expect.objectContaining({ message: "can't read this folder (EACCES)" }),
    );
  });

  test("verbose messages for upload, convert, resize and completion name the image from the current folder", async () => {
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      // resolveFiles resolves `site1` against the current folder (a real path on macOS,
      // where dir is under the /var symlink).
      await compressFiles(
        [imageFile(join(process.cwd(), "site1"), "photo.png")],
        opts({ convert: "webp", resize: { method: "fit", width: 800, height: 600 } }),
      );
    } finally {
      process.chdir(cwd);
    }
    const shown = join("site1", "photo.png");
    for (const message of [
      `Uploading ${shown}`,
      `Converting ${shown} to webp`,
      `Resizing ${shown}: fit 800x600`,
      `Completed ${shown}`,
    ]) {
      expect(ui.verbose).toHaveBeenCalledWith(expect.stringContaining(message));
    }
  });
});

describe("neverWriteInput", () => {
  test("converting photo.webp to webp: skipped before the upload, the file untouched", async () => {
    const photo = imageFile(dir, "photo.webp", 5000);
    const summary = await compressFiles([photo], opts({ convert: "webp", neverWriteInput: true }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(summary.skipped).toEqual([
      { path: photo.filePath, outputPath: photo.filePath, reason: "would-replace-input" },
    ]);
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000));
  });

  test.skipIf(IS_WINDOWS)(
    "photo.webp is a symlink to photo.png: converting photo.png to webp is skipped",
    async () => {
      const photo = imageFile(dir, "photo.png", 5000);
      symlinkSync(photo.filePath, join(dir, "photo.webp"));
      const summary = await compressFiles(
        [photo],
        opts({ convert: "webp", neverWriteInput: true }),
      );
      expect(t.default.fromFile).not.toHaveBeenCalled();
      expect(summary.skipped).toEqual([
        { path: photo.filePath, outputPath: photo.filePath, reason: "would-replace-input" },
      ]);
      expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000));
    },
  );

  test("compressing without convert or output: every image skipped, nothing uploaded", async () => {
    const a = imageFile(dir, "a.png", 5000);
    const b = imageFile(dir, "b.jpg", 5000);
    const summary = await compressFiles([a, b], opts({ neverWriteInput: true }));
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(summary.skipped?.map((s) => s.reason)).toEqual([
      "would-replace-input",
      "would-replace-input",
    ]);
  });

  test("best without an output folder: uploaded, and a different format is written beside the input", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    t.result.mediaType.mockImplementation(async () => "image/webp");
    const { results, failures } = await compressFiles(
      [photo],
      opts({ convert: "best", neverWriteInput: true }),
    );
    expect(failures).toEqual([]);
    expect(results[0]!.outputPath).toBe(join(dir, "photo.webp"));
    expect(existsSync(join(dir, "photo.webp"))).toBe(true);
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000));
  });

  test("best answering the input's own format: a failure, the original untouched", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    t.result.mediaType.mockImplementation(async () => "image/png");
    const { results, failures } = await compressFiles(
      [photo],
      opts({ convert: "best", neverWriteInput: true }),
    );
    expect(results).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000));
  });

  test("off by default: the input is replaced", async () => {
    const photo = imageFile(dir, "photo.png", 5000);
    const summary = await compressFiles([photo], opts());
    expect(summary.skipped).toEqual([]);
    expect(t.default.fromFile).toHaveBeenCalled();
  });
});

/** An image with non-zero content, bigger than what the mock compresses it to. */
function image(name: string, fill = 7) {
  const file = imageFile(dir, name, 5000);
  writeFileSync(file.filePath, Buffer.alloc(5000, fill));
  return file;
}
/** Runs `during` when the file at `path` is read, by that path or its real path, then reads it. */
async function duringRead(path: string, during: () => void | Promise<void>) {
  const realReadFile = fsp.readFile;
  // Found as core finds it: on Windows that also expands a short name (RUNNER~1).
  const real = await realPath(path);
  return spyOn(fsp, "readFile").mockImplementation((async (
    ...args: Parameters<typeof realReadFile>
  ) => {
    if (String(args[0]) === real || String(args[0]) === path) await during();
    return realReadFile(...args);
  }) as typeof realReadFile);
}

/** What each failed image's onFileError was told, by file name. */
const errors = () =>
  Object.fromEntries(
    (ui.onFileError as Mock<UI["onFileError"]>).mock.calls.map(([path, err, afterUpload]) => [
      basename(path),
      { message: err.message, afterUpload },
    ]),
  );

const safeOpts = (overrides: Parameters<typeof opts>[0] = {}) =>
  opts({ ...overrides, checkUnchanged: true });

describe("checkUnchanged", () => {
  const CHANGED = "changed while compressing, so it wasn't replaced; its result was dropped";
  const compressedBytes = new Uint8Array(1000).fill(9);

  beforeEach(() => {
    t.result.toBuffer.mockImplementation(() => Promise.resolve(compressedBytes));
  });

  test("uploads the bytes it read, not a second read of the path", async () => {
    const photo = image("photo.png");
    const { results } = await compressFiles([photo], safeOpts());
    expect(results).toHaveLength(1);
    expect(t.default.fromFile).not.toHaveBeenCalled();
    expect(t.default.fromBuffer).toHaveBeenCalledTimes(1);
    expect(Buffer.from(t.default.fromBuffer.mock.calls[0]![0]!)).toEqual(Buffer.alloc(5000, 7));
    expect(readFileSync(photo.filePath)).toEqual(Buffer.from(compressedBytes));
  });

  test("an original edited during the upload is not replaced", async () => {
    const photo = image("photo.png");
    const editedBytes = Buffer.alloc(3000, 5);
    t.result.toBuffer.mockImplementation(async () => {
      writeFileSync(photo.filePath, editedBytes);
      return compressedBytes;
    });
    const rec = await record();
    const summary = await compressFiles([photo], safeOpts({ record: rec }));
    expect(summary.results).toEqual([]);
    expect(summary.failures).toEqual([{ path: photo.filePath, message: CHANGED }]);
    expect(summary.stopped).toBeUndefined();
    expect(readFileSync(photo.filePath)).toEqual(editedBytes);
  });

  test("an original edited while the record is written is not replaced", async () => {
    const photo = image("photo.png");
    const editedBytes = Buffer.alloc(3000, 5);
    const rec = await record();
    const add = rec.add.bind(rec);
    rec.add = async (...args: Parameters<typeof add>) => {
      writeFileSync(photo.filePath, editedBytes);
      return add(...args);
    };
    const summary = await compressFiles([photo], safeOpts({ record: rec }));
    expect(summary.failures).toEqual([{ path: photo.filePath, message: CHANGED }]);
    expect(readFileSync(photo.filePath)).toEqual(editedBytes);
  });

  test("an original that shrank before its upload: the result must beat the bytes uploaded", async () => {
    const photo = image("photo.png");
    // Saved smaller (800 bytes) after its size was read (5000), before its upload. The
    // result (1000 bytes) beats the old size, but not what was uploaded.
    const edited = Buffer.alloc(800, 3);
    const read = await duringRead(photo.filePath, () => writeFileSync(photo.filePath, edited));
    let summary;
    try {
      summary = await compressFiles([photo], safeOpts());
    } finally {
      read.mockRestore();
    }
    expect(summary.results[0]).toMatchObject({ unchanged: true, input: { size: 800 } });
    expect(readFileSync(photo.filePath)).toEqual(edited);
  });

  test("an original deleted during the upload counts as changed", async () => {
    const photo = image("photo.png");
    t.result.toBuffer.mockImplementation(async () => {
      fsRm(photo.filePath);
      return compressedBytes;
    });
    const summary = await compressFiles([photo], safeOpts());
    expect(summary.failures).toEqual([{ path: photo.filePath, message: CHANGED }]);
    expect(existsSync(photo.filePath)).toBe(false);
  });

  test("a result that isn't smaller leaves the original as it is", async () => {
    const photo = image("photo.png");
    t.result.toBuffer.mockImplementation(async () => new Uint8Array(6000).fill(9));
    const { results } = await compressFiles([photo], safeOpts());
    expect(results[0]!.unchanged).toBe(true);
    expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000, 7));
  });

  test.each([
    ["a graceful stop", "gracefulStop", "not processed: stopped"],
    ["an interruption", "signal", "not processed: interrupted"],
  ] as const)(
    "%s while the original is read for its upload: no upload starts",
    async (_, option, message) => {
      const photo = image("photo.png");
      const stop = new AbortController();
      const read = await duringRead(photo.filePath, () => stop.abort());
      // An interrupted run doesn't wait for the read: its work is settled before the checks.
      const abandoned: Promise<unknown>[] = [];
      try {
        const summary = await compressFiles(
          [photo],
          safeOpts({ [option]: stop.signal, onAbandoned: (work) => abandoned.push(work) }),
        );
        expect(summary.failures).toEqual([{ path: photo.filePath, message }]);
        expect(summary.stopped?.notProcessed).toBe(1);
        await Promise.allSettled(abandoned);
      } finally {
        read.mockRestore();
      }
      expect(t.default.fromBuffer).not.toHaveBeenCalled();
      expect(readFileSync(photo.filePath)).toEqual(Buffer.alloc(5000, 7));
    },
  );

  test("a deadline that passes while the original is read: no upload starts", async () => {
    const photo = image("photo.png");
    const reading = Promise.withResolvers<void>();
    const readable = Promise.withResolvers<void>();
    const read = await duringRead(photo.filePath, () => {
      reading.resolve();
      return readable.promise;
    });
    const deadline = holdTimers(30);
    try {
      const run = compressFiles([photo], safeOpts({ imageTimeoutMs: 30 }));
      await reading.promise;
      expect(deadline.count()).toBe(1);
      deadline.fire();
      const summary = await run;
      expect(summary.failures.map((f) => f.message)).toEqual([
        "timed out; it may have used a credit",
      ]);
      // The read finishes after the run gave up on the image. The job awaited the read
      // before the test did, so by the time the test goes on, the job has passed its check.
      readable.resolve();
      await Promise.all(read.mock.results.map((r) => r.value));
    } finally {
      read.mockRestore();
      deadline.restore();
    }
    expect(t.default.fromBuffer).not.toHaveBeenCalled();
  });

  test("files found with confineSymlinks are compressed as usual", async () => {
    const folder = join(dir, "in");
    const a = image("in/a.png");
    const b = image("in/sub/b.png");
    const found = await resolveFiles([folder], () => {}, { confineSymlinks: true });
    const summary = await compressFiles(found.files, safeOpts());
    expect(summary.failures).toEqual([]);
    expect(summary.results).toHaveLength(2);
    expect(readFileSync(a.filePath)).toEqual(Buffer.from(compressedBytes));
    expect(readFileSync(b.filePath)).toEqual(Buffer.from(compressedBytes));
  });

  describe("a failure once the compressed result had arrived", () => {
    test("is reported as afterUpload, never in the failure record", async () => {
      const photo = image("photo.png");
      t.result.toBuffer.mockImplementation(async () => {
        writeFileSync(photo.filePath, Buffer.alloc(3000, 5));
        return compressedBytes;
      });
      const summary = await compressFiles([photo], safeOpts());
      expect(errors()["photo.png"]?.afterUpload).toBe(true);
      expect(summary.failures).toEqual([{ path: photo.filePath, message: CHANGED }]);
      expect(JSON.stringify(summary)).not.toContain("afterUpload");
    });

    test("a new result's file there by then: marked", async () => {
      const a = image("a.png");
      mkdirSync(join(dir, "out"));
      t.result.toBuffer.mockImplementation(async () => {
        writeFileSync(join(dir, "out", "a.png"), "theirs");
        return compressedBytes;
      });
      await compressFiles([a], safeOpts({ output: join(dir, "out") }));
      expect(errors()["a.png"]?.afterUpload).toBe(true);
    });

    test("a failed upload isn't marked, nor a deadline passing after the result", async () => {
      const [a, b] = [image("a.png"), image("b.png")];
      t.result.toBuffer.mockImplementation(() => Promise.reject(new ClientError("bad", 400)));
      await compressFiles([a], safeOpts());
      t.result.toBuffer.mockImplementation(async () => compressedBytes);
      // The result has arrived; its width then never answers, and the deadline passes.
      const asked = Promise.withResolvers<void>();
      t.result.width.mockImplementation(() => {
        asked.resolve();
        return new Promise<number>(() => {});
      });
      const deadline = holdTimers(100);
      try {
        const run = compressFiles([b], safeOpts({ imageTimeoutMs: 100 }));
        await asked.promise;
        expect(deadline.count()).toBe(1);
        deadline.fire();
        await run;
      } finally {
        deadline.restore();
      }
      expect(errors()["a.png"]?.message).toBe("bad");
      expect(errors()["a.png"]?.afterUpload).toBeUndefined();
      expect(errors()["b.png"]?.message).toBe("timed out; it may have used a credit");
      expect(errors()["b.png"]?.afterUpload).toBeUndefined();
    });
  });

  test("a new result's file that exists by then is refused, not overwritten", async () => {
    const photo = image("photo.png");
    mkdirSync(join(dir, "out"));
    t.result.toBuffer.mockImplementation(async () => {
      writeFileSync(join(dir, "out", "photo.png"), "theirs");
      return compressedBytes;
    });
    const summary = await compressFiles([photo], safeOpts({ output: join(dir, "out") }));
    expect(summary.failures).toHaveLength(1);
    expect(readFileSync(join(dir, "out", "photo.png"), "utf-8")).toBe("theirs");
  });
});
