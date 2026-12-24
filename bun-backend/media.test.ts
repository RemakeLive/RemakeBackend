import { test, expect } from "bun:test";
import { inspect } from "./media";
function png(w: number, h: number) {
  const b = Buffer.from(
    "89504e470d0a1a0a0000000d494844520000000000000000080600000000000000",
    "hex",
  );
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
const webp = () =>
  Buffer.from(
    "524946461a00000057454250565038200e0000001002009d012a80006000",
    "hex",
  );
test("accepts_png_jpeg_and_webp_with_header_dimensions", () => {
  const jpg = Buffer.from(
    "ffd8ffe00010" + "00".repeat(14) + "ffc000110800b4014003012200021101031101",
    "hex",
  );
  expect(inspect(png(64, 32))).toEqual({
    mime: "image/png",
    width: 64,
    height: 32,
  });
  expect(inspect(jpg)).toEqual({ mime: "image/jpeg", width: 320, height: 180 });
  expect(inspect(webp())).toEqual({
    mime: "image/webp",
    width: 128,
    height: 96,
  });
});
test("detects_format_from_bytes_not_from_claims_and_refuses_svg", () => {
  for (const text of [
    '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    "GIF89a........",
  ])
    expect(() => inspect(Buffer.from(text))).toThrow("UnsupportedFormat");
});
test("enforces_size_and_dimension_bounds", () => {
  expect(() => inspect(Buffer.alloc(0))).toThrow("Empty");
  expect(() => inspect(Buffer.alloc(524289))).toThrow("TooLarge");
  for (const w of [0, 4097])
    expect(() => inspect(png(w, 10))).toThrow("DimensionsOutOfRange");
});
test("truncated_or_inconsistent_headers_are_malformed", () => {
  const b = png(10, 10);
  b.write("XXXX", 12);
  const bad = webp();
  bad.writeUInt16LE(10, 26);
  bad.writeUInt16LE(10, 28);
  bad[23] = 0;
  for (const x of [b, png(10, 10).subarray(0, 20), bad])
    expect(() => inspect(x)).toThrow("MalformedHeader");
});
