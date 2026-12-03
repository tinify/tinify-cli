import { spawn } from "node:child_process";

import * as clack from "@clack/prompts";

import { isTTY } from "./ui";

export const REGISTER_URL = "https://tinypng.com/developers";

/** The command that opens `url` in the default browser, or null where there is no desktop to open it on. */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [command: string, args: string[]] | null {
  if (platform === "darwin") return ["open", [url]];
  if (platform === "win32") return ["cmd", ["/c", "start", "", url]];
  // Over SSH or in a container there is no display: xdg-open would fail, or
  // start a text browser that fights the CLI for the terminal.
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  return ["xdg-open", [url]];
}

/** Opens `url` in the default browser without waiting for it. Failures are ignored: the URL is printed too. */
export function openInBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command[0], command[1], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The URL is already on screen.
  }
}

/** Points the user to where they can sign up for an API key; opens it in the browser on a terminal. */
export function register(openUrl: (url: string) => void = openInBrowser): void {
  const message = `Obtain your API key at ${REGISTER_URL}`;
  const next = "Then save it with: tinify config --key=<key>";

  if (!isTTY()) {
    // No browser for scripts and CI: just say where to go.
    console.log(`${message}\n${next}`);
    return;
  }
  clack.log.info(message);
  openUrl(REGISTER_URL);
  clack.log.step(next);
}
