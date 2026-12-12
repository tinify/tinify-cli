import { expect, spyOn, test } from "bun:test";

import { ToolError } from "../src/errors";
import type { DryRunTotals, JobReport, JobSkip, Totals } from "../src/jobs";
import { errorResult, summaryText, toolResult } from "../src/results";

const totals: Totals = {
  images: 0,
  compressed: 0,
  unchanged: 0,
  skipped: 0,
  failed: 0,
  not_processed: 0,
  bytes_before: 0,
  bytes_after: 0,
  bytes_saved: 0,
  uploaded: 0,
  estimated_compressions: 0,
  compressions_this_month: null,
};

function report(extra: Partial<JobReport> = {}): JobReport {
  return {
    job_id: "ab12cd34",
    status: "done",
    results: [],
    skipped: [],
    failures: [],
    warnings: [],
    totals,
    next_after: 0,
    more_warnings: 0,
    omitted: 0,
    not_kept: 0,
    ...extra,
  };
}

test("a finished job's first line says how many of its images were compressed", () => {
  const some = report({ totals: { ...totals, images: 3, compressed: 2, unchanged: 1 } });
  expect(summaryText(some).split("\n")[0]).toBe("Job ab12cd34 is done: 2 of 3 images compressed.");
  // Every image failing still ends the job as done: the first line says nothing came of it.
  const none = report({ totals: { ...totals, images: 2, failed: 2 } });
  expect(summaryText(none).split("\n")[0]).toBe("Job ab12cd34 is done: 0 of 2 images compressed.");
  const dryTotals: DryRunTotals = {
    images: 4,
    would_compress: 3,
    skipped: 1,
    failed: 0,
    not_processed: 0,
    bytes_before: 9000,
    estimated_compressions: 3,
  };
  expect(summaryText(report({ dry_run: true, totals: dryTotals })).split("\n")[0]).toBe(
    "Job ab12cd34 is done (dry run, nothing uploaded): 3 of 4 images would be compressed.",
  );
});

test("when the results are larger than the originals, the text says how much they grew", () => {
  const grew = { ...totals, images: 1, compressed: 1, bytes_before: 69, bytes_after: 339 };
  const text = summaryText(report({ totals: { ...grew, bytes_saved: -270 } }));
  expect(text).toContain("Output grew by 270 B from 69 B (+391%).");
  expect(text).not.toContain("Saved");
  const smaller = { ...totals, images: 1, compressed: 1, bytes_before: 339, bytes_after: 69 };
  expect(summaryText(report({ totals: { ...smaller, bytes_saved: 270 } }))).toContain(
    "Saved 270 B of 339 B (80%).",
  );
  const same = { ...totals, images: 1, unchanged: 1, bytes_before: 69, bytes_after: 69 };
  expect(summaryText(report({ totals: { ...same, bytes_saved: 0 } }))).toContain(
    "Saved 0 B of 69 B (0%).",
  );
});

test("a running job's text says how to continue", () => {
  const text = summaryText(report({ status: "running", next_after: 7 }));
  expect(text).toContain("Still working: call tinify_status with job_id ab12cd34 and after 7.");
  expect(summaryText(report())).not.toContain("Still working");
});

test("the text lists every failure and warning in the report, and how to page on", () => {
  const deep = `/home/me/${"a-rather-long-folder-name/".repeat(8)}`;
  const failures = Array.from({ length: 100 }, (_, i) => ({
    n: i + 1,
    path: `${deep}${i}.png`,
    message:
      "Flattening required: an image with transparency can't be converted to JPEG (HTTP 400/Bad request)",
  }));
  const warnings = Array.from({ length: 20 }, (_, i) => `unsupported format: ${deep}${i}.txt`);
  const text = summaryText(
    report({
      failures,
      warnings,
      more_warnings: 5,
      omitted: 4900,
      next_after: 100,
      error: { code: "internal", message: "something broke" },
      totals: { ...totals, images: 5000, failed: 5000 },
    }),
  );
  for (const f of failures) expect(text).toContain(`- ${f.path}: ${f.message}`);
  for (const w of warnings) expect(text).toContain(`- ${w}`);
  expect(text).toContain("\n…and 5 more warnings");
  expect(text).toContain("4900 more entries are not in this report");
  expect(text).toEndWith("Error internal: something broke");
});

test("a failure in a deep folder keeps its full path and its reason", () => {
  const path = `/home/me/${"a-rather-long-folder-name/".repeat(8)}logo.png`;
  const message =
    "Flattening required: an image with transparency can't be converted to JPEG (HTTP 400/Bad request)";
  const text = summaryText(report({ failures: [{ n: 1, path, message }] }));
  expect(text).toContain(`- ${path}: ${message}`);
});

test("a warning about a file in a deep folder keeps its full path", () => {
  const warning = `unsupported format: /home/me/${"a-rather-long-folder-name/".repeat(8)}notes.txt`;
  expect(summaryText(report({ warnings: [warning] }))).toContain(`- ${warning}`);
});

test("isError only with an error", () => {
  expect(toolResult(report()).isError).toBeUndefined();
  const failed = toolResult(
    report({ status: "failed", error: { code: "no-images", message: "m" } }),
  );
  expect(failed.isError).toBe(true);
  expect(failed.structuredContent).toMatchObject({ job_id: "ab12cd34" });
  expect(summaryText(report({ error: { code: "no-images", message: "m" } }))).toContain(
    "no-images",
  );
});

test("the would-replace-input text covers both causes", () => {
  const text = summaryText(
    report({ skipped: [{ n: 1, path: "/a", output_path: "/a", reason: "would-replace-input" }] }),
  );
  expect(text).toContain("same name and format");
  expect(text).toContain("output_dir that leads back to it");
});

test("after a stop, the images never processed are counted apart, not listed as failures", () => {
  const stopped = report({
    status: "stopped",
    stopped: { reason: "stopped", not_processed: 3 },
    failures: [
      { n: 1, path: "/bad.png", message: "Tinify can't read it" },
      { n: 3, path: "/c.png", message: "not processed: stopped" },
      { n: 4, path: "/d.png", message: "not processed: stopped" },
      { n: 5, path: "/e.png", message: "not processed: stopped" },
    ],
    totals: { ...totals, images: 5, compressed: 1, failed: 1, not_processed: 3 },
  });
  const text = summaryText(stopped);
  expect(text).toContain(
    "5 images: 1 compressed, 0 unchanged, 0 skipped, 1 failed, 3 not processed.",
  );
  expect(text).toContain("Failures:\n- /bad.png: Tinify can't read it");
  for (const path of ["/c.png", "/d.png", "/e.png"]) expect(text).not.toContain(path);
  // The structured report keeps every entry.
  expect((toolResult(stopped).structuredContent as unknown as JobReport).failures).toHaveLength(4);
});

test("with no failure but the images never processed, there is no Failures list", () => {
  const text = summaryText(
    report({
      status: "stopped",
      stopped: { reason: "stopped", not_processed: 1 },
      failures: [{ n: 1, path: "/c.png", message: "not processed: stopped" }],
      totals: { ...totals, images: 1, not_processed: 1 },
    }),
  );
  expect(text).toContain("0 failed, 1 not processed.");
  expect(text).not.toContain("Failures:");
});

test("the text gives the images uploaded and the compressions they used, or would", () => {
  const counts = { ...totals, images: 3, compressed: 2, unchanged: 1, uploaded: 3 };
  const real = summaryText(report({ totals: { ...counts, estimated_compressions: 6 } }));
  expect(real).toContain("3 images uploaded, using about 6 compressions.");
  const dryTotals: DryRunTotals = {
    images: 4,
    would_compress: 3,
    skipped: 1,
    failed: 0,
    not_processed: 0,
    bytes_before: 9000,
    estimated_compressions: 3,
  };
  const dry = summaryText(report({ dry_run: true, totals: dryTotals }));
  expect(dry).toContain("4 images: 3 would be compressed, 1 skipped, 0 failed.");
  expect(dry).toContain("3 images would be uploaded, using about 3 compressions.");
  expect(summaryText(report())).not.toContain("uploaded,");
});

test.each([
  ["queued", report({ status: "queued" }), "Job ab12cd34 is queued."],
  [
    "running",
    report({
      status: "running",
      totals: {
        ...totals,
        images: 10,
        compressed: 2,
        unchanged: 1,
        skipped: 1,
        failed: 1,
        not_processed: 1,
      },
    }),
    "Job ab12cd34 is running: 6 of 10 images processed.",
  ],
  [
    "running, dry",
    report({
      status: "running",
      dry_run: true,
      totals: {
        images: 10,
        would_compress: 3,
        skipped: 1,
        failed: 1,
        not_processed: 1,
        bytes_before: 0,
        estimated_compressions: 3,
      },
    }),
    "Job ab12cd34 is running (dry run, nothing uploaded): 6 of 10 images processed.",
  ],
  [
    "stopped",
    report({ status: "stopped", stopped: { reason: "shutdown", not_processed: 4 } }),
    "Job ab12cd34 was stopped (shutdown), 4 not processed.",
  ],
  ["stopped, no count", report({ status: "stopped" }), "Job ab12cd34 was stopped."],
  ["failed", report({ status: "failed" }), "Job ab12cd34 failed."],
])("the first line of a %s job", (_, r, line) => {
  expect(summaryText(r).split("\n")[0]).toBe(line);
});

test("a queued job's text says how to continue too", () => {
  expect(summaryText(report({ status: "queued" }))).toContain(
    "Still working: call tinify_status with job_id ab12cd34 and after 0.",
  );
});

// At module scope: oxlint's unicorn/consistent-function-scoping refuses it inside the test.
const skipped = (n: number, reason: JobSkip["reason"]) => ({
  n,
  path: `/${n}.png`,
  output_path: `/${n}.png`,
  reason,
});

test("skips are counted per reason", () => {
  const text = summaryText(
    report({
      skipped: [
        skipped(1, "already-compressed"),
        skipped(2, "result-of-input"),
        skipped(3, "already-compressed"),
        skipped(4, "ambiguous"),
      ],
    }),
  );
  expect(text).toContain("2 skipped: already compressed by Tinify. Set recompress to redo them.");
  expect(text).toContain("1 skipped: the result of another image in the call.");
  expect(text).toContain(
    "1 skipped: with convert best, another image in the call (its \"of\") has this one's name in another format where the result would go, so either may be the other's earlier result. Leave the one that is a result out of paths.",
  );
});

test("an image the record knows, copied to output_dir, is counted as copied, not as left alone", () => {
  const copy = {
    n: 1,
    path: "/in/a.png",
    output_path: "/out/a.png",
    reason: "already-compressed" as const,
  };
  const inPlace = {
    n: 2,
    path: "/in/b.png",
    output_path: "/in/b.png",
    reason: "already-compressed" as const,
  };
  const text = summaryText(report({ skipped: [copy, inPlace] }));
  expect(text).toContain(
    "1 copied to output_dir as it is: already compressed by Tinify, so it wasn't uploaded again.",
  );
  expect(text).toContain("1 skipped: already compressed by Tinify. Set recompress to redo them.");
  const dry = summaryText(report({ dry_run: true, skipped: [copy, { ...copy, n: 3 }] }));
  expect(dry).toContain(
    "2 would be copied to output_dir as they are: already compressed by Tinify, so they wouldn't be uploaded again.",
  );
  expect(dry).not.toContain("skipped: already compressed");
});

test("a job where every image failed says only that, and lists them", () => {
  const text = summaryText(
    report({
      totals: { ...totals, images: 2, failed: 2 },
      failures: [
        { n: 1, path: "/a.png", message: "bad" },
        { n: 2, path: "/b.png", message: "bad" },
      ],
    }),
  );
  expect(text).toBe(
    [
      "Job ab12cd34 is done: 0 of 2 images compressed.",
      "2 images: 0 compressed, 0 unchanged, 0 skipped, 2 failed.",
      "Failures:",
      "- /a.png: bad",
      "- /b.png: bad",
    ].join("\n"),
  );
});

test("a dry run with nothing to compress mentions no upload", () => {
  const dry: DryRunTotals = {
    images: 1,
    would_compress: 0,
    skipped: 1,
    failed: 0,
    not_processed: 0,
    bytes_before: 0,
    estimated_compressions: 0,
  };
  const text = summaryText(
    report({
      dry_run: true,
      totals: dry,
      skipped: [{ n: 1, path: "/a.png", output_path: "/a.png", reason: "already-compressed" }],
    }),
  );
  expect(text).toBe(
    [
      "Job ab12cd34 is done (dry run, nothing uploaded): 0 of 1 images would be compressed.",
      "1 images: 0 would be compressed, 1 skipped, 0 failed.",
      "1 skipped: already compressed by Tinify. Set recompress to redo them.",
    ].join("\n"),
  );
});

test("an existing result: choose another output_dir; remove it only if it isn't wanted", () => {
  // The existing result may be one of the images the call selected (a.webp beside a.png).
  const text = summaryText(
    report({
      skipped: [{ n: 1, path: "/a.png", output_path: "/a.webp", reason: "result-exists" }],
    }),
  );
  expect(text).toContain(
    "1 skipped: the result already exists, and tinify_compress never overwrites a file. Choose another output_dir; remove those results only if the user confirms they aren't wanted.",
  );
});

test("an unexpected error is reported as internal and logged with its stack", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const boom = new Error("boom");
    // No structuredContent: it would have to match the tool's output schema, and SDK v1
    // clients check it even on an error result.
    expect(errorResult(boom)).toEqual({
      isError: true,
      content: [{ type: "text", text: "internal: boom" }],
    });
    expect(log).toHaveBeenCalledWith(boom);
    log.mockClear();
    errorResult(new ToolError("no-images", "none"));
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
