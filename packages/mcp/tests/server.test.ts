import { afterEach, expect, jest, test } from "bun:test";
import { resolve as resolvePath } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { CompressResult } from "@tinify/core/compress";
import * as z from "zod/v4";

import registry from "../server.json";
import type { CompressParams } from "../src/args";
import { DEFAULT_LIMITS, Jobs } from "../src/jobs";
import type { Job, JobReport } from "../src/jobs";
import { createServer } from "../src/server";

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
/** One turn of the event loop: a call reaches the server and its answer the client. */
const flush = () => new Promise<void>((r) => setImmediate(r));

function image(name: string): CompressResult {
  return {
    input: { size: 1000, type: "image/png" },
    output: { size: 400, type: "image/png", width: 1, height: 1 },
    path: `/${name}`,
    outputPath: `/out/${name}`,
    relativePath: name,
  };
}

interface Started {
  job: Job;
  params: CompressParams;
  done: Deferred;
}

const account = async (): Promise<CallToolResult> => ({
  content: [{ type: "text", text: "acct" }],
  structuredContent: {
    key_works: true,
    key_source: "TINIFY_API_KEY",
    compressions_this_month: 5,
    message: "acct",
  },
});

const clients: Client[] = [];
afterEach(async () => {
  // A test that failed under fake timers doesn't leave them on for the next.
  jest.useRealTimers();
  for (const c of clients.splice(0)) await c.close();
});

/** `endOnStop`: the runner ends its job when it is stopped, as core does after the images in progress. */
async function setup(waitMs: number, endOnStop = true) {
  const started: Started[] = [];
  const jobs = new Jobs<CompressParams>((job, params) => {
    const done = deferred();
    started.push({ job, params, done });
    if (endOnStop) job.stopSignal.addEventListener("abort", () => done.resolve());
    return done.promise;
  }, DEFAULT_LIMITS);
  const server = createServer({ jobs, account, waitMs, version: "9.9.9" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  clients.push(client);
  await Promise.all([server.connect(a), client.connect(b)]);
  // The SDK's client checks results against the output schemas only of tools it has listed.
  await client.listTools();
  return { client, jobs, started, server, serverTransport: a, clientTransport: b };
}

const COMPRESS = {
  paths: [resolvePath("/a.png"), resolvePath("/b.png")],
  output_dir: resolvePath("/out"),
};
const report = (res: unknown) => (res as CallToolResult).structuredContent as unknown as JobReport;
const call = (client: Client, name: string, args: Record<string, unknown>, options = {}) =>
  client.callTool({ name, arguments: args }, options);

test("lists the five tools with the annotations above", async () => {
  const { client } = await setup(50);
  const { tools } = await client.listTools();
  const annotations = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
  expect(Object.keys(annotations).toSorted()).toEqual(
    [
      "tinify_account",
      "tinify_compress",
      "tinify_compress_in_place",
      "tinify_stop",
      "tinify_status",
    ].toSorted(),
  );
  expect(annotations.tinify_compress).toEqual({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  });
  expect(annotations.tinify_compress_in_place).toEqual({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  expect(annotations.tinify_status).toEqual({ readOnlyHint: true, openWorldHint: false });
  expect(annotations.tinify_stop).toEqual({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  expect(annotations.tinify_account).toEqual({ readOnlyHint: true, openWorldHint: true });
  for (const t of tools) expect(t.description).toBeTruthy();
  const text = (name: string) => tools.find((t) => t.name === name)?.description ?? "";
  for (const name of ["tinify_compress", "tinify_compress_in_place"]) {
    expect(text(name)).toContain("credit");
    expect(text(name)).toContain("dry_run");
    expect(text(name)).toContain("full path");
    expect(text(name)).toContain("job_id");
    expect(text(name)).toContain("tinify_status");
    expect(text(name)).toContain("tinify_stop");
  }
  expect(text("tinify_compress_in_place")).toContain("replaces");
  expect(client.getInstructions()).toContain("tinify_stop");
  expect(client.getInstructions()).toContain("job_id");
  expect(client.getServerVersion()?.version).toBe("9.9.9");
  const acct = await client.callTool({ name: "tinify_account", arguments: {} });
  expect((acct as CallToolResult).content).toEqual([{ type: "text", text: "acct" }]);
});

test("a quick job returns its whole result in one call", async () => {
  const { client, started } = await setup(5000);
  const pending = call(client, "tinify_compress", COMPRESS);
  await flush();
  const run = started[0]!;
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  run.job.add({ kind: "result", result: image("b.png") });
  run.done.resolve();
  const res = (await pending) as CallToolResult;
  expect(res.isError).toBeUndefined();
  const r = report(res);
  expect(r.status).toBe("done");
  expect(r.results).toHaveLength(2);
  expect(r.next_after).toBe(2);
  expect(run.params.tool).toBe("tinify_compress");
  expect(run.params.output_dir).toBe(resolvePath("/out"));
});

test("a slow job returns job_id and results so far at the wait; tinify_status returns the rest", async () => {
  const { client, started } = await setup(50);
  jest.useFakeTimers();
  let returned = false;
  const pending = call(client, "tinify_compress_in_place", {
    paths: [resolvePath("/a.png"), resolvePath("/b.png")],
  }).finally(() => {
    returned = true;
  });
  await flush();
  const run = started[0]!;
  expect(run.params.tool).toBe("tinify_compress_in_place");
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  jest.advanceTimersByTime(49);
  await flush();
  expect(returned).toBe(false);
  jest.advanceTimersByTime(1);
  await flush();
  expect(returned).toBe(true);
  const first = report(await pending);
  expect(first.status).toBe("running");
  expect(first.job_id).toBe(run.job.id);
  expect(first.results).toHaveLength(1);
  expect(first.next_after).toBe(1);

  // No more time passes: the status call returns as the job ends, not at its own wait.
  const waiting = call(client, "tinify_status", { job_id: first.job_id, after: first.next_after });
  await flush();
  run.job.add({ kind: "result", result: image("b.png") });
  run.done.resolve();
  // Real timers again for the rest: the test's own timeout applies.
  jest.useRealTimers();
  const second = report(await waiting);
  expect(second.status).toBe("done");
  expect(second.results.map((r) => r.relative_path)).toEqual(["b.png"]);
});

test("the wait counts time spent in the queue", async () => {
  const { client, started } = await setup(400);
  jest.useFakeTimers();
  const first = call(client, "tinify_compress", COMPRESS);
  await flush();
  expect(started).toHaveLength(1);
  let returned = false;
  const second = call(client, "tinify_compress", COMPRESS).finally(() => {
    returned = true;
  });
  await flush();
  // The first job ends late in the second call's wait: the second starts, and the call
  // must still end at its own deadline (400 ms after entry), not 400 ms after it started.
  jest.advanceTimersByTime(350);
  started[0]!.done.resolve();
  await flush();
  expect(started).toHaveLength(2);
  jest.advanceTimersByTime(49);
  await flush();
  expect(returned).toBe(false);
  jest.advanceTimersByTime(1);
  await flush();
  expect(returned).toBe(true);
  const queued = report(await second);
  expect(queued.status).toBe("running");
  started[1]!.done.resolve();
  await first;
});

test("a cancelled call doesn't stop its job", async () => {
  const { client, started } = await setup(5000);
  const controller = new AbortController();
  const pending = call(client, "tinify_compress", COMPRESS, { signal: controller.signal });
  await flush();
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  await flush();
  const run = started[0]!;
  expect(run.job.status).toBe("running");
  expect(run.job.stopSignal.aborted).toBe(false);
  const status = call(client, "tinify_status", { job_id: run.job.id });
  await flush();
  run.done.resolve();
  expect(report(await status).status).toBe("done");
});

test("tinify_stop stops the job; a cancelled tinify_status doesn't", async () => {
  const { client, started } = await setup(5000);
  const first = call(client, "tinify_compress", COMPRESS);
  await flush();
  const run = started[0]!;

  const controller = new AbortController();
  const status = call(client, "tinify_status", {}, { signal: controller.signal });
  await flush();
  controller.abort();
  await expect(status).rejects.toBeDefined();
  expect(run.job.stopSignal.aborted).toBe(false);

  jest.useFakeTimers();
  let returned = false;
  const stopping = call(client, "tinify_stop", { job_id: run.job.id }).finally(() => {
    returned = true;
  });
  await flush();
  // No time has passed: the stop returned as the job ended, not when its wait ran out.
  expect(returned).toBe(true);
  jest.useRealTimers();
  const stopped = report(await stopping);
  expect(run.job.stopSignal.aborted).toBe(true);
  // The stop waits for the job to end, so its report says what the stop left.
  expect(stopped.status).toBe("stopped");
  const after = report(await first);
  expect(after.status).toBe("stopped");
});

test("tinify_stop waits as long as a compress call for the images in progress, then reports", async () => {
  const { client, started } = await setup(100, false);
  jest.useFakeTimers();
  void call(client, "tinify_compress", COMPRESS);
  await flush();
  const run = started[0]!;
  let returned = false;
  const stopping = call(client, "tinify_stop", { job_id: run.job.id }).finally(() => {
    returned = true;
  });
  await flush();
  expect(run.job.stopSignal.aborted).toBe(true);
  jest.advanceTimersByTime(99);
  await flush();
  expect(returned).toBe(false);
  jest.advanceTimersByTime(1);
  await flush();
  expect(returned).toBe(true);
  expect(report(await stopping).status).toBe("running");
  run.done.resolve();
});

test("progress notifications arrive while waiting", async () => {
  const { client, started } = await setup(5000);
  const seen: Array<{ progress: number; total?: number }> = [];
  const pending = call(client, "tinify_compress", COMPRESS, {
    onprogress: (p: { progress: number; total?: number }) => seen.push(p),
  });
  await flush();
  const run = started[0]!;
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await flush();
  run.job.add({ kind: "result", result: image("b.png") });
  await flush();
  run.done.resolve();
  await pending;
  expect(seen.map((p) => [p.progress, p.total])).toEqual([
    [1, 2],
    [2, 2],
  ]);
});

test("an argument error is a tool error naming the parameter, with code", async () => {
  const { client, started } = await setup(50);
  const res = (await call(client, "tinify_compress", {
    paths: [resolvePath("/a.png")],
  })) as CallToolResult;
  expect(res.isError).toBe(true);
  expect(res.structuredContent).toBeUndefined();
  expect(errorOf(res).code).toBe("invalid-arguments");
  expect(errorOf(res).message).toContain("output_dir");
  expect(started).toHaveLength(0);
});

/** An error result's code and message, from its text `<code>: <message>`. */
const errorOf = (res: unknown) => {
  const [first] = (res as CallToolResult).content;
  const text = first?.type === "text" ? first.text : "";
  const at = text.indexOf(": ");
  return { code: text.slice(0, at), message: text.slice(at + 2) };
};

test("arguments the SDK refuses come back with code invalid-arguments", async () => {
  const { client, started } = await setup(50);
  const extra = (await call(client, "tinify_compress_in_place", {
    paths: [resolvePath("/a.png")],
    output_dir: resolvePath("/out"),
  })) as CallToolResult;
  expect(extra.isError).toBe(true);
  expect(errorOf(extra).code).toBe("invalid-arguments");
  expect(errorOf(extra).message).toContain("output_dir");
  expect(errorOf(extra).message).not.toContain("MCP error");
  expect(errorOf(extra).message).toBe(
    "Invalid arguments for tool tinify_compress_in_place: tinify_compress_in_place replaces the originals and has no output_dir or convert; use tinify_compress to write results elsewhere or to convert",
  );

  const wrongType = (await call(client, "tinify_compress", {
    paths: "x",
    output_dir: resolvePath("/out"),
  })) as CallToolResult;
  expect(wrongType.isError).toBe(true);
  expect(errorOf(wrongType).code).toBe("invalid-arguments");
  expect(errorOf(wrongType).message).toBe(
    "Invalid arguments for tool tinify_compress: paths: Invalid input: expected array, received string",
  );
  expect(started).toHaveLength(0);
});

test("the instructions and descriptions follow waitMs and mention ~", async () => {
  const forty = await setup(40_000);
  expect(forty.client.getInstructions()).toContain("about 40 seconds");
  expect(forty.client.getInstructions()).toContain("~");
  const twelve = await setup(12_000);
  expect(twelve.client.getInstructions()).toContain("about 12 seconds");
  expect(twelve.client.getInstructions()).not.toContain("40 seconds");
  const { tools } = await twelve.client.listTools();
  for (const t of tools.filter((x) => x.name !== "tinify_stop" && x.name !== "tinify_account")) {
    expect(t.description).toContain("about 12 seconds");
  }
  const short = await setup(50);
  expect(short.client.getInstructions()).toContain("under a second");
});

test("a failing progress notification doesn't fail the call", async () => {
  const { client, started, serverTransport } = await setup(5000);
  const pending = call(client, "tinify_compress", COMPRESS, { onprogress: () => {} });
  await flush();
  const run = started[0]!;
  let refused = 0;
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = (message, options) => {
    if (!("method" in message) || message.method !== "notifications/progress") {
      return send(message, options);
    }
    refused++;
    return Promise.reject(new Error("transport gone"));
  };
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await flush();
  run.job.add({ kind: "result", result: image("b.png") });
  run.done.resolve();
  const res = (await pending) as CallToolResult;
  expect(res.isError).toBeUndefined();
  expect(report(res).status).toBe("done");
  expect(refused).toBeGreaterThan(0);
});

test("no progress notifications are sent without a progress token", async () => {
  const { client, started, clientTransport } = await setup(5000);
  // Read off the wire: the client drops a progress notification it can't use.
  let sent = 0;
  const deliver = clientTransport.onmessage;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only hook
  clientTransport.onmessage = (message, extra) => {
    if ("method" in message && message.method === "notifications/progress") sent++;
    deliver?.(message, extra);
  };
  const pending = call(client, "tinify_compress", COMPRESS);
  await flush();
  const run = started[0]!;
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await flush();
  run.done.resolve();
  await pending;
  expect(sent).toBe(0);
});

test("progress leaves out the total while the image count is unknown", async () => {
  const { client, started } = await setup(5000);
  const seen: Array<{ progress: number; total?: number }> = [];
  const pending = call(client, "tinify_compress", COMPRESS, {
    onprogress: (p: { progress: number; total?: number }) => seen.push(p),
  });
  await flush();
  const run = started[0]!;
  run.job.add({
    kind: "skipped",
    skipped: { path: "/l", outputPath: "/l", reason: "outside-named-paths" },
  });
  await flush();
  run.done.resolve();
  await pending;
  expect(seen).toHaveLength(1);
  expect(seen[0]?.progress).toBe(1);
  expect(seen[0]?.total).toBeUndefined();
});

test("every tool that takes arguments lists additionalProperties: false", async () => {
  const { client } = await setup(50);
  const { tools } = await client.listTools();
  for (const t of tools.filter((x) => x.name !== "tinify_account")) {
    expect(t.inputSchema.additionalProperties).toBe(false);
  }
});

test("tinify_status for an unknown job: unknown-job", async () => {
  const { client } = await setup(50);
  const none = (await call(client, "tinify_status", {})) as CallToolResult;
  expect(none.isError).toBe(true);
  expect(none.structuredContent).toBeUndefined();
  expect(errorOf(none).code).toBe("unknown-job");
  expect(JSON.stringify(none.content)).toContain("there is no job yet");
  const res = (await call(client, "tinify_status", { job_id: "nope" })) as CallToolResult;
  expect(res.isError).toBe(true);
  expect(errorOf(res).code).toBe("unknown-job");
  const stop = (await call(client, "tinify_stop", { job_id: "nope" })) as CallToolResult;
  expect(errorOf(stop).code).toBe("unknown-job");
});

test("every tool declares an output schema with an object root", async () => {
  const { client } = await setup(50);
  const { tools } = await client.listTools();
  const props = (name: string) =>
    Object.keys(tools.find((t) => t.name === name)?.outputSchema?.properties ?? {});
  for (const t of tools) expect(t.outputSchema?.type).toBe("object");
  for (const name of [
    "tinify_compress",
    "tinify_compress_in_place",
    "tinify_status",
    "tinify_stop",
  ]) {
    expect(props(name)).toContain("next_after");
  }
  expect(props("tinify_account").toSorted()).toEqual([
    "compressions_this_month",
    "key_source",
    "key_works",
    "message",
  ]);
});

test("a report's keys are all snake_case", async () => {
  const { client, started } = await setup(50);
  const first = report(await call(client, "tinify_compress", { ...COMPRESS, dry_run: true }));
  const { job } = started[0]!;
  job.add({ kind: "result", result: image("a.png") });
  // A dry run with convert best: the API picks the format, so there is no output yet.
  const best = image("b.png");
  job.add({
    kind: "result",
    result: {
      ...best,
      outputPath: null,
      output: { size: null, type: null, width: null, height: null },
    },
  });
  job.add({
    kind: "skipped",
    skipped: { path: "/s.png", outputPath: "/out/s.png", reason: "result-of-input", of: "/a.png" },
  });
  job.add({ kind: "failure", failure: { path: "/f.png", message: "not processed: stopped" } });
  job.setStopped({ reason: "stopped", notProcessed: 1 });
  const res = await call(client, "tinify_stop", { job_id: first.job_id });
  // Every key, at any depth; array items add none of their own.
  const keys = (v: unknown): string[] =>
    v !== null && typeof v === "object"
      ? Object.entries(v).flatMap(([k, x]) => [...(Array.isArray(v) ? [] : [k]), ...keys(x)])
      : [];
  expect(keys(res.structuredContent).filter((k) => !/^[a-z]+(_[a-z]+)*$/.test(k))).toEqual([]);
  expect(report(res)).toMatchObject({
    status: "stopped",
    dry_run: true,
    stopped: { reason: "stopped", not_processed: 1 },
    results: [
      { output_path: "/out/a.png", relative_path: "a.png" },
      { output_path: null, relative_path: "b.png" },
    ],
    skipped: [{ output_path: "/out/s.png", of: "/a.png" }],
  });
});

test("a result that misses its output schema comes back with code internal", async () => {
  const { client, server } = await setup(50);
  server.registerTool("bad", { outputSchema: z.object({ a: z.string() }) }, async () => ({
    content: [],
    structuredContent: { a: 1 },
  }));
  const res = await call(client, "bad", {});
  expect(res.isError).toBe(true);
  expect(errorOf(res).code).toBe("internal");
  expect(errorOf(res).message).toStartWith("Output validation error: ");
});

test("tinify_stop without a job_id stops the running job", async () => {
  const { client, started } = await setup(5000);
  const pending = call(client, "tinify_compress", COMPRESS);
  await flush();
  const res = await call(client, "tinify_stop", {});
  expect(report(res)).toMatchObject({ job_id: started[0]!.job.id, status: "stopped" });
  await pending;
});

test("tinify_stop with no job yet: unknown-job", async () => {
  const { client } = await setup(50);
  const res = await call(client, "tinify_stop", {});
  expect(res.isError).toBe(true);
  expect(errorOf(res).code).toBe("unknown-job");
  expect(errorOf(res).message).toStartWith("there is no job yet");
});

const ICON_URL = "https://tinypng.com/static/images/tinify-logo-george-1024.jpg";

test("the server introduces itself with server.json's title and website, and its icon", async () => {
  const { client } = await setup(50);
  expect(client.getServerVersion()).toEqual({
    name: "tinify",
    version: "9.9.9",
    title: registry.title,
    websiteUrl: registry.websiteUrl,
    icons: [{ src: ICON_URL, mimeType: "image/jpeg", sizes: ["1024x1024"] }],
  });
});
