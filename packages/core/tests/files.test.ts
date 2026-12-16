import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

import { CliError } from "../src/errors";
import { displayPath, realPath, resolveFiles } from "../src/files";
import { cleanDir, IS_ROOT, IS_WINDOWS, tempDir, touchFile } from "./helpers";

/**
 * Runs `fn` with `folder` as the current folder, passing that folder as process.cwd()
 * reports it: its real path, which on macOS isn't `folder` (temp folders are under the
 * /var symlink).
 */
async function inFolder<T>(folder: string, fn: (cwd: string) => Promise<T>): Promise<T> {
  const before = process.cwd();
  process.chdir(folder);
  try {
    return await fn(process.cwd());
  } finally {
    process.chdir(before);
  }
}

describe("displayPath", () => {
  test("full: a path below the current folder stays in full", () => {
    const path = join(process.cwd(), "site1", "a.png");
    expect(displayPath(path, true)).toBe(path);
    expect(displayPath(process.cwd(), true)).toBe(process.cwd());
    expect(displayPath(path)).toBe(join("site1", "a.png"));
  });

  test("below the current folder → from it", () => {
    expect(displayPath(join(process.cwd(), "site1", "a.png"))).toBe(join("site1", "a.png"));
  });

  test("outside the current folder → in full", () => {
    const outside = join(dirname(process.cwd()), "elsewhere", "a.png");
    expect(displayPath(outside)).toBe(outside);
  });

  test("the current folder itself → .", () => {
    expect(displayPath(process.cwd())).toBe(".");
  });
});

describe("resolveFiles", () => {
  let dir: string;
  let warn: ReturnType<typeof mock<(message: string) => void>>;

  beforeEach(() => {
    dir = tempDir();
    warn = mock(() => {});
  });

  afterEach(() => cleanDir(dir));

  /** Walks `photos` from `dir`: what it found, and its --verbose lines. */
  const walkPhotos = async (hidden?: boolean) => {
    const verbose = mock(() => {});
    const { files, failures } = await inFolder(dir, () =>
      resolveFiles(["photos"], warn, { verbose, hidden }),
    );
    expect(failures).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    return { found: files.map((f) => f.relativePath).toSorted(), verbose };
  };

  test("single file → absolute filePath, basename as relativePath", async () => {
    const f = touchFile(dir, "image.png");
    expect((await resolveFiles([f], warn)).files).toEqual([
      { filePath: f, relativePath: "image.png" },
    ]);
  });

  test("every supported extension, case-insensitively", async () => {
    const names = ["a.png", "b.jpg", "c.jpeg", "d.webp", "e.avif", "f.jxl", "g.PNG", "h.JPG"];
    const { files } = await resolveFiles(
      names.map((n) => touchFile(dir, n)),
      warn,
    );
    expect(files).toHaveLength(names.length);
  });

  test("unsupported files are warned about and skipped", async () => {
    const good = touchFile(dir, "ok.png");
    const { files } = await resolveFiles([touchFile(dir, "anim.gif"), good], warn);
    expect(files.map((f) => f.filePath)).toEqual([good]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unsupported format"));
  });

  test("a missing named path has code path-not-found; nothing found has code no-images", async () => {
    const missing = await resolveFiles([join(dir, "nope.png")], warn).catch((e) => e);
    expect(missing.code).toBe("path-not-found");
    const empty = await resolveFiles([touchFile(dir, "notes.txt")], warn).catch((e) => e);
    expect(empty.code).toBe("no-images");
  });

  describe("a named path that doesn't exist", () => {
    const stopped = "a path you named doesn't exist; nothing was compressed";

    test("stops the run: each is warned about, then CliError", async () => {
      const good = touchFile(dir, "ok.png");
      const gone = join(dir, "nope.png");
      const alsoGone = join(dir, "gone");
      await expect(resolveFiles([gone, good, alsoGone], warn)).rejects.toThrow(
        new CliError(stopped),
      );
      expect(warn.mock.calls).toEqual([
        [`tinify: ${gone}: not found`],
        [`tinify: ${alsoGone}: not found`],
      ]);
    });

    test("is named as it was typed", async () => {
      const good = touchFile(dir, "ok.png");
      await inFolder(dir, async () => {
        await expect(resolveFiles([join("sub", "nope.png"), good], warn)).rejects.toThrow(stopped);
      });
      expect(warn).toHaveBeenCalledWith(`tinify: ${join("sub", "nope.png")}: not found`);
    });

    test("a name too long for any file is not found either", async () => {
      const long = join(dir, "x".repeat(300));
      await expect(resolveFiles([touchFile(dir, "a.png"), long], warn)).rejects.toThrow(
        new CliError(stopped),
      );
      expect(warn).toHaveBeenCalledWith(`tinify: ${long}: not found`);
    });

    test("stops the run before any folder is walked", async () => {
      touchFile(dir, "photos/a.png");
      symlinkSync("gone.png", join(dir, "photos", "link.png"), "file");
      await expect(resolveFiles([join(dir, "photos"), join(dir, "out")], warn)).rejects.toThrow(
        stopped,
      );
      expect(warn.mock.calls).toEqual([[`tinify: ${join(dir, "out")}: not found`]]);
    });

    test.each([
      ["out", "out"],
      [join("web", "fotós-2"), "web/fotós-2"],
    ])(
      "the last of several, with no --output, may be meant as one: says how (%p)",
      async (out, shown) => {
        touchFile(dir, "photos/a.png");
        await inFolder(dir, async () => {
          await expect(
            resolveFiles(["photos", out], warn, { suggestOutput: true }),
          ).rejects.toThrow(
            new CliError(`${stopped}. To write the results to ${shown}, use --output=${shown}`),
          );
        });
      },
    );

    test.if(IS_WINDOWS)(
      "on Windows, the suggestion has / for \\, which every shell leaves alone",
      async () => {
        touchFile(dir, "photos/a.png");
        await inFolder(dir, async () => {
          await expect(
            resolveFiles(["photos", ".\\out"], warn, { suggestOutput: true }),
          ).rejects.toThrow(
            new CliError(`${stopped}. To write the results to ./out, use --output=./out`),
          );
        });
      },
    );

    test.skipIf(IS_WINDOWS)(
      "elsewhere, a name with a \\ gets no suggestion: a shell would drop it",
      async () => {
        touchFile(dir, "photos/a.png");
        await inFolder(dir, async () => {
          await expect(
            resolveFiles(["photos", "out\\dir"], warn, { suggestOutput: true }),
          ).rejects.toThrow(new CliError(stopped));
        });
      },
    );

    test.each([
      ["with --output", ["photos", "out"], false],
      ["the only path", ["out"], true],
      ["not the last", ["out", "photos"], true],
      ["an image's name", ["photos", "b.png"], true],
      ["a name the shell would split", ["photos", "out photos"], true],
      ["a name the shell would change", ["photos", "$out"], true],
    ])("no --output suggested: %s", async (_, inputs, suggestOutput) => {
      touchFile(dir, "photos/a.png");
      await inFolder(dir, async () => {
        await expect(resolveFiles(inputs, warn, { suggestOutput })).rejects.toThrow(
          new CliError(stopped),
        );
      });
    });
  });

  describe.skipIf(IS_WINDOWS || IS_ROOT)("folders that can't be read", () => {
    test("an unreadable subfolder is a failure under its full path; the rest is found", async () => {
      const photos = join(dir, "photos");
      touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/private folder/b.png");
      chmodSync(join(photos, "private folder"), 0o000);
      try {
        await inFolder(dir, async (cwd) => {
          const { files, failures } = await resolveFiles(["photos"], warn);
          expect(files.map((f) => f.relativePath)).toEqual(["a.png"]);
          expect(failures).toEqual([
            {
              path: join(cwd, "photos", "private folder"),
              message: "can't read this folder (EACCES)",
            },
          ]);
        });
      } finally {
        chmodSync(join(photos, "private folder"), 0o755);
      }
    });

    test("a named folder that can't be read is a failure under its name", async () => {
      const priv = join(dir, "private");
      touchFile(dir, "private/b.png");
      touchFile(dir, "a.png");
      chmodSync(priv, 0o000);
      try {
        const { failures } = await resolveFiles([priv, join(dir, "a.png")], warn);
        expect(failures).toEqual([{ path: priv, message: "can't read this folder (EACCES)" }]);
      } finally {
        chmodSync(priv, 0o755);
      }
    });

    test("a path named inside a folder that can't be read: can't read it", async () => {
      const inside = join(dir, "private", "b.png");
      touchFile(dir, "private/b.png");
      touchFile(dir, "a.png");
      chmodSync(join(dir, "private"), 0o000);
      try {
        const { failures } = await resolveFiles([inside, join(dir, "a.png")], warn);
        expect(failures).toEqual([{ path: inside, message: "can't read it (EACCES)" }]);
      } finally {
        chmodSync(join(dir, "private"), 0o755);
      }
    });

    test("failures are in the order the paths were named", async () => {
      const priv = join(dir, "private");
      const inside = join(dir, "locked", "b.png");
      touchFile(dir, "private/a.png");
      touchFile(dir, "locked/b.png");
      touchFile(dir, "c.png");
      chmodSync(priv, 0o000);
      chmodSync(join(dir, "locked"), 0o000);
      try {
        const { failures } = await resolveFiles([priv, inside, join(dir, "c.png")], warn);
        expect(failures).toEqual([
          { path: priv, message: "can't read this folder (EACCES)" },
          { path: inside, message: "can't read it (EACCES)" },
        ]);
      } finally {
        chmodSync(priv, 0o755);
        chmodSync(join(dir, "locked"), 0o755);
      }
    });
  });

  test("a broken symlink inside a folder is a warning", async () => {
    touchFile(dir, "photos/a.png");
    const link = join(dir, "photos", "link.png");
    symlinkSync("gone.png", link, "file");
    const { files, failures } = await resolveFiles([join(dir, "photos")], warn);
    expect(files.map((f) => f.relativePath)).toEqual(["a.png"]);
    expect(failures).toEqual([]);
    expect(warn).toHaveBeenCalledWith(`tinify: not found: ${link}`);
  });

  test.skipIf(IS_WINDOWS)(
    "a FIFO in a walked folder, or a symlink to one, is left out",
    async () => {
      touchFile(dir, "photos/a.png");
      Bun.spawnSync(["mkfifo", join(dir, "photos", "pipe.png")]);
      symlinkSync("pipe.png", join(dir, "photos", "link.png"), "file");
      const { files, failures } = await resolveFiles([join(dir, "photos")], warn);
      expect(files.map((f) => f.relativePath)).toEqual(["a.png"]);
      expect(failures).toEqual([]);
    },
  );

  test.skipIf(IS_WINDOWS)("a FIFO named directly is a warning", async () => {
    const fifo = join(dir, "pipe.png");
    Bun.spawnSync(["mkfifo", fifo]);
    const { failures } = await resolveFiles([fifo, touchFile(dir, "ok.png")], warn);
    expect(failures).toEqual([]);
    expect(warn).toHaveBeenCalledWith(`tinify: not a file or folder: ${fifo}`);
  });

  describe.skipIf(IS_WINDOWS || IS_ROOT)("nothing left", () => {
    test("each failure is warned about, from the current folder, then CliError", async () => {
      touchFile(dir, "private/a.png");
      chmodSync(join(dir, "private"), 0o000);
      try {
        await inFolder(dir, async () => {
          await expect(resolveFiles(["private"], warn)).rejects.toThrow(
            "no valid image files found",
          );
        });
      } finally {
        chmodSync(join(dir, "private"), 0o755);
      }
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^tinify: private: can't read/));
    });
  });

  describe("what a walk leaves out", () => {
    // Left out with or without --hidden.
    const ALWAYS = [
      "__MACOSX",
      ".AppleDouble",
      ".Trashes",
      ".Trash",
      ".Trash-1000",
      "@eaDir",
      "#recycle",
      "#snapshot",
      "@Recycle",
      "@Recently-Snapshot",
      "$Recycle.Bin",
      "System Volume Information",
      "node_modules",
      "Photos Library.photoslibrary",
      "Catalog Previews.lrdata",
    ];

    beforeEach(() => {
      touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/._a.png");
      touchFile(dir, "photos/.b.png");
      touchFile(dir, "photos/.thumbnails/c.jpg");
      for (const name of ALWAYS) touchFile(dir, `photos/${name}/d.png`);
    });

    test("system, NAS and package folders, photo libraries, ._ files and hidden names", async () => {
      const { found, verbose } = await walkPhotos();
      expect(found).toEqual(["a.png"]);
      expect(verbose).toHaveBeenCalledWith(`skipping ${join("photos", "._a.png")}: macOS metadata`);
      expect(verbose).toHaveBeenCalledWith(`skipping ${join("photos", "@eaDir")}: system folder`);
      expect(verbose).toHaveBeenCalledWith(
        `skipping ${join("photos", "node_modules")}: installed packages`,
      );
      expect(verbose).toHaveBeenCalledWith(
        `skipping ${join("photos", "Photos Library.photoslibrary")}: a photo library's own files`,
      );
      expect(verbose).toHaveBeenCalledWith(
        `skipping ${join("photos", ".thumbnails")}: hidden (--hidden to include it)`,
      );
      expect(verbose).toHaveBeenCalledWith(
        `skipping ${join("photos", ".b.png")}: hidden (--hidden to include it)`,
      );
    });

    test("--hidden takes hidden names, but not the system's own", async () => {
      const { found } = await walkPhotos(true);
      expect(found).toEqual([".b.png", join(".thumbnails", "c.jpg"), "a.png"].toSorted());
    });

    test("named themselves, they are taken as named", async () => {
      const appleDouble = touchFile(dir, "._a.png");
      touchFile(dir, "@eaDir/thumb.jpg");
      touchFile(dir, ".github/logo.png");
      const { files } = await resolveFiles(
        [appleDouble, join(dir, "@eaDir"), join(dir, ".github")],
        warn,
      );
      expect(files.map((f) => f.relativePath)).toEqual([
        "._a.png",
        join("@eaDir", "thumb.jpg"),
        join(".github", "logo.png"),
      ]);
    });
  });

  test("no usable files → CliError", async () => {
    await expect(resolveFiles([touchFile(dir, "nope.txt")], warn)).rejects.toThrow(
      new CliError("no valid image files found"),
    );
  });

  test("directory → images found recursively, other files ignored without warnings", async () => {
    touchFile(dir, "a.png");
    touchFile(dir, "sub/b.jpg");
    touchFile(dir, "sub/deep/c.webp");
    touchFile(dir, "readme.txt");
    mkdirSync(join(dir, "empty"));

    const { files } = await resolveFiles([dir], warn);
    expect(files.map((f) => f.relativePath).toSorted()).toEqual(
      ["a.png", join("sub", "b.jpg"), join("sub", "deep", "c.webp")].toSorted(),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  test("the same file named twice is listed once", async () => {
    const f = touchFile(dir, "a.png");
    expect((await resolveFiles([f, f, join(dir, ".", "a.png")], warn)).files).toHaveLength(1);
  });

  test("overlapping inputs list each file once, from the outermost folder", async () => {
    touchFile(dir, "top.png");
    const inner = touchFile(dir, "sub/inner.png");

    const { files } = await resolveFiles([dir, join(dir, "sub"), inner], warn);
    expect(files).toHaveLength(2);
    expect(files.find((f) => f.filePath === inner)?.relativePath).toBe(join("sub", "inner.png"));
  });

  describe("paths are relative to the folder the named paths share", () => {
    test("files of the same name in two folders keep their folders", async () => {
      const one = touchFile(dir, "one/logo.webp");
      const two = touchFile(dir, "two/logo.webp");
      expect((await resolveFiles([one, two], warn)).files).toEqual([
        { filePath: one, relativePath: join("one", "logo.webp") },
        { filePath: two, relativePath: join("two", "logo.webp") },
      ]);
    });

    test("two named folders keep their names", async () => {
      const a = touchFile(dir, "one/a.png");
      const b = touchFile(dir, "two/sub/b.png");
      expect((await resolveFiles([join(dir, "one"), join(dir, "two")], warn)).files).toEqual([
        { filePath: a, relativePath: join("one", "a.png") },
        { filePath: b, relativePath: join("two", "sub", "b.png") },
      ]);
    });

    test("files and folders named from one folder keep the subfolders", async () => {
      const top = touchFile(dir, "images/top.png");
      const logo = touchFile(dir, "images/icons/logo.png");
      const { files } = await resolveFiles([top, join(dir, "images", "icons")], warn);
      expect(files).toEqual([
        { filePath: top, relativePath: "top.png" },
        { filePath: logo, relativePath: join("icons", "logo.png") },
      ]);
    });

    test("a named folder with no image counts too: the paths don't move once it has one", async () => {
      const a = touchFile(dir, "one/a.png");
      mkdirSync(join(dir, "two"));
      const named = [join(dir, "one"), join(dir, "two")];
      expect((await resolveFiles(named, warn)).files).toEqual([
        { filePath: a, relativePath: join("one", "a.png") },
      ]);
      touchFile(dir, "two/b.png");
      expect((await resolveFiles(named, warn)).files[0]).toEqual({
        filePath: a,
        relativePath: join("one", "a.png"),
      });
    });

    test.each([false, true])("--hidden doesn't move an image's path (%p)", async (hidden) => {
      const a = touchFile(dir, "images/.keep/a.png");
      const named = [join(dir, "images"), join(dir, "images", ".keep")];
      expect((await resolveFiles(named, warn, { hidden })).files).toEqual([
        { filePath: a, relativePath: join(".keep", "a.png") },
      ]);
    });

    test("the --output folder named as an input doesn't count", async () => {
      const a = touchFile(dir, "one/a.png");
      mkdirSync(join(dir, "out"));
      const { files } = await resolveFiles([a, join(dir, "out")], warn, {
        outputDir: join(dir, "out"),
      });
      expect(files).toEqual([{ filePath: a, relativePath: "a.png" }]);
    });
  });

  test("a subfolder named before its folder: the folder's path wins, first position kept", async () => {
    const logo = touchFile(dir, "images/icons/logo.png");
    const top = touchFile(dir, "images/top.png");
    const { files } = await resolveFiles([join(dir, "images", "icons"), join(dir, "images")], warn);
    expect(files).toEqual([
      { filePath: logo, relativePath: join("icons", "logo.png") },
      { filePath: top, relativePath: "top.png" },
    ]);
  });

  test("a file named directly and reached through its folder takes the folder's path", async () => {
    const logo = touchFile(dir, "images/icons/logo.png");
    const { files } = await resolveFiles([logo, join(dir, "images")], warn);
    expect(files).toEqual([{ filePath: logo, relativePath: join("icons", "logo.png") }]);
  });

  test("a folder and a symlink to it list each image once, as first reached", async () => {
    const a = touchFile(dir, "photos/a.png");
    symlinkSync(join(dir, "photos"), join(dir, "photos-link"), "dir");

    const { files } = await resolveFiles([join(dir, "photos"), join(dir, "photos-link")], warn);
    expect(files).toEqual([{ filePath: a, relativePath: join("photos", "a.png") }]);
  });

  test("an image and a symlink to it in one folder are listed once", async () => {
    const a = touchFile(dir, "photos/a.png");
    symlinkSync(a, join(dir, "photos", "b.png"), "file");

    expect((await resolveFiles([join(dir, "photos")], warn)).files).toHaveLength(1);
    expect((await resolveFiles([join(dir, "photos", "b.png"), a], warn)).files).toHaveLength(1);
  });

  describe("confineSymlinks", () => {
    test.skipIf(IS_WINDOWS)(
      "a walked symlink to an image outside the named paths is left out and listed",
      async () => {
        touchFile(dir, "in/a.png");
        touchFile(dir, "elsewhere/b.png");
        symlinkSync("../elsewhere/b.png", join(dir, "in", "link.png"), "file");

        const found = await resolveFiles([join(dir, "in")], warn, { confineSymlinks: true });
        expect(found.files.map((f) => basename(f.filePath))).toEqual(["a.png"]);
        expect(found.outside).toEqual([join(dir, "in", "link.png")]);
      },
    );

    test.skipIf(IS_WINDOWS)(
      "a link inside the named folder, or named itself, is kept",
      async () => {
        const a = touchFile(dir, "in/a.png");
        touchFile(dir, "in/sub/c.png");
        const outside = touchFile(dir, "elsewhere/b.png");
        symlinkSync(a, join(dir, "in", "inner.png"), "file");
        symlinkSync(outside, join(dir, "named.png"), "file");

        const inner = await resolveFiles([join(dir, "in")], warn, { confineSymlinks: true });
        expect(inner.outside).toEqual([]);
        expect(inner.files).toHaveLength(2);
        const named = await resolveFiles([join(dir, "named.png")], warn, { confineSymlinks: true });
        expect(named.files.map((f) => basename(f.filePath))).toEqual(["named.png"]);
        expect(named.outside).toEqual([]);
      },
    );

    test.skipIf(IS_WINDOWS)(
      "a walked symlink into another named folder, or to a named file, is inside",
      async () => {
        touchFile(dir, "in/a.png");
        const inOther = touchFile(dir, "other/b.png");
        const namedFile = touchFile(dir, "elsewhere/c.png");
        symlinkSync(inOther, join(dir, "in", "to-folder.png"), "file");
        symlinkSync(namedFile, join(dir, "in", "to-file.png"), "file");
        const found = await resolveFiles([join(dir, "in"), join(dir, "other"), namedFile], warn, {
          confineSymlinks: true,
        });
        expect(found.outside).toEqual([]);
        // Each image once, by its real path.
        expect(found.files).toHaveLength(3);
      },
    );

    test.skipIf(IS_WINDOWS)("named folders that overlap list an outside link once", async () => {
      touchFile(dir, "in/sub/a.png");
      touchFile(dir, "elsewhere/b.png");
      symlinkSync("../../elsewhere/b.png", join(dir, "in", "sub", "link.png"), "file");

      const found = await resolveFiles([join(dir, "in"), join(dir, "in", "sub")], warn, {
        confineSymlinks: true,
      });
      expect(found.files).toHaveLength(1);
      expect(found.outside).toEqual([join(dir, "in", "sub", "link.png")]);
    });

    test.skipIf(IS_WINDOWS)(
      "a folder of nothing but outside links: no images, and a warning names each link",
      async () => {
        touchFile(dir, "elsewhere/b.png");
        mkdirSync(join(dir, "in"));
        symlinkSync("../elsewhere/b.png", join(dir, "in", "link.png"), "file");

        await expect(
          resolveFiles([join(dir, "in")], warn, { confineSymlinks: true }),
        ).rejects.toMatchObject({ code: "no-images" });
        expect(warn.mock.calls.flat().join("\n")).toContain(
          "link.png: a symlink to outside the folders you named",
        );
      },
    );

    test.skipIf(IS_WINDOWS)(
      "without confineSymlinks the CLI's behaviour holds: the outside link is taken",
      async () => {
        touchFile(dir, "in/a.png");
        touchFile(dir, "elsewhere/b.png");
        symlinkSync("../elsewhere/b.png", join(dir, "in", "link.png"), "file");

        const found = await resolveFiles([join(dir, "in")], warn);
        expect(found.files.map((f) => basename(f.filePath)).toSorted()).toEqual([
          "a.png",
          "link.png",
        ]);
        expect(found.outside).toEqual([]);
      },
    );
  });

  test("flags rename the options in messages", async () => {
    const out = join(dir, "out");
    mkdirSync(out);
    await resolveFiles([out], warn, {
      outputDir: out,
      flags: { output: "output_dir", hidden: "include_hidden" },
    }).catch(() => {});
    expect(warn.mock.calls.flat().join("\n")).toContain("it's the output_dir folder");
    expect(warn.mock.calls.flat().join("\n")).not.toContain("--output");
  });

  test("flags rename the options in verbose lines", async () => {
    touchFile(dir, "photos/.hid/a.png");
    touchFile(dir, "photos/b.png");
    touchFile(dir, "photos/min/c.png");
    const verbose = mock(() => {});
    await resolveFiles([join(dir, "photos")], warn, {
      verbose,
      outputDir: join(dir, "photos", "min"),
      flags: { output: "output_dir", hidden: "include_hidden" },
    });
    const lines = verbose.mock.calls.flat().join("\n");
    expect(lines).toContain("hidden (include_hidden to include it)");
    expect(lines).toContain("it's the output_dir folder");
  });

  describe("the --output folder inside an input folder", () => {
    test("is skipped", async () => {
      touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/min/a.png");
      const verbose = mock((_message: string) => {});
      const { files } = await resolveFiles([join(dir, "photos")], warn, {
        outputDir: join(dir, "photos", "min"),
        verbose,
      });
      expect(files.map((f) => f.relativePath)).toEqual(["a.png"]);
      expect(verbose).toHaveBeenCalledTimes(1);
      expect(verbose).toHaveBeenCalledWith(
        `skipping ${join(dir, "photos", "min")}: it's the --output folder`,
      );
    });

    test("also when --output names it through a symlink or a relative path", async () => {
      touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/min/a.png");
      symlinkSync(join(dir, "photos", "min"), join(dir, "link"), "dir");
      const { files: viaLink } = await resolveFiles([join(dir, "photos")], warn, {
        outputDir: join(dir, "link"),
      });
      expect(viaLink.map((f) => f.relativePath)).toEqual(["a.png"]);
      const { files: viaDots } = await resolveFiles([join(dir, "photos")], warn, {
        outputDir: join(dir, "photos", "x", "..", "min"),
      });
      expect(viaDots.map((f) => f.relativePath)).toEqual(["a.png"]);
    });

    test("named as an input itself, it is skipped with a warning", async () => {
      const a = touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/min/a.png");
      const min = join(dir, "photos", "min");
      const { files } = await resolveFiles([a, min], warn, { outputDir: min });
      expect(files.map((f) => f.filePath)).toEqual([a]);
      expect(warn).toHaveBeenCalledWith(`tinify: skipping ${min}: it's the --output folder`);
    });

    test("also when --output has a trailing separator", async () => {
      const a = touchFile(dir, "photos/a.png");
      touchFile(dir, "photos/min/a.png");
      const min = join(dir, "photos", "min");
      const { files } = await resolveFiles([a, min], warn, { outputDir: min + sep });
      expect(files.map((f) => f.filePath)).toEqual([a]);
    });

    test("the --output folder as the only input leaves nothing to compress", async () => {
      const min = join(dir, "photos", "min");
      touchFile(dir, "photos/min/a.png");
      await expect(resolveFiles([min], warn, { outputDir: min })).rejects.toThrow(
        "no valid image files found",
      );
      expect(warn).toHaveBeenCalledWith(`tinify: skipping ${min}: it's the --output folder`);
    });
  });

  test("a folder with 700,000 images is walked", async () => {
    mkdirSync(join(dir, "big"));
    const bigDir = join(dir, "big");
    const fakeEntries = Array.from({ length: 700_000 }, (_, i) => ({
      name: `${i}.png`,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
    }));
    const realReaddir = fsp.readdir as (...args: unknown[]) => Promise<unknown>;
    const spy = spyOn(fsp, "readdir").mockImplementation(((path: unknown, ...rest: unknown[]) =>
      path === bigDir ? Promise.resolve(fakeEntries) : realReaddir(path, ...rest)) as never);
    try {
      expect((await resolveFiles([dir], warn)).files).toHaveLength(700_000);
    } finally {
      spy.mockRestore();
    }
  }, 20_000);
});

const eisdir = () =>
  spyOn(fsp, "realpath").mockImplementation((async () => {
    throw Object.assign(new Error("EISDIR: illegal operation on a directory, realpath"), {
      code: "EISDIR",
    });
  }) as never);

describe("realPath", () => {
  let dir: string;
  let warn: ReturnType<typeof mock<(message: string) => void>>;

  beforeEach(() => {
    dir = tempDir();
    warn = mock(() => {});
  });

  afterEach(() => cleanDir(dir));

  test("EISDIR (some Windows virtual drives) falls back to the resolved path", async () => {
    const spy = eisdir();
    try {
      expect(await realPath(join(dir, "x", "..", "a.png"))).toBe(join(dir, "a.png"));
    } finally {
      spy.mockRestore();
    }
  });

  test.each(["ENAMETOOLONG", "ENOENT", "EACCES"])("%s is thrown as it is", async (code) => {
    const spy = spyOn(fsp, "realpath").mockImplementation((async () => {
      throw Object.assign(new Error(code), { code });
    }) as never);
    try {
      await expect(realPath(join(dir, "a.png"))).rejects.toMatchObject({ code });
    } finally {
      spy.mockRestore();
    }
  });

  test("resolveFiles works where every realpath fails with EISDIR", async () => {
    touchFile(dir, "photos/a.png");
    const spy = eisdir();
    try {
      expect((await resolveFiles([join(dir, "photos")], warn)).files).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});
