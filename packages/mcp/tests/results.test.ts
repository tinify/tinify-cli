import { expect, test } from "bun:test";

import type { JobReport, Totals } from "../src/jobs";
import { summaryText, toolResult } from "../src/results";

const totals: Totals = {
  images: 0,
  compressed: 0,
  unchanged: 0,
  skipped: 0,
  failed: 0,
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
    omitted: 0,
    not_kept: 0,
    ...extra,
  };
}

test("a running job's text says how to continue", () => {
  const text = summaryText(report({ status: "running", next_after: 7 }));
  expect(text).toContain("Still working: call tinify_status with job_id ab12cd34 and after 7.");
  expect(summaryText(report())).not.toContain("Still working");
});

test("the text of a 5,000-failure report stays under 4,000 characters", () => {
  const long = "x".repeat(600);
  const failures = Array.from({ length: 5000 }, (_, i) => ({
    n: i + 1,
    path: `/photos/${long}/${i}.png`,
    message: long,
  }));
  const big = report({
    failures,
    warnings: Array.from({ length: 21 }, () => long),
    skipped: [
      { n: 1, path: "/a", outputPath: "/a", reason: "would-replace-input" },
      { n: 2, path: "/b", outputPath: "/b", reason: "outside-named-paths" },
      { n: 3, path: "/c", outputPath: "/c", reason: "already-compressed" },
      { n: 4, path: "/d", outputPath: "/d", reason: "result-exists" },
    ],
    error: { code: "internal", message: long },
    totals: { ...totals, images: 5000, failed: 5000 },
  });
  const text = summaryText(big);
  expect(text.length).toBeLessThan(4000);
  expect(text).toContain("…and 4980 more");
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

test("the warning count adds the warnings the job dropped", () => {
  const warnings = [...Array.from({ length: 20 }, (_, i) => `w${i}`), "…and 5 more warnings"];
  expect(summaryText(report({ warnings }))).toContain("…and 22 more");
  expect(summaryText(report({ warnings: ["a", "b"] }))).not.toContain("more");
});

test("the would-replace-input text covers both causes", () => {
  const text = summaryText(
    report({ skipped: [{ n: 1, path: "/a", outputPath: "/a", reason: "would-replace-input" }] }),
  );
  expect(text).toContain("same name and format");
  expect(text).toContain("output_dir that leads back to it");
});

test("after a stop, the images never processed are counted apart, not listed as failures", () => {
  const stopped = report({
    status: "stopped",
    stopped: { reason: "stopped", notProcessed: 3 },
    failures: [
      { n: 1, path: "/bad.png", message: "Tinify can't read it" },
      { n: 3, path: "/c.png", message: "not processed: stopped" },
      { n: 4, path: "/d.png", message: "not processed: stopped" },
      { n: 5, path: "/e.png", message: "not processed: stopped" },
    ],
    totals: { ...totals, images: 5, compressed: 1, failed: 4 },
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
      stopped: { reason: "stopped", notProcessed: 1 },
      failures: [{ n: 1, path: "/c.png", message: "not processed: stopped" }],
      totals: { ...totals, images: 1, failed: 1 },
    }),
  );
  expect(text).toContain("0 failed, 1 not processed.");
  expect(text).not.toContain("Failures:");
});

test("the text gives the images uploaded and the compressions they used, or would", () => {
  const counts = { ...totals, images: 3, compressed: 2, unchanged: 1, uploaded: 3 };
  const real = summaryText(report({ totals: { ...counts, estimated_compressions: 6 } }));
  expect(real).toContain("3 images uploaded, using about 6 compressions.");
  const dry = summaryText(
    report({ dryRun: true, totals: { ...counts, estimated_compressions: 3 } }),
  );
  expect(dry).toContain("3 images would be uploaded, using about 3 compressions.");
  expect(summaryText(report())).not.toContain("uploaded,");
});
