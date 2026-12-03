/**
 * Known bugs as tests. A known-bug test states the right behaviour and is marked failing
 * on the OSes that have the bug, so CI stays green and the bug stays visible; once it is
 * fixed the test "passes unexpectedly" and fails, which says to remove the mark.
 *
 * test.failing passes on any error, so a known-bug test must hold nothing but the bug's
 * own assertions: build the tree, check preconditions, run the CLI and parse its output
 * in setupOnce, whose "setup works" sibling test must pass. The known-bug body starts with
 * `const v = setup.get(); if (!v) return;`, so a broken setup turns both tests red.
 */
import { beforeAll, test } from "bun:test";

import { type CliResult, parseReport, type Report } from "./harness";
import { OS, type Os } from "./os";

export function knownBug(
  bug: string,
  on: readonly Os[],
  name: string,
  fn: () => void | Promise<void>,
): void {
  test.failingIf(on.includes(OS))(`${name} (known bug on ${on.join(", ")}: ${bug})`, fn);
}

/**
 * Runs `setup` once, in beforeAll, and keeps its error instead of throwing it. A sibling
 * test, "setup works", fails with that error. get() returns the value, or undefined after
 * an error. Register it after useE2E, so the build and the fake are ready.
 */
export function setupOnce<T>(setup: () => Promise<T>): { get(): T | undefined } {
  let value: T | undefined;
  let error: unknown;
  let ran = false;
  beforeAll(async () => {
    try {
      value = await setup();
    } catch (err) {
      error = err ?? new Error("setup failed");
    }
    ran = true;
  }, 180_000);
  test("setup works", () => {
    if (!ran) throw new Error("setup did not run");
    if (error !== undefined) throw error;
  });
  return { get: () => (error === undefined ? value : undefined) };
}

/**
 * For setupOnce: the run's report, after checking the run went the way the bug or its fix
 * would make it go. Throws (so "setup works" fails) if the CLI printed no report, exited
 * with a code outside `codes`, or failed an image for a reason that doesn't match `known`.
 */
export function checkedRun(
  run: CliResult,
  { codes, known }: { codes: readonly number[]; known?: RegExp },
): Report {
  const report = parseReport(run.stdout);
  if (!codes.includes(run.code)) {
    const failures = (report.failures ?? []).map((f) => `${f.path}: ${f.message}`).join("\n");
    throw new Error(
      `exit code ${run.code}, expected one of ${codes.join(", ")}:\n${failures}\n${run.stderr}`,
    );
  }
  for (const failure of report.failures ?? []) {
    if (!known?.test(failure.message)) {
      throw new Error(`unexpected failure for ${failure.path}: ${failure.message}`);
    }
  }
  return report;
}
