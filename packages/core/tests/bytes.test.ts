import { expect, test } from "bun:test";

import { formatBytes } from "../src/bytes";

test.each([
  [0, "0 B"],
  [1, "1 B"],
  [1023, "1023 B"],
  [1024, "1 KB"],
  [1536, "2 KB"],
  [1_047_552, "1023 KB"],
  // Rounds to 1024 KB, so it is shown in MB instead.
  [1_048_575, "1.0 MB"],
  [1_048_576, "1.0 MB"],
  [1_572_864, "1.5 MB"],
  [10_485_760, "10.0 MB"],
  [-1, "-1 B"],
  [-1536, "-2 KB"],
  [-2_097_152, "-2.0 MB"],
])("formatBytes(%d) → %s", (bytes, expected) => {
  expect(formatBytes(bytes)).toBe(expected);
});
