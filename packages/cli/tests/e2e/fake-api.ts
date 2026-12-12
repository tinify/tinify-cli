/**
 * A fake Tinify API over HTTPS, for the e2e tests. The CLI is pointed at it with
 * TINIFY_API_ENDPOINT and trusts its test certificate through NODE_EXTRA_CA_CERTS.
 *
 * It answers what tinify-nodejs asks: the key check, uploads, and results (compressed,
 * converted, resized). Results are test images (./images) whose marker says which input
 * made them, so a test can tell from the bytes on disk what happened. Tests can make it
 * fail an image's upload or result, or hold an upload's answer.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import {
  formatOf,
  headerSize,
  type ImageFormat,
  makeImage,
  type Marker,
  MEDIA_TYPE,
  readMarker,
  sniff,
} from "./images";

export const ACCEPTED_KEY = "e2e-accepted-key";
export const REJECTED_KEY = "e2e-rejected-key";

const FIXTURES = join(import.meta.dir, "fixtures");
export const CERT_PATH = join(FIXTURES, "localhost.crt");
const KEY_PATH = join(FIXTURES, "localhost.key");

const WIDTH = 800;
const HEIGHT = 600;

export interface FakeRequest {
  method: string;
  path: string;
  key: string | undefined;
  userAgent: string | undefined;
  bodySize: number;
  json: unknown;
  /** The input image's id: from the uploaded bytes, or for a result, from its upload. */
  inputId: string | undefined;
}

export type Failure = { status: 400 | 401 | 413 | 415 | 429 | 500 | 503 } | { drop: true };

export interface Hold {
  /** Resolves once the image's upload has arrived. */
  arrived: Promise<void>;
  /** Lets the fake answer it. */
  release(): void;
}

export interface ResultShape {
  /** The result is 1000 bytes larger than the upload; /shrink's output.size says so too. */
  larger?: boolean;
  /** The result is sent without Content-Length (chunked). */
  noContentLength?: boolean;
  /** The result and a store answer have no Image-Width / Image-Height. */
  noDimensions?: boolean;
  /** The format `convert: { type: "*\/*" }` gives. Default "webp". */
  best?: ImageFormat;
}

type Stage = "upload" | "result" | "store";

export interface FakeApi {
  /** https://127.0.0.1:<port> */
  readonly url: string;
  readonly requests: readonly FakeRequest[];
  /** Uploads of an image: POST /shrink with a body. */
  uploads(): FakeRequest[];
  /** Requests to /output/<id> whose JSON has `store`. */
  stores(): FakeRequest[];
  /** Fails an image's upload, result or store, on the first attempt only or on every attempt. */
  fail(stage: Stage, inputId: string, failure: Failure, attempts: "first" | "every"): void;
  /** Changes what an image's result looks like. Cleared by reset(). */
  shape(inputId: string, shape: ResultShape): void;
  /** Holds the answer to an image's upload until released. */
  hold(inputId: string): Hold;
  /** The first request, made or still to come, that matches. */
  waitFor(predicate: (r: FakeRequest) => boolean, timeoutMs?: number): Promise<FakeRequest>;
  /** Forgets requests and failures, and releases holds. */
  reset(): void;
  close(): Promise<void>;
}

const ERRORS: Record<number, [string, string]> = {
  400: ["BadRequest", "AWS S3 refused the request: Access Denied"],
  401: ["Unauthorized", "Credentials are invalid"],
  413: ["TooLarge", "File is too large"],
  415: ["UnsupportedMediaType", "File type is not supported"],
  429: ["TooManyRequests", "Your monthly limit has been exceeded"],
  500: ["InternalServerError", "Something went wrong"],
  503: ["ServiceUnavailable", "Service is temporarily unavailable"],
};

/** The key from `Authorization: Basic base64("api:<key>")`. */
function keyOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
  return decoded.startsWith("api:") ? decoded.slice(4) : undefined;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function parseJson(body: Buffer, req: IncomingMessage): unknown {
  if (!req.headers["content-type"]?.includes("application/json")) return undefined;
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}

interface Output {
  marker: Marker;
  size: number;
  type: string;
}

interface Commands {
  convert?: { type?: string | string[] };
  resize?: { method: string; width?: number; height?: number };
}

/** The result's media type: the conversion asked for (`*\/*`: the shape's `best`, WebP by default), or the input's. */
function resultType(commands: Commands, input: Output, best: ImageFormat = "webp"): string {
  const asked = commands.convert?.type;
  const type = Array.isArray(asked) ? asked[0] : asked;
  if (type === undefined) return input.type;
  return type === "*/*" ? MEDIA_TYPE[best] : type;
}

function hasStore(json: unknown): boolean {
  return typeof json === "object" && json !== null && "store" in json;
}

export async function startFakeApi(): Promise<FakeApi> {
  const requests: FakeRequest[] = [];
  const outputs = new Map<string, Output>();
  const shapes = new Map<string, ResultShape>();
  const failures: Array<{
    stage: Stage;
    inputId: string;
    failure: Failure;
    attempts: "first" | "every";
  }> = [];
  const holds = new Map<
    string,
    { arrived: () => void; released: Promise<void>; release: () => void }
  >();
  let waiters: Array<{
    predicate: (r: FakeRequest) => boolean;
    resolve: (r: FakeRequest) => void;
  }> = [];
  let url = "";

  function record(r: FakeRequest): void {
    requests.push(r);
    waiters = waiters.filter((w) => {
      if (!w.predicate(r)) return true;
      w.resolve(r);
      return false;
    });
  }

  /** The Compression-Count header: the images uploaded so far, standing in for the month's compressions. */
  const compressionCount = () =>
    String(requests.filter((x) => x.path === "/shrink" && x.bodySize > 0).length);

  /** The failure to apply now, if any; a "first" failure is used up. */
  function takeFailure(stage: Stage, inputId: string | undefined): Failure | undefined {
    const i = failures.findIndex((f) => f.stage === stage && f.inputId === inputId);
    const found = failures[i];
    if (!found) return undefined;
    if (found.attempts === "first") failures.splice(i, 1);
    return found.failure;
  }

  function sendFailure(req: IncomingMessage, res: ServerResponse, failure: Failure): void {
    if ("drop" in failure) {
      req.socket.destroy();
      return;
    }
    const [error, message] = ERRORS[failure.status]!;
    sendJson(res, failure.status, { error, message });
  }

  async function upload(req: IncomingMessage, res: ServerResponse, r: FakeRequest, body: Buffer) {
    const marker = readMarker(body);
    r.inputId = marker?.id;
    record(r);
    const hold = r.inputId === undefined ? undefined : holds.get(r.inputId);
    if (hold) {
      hold.arrived();
      await hold.released;
    }
    const failure = takeFailure("upload", r.inputId);
    if (failure) return sendFailure(req, res, failure);

    const format = sniff(body);
    if (!format || !marker) {
      return sendJson(res, 415, { error: ERRORS[415]![0], message: ERRORS[415]![1] });
    }
    const id = String(outputs.size + 1);
    const input = { marker, size: body.length, type: MEDIA_TYPE[format] };
    outputs.set(id, input);
    const location = `${url}/output/${id}`;
    const size = shapes.get(marker.id)?.larger
      ? input.size + 1000
      : Math.max(
          Math.floor(input.size / 2),
          headerSize(format, { ...marker, gen: marker.gen + 1 }),
        );
    const text = JSON.stringify({
      input: { size: input.size, type: input.type },
      output: {
        size,
        type: input.type,
        width: WIDTH,
        height: HEIGHT,
        ratio: Math.round((size / input.size) * 10000) / 10000,
        url: location,
      },
    });
    res.writeHead(201, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(text),
      Location: location,
      "Compression-Count": compressionCount(),
    });
    res.end(text);
  }

  function result(req: IncomingMessage, res: ServerResponse, r: FakeRequest, input: Output) {
    r.inputId = input.marker.id;
    record(r);
    const shape = shapes.get(r.inputId) ?? {};
    const dimensions = (commands: Commands) =>
      shape.noDimensions
        ? {}
        : {
            "Image-Width": String(commands.resize?.width ?? WIDTH),
            "Image-Height": String(commands.resize?.height ?? HEIGHT),
          };

    if (r.method === "POST" && hasStore(r.json)) {
      const failure = takeFailure("store", r.inputId);
      if (failure) return sendFailure(req, res, failure);
      const path = (r.json as { store: { path?: string } }).store.path ?? "";
      res.writeHead(200, {
        "Content-Length": 0,
        Location: `https://s3.amazonaws.com/${path}`,
        ...dimensions({}),
      });
      res.end();
      return;
    }

    const failure = takeFailure("result", r.inputId);
    if (failure) return sendFailure(req, res, failure);

    const commands = (r.json ?? {}) as Commands;
    const type = resultType(commands, input, shape.best);
    const format = formatOf(type);
    const marker: Marker = {
      id: input.marker.id,
      gen: input.marker.gen + 1,
      type,
      ...(commands.resize && { resize: commands.resize }),
    };
    const size = shape.larger
      ? input.size + 1000
      : Math.max(Math.floor(input.size / 2), headerSize(format, marker));
    const bytes = makeImage(format, marker, size);
    res.writeHead(200, {
      "Content-Type": type,
      ...(!shape.noContentLength && { "Content-Length": bytes.length }),
      ...dimensions(commands),
    });
    if (shape.noContentLength) res.write(bytes);
    res.end(shape.noContentLength ? undefined : bytes);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const r: FakeRequest = {
      method: req.method ?? "",
      path: req.url ?? "",
      key: keyOf(req),
      userAgent: req.headers["user-agent"],
      bodySize: body.length,
      json: parseJson(body, req),
      inputId: undefined,
    };

    if (r.method === "GET" && r.path.startsWith("/keys/")) {
      // The MCP server's key check: 200 for a key Tinify knows, with the month's
      // Compression-Count, and 404 for one it doesn't. The key is in the path.
      r.key = decodeURIComponent(r.path.slice("/keys/".length));
      r.path = "/keys";
      record(r);
      if (r.key === REJECTED_KEY)
        return sendJson(res, 404, { error: "Not found", message: "Credentials not found." });
      return sendJson(res, 200, {}, { "Compression-Count": compressionCount() });
    }
    if (r.method === "POST" && r.path === "/shrink" && body.length === 0) {
      // The key check (tinify.validate), and an empty image: the real API answers an
      // accepted key's empty upload with 400 InputMissing, which the client's key check
      // counts as valid, and with the month's Compression-Count, which a client may read
      // after the check.
      record(r);
      if (r.key === REJECTED_KEY)
        return sendJson(res, 401, { error: ERRORS[401]![0], message: ERRORS[401]![1] });
      return sendJson(
        res,
        400,
        { error: "InputMissing", message: "Input file is empty" },
        { "Compression-Count": compressionCount() },
      );
    }
    if (r.method === "POST" && r.path === "/shrink") return upload(req, res, r, body);

    const output = /^\/output\/(\d+)$/.exec(r.path);
    const input = output ? outputs.get(output[1]!) : undefined;
    if (input && (r.method === "GET" || r.method === "POST")) return result(req, res, r, input);

    record(r);
    sendJson(res, 404, { error: "NotFound", message: `no fake for ${r.method} ${r.path}` });
  }

  const server: Server = createServer(
    { key: readFileSync(KEY_PATH), cert: readFileSync(CERT_PATH) },
    (req, res) => {
      handle(req, res).catch((err: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { error: "FakeError", message: String(err) });
        else res.destroy();
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    requests,
    uploads: () =>
      requests.filter((r) => r.method === "POST" && r.path === "/shrink" && r.bodySize > 0),
    stores: () => requests.filter((r) => r.path.startsWith("/output/") && hasStore(r.json)),
    shape(inputId, shape) {
      shapes.set(inputId, shape);
    },
    fail(stage, inputId, failure, attempts) {
      failures.push({ stage, inputId, failure, attempts });
    },
    hold(inputId) {
      let arrived!: () => void;
      let release!: () => void;
      const arrivedPromise = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.set(inputId, { arrived, released, release });
      return { arrived: arrivedPromise, release };
    },
    waitFor(predicate, timeoutMs = 10_000) {
      const made = requests.find(predicate);
      if (made) return Promise.resolve(made);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters = waiters.filter((w) => w.resolve !== done);
          reject(new Error(`no matching request to the fake within ${timeoutMs} ms`));
        }, timeoutMs);
        const done = (r: FakeRequest) => {
          clearTimeout(timer);
          resolve(r);
        };
        waiters.push({ predicate, resolve: done });
      });
    },
    reset() {
      requests.length = 0;
      failures.length = 0;
      shapes.clear();
      for (const hold of holds.values()) hold.release();
      holds.clear();
      waiters = [];
    },
    close() {
      for (const hold of holds.values()) hold.release();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
