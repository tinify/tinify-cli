import { mock, spyOn } from "bun:test";

export * from "../../core/tests/helpers";

/**
 * One @clack/prompts mock for every test file. Bun's mock.module is global to
 * the test run, so files that mocked different subsets would depend on load order.
 */
export const clackMock = {
  progress: mock(() => ({
    start: mock(() => {}),
    advance: mock(() => {}),
    stop: mock(() => {}),
  })),
  log: {
    info: mock(() => {}),
    success: mock(() => {}),
    step: mock(() => {}),
    warn: mock(() => {}),
    error: mock(() => {}),
  },
};

export function resetClackMock() {
  clackMock.progress.mockClear();
  for (const fn of Object.values(clackMock.log)) fn.mockClear();
}

/** Silences console.log/error; returns the spies and a `restore` to call in afterEach. */
export function silenceConsole() {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const error = spyOn(console, "error").mockImplementation(() => {});
  return {
    log,
    error,
    restore() {
      log.mockRestore();
      error.mockRestore();
    },
  };
}
