/**
 * Read-only files and folders (chmod on Linux and macOS, ACLs on Windows) and names and
 * paths near the file system's limits.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { BUILDS, parseReport } from "./harness";
import { readMarker, writeImage } from "./images";
import { checkedRun, knownBug, setupOnce } from "./known-bug";
import { CAN_TEST_ACLS, hasDenyEntry, IS_ROOT, IS_WINDOWS, isWriteBlocked, protect } from "./os";
import { useE2E } from "./setup";

const isResult = (path: string) => readMarker(readFileSync(path))?.gen === 1;

/** Protects `path`, checks it took effect, and returns the undo. */
function protectChecked(path: string, how: "mode" | "acl"): () => void {
  const undo = protect(path, how);
  if (!isWriteBlocked(path)) {
    undo();
    throw new Error(`protecting ${path} (${how}) didn't stop writes`);
  }
  return undo;
}

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);
  const uploads = () => e().api.uploads().length;

  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "a read-only --output folder is refused before any upload",
    async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const out = s.path("out");
      mkdirSync(out);
      const undo = protectChecked(out, "mode");
      try {
        const { code, stderr } = await s.tinify([a, `--output=${out}`]);
        expect(code).toBe(1);
        expect(stderr).toContain("is not writable");
        expect(uploads()).toBe(0);
      } finally {
        undo();
      }
    },
  );

  test("a deep but valid path (over 260 characters on Windows)", async () => {
    const s = e().sandbox();
    const folders = ["1", "2", "3", "4", "5", "6"].map((n) => n.repeat(45));
    const a = writeImage(s.path(...folders, "a.png"));
    expect(s.path(...folders, "a.png").length).toBeGreaterThan(260);

    expect((await s.tinify([a])).code).toBe(0);
    expect(isResult(a)).toBe(true);

    const out = s.path("out");
    // a.png is recorded now: without --recompress it would be copied, not compressed.
    const again = await s.tinify([s.path(folders[0]!), `--output=${out}`, "--recompress"]);
    expect(again.code).toBe(0);
    expect(readMarker(readFileSync(join(out, ...folders.slice(1), "a.png")))?.gen).toBe(2);
  });

  test.skipIf(IS_WINDOWS)(
    "a 255-byte name converted to a longer extension is refused before the upload",
    async () => {
      const s = e().sandbox();
      const a = writeImage(s.path(`${"a".repeat(251)}.png`));
      const before = readFileSync(a);
      const { code } = await s.tinify([a, "--convert=webp"]);
      expect(code).toBe(1);
      expect(uploads()).toBe(0);
      expect(readFileSync(a)).toEqual(before);
    },
  );

  describe.skipIf(!CAN_TEST_ACLS)("an ACL-protected image", () => {
    const setup = setupOnce(async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const before = readFileSync(a);
      const undo = protectChecked(a, "acl");
      try {
        // Today the write may go through or fail after the upload; fixed, it's refused.
        checkedRun(await s.tinify([a]), { codes: [0, 1], known: /not writable|EPERM|EACCES/ });
        return {
          uploads: uploads(),
          unchanged: readFileSync(a).equals(before),
          deny: hasDenyEntry(a),
        };
      } finally {
        try {
          undo();
        } catch {}
      }
    });
    knownBug(
      "access(W_OK) ignores ACLs",
      ["win32"],
      "is refused before its upload and keeps its ACL",
      () => {
        const v = setup.get();
        if (!v) return;
        expect(v.uploads).toBe(0);
        expect(v.unchanged).toBe(true);
        expect(v.deny).toBe(true);
      },
    );
  });

  describe.skipIf(!CAN_TEST_ACLS)("a denied --output folder", () => {
    const setup = setupOnce(async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const out = s.path("out");
      mkdirSync(out);
      const undo = protectChecked(out, "acl");
      try {
        const { code, stdout, stderr } = await s.tinify([a, `--output=${out}`]);
        // Today the write fails after the upload; fixed, --output is refused up front.
        if (code !== 1 || !/not writable|EPERM|EACCES/.test(stdout + stderr)) {
          throw new Error(`unexpected run (exit ${code}):\n${stdout}\n${stderr}`);
        }
        return { code, uploads: uploads() };
      } finally {
        undo();
      }
    });
    knownBug("access(W_OK) ignores ACLs", ["win32"], "is refused before any upload", () => {
      const v = setup.get();
      if (!v) return;
      expect(v.uploads).toBe(0);
      expect(v.code).toBe(1);
    });
  });

  test.skipIf(IS_ROOT || IS_WINDOWS)(
    "--convert into a read-only subfolder fails only its images, before their upload",
    async () => {
      const s = e().sandbox();
      const root = s.path("root");
      writeImage(join(root, "a.png"));
      writeImage(join(root, "ro", "b.png"));
      const undo = protectChecked(join(root, "ro"), "mode");
      try {
        const { code, stdout } = await s.tinify([root, "--convert=webp"]);
        expect(code).toBe(1);
        const { failures } = parseReport(stdout);
        expect(failures?.map((f) => f.path)).toEqual([join(root, "ro", "b.png")]);
        expect(failures?.[0]?.message).toContain("is not writable");
        expect(
          e()
            .api.uploads()
            .map((r) => r.inputId),
        ).toEqual(["a.png"]);
        expect(isResult(join(root, "a.webp"))).toBe(true);
      } finally {
        undo();
      }
    },
  );

  describe.skipIf(!CAN_TEST_ACLS)("a denied subfolder under --convert", () => {
    const setup = setupOnce(async () => {
      const s = e().sandbox();
      const root = s.path("root");
      writeImage(join(root, "a.png"));
      writeImage(join(root, "ro", "b.png"));
      const undo = protectChecked(join(root, "ro"), "acl");
      try {
        const run = await s.tinify([root, "--convert=webp"]);
        const report = checkedRun(run, { codes: [1], known: /not writable|EPERM|EACCES/ });
        return {
          root,
          code: run.code,
          failures: report.failures,
          ids: e()
            .api.uploads()
            .map((r) => r.inputId),
        };
      } finally {
        undo();
      }
    });
    knownBug(
      "access(W_OK) ignores ACLs",
      ["win32"],
      "fails only its images, before their upload",
      () => {
        const v = setup.get();
        if (!v) return;
        expect(v.code).toBe(1);
        expect(v.failures?.map((f) => f.path)).toEqual([join(v.root, "ro", "b.png")]);
        expect(v.failures?.[0]?.message).toContain("is not writable");
        expect(v.ids).toEqual(["a.png"]);
      },
    );
  });

  // On Windows the folder is protected with an ACL, which an elevated process can bypass.
  test.skipIf(IS_ROOT || (IS_WINDOWS && !CAN_TEST_ACLS))(
    "images in a read-only folder are compressed in place",
    async () => {
      const s = e().sandbox();
      const a = writeImage(s.path("dir", "a.png"));
      const b = writeImage(s.path("dir", "b.png"));
      const undo = protectChecked(s.path("dir"), IS_WINDOWS ? "acl" : "mode");
      try {
        // An in-place result is written into the image itself: the folder isn't touched.
        checkedRun(await s.tinify([s.path("dir")]), { codes: [0] });
        expect(isResult(a)).toBe(true);
        expect(isResult(b)).toBe(true);
      } finally {
        undo();
      }
    },
  );

  // No temp file is made next to it, so a name near the limit is no problem.
  test.skipIf(IS_WINDOWS)("a 250-byte name is compressed in place", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path(`${"a".repeat(246)}.png`));
    checkedRun(await s.tinify([a]), { codes: [0] });
    expect(isResult(a)).toBe(true);
  });
});
