/**
 * `--output=s3://bucket/key`: each image is uploaded and the API is asked to store the
 * result in S3. The first image goes alone until one store succeeds.
 */
import { describe, expect, test } from "bun:test";

import type { FakeRequest } from "./fake-api";
import { BUILDS, parseReport } from "./harness";
import { writeImage } from "./images";
import { checkedRun, knownBug, setupOnce } from "./known-bug";
import { useE2E } from "./setup";
import { buildTree, image } from "./trees";

const AWS = {
  AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "secret",
  AWS_REGION: "eu-west-1",
};
const storePath = (r: FakeRequest) => (r.json as { store: { path: string } }).store.path;

describe.each(BUILDS)("%s", (build) => {
  const e = useE2E(build);

  test("each image is stored under the folder key, subfolders with forward slashes", async () => {
    const s = e().sandbox();
    buildTree(s.path("photos"), { "a.png": image(), "sub/b.png": image() });
    const { code, stdout } = await s.tinify([s.path("photos"), "--output=s3://bucket/x/"], AWS);
    expect(code).toBe(0);
    expect(e().api.stores().map(storePath).toSorted()).toEqual([
      "bucket/x/a.png",
      "bucket/x/sub/b.png",
    ]);
    expect((e().api.stores()[0]!.json as { store: object }).store).toMatchObject({
      service: "s3",
      aws_access_key_id: "AKIDEXAMPLE",
      aws_secret_access_key: "secret",
      region: "eu-west-1",
    });
    expect(
      parseReport(stdout)
        .results.map((r) => r.outputPath)
        .toSorted(),
    ).toEqual(["s3://bucket/x/a.png", "s3://bucket/x/sub/b.png"]);
  });

  test("--convert=webp: the key ends in .webp and the store asks for the conversion", async () => {
    const s = e().sandbox();
    await s.tinify([writeImage(s.path("a.png")), "--output=s3://bucket/x/", "--convert=webp"], AWS);
    const [store] = e().api.stores();
    expect(storePath(store!)).toBe("bucket/x/a.webp");
    expect(store!.json).toMatchObject({ convert: { type: "image/webp" } });
  });

  test("an exact key takes one file", async () => {
    const s = e().sandbox();
    expect(
      (await s.tinify([writeImage(s.path("a.png")), "--output=s3://bucket/hero.png"], AWS)).code,
    ).toBe(0);
    expect(e().api.stores().map(storePath)).toEqual(["bucket/hero.png"]);
  });

  test("uploads go one at a time until the first is stored", async () => {
    const s = e().sandbox();
    const { api } = e();
    const files = ["a.png", "b.png", "c.png"].map((n) => writeImage(s.path(n)));
    const hold = api.hold("a.png");
    const run = s.tinify([...files, "--output=s3://bucket/x/"], AWS);
    await hold.arrived;
    const early = await api
      .waitFor((r) => r.inputId === "b.png", 1000)
      .then(
        () => true,
        () => false,
      );
    hold.release();
    expect((await run).code).toBe(0);
    expect(early).toBe(false);
    const firstStore = api.requests.findIndex(
      (r) => r.inputId === "a.png" && api.stores().includes(r),
    );
    const bUpload = api.requests.findIndex((r) => r.inputId === "b.png");
    expect(bUpload).toBeGreaterThan(firstStore);
  });

  test("the first store refused: the run stops, naming both causes", async () => {
    const s = e().sandbox();
    e().api.fail("store", "a.png", { status: 400 }, "every");
    const files = ["a.png", "b.png"].map((n) => writeImage(s.path(n)));
    const { code, stdout, stderr } = await s.tinify([...files, "--output=s3://bucket/x/"], AWS);
    expect(code).toBe(1);
    const { results, failures = [] } = parseReport(stdout);
    expect(results).toEqual([]);
    expect(failures[0]).toMatchObject({
      path: files[0],
      message: expect.stringContaining("AWS S3"),
    });
    expect(failures[1]?.message).toStartWith("not processed: first S3 upload failed");
    expect(stderr).toContain("1 file(s) not processed");
    expect(
      e()
        .api.uploads()
        .map((r) => r.inputId),
    ).toEqual(["a.png"]);
  });

  test("a store refused after one succeeded fails only that image", async () => {
    const s = e().sandbox();
    e().api.fail("store", "b.png", { status: 400 }, "every");
    const files = ["a.png", "b.png", "c.png"].map((n) => writeImage(s.path(n)));
    const { code, stdout } = await s.tinify([...files, "--output=s3://bucket/x/"], AWS);
    expect(code).toBe(1);
    const { results, failures } = parseReport(stdout);
    expect(results.map((r) => r.relativePath)).toEqual(["a.png", "c.png"]);
    expect(failures?.map((f) => f.path)).toEqual([files[1]!]);
  });

  describe("a non-ASCII key", () => {
    const setup = setupOnce(async () => {
      const s = e().sandbox();
      checkedRun(await s.tinify([writeImage(s.path("café.png")), "--output=s3://bucket/x/"], AWS), {
        codes: [0, 1],
        known: /./,
      });
      return { paths: e().api.stores().map(storePath) };
    });
    knownBug(
      "tinify-nodejs sends Content-Length in UTF-16 code units",
      ["linux", "darwin", "win32"],
      "reaches the API whole",
      () => {
        const v = setup.get();
        if (!v) return;
        expect(v.paths).toEqual(["bucket/x/café.png"]);
      },
    );
  });
});
