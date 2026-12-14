/**
 * What the CLI does when the Tinify API refuses an image, rejects the account, fails or
 * drops the connection: which images fail, which carry on, and when the run stops.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

import type { Failure } from "./fake-api";
import { BUILDS, parseReport } from "./harness";
import { readMarker, writeImage } from "./images";
import { type Sandbox, useE2E } from "./setup";

/** Writes a.png, b.png and c.png; returns their paths. */
const abc = (s: Sandbox) => ["a.png", "b.png", "c.png"].map((name) => writeImage(s.path(name)));
const isResult = (path: string) => readMarker(readFileSync(path))?.gen === 1;

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);

  test("413 for one image: it fails, the others are done", async () => {
    const s = e().sandbox();
    const [a, b, c] = abc(s) as [string, string, string];
    const before = readFileSync(b);
    e().api.fail("upload", "b.png", { status: 413 }, "every");
    const { code, stdout } = await s.tinify([a, b, c]);
    expect(code).toBe(1);
    const { failures } = parseReport(stdout);
    expect(failures).toHaveLength(1);
    expect(failures?.[0]?.path).toBe(b);
    expect(failures?.[0]?.message).toContain("(HTTP 413/");
    expect(isResult(a) && isResult(c)).toBe(true);
    expect(readFileSync(b)).toEqual(before);
  });

  test("b.png refused in two folders: each failure names its own image in full", async () => {
    const s = e().sandbox();
    for (const site of ["site1", "site2"]) {
      writeImage(s.path(site, "a.png"));
      writeImage(s.path(site, "b.png"));
    }
    e().api.fail("upload", "b.png", { status: 415 }, "every");
    const { code, stdout } = await s.tinify([s.path("site1"), s.path("site2")]);
    expect(code).toBe(1);
    const { results, failures = [] } = parseReport(stdout);
    expect(failures.map((f) => f.path)).toEqual([
      s.path("site1", "b.png"),
      s.path("site2", "b.png"),
    ]);
    expect(results.map((r) => r.path)).toEqual([
      s.path("site1", "a.png"),
      s.path("site2", "a.png"),
    ]);
  });

  test("a file that isn't an image: 415 for it alone", async () => {
    const s = e().sandbox();
    writeFileSync(s.path("bad.png"), "hello");
    const a = writeImage(s.path("a.png"));
    const { code, stdout } = await s.tinify([s.path("bad.png"), a]);
    expect(code).toBe(1);
    const { failures } = parseReport(stdout);
    expect(failures?.[0]?.path).toBe(s.path("bad.png"));
    expect(failures?.[0]?.message).toContain("(HTTP 415/");
    expect(isResult(a)).toBe(true);
  });

  test("an empty image fails alone", async () => {
    const s = e().sandbox();
    writeFileSync(s.path("empty.png"), "");
    const a = writeImage(s.path("a.png"));
    const { code, stdout } = await s.tinify([s.path("empty.png"), a]);
    expect(code).toBe(1);
    const { failures } = parseReport(stdout);
    expect(failures).toHaveLength(1);
    expect(failures?.[0]?.path).toBe(s.path("empty.png"));
    expect(isResult(a)).toBe(true);
  });

  test.each([401, 429] as const)(
    "%d during a run stops it; an image in flight finishes",
    async (status) => {
      const s = e().sandbox();
      const [a, b, c] = abc(s) as [string, string, string];
      const { api } = e();
      api.fail("upload", "a.png", { status }, "every");
      // a is rejected once b's upload has arrived: an upload already sent still finishes,
      // while an image still in its checks is stopped before its upload.
      const holdA = api.hold("a.png");
      const holdB = api.hold("b.png");
      const run = s.tinify([a, b, c]);
      await holdB.arrived;
      holdA.release();
      await Bun.sleep(300);
      holdB.release();
      const { code, stdout, stderr } = await run;

      expect(code).toBe(1);
      const report = parseReport(stdout);
      expect(report.results.map((r) => r.relativePath)).toEqual(["b.png"]);
      const failed = Object.fromEntries((report.failures ?? []).map((f) => [f.path, f.message]));
      expect(failed[a]).toContain(`(HTTP ${status}/`);
      expect(failed[c]).toStartWith("not processed:");
      expect(stderr).toContain("1 file(s) not processed");
      expect(api.uploads().some((r) => r.inputId === "c.png")).toBe(false);
    },
  );

  test.each([
    ["500", { status: 500 }],
    ["a dropped connection", { drop: true }],
  ] as Array<[string, Failure]>)(
    "%s on the first attempt only: retried and done",
    async (_, failure) => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      e().api.fail("upload", "a.png", failure, "first");
      const { code } = await s.tinify([a]);
      expect(code).toBe(0);
      expect(
        e()
          .api.uploads()
          .filter((r) => r.inputId === "a.png"),
      ).toHaveLength(2);
      expect(isResult(a)).toBe(true);
    },
  );

  test.each([
    ["500", { status: 500 }, "(HTTP 500/"],
    ["a dropped connection", { drop: true }, "Error while connecting"],
  ] as Array<[string, Failure, string]>)(
    "%s on both attempts: that image fails, the others are done",
    async (_, failure, message) => {
      const s = e().sandbox();
      const a = writeImage(s.path("a.png"));
      const b = writeImage(s.path("b.png"));
      e().api.fail("upload", "a.png", failure, "every");
      const { code, stdout } = await s.tinify([a, b]);
      expect(code).toBe(1);
      const { failures } = parseReport(stdout);
      expect(failures).toHaveLength(1);
      expect(failures?.[0]?.path).toBe(a);
      expect(failures?.[0]?.message).toContain(message);
      expect(isResult(b)).toBe(true);
    },
  );

  test("503 on fetching the result: the image fails and stays unchanged", async () => {
    const s = e().sandbox();
    const a = writeImage(s.path("a.png"));
    const b = writeImage(s.path("b.png"));
    const before = readFileSync(a);
    e().api.fail("result", "a.png", { status: 503 }, "every");
    const { code, stdout } = await s.tinify([a, b]);
    expect(code).toBe(1);
    expect(parseReport(stdout).failures?.[0]?.path).toBe(a);
    expect(readFileSync(a)).toEqual(before);
    expect(isResult(b)).toBe(true);
  });
});
