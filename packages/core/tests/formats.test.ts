import { expect, test } from "bun:test";

import { extensionFor, IMAGE_EXTENSIONS } from "../src/formats";

test.each([
  ["a.png", "image/jpeg", "jpg"],
  ["PHOTO.PNG", "image/jpeg", "jpg"],
  ["a.jpg", "image/jpeg", "jpg"],
  ["a.JPG", "image/jpeg", "JPG"],
  ["a.jpeg", "image/jpeg", "jpeg"],
  ["a.JPEG", "image/jpeg", "JPEG"],
  ["a.png", "image/webp", "webp"],
  ["a.webp", "image/webp", "webp"],
  ["a.png", "image/png", "png"],
  ["a.png", "image/gif", undefined],
])("extensionFor(%p, %p) → %p", (path, type, ext) => {
  expect(extensionFor(path, type)).toBe(ext);
});

test("IMAGE_EXTENSIONS lists every known extension in table order", () => {
  expect(IMAGE_EXTENSIONS).toEqual([".png", ".jpg", ".jpeg", ".webp", ".avif", ".jxl"]);
});
