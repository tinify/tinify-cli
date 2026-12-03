/** Folder trees for the e2e tests, declared as data and built on disk. */
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import { formatOfPath, type ImageFormat, writeImage } from "./images";

export type Entry =
  /** A test image; the format comes from the extension, the id defaults to the entry's key. */
  | { kind: "image"; format?: ImageFormat; id?: string; size?: number }
  | { kind: "file"; text: string }
  | { kind: "dir" }
  /** `target` is relative to the link's folder, as a user would make it. */
  | { kind: "symlink"; target: string; type: "file" | "dir" }
  /** Windows only: a folder junction. */
  | { kind: "junction"; target: string };

/** Keys are relative paths with "/". Entries are made in order, so targets come first. */
export type Tree = Record<string, Entry>;

export const image = (id?: string): Entry => ({ kind: "image", ...(id && { id }) });

export function buildTree(root: string, tree: Tree): void {
  mkdirSync(root, { recursive: true });
  for (const [rel, entry] of Object.entries(tree)) {
    const path = join(root, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    switch (entry.kind) {
      case "image":
        writeImage(path, entry.format ?? formatOfPath(path), entry.id ?? rel, entry.size);
        break;
      case "file":
        writeFileSync(path, entry.text);
        break;
      case "dir":
        mkdirSync(path, { recursive: true });
        break;
      case "symlink":
        symlinkSync(entry.target, path, entry.type);
        break;
      case "junction":
        symlinkSync(resolve(dirname(path), entry.target), path, "junction");
        break;
    }
  }
}

/**
 * Everything under `root`, without following links: relative path ("/") → "dir",
 * "link:<target>", or the sha256 of the file's bytes.
 */
export function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).toSorted()) {
      const path = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        out[rel] = `link:${readlinkSync(path)}`;
      } else if (info.isDirectory()) {
        out[rel] = "dir";
        walk(path, rel);
      } else {
        out[rel] = createHash("sha256").update(readFileSync(path)).digest("hex");
      }
    }
  };
  walk(root, "");
  return out;
}
