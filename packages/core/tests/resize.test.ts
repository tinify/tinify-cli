import { describe, expect, test } from "bun:test";

import { CliError } from "../src/errors";
import {
  buildResizeOptions,
  checkResizeDimensions,
  parseResize,
  RESIZE_HELP,
  RESIZE_METHOD_NAMES,
  type ResizeOptions,
} from "../src/resize";

describe("parseResize", () => {
  test.each([
    ["800x600", { width: 800, height: 600 }],
    ["800x", { width: 800 }],
    ["x600", { height: 600 }],
    ["1x1", { width: 1, height: 1 }],
  ])("%s → %o", (input, expected) => {
    expect(parseResize(input)).toEqual(expected);
  });

  test.each(["x", "800", "axb", "", "800x600x400", "0x600", "800x0", "-1x5"])(
    "%p is rejected with a CliError",
    (input) => {
      expect(() => parseResize(input)).toThrow(CliError);
    },
  );
});

describe("buildResizeOptions", () => {
  test("no method: both dimensions → fit", () => {
    expect(buildResizeOptions("800x600", undefined)).toEqual({
      method: "fit",
      width: 800,
      height: 600,
    });
  });

  test("no method: one dimension → scale", () => {
    expect(buildResizeOptions("800x", undefined)).toEqual({ method: "scale", width: 800 });
    expect(buildResizeOptions("x600", undefined)).toEqual({ method: "scale", height: 600 });
  });

  test.each([
    ["800x600", "fit", { method: "fit", width: 800, height: 600 }],
    ["800x600", "cover", { method: "cover", width: 800, height: 600 }],
    ["800x600", "thumb", { method: "thumb", width: 800, height: 600 }],
    ["800x", "scale", { method: "scale", width: 800 }],
    ["x600", "scale", { method: "scale", height: 600 }],
  ])("%s with --method=%s is accepted", (resize, method, expected) => {
    expect(buildResizeOptions(resize, method)).toEqual(expected as ResizeOptions);
  });

  test.each([
    ["800x", "fit", "needs both width and height"],
    ["x600", "cover", "needs both width and height"],
    ["800x", "thumb", "needs both width and height"],
    ["800x600", "scale", "takes one dimension"],
    ["800x600", "stretch", "invalid method: stretch"],
  ])("%s with --method=%s is rejected before any upload", (resize, method, message) => {
    expect(() => buildResizeOptions(resize, method)).toThrow(message);
  });
});

test("RESIZE_HELP lists every method", () => {
  for (const name of RESIZE_METHOD_NAMES) expect(RESIZE_HELP).toContain(name);
});

describe("checkResizeDimensions", () => {
  test("scale takes exactly one dimension", () => {
    expect(checkResizeDimensions("scale", { width: 1 })).toBe("ok");
    expect(checkResizeDimensions("scale", { height: 1 })).toBe("ok");
    expect(checkResizeDimensions("scale", { width: 1, height: 1 })).toBe("needs-one");
    expect(checkResizeDimensions("scale", {})).toBe("needs-one");
  });

  test.each(["fit", "cover", "thumb"] as const)("%s takes both dimensions", (method) => {
    expect(checkResizeDimensions(method, { width: 1, height: 1 })).toBe("ok");
    expect(checkResizeDimensions(method, { width: 1 })).toBe("needs-both");
    expect(checkResizeDimensions(method, {})).toBe("needs-both");
  });
});
