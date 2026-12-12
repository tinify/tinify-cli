import { beforeEach, describe, expect, test } from "bun:test";

import type { ResolvedFile } from "../src/files";
import { type PrepareDeps, type PrepareRequest, prepareRun } from "../src/run";

let calls: string[];
let deps: PrepareDeps;
const file: ResolvedFile = { filePath: "/a/b.png", relativePath: "b.png" };

function request(overrides: Partial<PrepareRequest> = {}): PrepareRequest {
  return {
    inputs: ["/a"],
    output: { kind: "in-place" },
    dryRun: false,
    find: {},
    warn: () => {},
    recordWarn: () => {},
    ...overrides,
  };
}

beforeEach(() => {
  calls = [];
  deps = {
    resolveFiles: async () => {
      calls.push("resolveFiles");
      return { files: [file], failures: [] };
    },
    getApiKey: async () => {
      calls.push("getApiKey");
      return "key";
    },
    setTinifyKey: () => {
      calls.push("setTinifyKey");
    },
    validateKey: async () => {
      calls.push("validateKey");
    },
    loadRecord: async () => {
      calls.push("loadRecord");
      return {} as never;
    },
  };
});

describe("prepareRun", () => {
  test("finds images, then sets and checks the key, then loads the record", async () => {
    const prepared = await prepareRun(request(), deps);
    expect(calls).toEqual([
      "resolveFiles",
      "getApiKey",
      "setTinifyKey",
      "validateKey",
      "loadRecord",
    ]);
    expect(prepared.files).toEqual([file]);
    expect(prepared.failures).toEqual([]);
    expect(prepared.outside).toEqual([]);
    expect(prepared.record).toBeDefined();
  });

  test("a dry run touches no key", async () => {
    await prepareRun(request({ dryRun: true }), deps);
    expect(calls).toEqual(["resolveFiles", "loadRecord"]);
  });

  test("S3 output loads no record", async () => {
    const prepared = await prepareRun(
      request({ output: { kind: "s3", bucket: "b", prefix: "p/" } as never }),
      deps,
    );
    expect(prepared.record).toBeUndefined();
    expect(calls).not.toContain("loadRecord");
  });

  test("a failed key check stops before the record", async () => {
    deps.validateKey = async () => {
      throw new Error("bad key");
    };
    await expect(prepareRun(request(), deps)).rejects.toThrow("bad key");
    expect(calls).not.toContain("loadRecord");
  });

  test("passes the outside list through", async () => {
    deps.resolveFiles = async () => ({ files: [], failures: [], outside: ["/x/link.png"] });
    expect((await prepareRun(request(), deps)).outside).toEqual(["/x/link.png"]);
  });
});
