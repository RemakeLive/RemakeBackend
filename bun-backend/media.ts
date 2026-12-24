export const MAX_BYTES = 512 * 1024;
export const MAX_DIMENSION = 4096;
function malformed(): never {
  throw Error("MalformedHeader");
}
function jpeg(b: Buffer): [number, number] {
  for (let i = 2; i + 4 <= b.length;) {
    if (b[i] !== 255) malformed();
    const marker = b[i + 1];
    if (marker === 255) {
      i++;
      continue;
    }
    const length = b.readUInt16BE(i + 2);
    if (length < 2 || marker === 218) malformed();
    if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
      if (i + 9 > b.length) malformed();
      return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
    }
    i += 2 + length;
  }
  malformed();
}
function webp(b: Buffer): [number, number] {
  switch (b.toString("latin1", 12, 16)) {
    case "VP8 ":
      if (b.length < 30 || b.readUIntBE(23, 3) !== 0x9d012a) malformed();
      return [b.readUInt16LE(26) & 16383, b.readUInt16LE(28) & 16383];
    case "VP8L": {
      if (b.length < 25 || b[20] !== 47) malformed();
      const n = b.readUInt32LE(21);
      return [(n & 16383) + 1, ((n >>> 14) & 16383) + 1];
    }
    case "VP8X":
      if (b.length < 30) malformed();
      return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
    default:
      malformed();
  }
}
export function inspect(b: Buffer) {
  if (!b.length) throw Error("Empty");
  if (b.length > MAX_BYTES) throw Error("TooLarge");
  let mime, width, height;
  if (b.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    if (b.length < 24 || b.toString("latin1", 12, 16) !== "IHDR") malformed();
    mime = "image/png";
    width = b.readUInt32BE(16);
    height = b.readUInt32BE(20);
  } else if (b.length >= 3 && b.readUIntBE(0, 3) === 0xffd8ff) {
    mime = "image/jpeg";
    [width, height] = jpeg(b);
  } else if (
    b.toString("latin1", 0, 4) === "RIFF" &&
    b.toString("latin1", 8, 12) === "WEBP"
  ) {
    mime = "image/webp";
    [width, height] = webp(b);
  } else throw Error("UnsupportedFormat");
  if (!width || !height || Math.max(width, height) > MAX_DIMENSION)
    throw Error("DimensionsOutOfRange");
  return { mime, width, height };
}
