/**
 * Running tinify again, for real against the fake: what the second run skips before any
 * upload, and what it still uploads.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { BUILDS, parseReport } from "./harness";
import { writeImage } from "./images";
import { useE2E } from "./setup";

const byPath = <T extends { path: string }>(items: T[] | undefined) =>
  (items ?? []).toSorted((x, y) => (x.path < y.path ? -1 : 1));

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);
  const uploads = () => e().api.uploads().length;

  test("--convert=webp twice: nothing uploaded, PNGs result-exists, WebPs result-of-input", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path("img", "a.png"));
    const b = writeImage(s.path("img", "b.png"));
    const img = s.path("img");
    expect((await s.tinify([img, "--convert=webp"])).code).toBe(0);
    expect(uploads()).toBe(2);
    const aWebp = s.path("img", "a.webp");
    const bWebp = s.path("img", "b.webp");
    const before = [readFileSync(aWebp), readFileSync(bWebp)];

    const { code, stdout } = await s.tinify([img, "--convert=webp"]);
    expect(code).toBe(0);
    expect(uploads()).toBe(2);
    expect([readFileSync(aWebp), readFileSync(bWebp)]).toEqual(before);
    expect(byPath(parseReport(stdout).skipped)).toEqual([
      { path: a, outputPath: aWebp, reason: "result-exists" },
      { path: aWebp, outputPath: aWebp, reason: "result-of-input", of: a },
      { path: b, outputPath: bWebp, reason: "result-exists" },
      { path: bWebp, outputPath: bWebp, reason: "result-of-input", of: b },
    ]);
  });

  test("--output=out, add an image, run again: one upload, the rest result-exists, exit 0", async () => {
    const s = e().sandbox();
    const img = s.path("img");
    const out = s.path("out");
    const a = writeImage(s.path("img", "a.png"));
    const b = writeImage(s.path("img", "b.png"));
    expect((await s.tinify([img, `--output=${out}`])).code).toBe(0);
    expect(uploads()).toBe(2);
    writeImage(s.path("img", "c.png"));

    const { code, stdout } = await s.tinify([img, `--output=${out}`]);
    expect(code).toBe(0);
    expect(uploads()).toBe(3);
    const report = parseReport(stdout);
    expect(report.results.map((r) => r.path)).toEqual([s.path("img", "c.png")]);
    expect(byPath(report.skipped)).toEqual([
      { path: a, outputPath: join(out, "a.png"), reason: "result-exists" },
      { path: b, outputPath: join(out, "b.png"), reason: "result-exists" },
    ]);
  });

  test("plain twice: the second run uploads nothing (already-compressed); an edited image is uploaded", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path("a.png"));
    const b = writeImage(s.path("b.png"));
    expect((await s.tinify([a, b])).code).toBe(0);
    expect(uploads()).toBe(2);

    const second = await s.tinify([a, b]);
    expect(second.code).toBe(0);
    expect(uploads()).toBe(2);
    const report = parseReport(second.stdout);
    expect(report.results).toEqual([]);
    expect(byPath(report.skipped)).toEqual([
      { path: a, outputPath: a, reason: "already-compressed" },
      { path: b, outputPath: b, reason: "already-compressed" },
    ]);

    writeImage(a, "png", "edited");
    const third = await s.tinify([a, b]);
    expect(third.code).toBe(0);
    expect(uploads()).toBe(3);
    const report3 = parseReport(third.stdout);
    expect(report3.results.map((r) => r.path)).toEqual([a]);
    expect(report3.skipped).toEqual([{ path: b, outputPath: b, reason: "already-compressed" }]);
  });

  test("--convert=best twice in place: nothing uploaded the second time, no new files, nothing ambiguous", async () => {
    const s = e().sandbox();
    writeImage(s.path("img", "a.png"));
    writeImage(s.path("img", "b.png"));
    const img = s.path("img");
    expect((await s.tinify([img, "--convert=best"])).code).toBe(0);
    const n = uploads();
    const files = readdirSync(img).toSorted();

    const { code, stdout } = await s.tinify([img, "--convert=best"]);
    expect(code).toBe(0);
    expect(uploads()).toBe(n);
    expect(readdirSync(img).toSorted()).toEqual(files);
    const report = parseReport(stdout);
    expect(report.results).toEqual([]);
    expect(report.skipped?.length).toBeGreaterThan(0);
    expect(report.skipped?.some((x) => x.reason === "ambiguous")).toBe(false);
  });

  test("--convert=best --output twice: nothing uploaded the second time, result-exists", async () => {
    const s = e().sandbox();
    writeImage(s.path("img", "a.png"));
    writeImage(s.path("img", "b.png"));
    const img = s.path("img");
    const args = [img, "--convert=best", `--output=${s.path("out")}`];
    expect((await s.tinify(args)).code).toBe(0);
    const n = uploads();
    const files = readdirSync(s.path("out")).toSorted();

    const { code, stdout } = await s.tinify(args);
    expect(code).toBe(0);
    expect(uploads()).toBe(n);
    expect(readdirSync(s.path("out")).toSorted()).toEqual(files);
    const report = parseReport(stdout);
    expect(report.results).toEqual([]);
    expect(report.skipped?.map((x) => x.reason)).toEqual(["result-exists", "result-exists"]);
  });

  test("--recompress: the second run uploads again, exit 0", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path("a.png"));
    expect((await s.tinify([a])).code).toBe(0);
    expect(uploads()).toBe(1);

    const { code, stdout } = await s.tinify([a, "--recompress"]);
    expect(code).toBe(0);
    expect(uploads()).toBe(2);
    expect(parseReport(stdout).results.map((r) => r.path)).toEqual([a]);
  });

  test("the record: ~/.config/tinify/compressed, starting with a newline, one valid line per image", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path("a.png"));
    const b = writeImage(s.path("b.png"));
    expect((await s.tinify([a, b])).code).toBe(0);

    const content = readFileSync(join(s.home, ".config", "tinify", "compressed"), "utf8");
    expect(content.startsWith("\n")).toBe(true);
    const lines = content.split("\n").filter(Boolean);
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toMatch(/^(resize=\S+ )?(convert=\S+ )?[0-9a-f]{64}$/);
  });
});
