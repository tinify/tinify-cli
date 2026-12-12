import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

import { serve } from "../src/serve";

const tick = () => new Promise<void>((r) => setImmediate(r));

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "c", version: "0" },
  },
};

/** A server on a real stdio transport over two in-memory streams. */
function harness(maxBufferSize?: number) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  output.on("data", (d: Buffer) => lines.push(...d.toString().split("\n").filter(Boolean)));
  const transport = new StdioServerTransport(
    input,
    output,
    maxBufferSize === undefined ? undefined : { maxBufferSize },
  );
  const servers: McpServer[] = [];
  const errors: string[] = [];
  let closes = 0;
  serve(
    () => {
      const server = new McpServer({ name: "t", version: "1" }, { instructions: "hi" });
      servers.push(server);
      return server;
    },
    { transport, onClose: () => closes++, onError: (err) => errors.push(err.message) },
  );
  /** Sends `message` as a line and waits, a few turns at most, for a line in answer. */
  const answer = async (message: object) => {
    const before = lines.length;
    input.write(`${JSON.stringify(message)}\n`);
    for (let i = 0; i < 10 && lines.length === before; i++) await tick();
    return JSON.parse(lines[before] ?? "{}") as Record<string, unknown>;
  };
  return { input, errors, servers, answer, closes: () => closes };
}

test("a message past the transport's limit is reported and ends the server", async () => {
  const h = harness(64);
  h.input.write("x".repeat(100));
  await tick();
  expect(h.errors).toHaveLength(1);
  expect(h.errors[0]).toContain("maximum size");
  expect(h.closes()).toBe(1);
});

test("a line that isn't JSON-RPC is reported, one that isn't JSON skipped; the server carries on", async () => {
  const h = harness();
  h.input.write('{"a":1}\n');
  await tick();
  expect(h.errors).toHaveLength(1);
  h.input.write("not json\n");
  await tick();
  expect(h.errors).toHaveLength(1);
  expect(await h.answer(INITIALIZE)).toMatchObject({
    id: 1,
    result: { protocolVersion: "2025-11-25", instructions: "hi" },
  });
  expect(h.closes()).toBe(0);
});

test("the end of the input ends the server and closes its connection", async () => {
  const h = harness();
  await h.answer(INITIALIZE);
  expect(h.servers.map((s) => s.isConnected())).toEqual([true]);
  h.input.end();
  await tick();
  expect(h.closes()).toBe(1);
  expect(h.servers.map((s) => s.isConnected())).toEqual([false]);
});
