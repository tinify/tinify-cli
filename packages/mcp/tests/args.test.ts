import { expect, test } from "bun:test";
import { resolve, sep } from "node:path";

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";

import {
  compressInPlaceSchema,
  compressInPlaceShape,
  compressParams,
  compressSchema,
  compressShape,
  statusSchema,
  stopSchema,
} from "../src/args";
import { ToolError } from "../src/errors";

function refusal(tool: "tinify_compress" | "tinify_compress_in_place", args: unknown): ToolError {
  try {
    compressParams(tool, args);
  } catch (err) {
    expect(err).toBeInstanceOf(ToolError);
    return err as ToolError;
  }
  throw new Error("expected compressParams to throw");
}

test.each([
  ["paths as a string", { paths: resolve("/a.png"), output_dir: resolve("/out") }, "paths"],
  ["empty paths", { paths: [], output_dir: resolve("/out") }, "paths"],
  ["relative path in paths", { paths: ["a.png"], output_dir: resolve("/out") }, "paths"],
  ["relative output_dir", { paths: [resolve("/a.png")], output_dir: "out" }, "output_dir"],
  ["no output_dir, no convert", { paths: [resolve("/a.png")] }, "output_dir"],
  ["best without output_dir", { paths: [resolve("/a.png")], convert: "best" }, "output_dir"],
  [
    "unknown convert",
    { paths: [resolve("/a.png")], output_dir: resolve("/o"), convert: "gif" },
    "convert",
  ],
  [
    "width 0",
    { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: { width: 0 } },
    "resize",
  ],
  [
    "fractional width",
    { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: { width: 1.5 } },
    "resize",
  ],
  ["empty resize", { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: {} }, "resize"],
  [
    "scale with both",
    {
      paths: [resolve("/a.png")],
      output_dir: resolve("/o"),
      resize: { method: "scale", width: 1, height: 1 },
    },
    "resize",
  ],
  [
    "fit with one",
    { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: { method: "fit", width: 1 } },
    "resize",
  ],
  [
    "unknown method",
    { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: { method: "zoom", width: 1 } },
    "resize.method",
  ],
])("tinify_compress refuses %s, naming %s", (_, args, param) => {
  const err = refusal("tinify_compress", args);
  expect(err.message.startsWith(param)).toBe(true);
  expect(err.message).not.toContain("--");
  expect(["relative-path", "invalid-arguments"]).toContain(err.code);
});

test("resize.width is named by its dotted path", () => {
  const err = refusal("tinify_compress", {
    paths: [resolve("/a.png")],
    output_dir: resolve("/o"),
    resize: { width: 0 },
  });
  expect(err.code).toBe("invalid-arguments");
  expect(err.message.startsWith("resize.width")).toBe(true);
});

test("a relative path has code relative-path", () => {
  expect(refusal("tinify_compress", { paths: ["a.png"], output_dir: resolve("/o") }).code).toBe(
    "relative-path",
  );
});

test("convert webp without output_dir is fine; defaults: include_hidden, recompress, dry_run false", () => {
  for (const convert of ["webp", "avif", "jxl", "jpeg"] as const) {
    const p = compressParams("tinify_compress", { paths: [resolve("/a.png")], convert });
    expect(p).toEqual({
      tool: "tinify_compress",
      paths: [resolve("/a.png")],
      convert,
      include_hidden: false,
      recompress: false,
      dry_run: false,
    });
  }
});

test("paths and output_dir become full paths", () => {
  const p = compressParams("tinify_compress", {
    paths: [`${resolve("/a")}${sep}b${sep}..${sep}c.png`, "~/x"],
    output_dir: "~/out",
    include_hidden: true,
  });
  expect(p.paths[0]).toBe(resolve("/a/c.png"));
  expect(p.paths[1]).not.toContain("~");
  expect(p.output_dir).not.toContain("~");
  expect(p.include_hidden).toBe(true);
});

test("a resize with no width or height is refused", () => {
  const args = { paths: [resolve("/a.png")], output_dir: resolve("/o"), resize: {} };
  expect(refusal("tinify_compress", args).message).toBe("resize needs a width, a height, or both");
});

test("resize defaults: fit for two dimensions, scale for one", () => {
  const base = { paths: [resolve("/a.png")], output_dir: resolve("/o") };
  expect(
    compressParams("tinify_compress", { ...base, resize: { width: 4, height: 3 } }).resize,
  ).toEqual({
    method: "fit",
    width: 4,
    height: 3,
  });
  expect(compressParams("tinify_compress", { ...base, resize: { width: 4 } }).resize).toEqual({
    method: "scale",
    width: 4,
  });
  expect(compressParams("tinify_compress", { ...base, resize: { height: 3 } }).resize).toEqual({
    method: "scale",
    height: 3,
  });
  expect(
    compressParams("tinify_compress", {
      ...base,
      resize: { method: "cover", width: 4, height: 3 },
    }).resize,
  ).toEqual({ method: "cover", width: 4, height: 3 });
});

test("convert's description: only a fixed format goes next to the original; best needs output_dir", () => {
  expect(compressShape.convert.description).toBe(
    "Convert to this format: best (smallest of the formats), webp, avif, jxl or jpeg. With webp, avif, jxl or jpeg and no output_dir, the result goes next to the original under the new extension; best needs an output_dir other than the images' own folder.",
  );
});

test("tinify_compress_in_place has no convert or output_dir", () => {
  expect(Object.keys(compressInPlaceShape)).not.toContain("convert");
  expect(Object.keys(compressInPlaceShape)).not.toContain("output_dir");
  expect(compressParams("tinify_compress_in_place", { paths: [resolve("/a.png")] })).toEqual({
    tool: "tinify_compress_in_place",
    paths: [resolve("/a.png")],
    include_hidden: false,
    recompress: false,
    dry_run: false,
  });
  const err = refusal("tinify_compress_in_place", { paths: [] });
  expect(err.message.startsWith("paths")).toBe(true);
});

test.each([
  ["output_dir", { paths: [resolve("/a.png")], output_dir: resolve("/out") }],
  ["convert", { paths: [resolve("/a.png")], convert: "webp" }],
])("tinify_compress_in_place refuses %s, saying it replaces originals", (key, args) => {
  const err = refusal("tinify_compress_in_place", args);
  expect(err.code).toBe("invalid-arguments");
  expect(err.message.startsWith(key)).toBe(true);
  expect(err.message).toContain("replaces the originals");
  expect(err.message).toContain("tinify_compress ");
  expect(err.message).not.toContain("--");
});

test("an unknown argument is refused, naming it", () => {
  const err = refusal("tinify_compress", {
    paths: [resolve("/a.png")],
    output_dir: resolve("/o"),
    foo: 1,
  });
  expect(err.code).toBe("invalid-arguments");
  expect(err.message.startsWith("foo")).toBe(true);
  const nested = refusal("tinify_compress", {
    paths: [resolve("/a.png")],
    output_dir: resolve("/o"),
    resize: { width: 1, bar: 2 },
  });
  expect(nested.message.startsWith("resize.bar")).toBe(true);
});

test("a non-string in paths is refused, naming paths.0", () => {
  const err = refusal("tinify_compress", { paths: [1], output_dir: resolve("/o") });
  expect(err.code).toBe("invalid-arguments");
  expect(err.message.startsWith("paths.0")).toBe(true);
});

test("a relative path on tinify_compress_in_place is refused, naming paths", () => {
  const err = refusal("tinify_compress_in_place", { paths: ["a.png"] });
  expect(err.code).toBe("relative-path");
  expect(err.message.startsWith("paths")).toBe(true);
});

test("the shapes register with the SDK and list the expected properties", async () => {
  const server = new McpServer({ name: "t", version: "0" });
  const seen: string[][] = [];
  let reached = 0;
  server.registerTool("tinify_compress", { inputSchema: compressSchema }, (args) => {
    const paths: string[] = args.paths;
    seen.push(paths);
    return { content: [] };
  });
  server.registerTool(
    "tinify_compress_in_place",
    { inputSchema: compressInPlaceSchema },
    (args) => {
      const paths: string[] = args.paths;
      seen.push(paths);
      reached++;
      return { content: [] };
    },
  );
  server.registerTool("tinify_status", { inputSchema: statusSchema }, (args) => {
    const after: number = args.after;
    const id: string | undefined = args.job_id;
    seen.push([String(after), String(id)]);
    return { content: [] };
  });
  server.registerTool("tinify_stop", { inputSchema: stopSchema }, (args) => {
    const id: string | undefined = args.job_id;
    seen.push([String(id)]);
    return { content: [] };
  });

  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const { tools } = await client.listTools();
  const props = (name: string) =>
    Object.keys(tools.find((t) => t.name === name)?.inputSchema.properties ?? {}).toSorted();
  expect(props("tinify_compress")).toEqual(
    [
      "convert",
      "dry_run",
      "include_hidden",
      "output_dir",
      "paths",
      "recompress",
      "resize",
    ].toSorted(),
  );
  expect(props("tinify_compress_in_place")).toEqual(
    ["dry_run", "include_hidden", "paths", "recompress", "resize"].toSorted(),
  );
  expect(props("tinify_status")).toEqual(["after", "job_id"]);
  expect(props("tinify_stop")).toEqual(["job_id"]);
  expect(tools.find((t) => t.name === "tinify_stop")?.inputSchema.required ?? []).toEqual([]);
  for (const t of tools) {
    for (const prop of Object.values(t.inputSchema.properties ?? {})) {
      expect((prop as { description?: string }).description).toBeTruthy();
    }
  }
  for (const t of tools) expect(t.inputSchema.additionalProperties).toBe(false);

  let refused = false;
  try {
    const res = await client.callTool({
      name: "tinify_compress_in_place",
      arguments: { paths: [resolve("/a.png")], output_dir: resolve("/out") },
    });
    refused = res.isError === true;
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
  expect(reached).toBe(0);
  await client.close();
});

test("without output_dir, the refusal fits the convert asked for", () => {
  expect(refusal("tinify_compress", { paths: [resolve("/a.png")], convert: "best" }).message).toBe(
    "output_dir is required when convert is best; the result's name is only known after the upload",
  );
  expect(refusal("tinify_compress", { paths: [resolve("/a.png")] }).message).toBe(
    "output_dir is required unless convert is webp, avif, jxl or jpeg; use tinify_compress_in_place to replace the originals",
  );
});
