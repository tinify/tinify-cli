import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pkg from "../package.json";

const SRC = join(import.meta.dir, "..", "src");

test("--version prints the version alone on stdout and exits 0", async () => {
  const proc = Bun.spawn(["bun", join(SRC, "index.ts"), "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(out).toBe(`${pkg.version}\n`);
  expect(code).toBe(0);
});

test("after useStderrConsole, no console method writes to stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tinify-mcp-console-"));
  try {
    const script = join(dir, "run.ts");
    writeFileSync(
      script,
      `import { useStderrConsole } from ${JSON.stringify(join(SRC, "stderr-console"))};
useStderrConsole();
console.log("m-log"); console.info("m-info"); console.debug("m-debug");
console.dir({ k: "m-dir" }); console.dirxml("m-dirxml"); console.table([{ c: "m-table" }]);
console.warn("m-warn"); console.error("m-error");
`,
    );
    const proc = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(out).toBe("");
    for (const tag of ["log", "info", "debug", "dir", "dirxml", "table", "warn", "error"]) {
      expect(err).toContain(`m-${tag}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
