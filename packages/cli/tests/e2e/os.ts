/** Which OS the e2e tests run on, and how they protect files and folders there. */
import { chmodSync, closeSync, openSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { IS_WINDOWS } from "../helpers";

export type Os = "linux" | "darwin" | "win32";
export const OS = process.platform as Os;
export { IS_ROOT, IS_WINDOWS } from "../helpers";

export type Protection = "mode" | "acl";

let sid: string | undefined;

/** A program in Windows' System32, by full path: Git Bash puts its own whoami first on PATH. */
const system32 = (exe: string) => join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);

/** The current user's SID, from `whoami /user`. Windows only. */
function currentSid(): string {
  if (sid) return sid;
  const out = Bun.spawnSync([
    system32("whoami.exe"),
    "/user",
    "/fo",
    "csv",
    "/nh",
  ]).stdout.toString();
  const match = /"(S-1-[\d-]+)"/.exec(out);
  if (!match?.[1]) throw new Error(`whoami /user gave no SID: ${out}`);
  sid = match[1];
  return sid;
}

/**
 * Windows, as an elevated administrator (High or System integrity), which GitHub's runners
 * are: such a process can bypass ACL denies, depending on how a runtime opens files, so
 * ACL-based tests can't be trusted there. They run on a normal Windows account.
 */
function isElevated(): boolean {
  if (!IS_WINDOWS) return false;
  const out = Bun.spawnSync([system32("whoami.exe"), "/groups"]).stdout.toString();
  return out.includes("S-1-16-12288") || out.includes("S-1-16-16384");
}

/** ACL denies can be tested here: Windows, not elevated. */
export const CAN_TEST_ACLS = IS_WINDOWS && !isElevated();

/** Runs icacls.exe directly, with literal arguments: no shell, no path rewriting. */
function icacls(args: string[]): string {
  const result = Bun.spawnSync([system32("icacls.exe"), ...args]);
  const output = result.stdout.toString() + result.stderr.toString();
  if (result.exitCode !== 0) {
    throw new Error(`icacls ${args.join(" ")} failed (${result.exitCode}): ${output}`);
  }
  return output;
}

/**
 * Stops this user writing `path`, and returns the undo.
 * - "mode": chmod 0o444 (file) or 0o555 (folder). On Windows only files: it sets the
 *   read-only flag, which Windows ignores on folders.
 * - "acl": Windows only. icacls denies the current user writing the file, or creating
 *   files and folders in the folder (this folder only, not inherited by what is in it).
 * Call the undo in a `finally`, before the sandbox is removed: rmSync can't override ACLs.
 */
export function protect(path: string, how: Protection): () => void {
  const isFolder = statSync(path).isDirectory();
  if (how === "mode") {
    if (IS_WINDOWS && isFolder) throw new Error("Windows ignores the read-only flag on folders");
    chmodSync(path, isFolder ? 0o555 : 0o444);
    return () => chmodSync(path, isFolder ? 0o755 : 0o644);
  }
  if (!IS_WINDOWS) throw new Error("ACL protection is for Windows only");
  const user = `*${currentSid()}`;
  icacls([path, "/deny", `${user}:${isFolder ? "(WD,AD)" : "(W)"}`]);
  return () => {
    icacls([path, "/remove:d", user]);
  };
}

/** Folder: creating a file in it fails. File: opening it for writing fails. */
export function isWriteBlocked(path: string): boolean {
  if (statSync(path).isDirectory()) {
    const probe = join(path, ".e2e-probe");
    try {
      writeFileSync(probe, "");
      unlinkSync(probe);
      return false;
    } catch {
      return true;
    }
  }
  try {
    closeSync(openSync(path, "r+"));
    return false;
  } catch {
    return true;
  }
}

/** Windows: the file or folder still has a deny entry in its ACL. */
export function hasDenyEntry(path: string): boolean {
  return icacls([path]).includes("(DENY)");
}
