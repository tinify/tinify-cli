import { homedir } from "node:os";
import { posix, win32 } from "node:path";

import { ToolError } from "./errors";

/**
 * Whether `value` is a full Windows path: its root names a drive (`C:\`, `C:/`) or a share
 * (`\\server\share\`, `//server/share/`). A root that is only a separator (`\photos`,
 * `/photos`) depends on the current drive, and `C:photos` on that drive's current folder:
 * win32.isAbsolute accepts the first, so the root's length decides.
 */
function isFullWindowsPath(value: string): boolean {
  return win32.isAbsolute(value) && win32.parse(value).root.length > 1;
}

/**
 * A full path from a tool argument. `~` and `~/x` (on Windows also `~\x`) expand under
 * `home`. Anything else that isn't a full path is refused: the server's working folder
 * and current drive mean nothing to the person asking. On Windows a path needs a drive
 * letter or a UNC root; `\photos` and `/c/Users/u` are refused. `platform` is for tests.
 */
export function fullPath(
  value: string,
  param: string,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  if (value === "~" || value.startsWith("~/") || (windows && value.startsWith("~\\"))) {
    // join, not resolve: resolve would start over at a second slash (~//photos).
    return path.join(home, value.slice(1));
  }
  if (windows ? isFullWindowsPath(value) : path.isAbsolute(value)) return path.resolve(value);
  throw new ToolError("relative-path", `${param} must be a full path, got: ${value}`);
}
