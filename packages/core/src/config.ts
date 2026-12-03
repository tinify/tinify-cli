import { chmod, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { CliError } from "./errors";
import { writeFileAtomic } from "./write-file";

const CONFIG_NAME = "config.json";

export function configDir(): string {
  return join(homedir(), ".config", "tinify");
}

export function configFile(dir = configDir()): string {
  return join(dir, CONFIG_NAME);
}

export async function getApiKey(dir = configDir()): Promise<string> {
  const envKey = process.env.TINIFY_API_KEY;
  if (envKey) return envKey;

  const file = configFile(dir);
  let raw: string | undefined;
  try {
    raw = await readFile(file, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliError(`can't read the API key from ${file}: ${(err as Error).message}`);
    }
  }

  if (raw !== undefined) {
    let config: { api_key?: string } | null;
    try {
      // Editors such as Notepad on Windows may save it with a byte-order mark, which JSON.parse rejects.
      config = JSON.parse(raw.replace(/^\uFEFF/, ""));
    } catch {
      throw new CliError(`can't read the API key from ${file}: it isn't valid JSON`);
    }
    if (config?.api_key) return config.api_key;
  }

  throw new CliError(
    "no API key found. Set one of:\n" +
      "  export TINIFY_API_KEY=<key>\n" +
      "  tinify config --key=<key>\n\n" +
      "Get a key: https://tinypng.com/developers",
  );
}

/** The key is a secret: the directory and file are readable by the owner only. */
export async function setApiKey(key: string, dir = configDir()): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFileAtomic(configFile(dir), `${JSON.stringify({ api_key: key }, null, 2)}\n`, {
    mode: 0o600,
  });
}
