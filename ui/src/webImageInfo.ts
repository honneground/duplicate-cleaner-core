/**
 * What an image file says besides its pixels, for the matching options in Settings. Mirrors
 * `image_info.rs` of the native image app.
 *
 * Every reader returns null when it cannot be sure; callers then compare the whole file, so a
 * doubtful case keeps files apart instead of offering them for removal.
 */

export type InfoItem = [kind: string, data: Uint8Array];

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function startsWith(bytes: Uint8Array, text: string): boolean {
  return ascii(bytes, 0, text.length) === text;
}

/** Format by content, since extensions are often wrong. */
export function imageFormatName(bytes: Uint8Array): string {
  if (ascii(bytes, 4, 4) === "ftyp") return /avif|avis/.test(ascii(bytes, 8, 4)) ? "avif" : "heif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return "png";
  if (startsWith(bytes, "GIF")) return "gif";
  if (startsWith(bytes, "RIFF")) return "webp";
  if (startsWith(bytes, "BM")) return "bmp";
  return /^(II[*+]\0|MM\0[*+])/.test(ascii(bytes, 0, 4)) ? "tiff" : "";
}

/** Runs a reader; running past the end of a damaged file counts as "not sure". */
function guarded<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

function slice(bytes: Uint8Array, start: number, end: number): Uint8Array {
  if (start < 0 || end < start || end > bytes.length) throw new RangeError("Truncated image");
  return bytes.subarray(start, end);
}

function jpegSegments(bytes: Uint8Array): [marker: number, data: Uint8Array][] | null {
  const view = viewOf(bytes);
  const out: [number, Uint8Array][] = [];
  let at = 2;
  for (;;) {
    if (view.getUint8(at) !== 0xff) return null;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1;
    } else if (marker === 0xda || marker === 0xd9) {
      return out;
    } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
    } else {
      const size = view.getUint16(at + 2);
      out.push([marker, slice(bytes, at + 4, at + 2 + size)]);
      at += 2 + size;
    }
  }
}

function pngChunks(bytes: Uint8Array): InfoItem[] {
  const view = viewOf(bytes);
  const out: InfoItem[] = [];
  let at = 8;
  for (;;) {
    const size = view.getUint32(at);
    const kind = ascii(bytes, at + 4, 4);
    if (kind === "IEND") return out;
    out.push([kind, slice(bytes, at + 8, at + 8 + size)]);
    at += 12 + size;
  }
}

function webpChunks(bytes: Uint8Array): InfoItem[] {
  const view = viewOf(bytes);
  const out: InfoItem[] = [];
  let at = 12;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at + 4, true);
    out.push([ascii(bytes, at, 4), slice(bytes, at + 8, at + 8 + size)]);
    at += 8 + size + (size % 2);
  }
  return out;
}

/** GIF comments and application blocks, without their sub-block framing. */
function gifExtensions(bytes: Uint8Array): [label: number, data: Uint8Array][] | null {
  const view = viewOf(bytes);
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const out: [number, Uint8Array][] = [];
  let at = 13 + table(view.getUint8(10));
  const subBlocks = (): Uint8Array => {
    const parts: number[] = [];
    for (;;) {
      const size = view.getUint8(at);
      for (const byte of slice(bytes, at + 1, at + 1 + size)) parts.push(byte);
      at += 1 + size;
      if (size === 0) return Uint8Array.from(parts);
    }
  };
  for (;;) {
    const marker = view.getUint8(at);
    if (marker === 0x3b) return out;
    if (marker === 0x21) {
      const label = view.getUint8(at + 1);
      at += 2;
      out.push([label, subBlocks()]);
    } else if (marker === 0x2c) {
      at += 11 + table(view.getUint8(at + 9));
      // Pixel data is skipped, not collected.
      while (view.getUint8(at) !== 0) at += 1 + view.getUint8(at);
      at += 1;
    } else {
      return null;
    }
  }
}

/** Colour signalled by code points instead of a profile. Plain sRGB says nothing new. */
function codedColor(primaries: number, transfer: number): InfoItem[] {
  const standard = [1, 2].includes(primaries) && [1, 2, 6, 13].includes(transfer);
  return standard ? [] : [["cicp", Uint8Array.of(primaries, transfer)]];
}

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function isobmffColor(bytes: Uint8Array): InfoItem[] {
  const view = viewOf(bytes);
  const items: InfoItem[] = [];
  for (let at = bytes.indexOf(0x63, 4); at !== -1; at = bytes.indexOf(0x63, at + 1)) {
    if (at + 12 >= bytes.length) break;
    if (ascii(bytes, at, 4) !== "colr") continue;
    const type = ascii(bytes, at + 4, 4);
    const size = view.getUint32(at - 4);
    if (type === "nclx") {
      items.push(...codedColor(view.getUint16(at + 8), view.getUint16(at + 10)));
    } else if ((type === "prof" || type === "rICC") && size > 12 && at - 4 + size <= bytes.length) {
      items.push(["icc", bytes.subarray(at + 8, at - 4 + size)]);
    }
  }
  return items;
}

export async function readColorProfile(bytes: Uint8Array): Promise<InfoItem[] | null> {
  try {
    switch (imageFormatName(bytes)) {
      case "jpeg": {
        const prefix = "ICC_PROFILE\0";
        const parts = jpegSegments(bytes)
          ?.filter(([marker, data]) => marker === 0xe2 && startsWith(data, prefix))
          .map(([, data]) => data)
          .sort((a, b) => a[prefix.length] - b[prefix.length]);
        if (!parts) return null;
        return parts.length ? [["icc", join(parts.map((p) => p.subarray(prefix.length + 2)))]] : [];
      }
      case "png": {
        const items: InfoItem[] = [];
        for (const [kind, data] of pngChunks(bytes)) {
          if (kind === "iCCP") {
            items.push(["icc", await inflate(data.subarray(data.indexOf(0) + 2))]);
          } else if (kind === "cICP") {
            items.push(...codedColor(data[0], data[1]));
          }
        }
        return items;
      }
      case "webp":
        return webpChunks(bytes)
          .filter(([kind]) => kind === "ICCP")
          .map(([, data]) => ["icc", data]);
      case "gif": {
        const id = "ICCRGBG1012";
        const found = gifExtensions(bytes)?.filter(
          ([label, data]) => label === 0xff && startsWith(data, id)
        );
        return found?.map(([, data]) => ["icc", data.subarray(id.length)]) ?? null;
      }
      case "bmp": {
        const view = viewOf(bytes);
        if (view.getUint32(14, true) < 124 || view.getUint32(70, true) !== 0x4d424544) return [];
        const start = 14 + view.getUint32(126, true);
        return [["icc", slice(bytes, start, start + view.getUint32(130, true))]];
      }
      case "avif":
      case "heif":
        return isobmffColor(bytes);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** EXIF, XMP, IPTC, and text comments. */
export function readPhotoInfo(bytes: Uint8Array): InfoItem[] | null {
  return guarded(() => {
    switch (imageFormatName(bytes)) {
      case "jpeg": {
        const xmp = "http://ns.adobe.com/xap/1.0/\0";
        const segments = jpegSegments(bytes);
        if (!segments) return null;
        return segments.flatMap(([marker, data]): InfoItem[] => {
          if (marker === 0xe1) {
            if (startsWith(data, "Exif\0\0")) return [["exif", data.subarray(6)]];
            if (startsWith(data, xmp)) return [["xmp", data.subarray(xmp.length)]];
            return [["app1", data]];
          }
          if (marker === 0xed) return [["iptc", data]];
          return marker === 0xfe ? [["comment", data]] : [];
        });
      }
      case "png": {
        const xmp = "XML:com.adobe.xmp\0\0\0\0\0";
        return pngChunks(bytes).flatMap(([kind, data]): InfoItem[] => {
          if (kind === "eXIf") return [["exif", data]];
          if (kind === "iTXt" && startsWith(data, xmp)) return [["xmp", data.subarray(xmp.length)]];
          return ["iTXt", "tEXt", "zTXt", "tIME"].includes(kind) ? [[kind, data]] : [];
        });
      }
      case "webp":
        return webpChunks(bytes).flatMap(([kind, data]): InfoItem[] => {
          if (kind === "EXIF") {
            return [["exif", startsWith(data, "Exif\0\0") ? data.subarray(6) : data]];
          }
          return kind === "XMP " ? [["xmp", data]] : [];
        });
      case "gif":
        return (
          gifExtensions(bytes)?.flatMap(([label, data]): InfoItem[] => {
            if (label === 0xfe) return [["comment", data]];
            // Looping and colour profiles are not photo information.
            const known = /^(NETSCAPE2\.0|ANIMEXTS1\.0|ICCRGBG1012)/.test(ascii(data, 0, 11));
            return label === 0xff && !known ? [["app", data]] : [];
          }) ?? null
        );
      case "bmp":
        return [];
      default:
        return null;
    }
  });
}

const DETAIL_ORDER = [
  "Date taken",
  "Location",
  "Camera",
  "Lens",
  "Exposure",
  "Description",
  "Keywords",
  "Rating",
  "Artist",
  "Copyright",
  "Comment",
];

const EXIF_FIELDS: Record<number, string> = {
  0x010e: "Description",
  0x010f: "Camera",
  0x0110: "Camera",
  0x013b: "Artist",
  0x8298: "Copyright",
  0x829a: "Exposure",
  0x9003: "Date taken",
  0x9004: "Date taken",
  0xa434: "Lens",
};
const XMP_FIELDS: Record<string, string> = {
  "exif:DateTimeOriginal": "Date taken",
  "photoshop:DateCreated": "Date taken",
  "exif:GPSLatitude": "Location",
  "dc:description": "Description",
  "dc:subject": "Keywords",
  "dc:creator": "Artist",
  "dc:rights": "Copyright",
};
const IPTC_FIELDS: Record<number, string> = {
  25: "Keywords",
  55: "Date taken",
  80: "Artist",
  116: "Copyright",
  120: "Description",
};
const PNG_FIELDS: Record<string, string> = {
  Title: "Description",
  Description: "Description",
  Author: "Artist",
  Copyright: "Copyright",
  "Creation Time": "Date taken",
  Comment: "Comment",
};

/** Throws on a damaged block; whatever was found before that stays in `found`. */
function exifDetails(data: Uint8Array, found: Set<string>): void {
  const view = viewOf(data);
  const little = startsWith(data, "II");
  if (view.getUint16(2, little) !== 42) return;
  const pending: [start: number, gps: boolean][] = [[view.getUint32(4, little), false]];
  for (let visited = 1; pending.length > 0; visited++) {
    const [start, gps] = pending.pop()!;
    const count = view.getUint16(start, little);
    for (let index = 0; index < count; index++) {
      const at = start + 2 + index * 12;
      const tag = view.getUint16(at, little);
      if (gps) {
        if (tag === 2) found.add("Location");
        continue;
      }
      if (view.getUint16(at + 2, little) === 2) {
        const size = view.getUint32(at + 4, little);
        const from = size <= 4 ? at + 8 : view.getUint32(at + 8, little);
        // Cameras leave unused text fields filled with spaces, and dates with zeros.
        if (!data.subarray(from, from + size).some((b) => b > 32 && b !== 48 && b !== 58)) continue;
      }
      if (EXIF_FIELDS[tag]) found.add(EXIF_FIELDS[tag]);
      if ((tag === 0x8769 || tag === 0x8825) && visited < 3) {
        pending.push([view.getUint32(at + 8, little), tag === 0x8825]);
      }
    }
  }
}

/** Names of the photo information fields that are filled in. */
export function readPhotoDetails(bytes: Uint8Array): string[] {
  const found = new Set<string>();
  // A TIFF file is laid out like an EXIF block.
  const items: InfoItem[] =
    readPhotoInfo(bytes) ?? (imageFormatName(bytes) === "tiff" ? [["exif", bytes]] : []);
  for (const [kind, data] of items) {
    if (kind === "exif") {
      guarded(() => {
        exifDetails(data, found);
        return null;
      });
    } else if (kind === "xmp") {
      const xmp = new TextDecoder().decode(data);
      for (const [needle, name] of Object.entries(XMP_FIELDS)) {
        if (xmp.includes(needle)) found.add(name);
      }
      if (/xmp:Rating[="'>]+[1-5]/.test(xmp)) found.add("Rating");
    } else if (kind === "iptc") {
      for (let at = 0; at + 5 <= data.length; at++) {
        const name = data[at] === 0x1c && data[at + 1] === 2 && IPTC_FIELDS[data[at + 2]];
        if (name && (data[at + 3] || data[at + 4])) found.add(name);
      }
    } else if (kind === "comment") {
      if (data.some((b) => b > 32)) found.add("Comment");
    } else if (["iTXt", "tEXt", "zTXt"].includes(kind)) {
      const name = PNG_FIELDS[ascii(data, 0, Math.min(data.indexOf(0), 79))];
      if (name) found.add(name);
    }
  }
  return DETAIL_ORDER.filter((name) => found.has(name));
}
