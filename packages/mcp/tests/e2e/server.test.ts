/**
 * The npm package, installed as a user installs it, and the Claude desktop extension's
 * fully bundled server, each run as a separate process over stdio against the CLI's fake
 * Tinify API: what an AI app sees, on Linux, macOS and Windows.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";

import type { Client } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";

import {
  ACCEPTED_KEY,
  CERT_PATH,
  type FakeApi,
  REJECTED_KEY,
  startFakeApi,
} from "../../../cli/tests/e2e/fake-api";
import { builtCli, endsWithin, runCli, until } from "../../../cli/tests/e2e/harness";
import { readMarker, writeImage } from "../../../cli/tests/e2e/images";
import { buildTree, image, snapshot, type Tree } from "../../../cli/tests/e2e/trees";
import { cleanDir, IS_ROOT, IS_WINDOWS, tempDir } from "../../../cli/tests/helpers";
import pkg from "../../package.json";
import type { JobReport } from "../../src/jobs";
import type { AccountReport } from "../../src/output";
import {
  type Build,
  builtMcpb,
  builtServer,
  type Connected,
  connect,
  connectV1,
  INITIALIZE,
  rawStdout,
  type ServerOptions,
  startServer,
  stopServers,
  zipEntries,
} from "./harness";

const TOOLS = [
  "tinify_account",
  "tinify_compress",
  "tinify_compress_in_place",
  "tinify_status",
  "tinify_stop",
];

interface E2E {
  api: FakeApi;
  /** The build's server: the installed dist/tinify-mcp.mjs, or the extension's server/index.mjs. */
  entry: string;
  /** The CLI's npm build, to compare with. */
  cli: string;
}

// Each test starts the server, and some the CLI; Windows is slow to start processes.
setDefaultTimeout(60_000);

const call = async (client: Client, name: string, args: Record<string, unknown> = {}) =>
  (await client.callTool({ name, arguments: args })) as CallToolResult;
const report = (res: CallToolResult) => res.structuredContent as unknown as JobReport;
const text = (res: CallToolResult) =>
  res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
/** The file holds generation 1 of input `id`: compressed once. */
const isResult = (path: string, id: string) => {
  const marker = readMarker(readFileSync(path));
  return marker?.gen === 1 && marker.id === id;
};

describe.each(["npm", "mcpb"] as const satisfies Build[])("the %s build", (build) => {
  let ready: E2E | undefined;
  const sandboxes: string[] = [];
  const connected: Connected[] = [];

  // The builds are made once per test process, and shared with the CLI's e2e tests.
  beforeAll(async () => {
    const entry = builtServer(build);
    const cli = builtCli().npm;
    ready = { entry, cli, api: await startFakeApi() };
  }, 300_000);
  beforeEach(() => ready?.api.reset());
  // A test that failed or timed out leaves no server behind.
  afterEach(async () => {
    for (const { client } of connected.splice(0)) await client.close();
    await stopServers();
  });
  // If the setup failed there is little to clean up, and its error is the one to see.
  afterAll(async () => {
    await ready?.api.close();
    for (const dir of sandboxes) cleanDir(dir);
  });

  function e2e(): E2E {
    if (!ready) throw new Error("the e2e setup failed; see the beforeAll error");
    return ready;
  }

  interface Sandbox {
    /**
     * A new temp folder; its name contains a space. On macOS it is under a symlink (/var is
     * /private/var), and so it stays: the server reports paths as it was given them, never
     * their real paths, which the tests compare with.
     */
    work: string;
    /** `<work>/home`: the server's HOME and USERPROFILE. */
    home: string;
    path(...parts: string[]): string;
    /** Against the fake, with TINIFY_API_KEY=ACCEPTED_KEY unless `env` overrides it; in `work` unless `cwd` says. */
    options(env?: Record<string, string | undefined>, cwd?: string): ServerOptions;
    /** Starts the server with those options and connects to it; closed after the test. */
    connect(env?: Record<string, string | undefined>, cwd?: string): Promise<Connected>;
  }

  function sandbox(): Sandbox {
    const { api, entry } = e2e();
    const work = tempDir("tinify mcp-");
    sandboxes.push(work);
    const home = join(work, "home");
    mkdirSync(home);
    const options = (env: Record<string, string | undefined> = {}, cwd = work): ServerOptions => ({
      cwd,
      home,
      env: {
        TINIFY_API_ENDPOINT: api.url,
        NODE_EXTRA_CA_CERTS: CERT_PATH,
        TINIFY_API_KEY: ACCEPTED_KEY,
        ...env,
      },
    });
    return {
      work,
      home,
      path: (...parts) => join(work, ...parts),
      options,
      async connect(env, cwd) {
        const c = await connect(entry, options(env, cwd));
        connected.push(c);
        return c;
      },
    };
  }

  test("every stdout line is a JSON-RPC message, through a real compress call", async () => {
    const { entry } = e2e();
    const s = sandbox();
    const photos = s.path("photos");
    buildTree(photos, { "a.png": image(), "b.jpg": image() });
    const out = s.path("out");
    const lines = await rawStdout(
      entry,
      [
        ...INITIALIZE,
        // A line that isn't JSON-RPC: the server skips it, says nothing on stdout, carries on.
        "not json",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "tinify_compress",
            arguments: { paths: [photos], output_dir: out },
            // Progress notifications go to stdout too.
            _meta: { progressToken: "progress" },
          },
        },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tinify_account" } },
        // Refused arguments: an error result, still on the protocol.
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "tinify_compress", arguments: { paths: "photos" } },
        },
      ],
      s.options(),
    );

    const notJsonRpc = lines.filter((line) => {
      try {
        return (JSON.parse(line) as { jsonrpc?: unknown }).jsonrpc !== "2.0";
      } catch {
        return true;
      }
    });
    expect(notJsonRpc).toEqual([]);
    const messages = lines.map((line) => JSON.parse(line) as Record<string, any>);
    const result = (id: number) => messages.find((m) => m.id === id)?.result;
    expect(
      result(1)
        .tools.map((t: { name: string }) => t.name)
        .toSorted(),
    ).toEqual(TOOLS);
    expect(result(2).structuredContent).toMatchObject({ status: "done" });
    expect(result(2).structuredContent.results).toHaveLength(2);
    expect(messages.some((m) => m.method === "notifications/progress")).toBe(true);
    expect(result(3).structuredContent).toMatchObject({ key_works: true });
    expect(result(4)).toMatchObject({ isError: true });
    expect(isResult(join(out, "a.png"), "a.png")).toBe(true);
    expect(isResult(join(out, "b.jpg"), "b.jpg")).toBe(true);
  });

  test("a client on the 2026-07-28 protocol gets the tools, instructions, progress and results", async () => {
    const { api } = e2e();
    const s = sandbox();
    const a = writeImage(s.path("photos", "a.png"));
    const b = writeImage(s.path("photos", "b.png"));
    const out = s.path("out");
    const modern = await connect(e2e().entry, s.options(), "2026-07-28");
    connected.push(modern);
    const { client } = modern;
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(client.getInstructions()).toContain("tinify_compress_in_place");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).toSorted()).toEqual(TOOLS);

    // What reaches the client, in order: the SDK's client hands a notification to
    // onprogress a microtask late and drops it once the result has arrived, so the order
    // the server sent them in is read off the wire.
    const wire: string[] = [];
    const deliver = modern.transport.onmessage;
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only hook
    modern.transport.onmessage = (message) => {
      if ("method" in message && message.method === "notifications/progress") {
        wire.push(`progress ${(message.params as { progress: number }).progress}`);
      } else if ("result" in message) {
        wire.push("result");
      }
      deliver?.(message);
    };
    const hold = api.hold("b.png");
    const delivered: number[] = [];
    const pending = client.callTool(
      { name: "tinify_compress", arguments: { paths: [a, b], output_dir: out } },
      { onprogress: (p) => delivered.push(p.progress) },
    );
    // While b.png is held, a.png's progress reaches onprogress: the token is the call's.
    await until(() => delivered.length > 0, 10_000, "progress while b.png is held");
    expect(delivered).toEqual([1]);
    hold.release();
    const res = (await pending) as CallToolResult;
    expect(wire).toEqual(["progress 1", "progress 2", "result"]);
    expect(res.isError).toBeUndefined();
    expect(report(res)).toMatchObject({ status: "done", totals: { compressed: 2 } });
    expect(text(res)).toStartWith(`Job ${report(res).job_id} is done: 2 of 2 images compressed.`);
    expect(isResult(join(out, "a.png"), "a.png")).toBe(true);

    const unknown = await call(client, "tinify_status", { job_id: "nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.structuredContent).toBeUndefined();
    expect(text(unknown)).toStartWith("unknown-job: ");

    // A client that offers only the 2025 handshake still gets 2025-11-25.
    const legacy = await s.connect();
    expect(legacy.client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
  });

  test("an SDK v1 client gets error results as errors, and reports whole", async () => {
    const { entry } = e2e();
    const s = sandbox();
    const a = writeImage(s.path("photos", "a.png"));
    const v1 = await connectV1(entry, s.options({ TINIFY_API_KEY: undefined }));
    const callV1 = async (name: string, args: Record<string, unknown> = {}) =>
      (await v1.callTool({ name, arguments: args })) as CallToolResult;
    try {
      // It checks structuredContent against the output schema even on an error result.
      for (const [name, args, code] of [
        ["tinify_status", { job_id: "nope" }, "unknown-job"],
        [
          "tinify_compress",
          { paths: ["photos/a.png"], output_dir: s.path("out") },
          "relative-path",
        ],
        ["tinify_account", {}, "no-key"],
      ] as const) {
        const res = await callV1(name, args);
        expect(res.isError).toBe(true);
        expect(text(res)).toStartWith(`${code}: `);
      }
      // A job that fails is a report with its error, which matches the schema.
      const noKey = await callV1("tinify_compress_in_place", { paths: [a] });
      expect(noKey.isError).toBe(true);
      expect(report(noKey)).toMatchObject({ status: "failed", error: { code: "no-key" } });
      const dry = await callV1("tinify_compress", {
        paths: [a],
        output_dir: s.path("out"),
        dry_run: true,
      });
      expect(dry.isError).toBeFalsy();
      expect(report(dry)).toMatchObject({ status: "done", dry_run: true });
    } finally {
      await v1.close();
    }
  });

  test("starts without a key, lists tools; compress says how to set up a key; dry run works", async () => {
    const { api } = e2e();
    const s = sandbox();
    const a = writeImage(s.path("photos", "a.png"));
    const original = readFileSync(a);
    const { client } = await s.connect({ TINIFY_API_KEY: undefined });

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).toSorted()).toEqual(TOOLS);

    const res = await call(client, "tinify_compress_in_place", { paths: [a] });
    expect(res.isError).toBe(true);
    expect(report(res)).toMatchObject({ status: "failed", error: { code: "no-key" } });
    for (const how of ["https://tinypng.com/developers", "TINIFY_API_KEY", "tinify config"]) {
      expect(text(res)).toContain(how);
    }
    const account = await call(client, "tinify_account");
    expect(account.isError).toBe(true);
    expect(text(account)).toStartWith("no-key: ");

    const dry = await call(client, "tinify_compress_in_place", { paths: [a], dry_run: true });
    expect(dry.isError).toBeFalsy();
    expect(report(dry)).toMatchObject({ status: "done", dry_run: true });
    expect(report(dry).results.map((r) => r.path)).toEqual([a]);
    expect(api.requests).toHaveLength(0);
    expect(readFileSync(a)).toEqual(original);
  });

  test("the same image tree gives the same files as the CLI", async () => {
    const { api, cli } = e2e();
    const tree: Tree = {
      "a.png": image(),
      "sub/b.jpg": image(),
      "sub/deeper/c.webp": image(),
      "sub/d.avif": image(),
      "sub/notes.txt": { kind: "file", text: "notes" },
      empty: { kind: "dir" },
    };
    const viaCli = sandbox();
    const viaServer = sandbox();
    for (const s of [viaCli, viaServer]) {
      buildTree(s.path("photos"), tree);
      buildTree(s.path("in place"), tree);
    }

    const run = async (args: string[]) => {
      const result = await runCli(cli, args, {
        cwd: viaCli.work,
        home: viaCli.home,
        env: {
          TINIFY_API_ENDPOINT: api.url,
          NODE_EXTRA_CA_CERTS: CERT_PATH,
          TINIFY_API_KEY: ACCEPTED_KEY,
        },
      });
      expect(result).toMatchObject({ code: 0 });
    };
    await run([
      viaCli.path("photos"),
      `--output=${viaCli.path("out")}`,
      "--convert=webp",
      "--resize=100x80",
    ]);
    await run([viaCli.path("in place")]);

    const { client } = await viaServer.connect();
    const converted = await call(client, "tinify_compress", {
      paths: [viaServer.path("photos")],
      output_dir: viaServer.path("out"),
      convert: "webp",
      resize: { width: 100, height: 80 },
    });
    expect(report(converted)).toMatchObject({ status: "done", totals: { compressed: 4 } });
    const inPlace = await call(client, "tinify_compress_in_place", {
      paths: [viaServer.path("in place")],
    });
    expect(report(inPlace)).toMatchObject({ status: "done", totals: { compressed: 4 } });

    for (const dir of ["photos", "out", "in place"]) {
      expect(snapshot(viaServer.path(dir))).toEqual(snapshot(viaCli.path(dir)));
    }
    // Both did the work: converted and resized results, and originals replaced.
    const result = readMarker(readFileSync(viaServer.path("out", "sub", "b.webp")));
    expect(result).toMatchObject({ id: "sub/b.jpg", gen: 1, type: "image/webp" });
    expect(result?.resize).toMatchObject({ width: 100, height: 80 });
    const replaced = viaServer.path("in place", "sub", "deeper", "c.webp");
    expect(isResult(replaced, "sub/deeper/c.webp")).toBe(true);
  });

  test("a held upload: the call returns job_id at the wait; after release, tinify_status has the result", async () => {
    const { api } = e2e();
    const s = sandbox();
    const files = ["a.png", "b.png"].map((name) => writeImage(s.path("photos", name)));
    const hold = api.hold("a.png");
    const { client } = await s.connect({ TINIFY_MCP_WAIT_SECONDS: "0.5" });

    const started = Date.now();
    const first = report(
      await call(client, "tinify_compress", { paths: files, output_dir: s.path("out") }),
    );
    expect(Date.now() - started).toBeGreaterThanOrEqual(450);
    expect(first.status).toBe("running");
    expect(first.job_id).toMatch(/^[0-9a-f]{8}$/);
    await hold.arrived;
    expect(existsSync(s.path("out", "a.png"))).toBe(false);

    hold.release();
    // Each status call waits half a second at most: ask again until the job has ended.
    const reports = [first];
    let last = first;
    while (last.status === "running") {
      last = report(
        await call(client, "tinify_status", { job_id: first.job_id, after: last.next_after }),
      );
      reports.push(last);
    }
    expect(last.status).toBe("done");
    // Every image once, across the reports.
    expect(reports.flatMap((r) => r.results.map((x) => x.path)).toSorted()).toEqual(files);
    expect(isResult(s.path("out", "a.png"), "a.png")).toBe(true);
  }, 30_000);

  test("an upload never answered fails at its deadline and the queue moves on", async () => {
    const { api } = e2e();
    const s = sandbox();
    const stuck = writeImage(s.path("stuck.png"));
    const next = writeImage(s.path("next.png"));
    // Never released: the fake keeps it until the next test.
    const hold = api.hold("stuck.png");
    const { client } = await s.connect({ TINIFY_MCP_IMAGE_TIMEOUT_SECONDS: "1" });

    const started = Date.now();
    const first = call(client, "tinify_compress", {
      paths: [stuck],
      output_dir: s.path("out"),
    }).then((res) => ({ report: report(res), after: Date.now() - started }));
    await hold.arrived;
    // Queued behind the stuck job: it runs once that job has given up on its image.
    const second = report(
      await call(client, "tinify_compress", { paths: [next], output_dir: s.path("out") }),
    );
    const stuckJob = await first;

    expect(stuckJob.report.status).toBe("done");
    expect(stuckJob.report.failures).toEqual([
      { path: stuck, message: "timed out; it may have used a credit", n: 1 },
    ]);
    expect(stuckJob.after).toBeGreaterThanOrEqual(950);
    expect(second.status).toBe("done");
    expect(second.results.map((r) => r.path)).toEqual([next]);
    expect(api.uploads().map((r) => r.inputId)).toEqual(["stuck.png", "next.png"]);
    expect(isResult(s.path("out", "next.png"), "next.png")).toBe(true);
    expect(existsSync(s.path("out", "stuck.png"))).toBe(false);
  }, 30_000);

  /**
   * Starts an in-place job of a.png and b.png with both uploads held by the fake, and
   * returns once both have arrived. The server is stopped after the test, whatever happens;
   * the fake lets go of the uploads at the next test.
   */
  async function heldInPlace() {
    const { api, entry } = e2e();
    const s = sandbox();
    const photos = s.path("photos");
    buildTree(photos, { "a.png": image(), "b.png": image() });
    const before = snapshot(s.work);
    const holds = [api.hold("a.png"), api.hold("b.png")];
    let arrived = 0;
    for (const h of holds) void h.arrived.then(() => arrived++);
    const server = startServer(entry, s.options());
    for (const message of INITIALIZE) await server.request(message);
    // Not awaited: the call waits for its job, which waits for the fake.
    server.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "tinify_compress_in_place", arguments: { paths: [photos] } },
    });
    await until(() => arrived === holds.length, 10_000, "both uploads at the fake");
    const release = () => {
      for (const h of holds) h.release();
    };
    return { s, before, release, server, proc: server.proc };
  }

  test("closing the server's input with an upload held: it exits within 4 s, the original intact, no stray files", async () => {
    const { s, before, release, server, proc } = await heldInPlace();
    proc.stdin.end();
    expect(await endsWithin(proc, 4000)).toBe(true);
    expect(proc.exitCode).toBe(0);
    // Answering now writes nothing: the server is gone.
    release();
    expect(snapshot(s.work)).toEqual(before);
    await server.closed;
    expect(server.stderr()).toBe("");
  }, 30_000);

  // Windows has no signals to send another process.
  test.skipIf(IS_WINDOWS)(
    "SIGTERM with an upload held: it exits within 4 s, the original intact, no stray files",
    async () => {
      const { s, before, release, proc } = await heldInPlace();
      proc.kill("SIGTERM");
      expect(await endsWithin(proc, 4000)).toBe(true);
      // It ended itself, rather than being killed by the signal.
      expect(proc.exitCode).toBe(0);
      release();
      expect(snapshot(s.work)).toEqual(before);
    },
    30_000,
  );

  test("started in an unrelated folder: results and messages carry full paths", async () => {
    const s = sandbox();
    const photos = s.path("photos");
    // c.png and c.jpg both convert to c.webp: the second is refused, naming the first.
    buildTree(photos, { "a.png": image(), "c.png": image(), "c.jpg": image() });
    const notes = s.path("notes.txt");
    writeFileSync(notes, "notes");
    const out = s.path("out");
    // As some desktop apps start it: in the root folder. Every path is below it, so a path
    // shown from the working folder would look plausible, only without its root.
    const { client } = await s.connect({}, parse(s.work).root);

    const res = await call(client, "tinify_compress", {
      paths: [photos, notes],
      output_dir: out,
      convert: "webp",
    });
    const r = report(res);
    expect(r.status).toBe("done");
    expect(r.results).toHaveLength(2);
    for (const x of r.results) {
      expect(isAbsolute(x.path)).toBe(true);
      expect(isAbsolute(x.output_path ?? "")).toBe(true);
    }
    expect(r.failures).toHaveLength(1);
    const [collision] = r.failures;
    expect(isAbsolute(collision?.path ?? "")).toBe(true);
    // photos and notes.txt share the sandbox, so the results keep the photos folder.
    expect(collision?.message).toStartWith(`output collision: ${join(out, "photos", "c.webp")} `);
    expect(collision?.message).toContain(` ${join(photos, "c.")}`);
    expect(r.warnings).toEqual([`unsupported format: ${notes}`]);
    // The text's lines are cut at 100 characters: the path comes first.
    expect(text(res)).toContain(`- ${collision?.path}: `);

    // Core's own message about a folder it can't read, which shows paths from the working
    // folder unless the server says otherwise. Not on Windows, where a folder can't simply
    // be made unreadable, nor as root, who reads it anyway.
    if (IS_WINDOWS || IS_ROOT) return;
    const locked = s.path("locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const none = report(
        await call(client, "tinify_compress", { paths: [locked], output_dir: out }),
      );
      expect(none.error?.code).toBe("no-images");
      expect(none.warnings).toHaveLength(1);
      expect(none.warnings[0]).toStartWith(`${locked}: can't read`);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("tinify_account against the fake: works, count, source", async () => {
    const { api } = e2e();
    const s = sandbox();
    const a = writeImage(s.path("a.png"));
    const { client } = await s.connect();
    const compressed = await call(client, "tinify_compress", {
      paths: [a],
      output_dir: s.path("out"),
    });
    expect(report(compressed).status).toBe("done");

    const account = await call(client, "tinify_account");
    expect(account.isError).toBeFalsy();
    expect(account.structuredContent as unknown as AccountReport).toMatchObject({
      key_works: true,
      key_source: "TINIFY_API_KEY",
      compressions_this_month: 1,
    });
    expect(text(account)).toStartWith("The key works.");

    // From the config file, the way `tinify config --key` saves it.
    mkdirSync(join(s.home, ".config", "tinify"), { recursive: true });
    writeFileSync(
      join(s.home, ".config", "tinify", "config.json"),
      JSON.stringify({ api_key: REJECTED_KEY }),
    );
    const other = await s.connect({ TINIFY_API_KEY: undefined });
    const rejected = await call(other.client, "tinify_account");
    expect(rejected.structuredContent as unknown as AccountReport).toMatchObject({
      key_works: false,
      key_source: "~/.config/tinify/config.json",
    });
    expect(api.requests.at(-1)).toMatchObject({ path: "/keys", bodySize: 0, key: REJECTED_KEY });

    // As a desktop extension host passes a key setting it couldn't fill: that is no key.
    const unfilled = await s.connect({ TINIFY_API_KEY: "${user_config.api_key}" });
    const fromConfig = await call(unfilled.client, "tinify_account");
    expect(fromConfig.structuredContent as unknown as AccountReport).toMatchObject({
      key_source: "~/.config/tinify/config.json",
    });
    expect(api.requests.at(-1)).toMatchObject({ key: REJECTED_KEY });
  });

  test("the user agent is TinifyMCP/<version>", async () => {
    const { api } = e2e();
    const s = sandbox();
    const a = writeImage(s.path("a.png"));
    const { client } = await s.connect();
    expect(client.getServerVersion()).toMatchObject({ name: "tinify", version: pkg.version });

    const compressed = await call(client, "tinify_compress", {
      paths: [a],
      output_dir: s.path("out"),
    });
    expect(report(compressed).status).toBe("done");
    await call(client, "tinify_account");

    // The key check, the upload and the result, through the Tinify client, which adds the
    // app's name to its own; then tinify_account's own request.
    const agents = api.requests.map((r) => r.userAgent);
    expect(agents.length).toBeGreaterThanOrEqual(4);
    for (const agent of agents.slice(0, -1)) {
      expect(agent).toStartWith("Tinify/");
      expect(agent).toEndWith(` TinifyMCP/${pkg.version}`);
    }
    expect(agents.at(-1)).toBe(`TinifyMCP/${pkg.version}`);
  });
});

test("the packed .mcpb holds manifest.json, its icon and the bundled server", () => {
  const names = zipEntries(builtMcpb());
  expect(names).toContain("manifest.json");
  expect(names).toContain("icon.png");
  expect(names).toContain("server/index.mjs");
}, 300_000);
