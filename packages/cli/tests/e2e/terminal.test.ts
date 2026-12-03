/**
 * The terminal UI: tinify run in a pseudo-terminal, as a person runs it, with its
 * progress bar, error lines, Ctrl-C, result lines and register. Linux and macOS only:
 * Bun has no pseudo-terminals on Windows.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { BUILDS, until } from "./harness";
import { writeImage } from "./images";
import { IS_WINDOWS, OS } from "./os";
import { useE2E } from "./setup";

/**
 * Where the progress bar last redrew: before each frame but its first, and when it stops,
 * it moves to column 1 and erases down. clack.log lines never do.
 */
const lastRedraw = (out: string) => out.lastIndexOf("\x1b[1G\x1b[J");
/** The bar's own glyph: clack.log lines and result lines never print it. */
const BAR = "━";

// Tests that check how an image is named pass it as a person types it, from the sandbox:
// the terminal shows paths from the current folder, and on macOS the sandbox's absolute
// path (under the /var symlink) doesn't start with that folder's real path.

describe.skipIf(IS_WINDOWS)("terminal UI", () => {
  describe.each(BUILDS)("%s", (build) => {
    const e = useE2E(build);

    test("a failed image's error is printed after the progress bar's last redraw", async () => {
      const s = e().sandbox();
      const { api } = e();
      const bad = writeImage(s.path("bad.png"));
      const ok = writeImage(s.path("ok.png"));
      api.fail("upload", "bad.png", { status: 415 }, "every");
      const hold = api.hold("ok.png");
      const t = s.terminal([bad, ok]);
      try {
        await t.waitFor("bad.png"); // the bar's message, or, unfixed, the error line
        // The bar redraws on a timer, every 80 ms. Once it has since bad.png showed, it
        // was drawn while bad.png's error was reported.
        await until(
          () => lastRedraw(t.output()) > t.output().indexOf("bad.png"),
          10_000,
          "the bar to redraw",
        );
        hold.release(); // ok.png finishes, and the bar stops
        await t.ended();
        const out = t.output();
        const error = out.lastIndexOf("bad.png: File type is not supported");
        expect(error).toBeGreaterThan(-1);
        expect(error).toBeGreaterThan(lastRedraw(out));
      } finally {
        hold.release();
      }
    });

    test("a.png and b.png in two folders: results and errors name each image's folder", async () => {
      const s = e().sandbox();
      for (const site of ["site1", "site2"]) {
        writeImage(s.path(site, "a.png"));
        writeImage(s.path(site, "b.png"));
      }
      e().api.fail("upload", "b.png", { status: 415 }, "every");
      const t = s.terminal(["site1", "site2"]);
      await t.ended();
      const out = t.output();
      for (const site of ["site1", "site2"]) {
        expect(out).toContain(`${join(site, "a.png")}  `); // its result line
        expect(out).toContain(`${join(site, "b.png")}: File type is not supported`);
      }
    });

    test("--verbose shows no progress bar; its lines print as they happen", async () => {
      const s = e().sandbox();
      const hold = e().api.hold("a.png");
      writeImage(s.path("a.png"));
      const t = s.terminal(["a.png", "--verbose"]);
      try {
        await t.waitFor("Uploading a.png"); // while a.png's upload is held
        await hold.arrived;
        await Bun.sleep(200); // a bar, if there were one, would draw meanwhile
        hold.release();
        await t.ended();
        expect(t.output()).not.toContain(BAR);
      } finally {
        hold.release();
      }
    });

    test("Ctrl-C at the progress bar ends tinify killed by SIGINT, with the stop message", async () => {
      const s = e().sandbox();
      const hold = e().api.hold("a.png");
      const t = s.terminal([writeImage(s.path("a.png")), writeImage(s.path("b.png"))]);
      try {
        await hold.arrived;
        await t.waitFor(BAR);
        t.type("\x03");
        await t.ended();
        expect(t.proc.signalCode).toBe("SIGINT");
        expect(t.output()).toContain("not processed");
      } finally {
        hold.release();
      }
    });

    test("result lines: converted, not smaller, and a dry run into --output", async () => {
      const s = e().sandbox();
      writeImage(s.path("a.png"));
      const converted = s.terminal(["a.png", "--convert=webp"]);
      await converted.ended();
      expect(converted.output()).toContain("a.png → a.webp");
      e().api.shape("c.png", { larger: true });
      const same = s.terminal([writeImage(s.path("c.png"))]);
      await same.ended();
      expect(same.output()).toContain("already as small as Tinify makes it");
      const dry = s.terminal(["a.png", "--output=out", "--dry-run"]);
      await dry.ended();
      expect(dry.output()).toContain(`a.png → ${join("out", "a.png")}`);
    });

    test("register in a terminal shows the URL and opens it", async () => {
      const s = e().sandbox();
      const bin = s.path("bin");
      mkdirSync(bin);
      // macOS: a stand-in `open` records its arguments instead of launching a browser.
      writeFileSync(join(bin, "open"), '#!/bin/sh\necho "$@" > "$HOME/opened"\n', { mode: 0o755 });
      const t = s.terminal(["register"], { PATH: `${bin}:${process.env.PATH}` });
      await t.ended();
      expect(t.output()).toContain("https://tinypng.com/developers");
      if (OS === "darwin") {
        await until(() => existsSync(join(s.home, "opened")), 5000, "open to be called");
        expect(readFileSync(join(s.home, "opened"), "utf8")).toContain(
          "https://tinypng.com/developers",
        );
      }
    });
  });
});
