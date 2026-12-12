import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

export interface ServeOptions {
  transport: StdioServerTransport;
  /**
   * Called once, when the connection has ended: the app ended or closed the server's
   * input, a message went past the transport's limit, or stdout went away.
   */
  onClose: () => void;
  /** A message the transport refused, or any other error outside a request. */
  onError: (err: Error) => void;
}

/**
 * Serves MCP over `transport`, with a server from `factory`, to clients of the 2025-11-25
 * protocol and of 2026-07-28: the SDK's serveStdio settles which at the connection's
 * opening.
 */
export function serve(
  factory: () => McpServer,
  { transport, onClose, onError }: ServeOptions,
): void {
  serveStdio(factory, { transport, onerror: onError });
  // serveStdio has just set the transport's onclose, which closes its server: ours runs
  // after it. The SDK is pinned to an exact version, and serve.test.ts checks both run.
  const sdkClose = transport.onclose;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only hook
  transport.onclose = () => {
    sdkClose?.();
    onClose();
  };
}
