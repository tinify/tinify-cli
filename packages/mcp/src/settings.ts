export interface Settings {
  /** How long a call waits for its job before answering "still running", in ms. */
  waitMs: number;
  /** The deadline of each image, in ms. */
  imageTimeoutMs: number;
  /** How many images a job compresses at once. */
  concurrency: number;
}

/** The longest delay setTimeout honours; a longer one fires after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

function seconds(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback * 1000;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0 && value * 1000 <= MAX_TIMER_MS) return value * 1000;
  process.stderr.write(
    `tinify-mcp: ignoring ${name}=${raw}: it must be a number of seconds above 0 and at most ${Math.floor(MAX_TIMER_MS / 1000)}; using ${fallback}\n`,
  );
  return fallback * 1000;
}

/**
 * The most images a job compresses at once. Each image in progress holds its input and
 * result in memory, and a connection: more at once runs out of memory or open files.
 */
const MAX_CONCURRENCY = 60;

function count(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (/^[1-9]\d?$/.test(raw) && Number(raw) <= MAX_CONCURRENCY) return Number(raw);
  process.stderr.write(
    `tinify-mcp: ignoring ${name}=${raw}: it must be a whole number from 1 to ${MAX_CONCURRENCY}; using ${fallback}\n`,
  );
  return fallback;
}

/** Reads the settings from the environment. */
export function settings(env: NodeJS.ProcessEnv = process.env): Settings {
  return {
    waitMs: seconds(env, "TINIFY_MCP_WAIT_SECONDS", 40),
    imageTimeoutMs: seconds(env, "TINIFY_MCP_IMAGE_TIMEOUT_SECONDS", 600),
    concurrency: count(env, "TINIFY_MCP_CONCURRENCY", 4),
  };
}

/**
 * Treats a TINIFY_API_KEY that starts with `${` as unset, deleting it from `env`: it is a
 * placeholder no one filled in, not a key. Claude desktop's extension passes
 * `${user_config.api_key}` as it is when the key setting has no value, as mcpb's own
 * reference code does. manifest.json gives the setting an empty default against that;
 * this covers hosts that ignore it. Then the CLI's saved key is used, or no-key reported.
 */
export function dropUnfilledKey(env: NodeJS.ProcessEnv = process.env): void {
  if (env.TINIFY_API_KEY?.startsWith("${")) delete env.TINIFY_API_KEY;
}
