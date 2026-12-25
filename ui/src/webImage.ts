/**
 * Content sniffing for images that hold more than one picture. `createImageBitmap` only ever
 * returns the first one, so comparing it alone would treat different animations as duplicates.
 */

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = "";
  for (let i = offset; i < Math.min(bytes.length, offset + length); i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function gifHasSeveralFrames(bytes: Uint8Array): boolean {
  let pos = 13;
  if (bytes[10] & 0x80) pos += 3 << ((bytes[10] & 7) + 1);
  const skipSubBlocks = () => {
    while (pos < bytes.length && bytes[pos] !== 0) pos += bytes[pos] + 1;
    pos += 1;
  };
  let frames = 0;
  while (pos < bytes.length) {
    const marker = bytes[pos];
    if (marker === 0x21) {
      pos += 2;
      skipSubBlocks();
    } else if (marker === 0x2c) {
      frames += 1;
      if (frames > 1) return true;
      const flags = bytes[pos + 9];
      pos += 10;
      if (flags & 0x80) pos += 3 << ((flags & 7) + 1);
      pos += 1;
      skipSubBlocks();
    } else {
      break;
    }
  }
  return false;
}

function pngHasAnimation(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  while (pos + 8 <= bytes.length) {
    const type = ascii(bytes, pos + 4, 4);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    pos += 12 + view.getUint32(pos);
  }
  return false;
}

function tiffHasSeveralPages(bytes: Uint8Array): boolean {
  const little = bytes[0] === 0x49;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // BigTIFF is rare enough in browsers to always take the careful path.
  if (view.getUint16(2, little) !== 42) return true;
  const first = view.getUint32(4, little);
  if (first + 2 > bytes.length) return false;
  const next = first + 2 + view.getUint16(first, little) * 12;
  return next + 4 <= bytes.length && view.getUint32(next, little) !== 0;
}

/** True when the file contains several frames or pages. Unknown formats return false. */
export function hasMultipleFrames(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  if (ascii(bytes, 0, 4) === "GIF8") return gifHasSeveralFrames(bytes);
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return pngHasAnimation(bytes);
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return ascii(bytes, 12, 4) === "VP8X" && (bytes[20] & 0x02) !== 0;
  }
  const tiffMark = ascii(bytes, 0, 2);
  if ((tiffMark === "II" && bytes[3] === 0) || (tiffMark === "MM" && bytes[2] === 0)) {
    return tiffHasSeveralPages(bytes);
  }
  if (ascii(bytes, 4, 4) === "ftyp") {
    const size = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
    const brands = ascii(bytes, 8, Math.min(size, 256) - 8);
    return /avis|msf1|hevc|hevx/.test(brands);
  }
  return false;
}

/** Canvas pixels are 8-bit, so 16-bit PNG samples cannot be told apart by looking at them. */
export function isDeepColorPng(bytes: Uint8Array): boolean {
  return bytes.length > 24 && bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG" && bytes[24] === 16;
}

export function sniffImageType(bytes: Uint8Array): string | null {
  if (ascii(bytes, 0, 4) === "GIF8") return "image/gif";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return "image/png";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (ascii(bytes, 4, 4) === "ftyp" && /avif|avis/.test(ascii(bytes, 8, 64))) return "image/avif";
  return null;
}
