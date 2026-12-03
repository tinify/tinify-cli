/**
 * Stopping tinify with a signal: SIGINT (Ctrl-C) and SIGTERM (`kill`) during a run, while
 * uploads are in flight, and while the report waits on a reader that stopped reading.
 * Linux and macOS only: Windows has no signals to send another process.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { cleanDir, tempDir } from "../helpers";
import { BUILDS, endsWithin, parseReport, until } from "./harness";
import { readMarker, writeImage } from "./images";
import { IS_WINDOWS } from "./os";
import { type E2E, useE2E } from "./setup";

/** Enough images that a dry run takes most of a second, so a stop lands mid-run. */
const COUNT = 20_000;
let many: string;

/**
 * Starts a real run of a.png to d.png with the uploads of b.png and c.png held, and
 * returns once a.png's result is written and both held uploads have arrived.
 */
async function heldRun(e: () => E2E) {
  const s = e().sandbox();
  const { api } = e();
  const files = ["a.png", "b.png", "c.png", "d.png"].map((n) => writeImage(s.path(n)));
  const before = files.map((f) => readFileSync(f));
  const holds = [api.hold("b.png"), api.hold("c.png")];
  const proc = s.start(files, {}, { stdoutTo: "> >(cat)" });
  // a's slot goes to c once a's result is written; b and c are then in flight.
  const arrived = async () => {
    await Promise.all(holds.map((h) => h.arrived));
    await until(() => readMarker(readFileSync(files[0]!))?.gen === 1, 10_000, "a.png's result");
  };
  return { proc, files, before, holds, api, arrived };
}

describe.skipIf(IS_WINDOWS)("stopping", () => {
  beforeAll(() => {
    many = tempDir();
    for (let i = 0; i < COUNT; i++) writeFileSync(join(many, `img${i}.png`), "");
  });
  afterAll(() => cleanDir(many));

  describe.each(BUILDS)("%s", (build) => {
    const e = useE2E(build);

    test.each(["SIGINT", "SIGTERM"] as const)(
      "%s mid-run: ends killed by it, after writing the whole report",
      async (signal) => {
        const s = e().sandbox();
        // notes.txt, given last, is warned about once every image is found: tinify listens
        // for stops a moment later, and compresses for most of a second after that.
        writeFileSync(s.path("notes.txt"), "notes");
        const proc = s.start([many, "notes.txt", "--dry-run"], {}, { stdoutTo: "> >(cat)" });
        try {
          const stderr = proc.stderr.getReader();
          const decoder = new TextDecoder();
          let warnings = decoder.decode((await stderr.read()).value);
          expect(warnings).toContain("unsupported format: notes.txt");
          await Bun.sleep(100);
          proc.kill(signal);

          expect(await endsWithin(proc, 10_000)).toBe(true);
          // Killed by the signal, so a shell loop around tinify stops too.
          expect(proc.signalCode).toBe(signal);
          const { results, failures = [] } = parseReport(await new Response(proc.stdout).text());
          expect(results.length + failures.length).toBe(COUNT);
          expect(failures.at(-1)).toMatchObject({ message: "not processed: interrupted" });
          for (let chunk = await stderr.read(); !chunk.done; chunk = await stderr.read()) {
            warnings += decoder.decode(chunk.value);
          }
          expect(warnings).toContain("file(s) not processed.");
        } finally {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }
      },
      30_000,
    );

    test("a stop while the reader has stopped reading ends tinify at once, by that signal", async () => {
      const s = e().sandbox();
      for (let i = 0; i < 2000; i++) writeImage(s.path("images", `img${i}.png`), "png", "x", 200);
      // Takes the first byte, then stops reading, as `tinify … | less` left on its first
      // page: the rest of the report can't fit in the pipe.
      const started = s.path("started");
      const reader =
        "exec sh -c 'echo $$ > reader.pid; dd bs=1 count=1 of=started 2>/dev/null; exec sleep 60'" +
        " > /dev/null 2>&1";
      const proc = s.start([s.path("images"), "--dry-run"], {}, { stdoutTo: `> >(${reader})` });
      try {
        await until(
          () => existsSync(started) && statSync(started).size === 1,
          20_000,
          "the report",
        );
        proc.kill("SIGTERM");

        expect(await endsWithin(proc, 5_000)).toBe(true);
        expect(proc.signalCode).toBe("SIGTERM");
      } finally {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        const pidFile = s.path("reader.pid");
        if (existsSync(pidFile)) {
          try {
            process.kill(Number(readFileSync(pidFile, "utf-8")), "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
    }, 40_000);

    describe("with real uploads", () => {
      test("SIGINT with uploads held: done results stay, held ones are 'interrupted during its upload'", async () => {
        const { proc, files, before, holds, api, arrived } = await heldRun(e);
        try {
          await arrived();
          proc.kill("SIGINT");
          expect(await endsWithin(proc, 10_000)).toBe(true);
          expect(proc.signalCode).toBe("SIGINT");
          const report = parseReport(await new Response(proc.stdout).text());
          expect(report.results.map((r) => r.relativePath)).toEqual(["a.png"]);
          expect(report.failures).toEqual([
            { path: files[1]!, message: "not processed: interrupted during its upload" },
            { path: files[2]!, message: "not processed: interrupted during its upload" },
            { path: files[3]!, message: "not processed: interrupted" },
          ]);
          for (const i of [1, 2, 3]) expect(readFileSync(files[i]!)).toEqual(before[i]!);
          expect(api.uploads().some((r) => r.inputId === "d.png")).toBe(false);
        } finally {
          for (const h of holds) h.release();
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }
      });

      test("two SIGINTs: still ends killed by SIGINT, with the whole report", async () => {
        const { proc, holds, arrived } = await heldRun(e);
        try {
          await arrived();
          proc.kill("SIGINT");
          proc.kill("SIGINT");
          expect(await endsWithin(proc, 10_000)).toBe(true);
          expect(proc.signalCode).toBe("SIGINT");
          const { results, failures = [] } = parseReport(await new Response(proc.stdout).text());
          expect(results.length + failures.length).toBe(4);
        } finally {
          for (const h of holds) h.release();
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }
      });
    });
  });
});
