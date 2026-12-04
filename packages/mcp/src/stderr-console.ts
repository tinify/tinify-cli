import { Console } from "node:console";

/**
 * stdout is the MCP protocol stream: anything else written there corrupts it. Replaces
 * the global console with one whose every method writes to stderr. Imported modules are
 * evaluated before the entry's own code, so only what runs after this call is covered.
 */
export function useStderrConsole(): void {
  globalThis.console = new Console({
    stdout: process.stderr,
    stderr: process.stderr,
  }) as typeof globalThis.console;
}
