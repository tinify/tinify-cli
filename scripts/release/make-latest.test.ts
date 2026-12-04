/**
 * make-latest.sh decides whether a GitHub release becomes the repo's "latest" release,
 * which the CLI's README download links use (/releases/latest/download/…). An MCP release
 * never does, whatever its version; a CLI release does unless a newer CLI release already
 * is the latest.
 */
import { expect, test } from "bun:test";

// The release workflow runs the script on Linux only. On Windows, a bare `bash` can be
// System32's WSL launcher and `sort` System32's sort.exe (which is why the CLI's e2e
// harness doesn't use bash there), so these tests don't run on Windows.
const IS_WINDOWS = process.platform === "win32";

// With bash, as the release workflow runs it.
function makeLatest(tag: string, latest: string) {
  const result = Bun.spawnSync(["bash", "make-latest.sh", tag, latest], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

test.skipIf(IS_WINDOWS).each([
  ["mcp-v9.0.0", "cli-v1.2.0", "false"],
  ["mcp-v1.0.0", "", "false"],
  ["cli-v1.3.0", "cli-v1.2.0", "true"],
  ["cli-v1.1.9", "cli-v1.2.0", "false"],
  ["cli-v1.2.0", "", "true"],
  ["cli-v1.2.0", "mcp-v9.0.0", "true"],
  // Versions are compared as versions, not as text.
  ["cli-v1.10.0", "cli-v1.9.0", "true"],
  ["cli-v1.9.0", "cli-v1.10.0", "false"],
])("%s with latest %s → %s", (tag, latest, expected) => {
  const result = makeLatest(tag, latest);
  expect(result.stdout).toBe(`${expected}\n`);
  expect(result.exitCode).toBe(0);
});

test.skipIf(IS_WINDOWS).each(["cli-main", "v1.2.0", ""])("tag %p is refused", (tag) => {
  const result = makeLatest(tag, "cli-v1.2.0");
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("neither a cli-v nor an mcp-v tag");
});
