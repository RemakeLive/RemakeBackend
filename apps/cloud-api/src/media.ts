// Port of crates/cloud-api/src/media.rs: signature-based format detection
// and header dimension parsing for PNG/JPEG/WebP. Pixels are never decoded.

export const MAX_BYTES = 512 * 1024;
export const MAX_DIMENSION = 4096;

export interface ImageInfo { mime: string; width: number; height: number }
export type Rejection = "tooLarge" | "empty" | "unsupportedFormat" | "malformedHeader" | "dimensionsOutOfRange";

const be32 = (b: Uint8Array, o: number) => ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const be16 = (b: Uint8Array, o: number) => ((b[o]! << 8) | b[o + 1]!) >>> 0;
const le16 = (b: Uint8Array, o: number) => (b[o]! | (b[o + 1]! << 8)) >>> 0;

function pngDimensions(b: Uint8Array): [number, number] {
  if (b.length < 24 || Buffer.from(b.subarray(12, 16)).toString() !== "IHDR") throw new Error("malformedHeader");
  return [be32(b, 16), be32(b, 20)];
}

function jpegDimensions(b: Uint8Array): [number, number] {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xFF) throw new Error("malformedHeader");
    const marker = b[i + 1]!;
    if (marker === 0xFF) { i += 1; continue; }
    const length = be16(b, i + 2);
    if (length < 2) throw new Error("malformedHeader");
    const isFrame = marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker);
    if (isFrame) {
      if (i + 9 > b.length) throw new Error("malformedHeader");
      return [be16(b, i + 7), be16(b, i + 5)];
    }
    if (marker === 0xDA) throw new Error("malformedHeader");
    i += 2 + length;
  }
  throw new Error("malformedHeader");
}

function webpDimensions(b: Uint8Array): [number, number] {
  const fourcc = (o: number, n: number) => Buffer.from(b.subarray(o, o + n)).toString();
  if (fourcc(12, 4) === "VP8 " && b.length >= 30) {
    if (!(b[23] === 0x9D && b[24] === 0x01 && b[25] === 0x2A)) throw new Error("malformedHeader");
    return [le16(b, 26) & 0x3FFF, le16(b, 28) & 0x3FFF];
  }
  if (fourcc(12, 4) === "VP8L" && b.length >= 25) {
    if (b[20] !== 0x2F) throw new Error("malformedHeader");
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return [(bits & 0x3FFF) + 1, ((bits >>> 14) & 0x3FFF) + 1];
  }
  if (fourcc(12, 4) === "VP8X" && b.length >= 30) {
    const w = (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1;
    const h = (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1;
    return [w, h];
  }
  throw new Error("malformedHeader");
}

export function inspect(bytes: Uint8Array): ImageInfo {
  if (bytes.length === 0) throw new Error("empty");
  if (bytes.length > MAX_BYTES) throw new Error("tooLarge");
  let mime: string;
  let dims: [number, number];
  try {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      mime = "image/png"; dims = pngDimensions(bytes);
    } else if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
      mime = "image/jpeg"; dims = jpegDimensions(bytes);
    } else if (bytes.length >= 12 && Buffer.from(bytes.subarray(0, 4)).toString() === "RIFF" &&
               Buffer.from(bytes.subarray(8, 12)).toString() === "WEBP") {
      mime = "image/webp"; dims = webpDimensions(bytes);
    } else {
      throw new Error("unsupportedFormat");
    }
  } catch (e) {
    if (e instanceof Error && e.message === "unsupportedFormat") throw e;
    throw new Error("malformedHeader");
  }
  const [width, height] = dims;
  if (width === 0 || height === 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new Error("dimensionsOutOfRange");
  }
  return { mime, width, height };
}
