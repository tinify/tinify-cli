/**
 * The fake Tinify API itself, driven with fetch. Not through the tinify client: other
 * test files mock.module("tinify") for the whole run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ACCEPTED_KEY, CERT_PATH, type FakeApi, startFakeApi } from "./fake-api";
import { readMarker, sniff, testImage } from "./images";

let api: FakeApi;
const ca = readFileSync(CERT_PATH, "utf8");

beforeAll(async () => {
  api = await startFakeApi();
});
afterAll(() => api.close());
beforeEach(() => api.reset());

function request(
  path: string,
  init: { method?: string; body?: string | Uint8Array; json?: unknown } = {},
) {
  const url = path.startsWith("https://") ? path : api.url + path;
  const headers: Record<string, string> = {
    Authorization: `Basic ${btoa(`api:${ACCEPTED_KEY}`)}`,
  };
  let body = init.body;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  return fetch(url, { method: init.method ?? "POST", headers, body, tls: { ca } });
}

const upload = (body: string | Uint8Array) => request("/shrink", { body });

async function bytes(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

describe("the fake Tinify API", () => {
  test("uploading an image answers 201 with a Location and the input's type", async () => {
    const res = await upload(testImage("png", "a"));
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toStartWith(`${api.url}/output/`);
    const json = (await res.json()) as { input: unknown };
    expect(json.input).toEqual({ size: 4096, type: "image/png" });
  });

  test("a body that isn't an image gets 415", async () => {
    const res = await upload("hello");
    expect(res.status).toBe(415);
    expect(((await res.json()) as { error: string }).error).toBe("UnsupportedMediaType");
  });

  test("GET the result: same type, half the size, marker gen 1", async () => {
    const location = (await upload(testImage("png", "a"))).headers.get("location")!;
    const res = await request(location, { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-length")).toBe("2048");
    expect(res.headers.get("image-width")).toBe("800");
    expect(res.headers.get("image-height")).toBe("600");
    const body = await bytes(res);
    expect(readMarker(body)).toEqual({ id: "a", gen: 1, type: "image/png" });
    expect(sniff(body)).toBe("png");
  });

  test("POST the result with convert and resize", async () => {
    const location = (await upload(testImage("png", "a"))).headers.get("location")!;
    const resize = { method: "fit", width: 100, height: 50 };
    const res = await request(location, { json: { convert: { type: "image/avif" }, resize } });
    expect(res.headers.get("content-type")).toBe("image/avif");
    expect(res.headers.get("image-width")).toBe("100");
    expect(res.headers.get("image-height")).toBe("50");
    const body = await bytes(res);
    expect(sniff(body)).toBe("avif");
    expect(readMarker(body)?.resize).toEqual(resize);
  });

  test("convert */* picks WebP", async () => {
    const location = (await upload(testImage("png", "a"))).headers.get("location")!;
    const res = await request(location, { json: { convert: { type: "*/*" } } });
    expect(res.headers.get("content-type")).toBe("image/webp");
  });

  test("a result can be uploaded again", async () => {
    const first = (await upload(testImage("jpeg", "a"))).headers.get("location")!;
    const result = await bytes(await request(first, { method: "GET" }));
    const again = await upload(result);
    expect(again.status).toBe(201);
    const second = await request(again.headers.get("location")!, { method: "GET" });
    expect(readMarker(await bytes(second))?.gen).toBe(2);
  });

  test('fail(…, "first") fails once, "every" fails each time', async () => {
    api.fail("upload", "a", { status: 503 }, "first");
    expect((await upload(testImage("png", "a"))).status).toBe(503);
    expect((await upload(testImage("png", "a"))).status).toBe(201);

    api.fail("upload", "a", { status: 503 }, "every");
    expect((await upload(testImage("png", "a"))).status).toBe(503);
    expect((await upload(testImage("png", "a"))).status).toBe(503);
  });

  test("a failure on the result leaves the upload alone", async () => {
    api.fail("result", "a", { status: 500 }, "every");
    const res = await upload(testImage("png", "a"));
    expect(res.status).toBe(201);
    expect((await request(res.headers.get("location")!, { method: "GET" })).status).toBe(500);
  });

  test("drop closes the connection", async () => {
    api.fail("upload", "a", { drop: true }, "every");
    await expect(upload(testImage("png", "a"))).rejects.toThrow();
  });

  test("hold waits for release", async () => {
    const hold = api.hold("a");
    let settled = false;
    const pending = upload(testImage("png", "a")).then((res) => {
      settled = true;
      return res;
    });
    await hold.arrived;
    await Bun.sleep(200);
    expect(settled).toBe(false);
    hold.release();
    expect((await pending).status).toBe(201);
  });

  test("requests are recorded", async () => {
    const location = (await upload(testImage("png", "a"))).headers.get("location")!;
    await request(location, { method: "GET" });
    expect(api.uploads()).toHaveLength(1);
    expect(api.uploads()[0]).toMatchObject({ inputId: "a", key: ACCEPTED_KEY, bodySize: 4096 });
    expect(api.requests[1]).toMatchObject({ method: "GET", inputId: "a" });
  });

  test("waitFor resolves with the first matching request, even one already made", async () => {
    await upload(testImage("png", "b"));
    expect((await api.waitFor((r) => r.inputId === "b")).path).toBe("/shrink");
  });

  test("shape larger: the result is 1000 bytes larger, and /shrink says so", async () => {
    const input = testImage("png", "a.png");
    api.shape("a.png", { larger: true });
    const res = await upload(input);
    expect(((await res.json()) as { output: { size: number } }).output.size).toBe(
      input.length + 1000,
    );
    const result = await request(res.headers.get("Location")!, { method: "GET" });
    expect((await bytes(result)).length).toBe(input.length + 1000);
  });

  test("shape noContentLength and noDimensions: the result has neither header", async () => {
    api.shape("a.png", { noContentLength: true, noDimensions: true });
    const res = await upload(testImage("png", "a.png"));
    const result = await request(res.headers.get("Location")!, { method: "GET" });
    expect(result.headers.get("content-length")).toBeNull();
    expect(result.headers.get("image-width")).toBeNull();
    expect(result.headers.get("image-height")).toBeNull();
    expect(readMarker(await bytes(result))?.gen).toBe(1);
  });

  test("shape best: convert */* gives that format", async () => {
    api.shape("a.png", { best: "jpeg" });
    const res = await upload(testImage("png", "a.png"));
    const result = await request(res.headers.get("Location")!, {
      json: { convert: { type: "*/*" } },
    });
    expect(result.headers.get("content-type")).toBe("image/jpeg");
  });

  test("a store answers 200 without a body, with dimensions, and is recorded", async () => {
    const res = await upload(testImage("png", "a.png"));
    const store = {
      service: "s3",
      aws_access_key_id: "K",
      aws_secret_access_key: "S",
      region: "r",
      path: "b/x/a.png",
    };
    const stored = await request(res.headers.get("Location")!, { json: { store } });
    expect(stored.status).toBe(200);
    expect((await bytes(stored)).length).toBe(0);
    expect(stored.headers.get("image-width")).toBe("800");
    expect(api.stores().map((r) => (r.json as { store: { path: string } }).store.path)).toEqual([
      "b/x/a.png",
    ]);
  });

  test('fail("store", ...) answers 400 naming AWS S3, and leaves downloads alone', async () => {
    api.fail("store", "a.png", { status: 400 }, "every");
    const res = await upload(testImage("png", "a.png"));
    const location = res.headers.get("Location")!;
    const stored = await request(location, { json: { store: { path: "b/a.png" } } });
    expect(stored.status).toBe(400);
    expect(((await stored.json()) as { message: string }).message).toContain("AWS S3");
    expect((await request(location, { method: "GET" })).status).toBe(200);
  });
});
