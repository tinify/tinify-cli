import type { FileFailure } from "./compress";
import { setApiEndpoint } from "./endpoint";
import type { resolveFiles, ResolvedFile, ResolveOptions } from "./files";
import type { OutputTarget } from "./output";
import type { CompressedRecord } from "./record";

/** What `prepareRun` needs from its caller, so tests and the CLI can stand in for it. */
export interface PrepareDeps {
  resolveFiles: typeof resolveFiles;
  getApiKey: () => Promise<string>;
  setTinifyKey: (key: string) => void;
  validateKey: () => Promise<void>;
  loadRecord: (warn: (message: string) => void) => Promise<CompressedRecord>;
}

export interface PrepareRequest {
  inputs: string[];
  output: OutputTarget;
  dryRun: boolean;
  find: ResolveOptions;
  /** resolveFiles' warnings (the CLI shows them as errors). */
  warn: (message: string) => void;
  /** The record's warnings. */
  recordWarn: (message: string) => void;
}

export interface Prepared {
  files: ResolvedFile[];
  failures: FileFailure[];
  outside: string[];
  record: CompressedRecord | undefined;
}

/**
 * Everything before compressing, in a fixed order: find the images; unless it's a dry
 * run, set the endpoint and the key and check the key; then read the record of images
 * already compressed (not for S3, whose results are never recorded).
 */
export async function prepareRun(request: PrepareRequest, deps: PrepareDeps): Promise<Prepared> {
  const found = await deps.resolveFiles(request.inputs, request.warn, request.find);

  if (!request.dryRun) {
    setApiEndpoint(process.env.TINIFY_API_ENDPOINT);
    deps.setTinifyKey(await deps.getApiKey());
    await deps.validateKey();
  }
  // A dry run reads the record too, to show what would be skipped.
  const record =
    request.output.kind === "s3" ? undefined : await deps.loadRecord(request.recordWarn);

  return {
    files: found.files,
    failures: found.failures,
    outside: found.outside ?? [],
    record,
  };
}
