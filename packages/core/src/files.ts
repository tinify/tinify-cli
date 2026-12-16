import type { Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { FileFailure } from "./compress";
import { CliError } from "./errors";
import { isSupportedImage } from "./formats";

/**
 * `realpath`, except where it fails with EISDIR (some Windows virtual drives): there
 * the resolved path stands in. Any other error is thrown as it is.
 */
export async function realPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EISDIR") return resolve(path);
    throw err;
  }
}

/**
 * A path as the terminal shows it: from the current folder, or in full when getting
 * there would climb out of it (`../..`) or change drives. `full`: always in full.
 */
export function displayPath(path: string, full = false): string {
  if (full) return resolve(path);
  if (!isWithin(process.cwd(), path)) return resolve(path);
  return relative(process.cwd(), path) || ".";
}

/** Whether `path` is `folder` or below it. */
function isWithin(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/** The deepest folder holding all `folders`, or undefined when none does (two Windows drives). */
function sharedFolder(folders: Iterable<string>): string | undefined {
  let shared: string | undefined;
  for (const folder of folders) {
    shared ??= folder;
    while (!isWithin(shared, folder)) {
      const up = dirname(shared);
      if (up === shared) return undefined;
      shared = up;
    }
  }
  return shared;
}

export interface ResolvedFile {
  filePath: string;
  relativePath: string;
}

export interface FoundFiles {
  files: ResolvedFile[];
  /** Named paths and folders that can't be read, in argument order, in full. */
  failures: FileFailure[];
  /**
   * Symlinks found in walks (full paths) whose target is outside every named path. Always
   * empty unless `confineSymlinks` is set. `resolveFiles` always sets it; optional so
   * that a stand-in for it needn't.
   */
  outside?: string[];
}

interface WalkedFile {
  filePath: string;
  /** Where the file really is, which is what identifies it. */
  realPath: string;
}

interface Walk {
  /** Real path of the --output folder; a subfolder that is it isn't walked. */
  skipRealDir?: string;
  /** --hidden: hidden files and folders are taken too. */
  hidden: boolean;
  verbose?: (message: string) => void;
  warn: (message: string) => void;
  /** Appended to, never spread into a call, which breaks on huge folders. */
  files: WalkedFile[];
  failures: FileFailure[];
  /** Where a symlinked image's target must be, or undefined when symlinks aren't confined. */
  confine?: { folders: string[]; files: Set<string> };
  /** Symlinks left out for pointing outside `confine`, each once: named folders can overlap. */
  outside: Set<string>;
  /** The options' names in messages. */
  flags: OptionNames;
}

/** How messages name the options: a CLI's flags, or a server's parameters. */
interface OptionNames {
  output: string;
  hidden: string;
}

/**
 * `stat` errors meaning the path leads nowhere: missing, under a file, a symlink loop, or
 * a name no file can have (too long, or characters Windows doesn't allow).
 */
const NOT_FOUND = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EINVAL"]);

/**
 * Folders, lowercased, that hold the system's own files, some named like images: macOS's
 * in zip files (__MACOSX), resource forks on network drives (.AppleDouble), thumbnails,
 * snapshots and the trash on Synology (@eaDir, #snapshot, #recycle) and QNAP
 * (@Recently-Snapshot, @Recycle) NAS drives, the trash on Windows drives ($RECYCLE.BIN),
 * and Windows's restore points (System Volume Information). Folders whose names start
 * with .Trash (macOS, Linux) are the trash too.
 */
const SYSTEM_FOLDERS = new Set([
  "__macosx",
  ".appledouble",
  "@eadir",
  "#snapshot",
  "#recycle",
  "@recently-snapshot",
  "@recycle",
  "$recycle.bin",
  "system volume information",
]);

/**
 * Why a walk leaves out the folder `name`, or undefined to walk it: none of these hold
 * the user's own images to compress. `hidden` is the reason to give for a hidden folder,
 * or false when a walk takes them.
 */
function skippedFolder(name: string, hidden: string | false): string | undefined {
  const lower = name.toLowerCase();
  if (SYSTEM_FOLDERS.has(lower) || lower.startsWith(".trash")) return "system folder";
  if (lower === "node_modules") return "installed packages";
  // macOS Photos and Lightroom: changing their files behind their back can break them.
  if (lower.endsWith(".photoslibrary") || lower.endsWith(".lrdata")) {
    return "a photo library's own files";
  }
  if (hidden !== false && name.startsWith(".")) return hidden;
  return undefined;
}

/**
 * Why a walk leaves out the image `name`, or undefined to take it. macOS writes
 * `._<name>` beside each file on drives that can't hold its metadata. `hidden` is as for
 * `skippedFolder`.
 */
function skippedImage(name: string, hidden: string | false): string | undefined {
  if (name.startsWith("._")) return "macOS metadata";
  if (hidden !== false && name.startsWith(".")) return hidden;
  return undefined;
}

/**
 * A path any shell (POSIX, cmd, PowerShell) takes as it is, so a suggested
 * `--output=<path>` can be pasted. Quoting differs between them; others get no suggestion.
 * Not `\`, which a POSIX shell drops.
 */
const PLAIN_PATH = /^[\p{L}\p{N}._\-/:]+$/u;

/** A path to suggest: on Windows with `/` for `\`, which Windows takes too. */
const pasteable = (path: string) =>
  process.platform === "win32" ? path.replaceAll("\\", "/") : path;

/** Why a walk leaves out hidden files, or false when it takes them. */
const hiddenReason = (walk: Walk) =>
  walk.hidden ? false : `hidden (${walk.flags.hidden} to include it)`;

/** Whether `real` is in a named folder, or is a named file. */
const isConfined = (real: string, confine: { folders: string[]; files: Set<string> }) =>
  confine.files.has(real) || confine.folders.some((folder) => isWithin(folder, real));

/**
 * Walks `dir`. Messages name it `shown`, as the user would type it: the argument
 * joined with the path below it. `realDir` is its real path, derived from the input
 * folder's real path and the relative path, so no syscall is needed per folder. A
 * folder that can't be read is a failure under its full path, and the walk carries on
 * elsewhere. The system's own files and folders are left out.
 */
async function walkDir(dir: string, shown: string, realDir: string, walk: Walk): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    (err: NodeJS.ErrnoException) => {
      walk.failures.push({ path: dir, message: `can't read this folder (${err.code})` });
      return [];
    },
  );
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const shownPath = join(shown, entry.name);
    if (entry.isDirectory()) {
      const realSub = join(realDir, entry.name);
      if (realSub === walk.skipRealDir) {
        walk.verbose?.(`skipping ${shownPath}: it's the ${walk.flags.output} folder`);
        continue;
      }
      const skipped = skippedFolder(entry.name, hiddenReason(walk));
      if (skipped !== undefined) {
        walk.verbose?.(`skipping ${shownPath}: ${skipped}`);
        continue;
      }
      await walkDir(fullPath, shownPath, realSub, walk);
    } else if (isSupportedImage(entry.name)) {
      const skipped = skippedImage(entry.name, hiddenReason(walk));
      if (skipped !== undefined) {
        walk.verbose?.(`skipping ${shownPath}: ${skipped}`);
        continue;
      }
      // A symlinked image's real path is its target's; any other file's is derived.
      // A symlink to nothing is skipped.
      const realFile = entry.isSymbolicLink()
        ? await realPath(fullPath).catch(() => undefined)
        : join(realDir, entry.name);
      // Only a regular file is read: opening a named pipe would block forever.
      const regular = entry.isSymbolicLink()
        ? await stat(fullPath).then(
            (info) => info.isFile(),
            () => false,
          )
        : entry.isFile();
      if (realFile === undefined) walk.warn(`tinify: not found: ${shownPath}`);
      else if (!regular) walk.verbose?.(`skipping ${shownPath}: not a regular file`);
      else if (entry.isSymbolicLink() && walk.confine && !isConfined(realFile, walk.confine)) {
        walk.verbose?.(`skipping ${shownPath}: a symlink to outside the folders you named`);
        walk.outside.add(fullPath);
      } else walk.files.push({ filePath: fullPath, realPath: realFile });
    }
  }
}

const depth = (relativePath: string) => relativePath.split(sep).length;

export interface ResolveOptions {
  outputDir?: string;
  /** No --output was given: a missing last path of several may be meant as one. */
  suggestOutput?: boolean;
  /** --hidden: walks take hidden files and folders too. */
  hidden?: boolean;
  verbose?: (message: string) => void;
  /**
   * A symlinked image found in a walk is left out, and listed in `outside`, when its
   * target is outside every named folder and isn't a named file. Symlinks named directly
   * are never confined.
   */
  confineSymlinks?: boolean;
  /** How messages name the output and hidden options; the CLI's flags by default. */
  flags?: OptionNames;
  /**
   * Messages name files in full, not from the current folder: for a server, whose
   * working folder means nothing to its reader.
   */
  fullPaths?: boolean;
}

/**
 * Expands the command-line inputs into image files. A file named twice, or reached
 * through overlapping inputs (`dir dir/sub`), is listed once, by its real path, under
 * the path from the outermost folder that reaches it: it is never uploaded (and
 * billed) twice. A named path that doesn't exist stops the run, before anything is
 * compressed: it is a typo, or a destination given without --output, and the images
 * would be compressed in place. A path or folder that can't be read is a failure; the
 * rest is still found. With no file left, the failures are warned about and nothing is
 * compressed.
 */
export async function resolveFiles(
  inputs: string[],
  warn: (message: string) => void,
  options: ResolveOptions = {},
): Promise<FoundFiles> {
  const flags = options.flags ?? { output: "--output", hidden: "--hidden" };
  const skipRealDir = options.outputDir
    ? await realPath(options.outputDir).catch(() => undefined)
    : undefined;
  // Each image under its path from the named path that reached it, `base`: the named
  // folder, or a named file's folder.
  const found = new Map<string, ResolvedFile>();
  const failures: FileFailure[] = [];
  const add = (filePath: string, real: string, base: string) => {
    const relativePath = relative(base, filePath);
    const listed = found.get(real);
    if (!listed || depth(relativePath) > depth(listed.relativePath)) {
      found.set(real, { filePath, relativePath });
    }
  };
  // The named folders, and the folders of the other named paths, but not the --output
  // folder: the paths below the folder they share depend on the command line only, not
  // on what a walk finds.
  const bases = new Set<string>();

  // Each named path's stat, or the error it failed with: reported in argument order below.
  const named: Array<{ input: string; absPath: string; info: Stats | string }> = [];
  const missing: string[] = [];
  for (const input of inputs) {
    const absPath = resolve(input);
    const info = await stat(absPath).catch((err: NodeJS.ErrnoException) => {
      if (NOT_FOUND.has(err.code ?? "")) missing.push(input);
      return `can't read it (${err.code})`;
    });
    named.push({ input, absPath, info });
  }
  if (missing.length > 0) {
    for (const input of missing) warn(`tinify: ${input}: not found`);
    const last = inputs.at(-1) ?? "";
    const out = pasteable(last);
    const hint =
      options.suggestOutput &&
      inputs.length > 1 &&
      missing.includes(last) &&
      !isSupportedImage(last) &&
      PLAIN_PATH.test(out)
        ? `. To write the results to ${out}, use ${flags.output}=${out}`
        : "";
    throw new CliError(
      `a path you named doesn't exist; nothing was compressed${hint}`,
      1,
      "path-not-found",
    );
  }

  // What a confined symlink may lead to: the named folders' real paths, and the named
  // files'. A named path that can't be resolved is left out; it fails below.
  let confine: Walk["confine"];
  if (options.confineSymlinks) {
    confine = { folders: [], files: new Set() };
    for (const { absPath, info } of named) {
      if (typeof info === "string" || !(info.isDirectory() || info.isFile())) continue;
      const real = await realPath(absPath).catch(() => undefined);
      if (real === undefined) continue;
      if (info.isDirectory()) confine.folders.push(real);
      else confine.files.add(real);
    }
  }
  const outside = new Set<string>();

  for (const { input, absPath, info } of named) {
    if (typeof info === "string") {
      failures.push({ path: absPath, message: info });
    } else if (info.isDirectory()) {
      // Bun's realpath on macOS fails on a folder it can't read (EACCES), where a walk
      // would fail on it too: either way, only this folder fails.
      const realInput = await realPath(absPath).catch((err: NodeJS.ErrnoException) => {
        failures.push({ path: absPath, message: `can't read this folder (${err.code})` });
        return undefined;
      });
      if (skipRealDir !== undefined && realInput === skipRealDir) {
        warn(`tinify: skipping ${input}: it's the ${flags.output} folder`);
        continue;
      }
      bases.add(absPath);
      if (realInput === undefined) continue;
      const walk: Walk = {
        skipRealDir,
        hidden: !!options.hidden,
        verbose: options.verbose,
        warn,
        files: [],
        failures,
        confine,
        outside,
        flags,
      };
      await walkDir(absPath, input, realInput, walk);
      for (const f of walk.files) add(f.filePath, f.realPath, absPath);
    } else if (info.isFile()) {
      bases.add(dirname(absPath));
      if (isSupportedImage(absPath)) {
        add(absPath, await realPath(absPath), dirname(absPath));
      } else {
        warn(`tinify: unsupported format: ${input}`);
      }
    } else {
      bases.add(dirname(absPath));
      warn(`tinify: not a file or folder: ${input}`);
    }
  }

  if (found.size === 0) {
    for (const f of failures)
      warn(`tinify: ${displayPath(f.path, options.fullPaths)}: ${f.message}`);
    // Otherwise only verbose output would say why the images were left out.
    for (const path of outside) {
      const shown = displayPath(path, options.fullPaths);
      warn(`tinify: skipping ${shown}: a symlink to outside the folders you named`);
    }
    throw new CliError("no valid image files found", 1, "no-images");
  }
  // Paths below the folder the named paths share keep their folders: one/logo.png and
  // two/logo.png stay apart under --output.
  const shared = sharedFolder(bases);
  const files = [...found].map(([, { filePath, relativePath }]) => ({
    filePath,
    relativePath: shared === undefined ? relativePath : relative(shared, filePath),
  }));
  return { files, failures, outside: [...outside] };
}
