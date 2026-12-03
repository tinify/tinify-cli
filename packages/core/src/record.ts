import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { configDir } from "./config";
import { CONVERT_FORMATS, type ConvertFormat } from "./formats";
import { RESIZE_METHOD_NAMES, type ResizeOptions } from "./resize";

const RECORD_NAME = "compressed";

/** One line per image: `[resize=<method>:<w>x<h>] [convert=<format>] <sha-256>`. */
const LINE = new RegExp(
  `^(?:resize=(${RESIZE_METHOD_NAMES.join("|")}):(\\d+x\\d*|x\\d+) )?` +
    `(?:convert=(${CONVERT_FORMATS.join("|")}) )?([0-9a-f]{64})$`,
);

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The settings that made an image. */
export interface RecordSettings {
  resize?: ResizeOptions;
  convert?: ConvertFormat;
}

/** A field left out matches any value; `resize` must match exactly; `convert: "best"` requires `convert=best`. */
export interface RecordQuery {
  resize?: ResizeOptions;
  convert?: "best";
}

function resizeToken(resize: ResizeOptions): string {
  return `${resize.method}:${resize.width ?? ""}x${resize.height ?? ""}`;
}

export function recordLine(hash: string, settings: RecordSettings): string {
  const parts: string[] = [];
  if (settings.resize) parts.push(`resize=${resizeToken(settings.resize)}`);
  if (settings.convert) parts.push(`convert=${settings.convert}`);
  parts.push(hash);
  return parts.join(" ");
}

interface Entry {
  resize?: string;
  convert?: string;
}

export class CompressedRecord {
  private readonly lines = new Set<string>();
  private readonly entries = new Map<string, Entry[]>();
  private writable = true;

  constructor(
    private readonly file: string,
    private readonly warn: (message: string) => void,
    text = "",
    enabled = true,
  ) {
    this.writable = enabled;
    for (const raw of text.split("\n")) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      const m = LINE.exec(line);
      if (m) this.index(line, m[4] as string, { resize: m[2] && `${m[1]}:${m[2]}`, convert: m[3] });
    }
  }

  private index(line: string, hash: string, entry: Entry) {
    this.lines.add(line);
    const list = this.entries.get(hash);
    if (list) list.push(entry);
    else this.entries.set(hash, [entry]);
  }

  has(hash: string, query: RecordQuery): boolean {
    const wanted = query.resize && resizeToken(query.resize);
    return (this.entries.get(hash) ?? []).some(
      (e) =>
        (wanted === undefined || e.resize === wanted) &&
        (query.convert === undefined || e.convert === query.convert),
    );
  }

  async add(hash: string, settings: RecordSettings): Promise<void> {
    if (!this.writable) return;
    const line = recordLine(hash, settings);
    if (this.lines.has(line)) return;
    this.index(line, hash, {
      resize: settings.resize && resizeToken(settings.resize),
      convert: settings.convert,
    });
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const handle = await open(this.file, "a", 0o600);
      try {
        await handle.write(`\n${line}`);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (this.writable) {
        this.writable = false;
        this.warn(
          `tinify: can't write to ${this.file} (${(err as Error).message}); images compressed in this run will be uploaded again next time`,
        );
      }
    }
  }
}

export async function loadRecord(
  warn: (message: string) => void,
  dir?: string,
): Promise<CompressedRecord> {
  let file = join("~", ".config", "tinify", RECORD_NAME);
  try {
    file = join(dir ?? configDir(), RECORD_NAME);
    return new CompressedRecord(file, warn, await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new CompressedRecord(file, warn);
    warn(
      `tinify: can't read ${file} (${(err as Error).message}); images compressed before may be uploaded again`,
    );
    return new CompressedRecord(file, warn, "", false);
  }
}
