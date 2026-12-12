import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import {
  CliError,
  OutputCollisionError,
  OutputExistsError,
  OutputIsInputError,
} from "../src/errors";
import type { ResolvedFile } from "../src/files";
import {
  isS3Folder,
  OutputClaims,
  parseOutputTarget,
  resolveOutputPath,
  resolveS3Path,
  type S3Target,
} from "../src/output";

const file = (filePath: string, relativePath: string): ResolvedFile => ({ filePath, relativePath });
const s3 = (key: string): S3Target => ({ kind: "s3", bucket: "bucket", key });

describe("parseOutputTarget", () => {
  test.each([
    [undefined, { kind: "in-place" }],
    ["out", { kind: "dir", dir: "out" }],
    ["s3://bucket/path/", { kind: "s3", bucket: "bucket", key: "path/" }],
    ["s3://bucket/a/b.png", { kind: "s3", bucket: "bucket", key: "a/b.png" }],
    ["s3://bucket", { kind: "s3", bucket: "bucket", key: "" }],
  ])("%p → %o", (input, expected) => {
    expect(parseOutputTarget(input)).toEqual(expected as never);
  });

  test.each(["", "s3://", "s3:///path/"])("%p is rejected", (input) => {
    expect(() => parseOutputTarget(input)).toThrow(CliError);
  });
});

test.each(["s3://bucket/x/", "S3://bucket/x/"])("%p is S3", (input) => {
  expect(parseOutputTarget(input)).toEqual({ kind: "s3", bucket: "bucket", key: "x/" });
});

test("isS3Folder: empty key or trailing slash", () => {
  expect(isS3Folder(s3(""))).toBe(true);
  expect(isS3Folder(s3("assets/"))).toBe(true);
  expect(isS3Folder(s3("assets/logo.png"))).toBe(false);
});

describe("resolveOutputPath", () => {
  const photo = file("/abs/in/sub/photo.png", "sub/photo.png");

  test("in place, no conversion → the input itself", () => {
    expect(resolveOutputPath(photo, { kind: "in-place" })).toBe(join("/abs/in/sub", "photo.png"));
  });

  test("in place, converted → sibling with the new extension", () => {
    expect(resolveOutputPath(photo, { kind: "in-place" }, "webp")).toBe(
      join("/abs/in/sub", "photo.webp"),
    );
  });

  test("output dir keeps the relative folder structure, in full", () => {
    expect(resolveOutputPath(photo, { kind: "dir", dir: "out" })).toBe(
      resolve("out/sub/photo.png"),
    );
    expect(resolveOutputPath(photo, { kind: "dir", dir: "out" }, "avif")).toBe(
      resolve("out/sub/photo.avif"),
    );
  });

  test("top-level file in an output dir", () => {
    expect(resolveOutputPath(file("/abs/a.png", "a.png"), { kind: "dir", dir: "out" })).toBe(
      resolve("out/a.png"),
    );
  });
});

describe("resolveS3Path", () => {
  const photo = file("/abs/in/sub/photo.png", "sub/photo.png");

  test("folder key: appends the relative path", () => {
    expect(resolveS3Path(photo, s3("assets/"))).toBe("bucket/assets/sub/photo.png");
  });

  test("folder key: converting changes the key's extension", () => {
    expect(resolveS3Path(photo, s3("assets/"), "webp")).toBe("bucket/assets/sub/photo.webp");
  });

  test("bucket root", () => {
    expect(resolveS3Path(file("/abs/a.png", "a.png"), s3(""))).toBe("bucket/a.png");
  });

  test("exact key is used as given", () => {
    expect(resolveS3Path(photo, s3("hero.webp"), "avif")).toBe("bucket/hero.webp");
  });
});

describe("OutputClaims", () => {
  const a = file("/abs/a/logo.png", "logo.png");
  const b = file("/abs/b/logo.png", "logo.png");

  test("a second input claiming the same output throws, naming the first", () => {
    const claims = new OutputClaims();
    claims.claim("out/logo.png", a);
    expect(() => claims.claim("out/logo.png", b)).toThrow(OutputCollisionError);
    // The first input is named relative to the working folder, with the OS's separator.
    expect(() => claims.claim("out/logo.png", b)).toThrow(join("abs", "a", "logo.png"));
  });

  test("OutputCollisionError carries the owner's full path", () => {
    const claims = new OutputClaims();
    claims.claim("out/logo.png", a);
    const err = (() => {
      try {
        claims.claim("out/logo.png", b);
      } catch (e) {
        return e as OutputCollisionError;
      }
    })();
    expect(err?.owner).toBe(a.filePath);
  });

  test("a released claim is free for another input", () => {
    const claims = new OutputClaims();
    claims.claim("out/logo.png", a);
    claims.release("out/logo.png", a);
    expect(() => claims.claim("out/logo.png", b)).not.toThrow();
  });

  test("release leaves another input's claim, and an input's own path, alone", () => {
    const claims = new OutputClaims([a]);
    claims.claim("out/logo.png", a);
    claims.release("out/logo.png", b);
    expect(() => claims.claim("out/logo.png", b)).toThrow(OutputCollisionError);
    claims.release(a.filePath, a);
    expect(() => claims.claim(a.filePath, b)).toThrow();
  });

  test("local paths are compared after resolving", () => {
    const claims = new OutputClaims();
    claims.claim("out/logo.png", a);
    expect(() => claims.claim("./out/../out/logo.png", b)).toThrow(OutputCollisionError);
  });

  test("S3 URLs collide too", () => {
    const claims = new OutputClaims();
    claims.claim("s3://bucket/logo.png", a);
    expect(() => claims.claim("s3://bucket/logo.png", b)).toThrow(OutputCollisionError);
  });

  test("an input's own path is never another input's output", () => {
    const png = file("/abs/logo.png", "logo.png");
    const webp = file("/abs/logo.webp", "logo.webp");
    const claims = new OutputClaims([png, webp]);
    expect(() => claims.claim("/abs/logo.webp", png)).toThrow(OutputExistsError);
    expect(() => claims.claim("/abs/logo.webp", png)).toThrow(
      "/abs/logo.webp already exists; refusing to overwrite it",
    );
    claims.claim("/abs/logo.webp", webp);
    claims.claim("/abs/logo.png", png);
  });

  test("an output that is another input throws OutputIsInputError naming that input", () => {
    const claims = new OutputClaims([a, b]);
    let thrown: unknown;
    try {
      claims.claim(b.filePath, a);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(OutputIsInputError);
    expect((thrown as OutputIsInputError).input).toBe(b.filePath);
  });

  test("distinct outputs and repeat claims by the same input are fine", () => {
    const claims = new OutputClaims();
    claims.claim("out/a.png", a);
    claims.claim("out/a.png", a);
    claims.claim("out/b.png", b);
  });
});
