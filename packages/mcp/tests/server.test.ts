import { afterEach, expect, test } from "bun:test";
import { resolve as resolvePath } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { CompressResult } from "@tinify/core/compress";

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
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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
});

const clients: Client[] = [];
afterEach(async () => {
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
  return { client, jobs, started, server };
}

const COMPRESS = {
  paths: [resolvePath("/a.png"), resolvePath("/b.png")],
  output_dir: resolvePath("/out"),
};
const report = (res: unknown) => (res as CallToolResult).structuredContent as unknown as JobReport;
const call = (client: Client, name: string, args: Record<string, unknown>, options = {}) =>
  client.callTool({ name, arguments: args }, undefined, options);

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
  await sleep(10);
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
  const pending = call(client, "tinify_compress_in_place", {
    paths: [resolvePath("/a.png"), resolvePath("/b.png")],
  });
  await sleep(10);
  const run = started[0]!;
  expect(run.params.tool).toBe("tinify_compress_in_place");
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  const first = report(await pending);
  expect(first.status).toBe("running");
  expect(first.job_id).toBe(run.job.id);
  expect(first.results).toHaveLength(1);
  expect(first.next_after).toBe(1);

  const waiting = call(client, "tinify_status", { job_id: first.job_id, after: first.next_after });
  await sleep(10);
  run.job.add({ kind: "result", result: image("b.png") });
  run.done.resolve();
  const second = report(await waiting);
  expect(second.status).toBe("done");
  expect(second.results.map((r) => r.relativePath)).toEqual(["b.png"]);
});

test("the wait counts time spent in the queue", async () => {
  const { client, started } = await setup(400);
  const first = call(client, "tinify_compress", COMPRESS);
  await sleep(10);
  expect(started).toHaveLength(1);
  const t0 = Date.now();
  const second = call(client, "tinify_compress", COMPRESS);
  // The first job ends late in the second call's wait: the second starts, and the call
  // must still end at its own deadline (400 ms after entry), not 400 ms after it started.
  await sleep(350);
  started[0]!.done.resolve();
  const queued = report(await second);
  const elapsed = Date.now() - t0;
  expect(started).toHaveLength(2);
  expect(queued.status).toBe("running");
  expect(elapsed).toBeGreaterThanOrEqual(380);
  expect(elapsed).toBeLessThan(650);
  started[1]!.done.resolve();
  await first;
});

test("a cancelled call doesn't stop its job", async () => {
  const { client, started } = await setup(5000);
  const controller = new AbortController();
  const pending = call(client, "tinify_compress", COMPRESS, { signal: controller.signal });
  await sleep(10);
  controller.abort();
  await expect(pending).rejects.toBeDefined();
  await sleep(10);
  const run = started[0]!;
  expect(run.job.status).toBe("running");
  expect(run.job.stopSignal.aborted).toBe(false);
  const status = call(client, "tinify_status", { job_id: run.job.id });
  await sleep(10);
  run.done.resolve();
  expect(report(await status).status).toBe("done");
});

test("tinify_stop stops the job; a cancelled tinify_status doesn't", async () => {
  const { client, started } = await setup(5000);
  const first = call(client, "tinify_compress", COMPRESS);
  await sleep(10);
  const run = started[0]!;

  const controller = new AbortController();
  const status = call(client, "tinify_status", {}, { signal: controller.signal });
  await sleep(10);
  controller.abort();
  await expect(status).rejects.toBeDefined();
  expect(run.job.stopSignal.aborted).toBe(false);

  const t0 = Date.now();
  const stopped = report(await call(client, "tinify_stop", { job_id: run.job.id }));
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(run.job.stopSignal.aborted).toBe(true);
  // The stop waits for the job to end, so its report says what the stop left.
  expect(stopped.status).toBe("stopped");
  const after = report(await first);
  expect(after.status).toBe("stopped");
});

test("tinify_stop waits as long as a compress call for the images in progress, then reports", async () => {
  const { client, started } = await setup(100, false);
  void call(client, "tinify_compress", COMPRESS);
  await sleep(10);
  const run = started[0]!;
  const t0 = Date.now();
  const stopping = report(await call(client, "tinify_stop", { job_id: run.job.id }));
  expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
  expect(run.job.stopSignal.aborted).toBe(true);
  expect(stopping.status).toBe("running");
  run.done.resolve();
});

test("progress notifications arrive while waiting", async () => {
  const { client, started } = await setup(5000);
  const seen: Array<{ progress: number; total?: number }> = [];
  const pending = call(client, "tinify_compress", COMPRESS, {
    onprogress: (p: { progress: number; total?: number }) => seen.push(p),
  });
  await sleep(10);
  const run = started[0]!;
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await sleep(10);
  run.job.add({ kind: "result", result: image("b.png") });
  await sleep(10);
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
  const error = (res.structuredContent as { error: { code: string; message: string } }).error;
  expect(error.code).toBe("invalid-arguments");
  expect(error.message).toContain("output_dir");
  expect(res.content).toEqual([{ type: "text", text: `invalid-arguments: ${error.message}` }]);
  expect(started).toHaveLength(0);
});

const errorOf = (res: unknown) =>
  (res as CallToolResult).structuredContent as { error: { code: string; message: string } };

test("arguments the SDK refuses come back with code invalid-arguments", async () => {
  const { client, started } = await setup(50);
  const extra = (await call(client, "tinify_compress_in_place", {
    paths: [resolvePath("/a.png")],
    output_dir: resolvePath("/out"),
  })) as CallToolResult;
  expect(extra.isError).toBe(true);
  expect(errorOf(extra).error.code).toBe("invalid-arguments");
  expect(errorOf(extra).error.message).toContain("output_dir");
  expect(errorOf(extra).error.message).not.toContain("MCP error");

  const wrongType = (await call(client, "tinify_compress", {
    paths: "x",
    output_dir: resolvePath("/out"),
  })) as CallToolResult;
  expect(wrongType.isError).toBe(true);
  expect(errorOf(wrongType).error.code).toBe("invalid-arguments");
  expect(errorOf(wrongType).error.message).toContain("paths");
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
  const { client, started, server } = await setup(5000);
  const pending = call(client, "tinify_compress", COMPRESS, { onprogress: () => {} });
  await sleep(10);
  const run = started[0]!;
  server.server.notification = () => Promise.reject(new Error("transport gone"));
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await sleep(10);
  run.job.add({ kind: "result", result: image("b.png") });
  run.done.resolve();
  const res = (await pending) as CallToolResult;
  expect(res.isError).toBeUndefined();
  expect(report(res).status).toBe("done");
});

test("no progress notifications are sent without a progress token", async () => {
  const { client, started, server } = await setup(5000);
  let sent = 0;
  const original = server.server.notification.bind(server.server);
  server.server.notification = (...args: Parameters<typeof original>) => {
    sent++;
    return original(...args);
  };
  const pending = call(client, "tinify_compress", COMPRESS);
  await sleep(10);
  const run = started[0]!;
  run.job.setImageCount(2);
  run.job.add({ kind: "result", result: image("a.png") });
  await sleep(10);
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
  await sleep(10);
  const run = started[0]!;
  run.job.add({
    kind: "skipped",
    skipped: { path: "/l", outputPath: "/l", reason: "outside-named-paths" },
  });
  await sleep(10);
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
  expect((none.structuredContent as { error: { code: string } }).error.code).toBe("unknown-job");
  expect(JSON.stringify(none.content)).toContain("there is no job yet");
  const res = (await call(client, "tinify_status", { job_id: "nope" })) as CallToolResult;
  expect(res.isError).toBe(true);
  expect((res.structuredContent as { error: { code: string } }).error.code).toBe("unknown-job");
  const stop = (await call(client, "tinify_stop", { job_id: "nope" })) as CallToolResult;
  expect((stop.structuredContent as { error: { code: string } }).error.code).toBe("unknown-job");
});
