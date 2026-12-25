import test from "node:test";
import assert from "node:assert/strict";
import { hasMultipleFrames, isDeepColorPng, sniffImageType } from "../src/webImage.ts";

const bytes = (...parts) =>
  new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : p)));

test("counts GIF frames past extensions and colour tables", () => {
  const head = ["GIF89a", [1, 0, 1, 0, 0x80, 0, 0], [0, 0, 0, 1, 1, 1]];
  const control = [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0];
  assert.equal(hasMultipleFrames(bytes(...head, control, frame, [0x3b])), false);
  assert.equal(hasMultipleFrames(bytes(...head, control, frame, control, frame, [0x3b])), true);
});

test("recognises animated PNG and WebP, and 16-bit PNG", () => {
  const chunk = (type, data) => [0, 0, 0, data.length, ...bytes(type), ...data, 0, 0, 0, 0];
  const png = (depth, ...rest) =>
    bytes([0x89], "PNG\r\n\x1a\n", chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, depth, 6, 0, 0, 0]), ...rest);
  assert.equal(hasMultipleFrames(png(8, chunk("IDAT", [1]))), false);
  assert.equal(hasMultipleFrames(png(8, chunk("acTL", [0, 0, 0, 2, 0, 0, 0, 0]), chunk("IDAT", [1]))), true);
  assert.equal(isDeepColorPng(png(16, chunk("IDAT", [1]))), true);
  assert.equal(isDeepColorPng(png(8, chunk("IDAT", [1]))), false);
  assert.equal(sniffImageType(png(8)), "image/png");

  const webp = (flags) => bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0], [flags, 0, 0, 0, 0, 0]);
  assert.equal(hasMultipleFrames(webp(0x02)), true);
  assert.equal(hasMultipleFrames(webp(0x10)), false);
});

test("recognises multi-page TIFF", () => {
  const tiff = (next) => bytes("II", [42, 0, 8, 0, 0, 0], [0, 0], [next, 0, 0, 0], [0, 0, 0, 0]);
  assert.equal(hasMultipleFrames(tiff(14)), true);
  assert.equal(hasMultipleFrames(tiff(0)), false);
});
