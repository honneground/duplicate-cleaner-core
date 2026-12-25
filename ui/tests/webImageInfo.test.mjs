import test from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { imageFormatName, readColorProfile, readPhotoDetails, readPhotoInfo } from "../src/webImageInfo.ts";

const latin = (text) => Buffer.from(text, "latin1");
const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u32 = (n) => Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const u32le = (n) => Buffer.from(u32(n)).reverse();
const cat = (...parts) =>
  new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === "string" ? latin(p) : Buffer.from(p)))));
const read = (items) => items?.map(([kind, data]) => `${kind}=${Buffer.from(data).toString("latin1")}`);

const segment = (marker, body) => cat([0xff, marker], u16(body.length + 2), body);
const jpeg = (...segments) => cat([0xff, 0xd8], ...segments, [0xff, 0xda, 0, 0]);
const chunk = (kind, body) => cat(u32(body.length), kind, body, u32(0));
const png = (...chunks) => cat("\x89PNG\r\n\x1a\n", ...chunks, chunk("IEND", latin("")));
const riff = (kind, body) => cat(kind, u32le(body.length), body, body.length % 2 ? "\0" : "");
const webp = (...chunks) => cat("RIFF", u32(0), "WEBP", ...chunks);

test("the same EXIF, XMP, and profile read alike from every format", async () => {
  const exif = "II*\0data";
  const files = [
    jpeg(
      segment(0xe1, `Exif\0\0${exif}`),
      segment(0xe1, "http://ns.adobe.com/xap/1.0/\0<x/>"),
      // Profile parts may be stored out of order.
      segment(0xe2, "ICC_PROFILE\0\x02\x02two"),
      segment(0xe2, "ICC_PROFILE\0\x01\x02one ")
    ),
    png(
      chunk("iCCP", cat("name\0\0", deflateSync(latin("one two")))),
      chunk("eXIf", latin(exif)),
      chunk("iTXt", latin("XML:com.adobe.xmp\0\0\0\0\0<x/>"))
    ),
    webp(riff("ICCP", latin("one two")), riff("EXIF", latin(exif)), riff("XMP ", latin("<x/>"))),
  ];
  assert.deepEqual(files.map(imageFormatName), ["jpeg", "png", "webp"]);
  for (const file of files) {
    assert.deepEqual(read(readPhotoInfo(file)), [`exif=${exif}`, "xmp=<x/>"]);
    assert.deepEqual(read(await readColorProfile(file)), ["icc=one two"]);
  }
  const bare = png();
  assert.deepEqual([readPhotoInfo(bare), await readColorProfile(bare)], [[], []]);
});

test("GIF comments count, looping does not", () => {
  const block = (label, body) => cat([0x21, label, body.length], body, [0]);
  const gif = cat(
    "GIF89a",
    [1, 0, 1, 0, 0x80, 0, 0],
    "\0\0\0\xff\xff\xff",
    block(0xff, "NETSCAPE2.0"),
    block(0xfe, "hello"),
    [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b]
  );
  assert.deepEqual(read(readPhotoInfo(gif)), ["comment=hello"]);
  assert.equal(readPhotoInfo(gif.subarray(0, gif.length - 3)), null);
});

test("AVIF colour is read, unreadable files report nothing instead of guessing", async () => {
  const avif = cat(
    u32(20), "ftypavif\0\0\0\0mif1",
    u32(19), "colrnclx\0\x0c\0\x0d\0\x06\x80",
    u32(19), "colrnclx\0\x01\0\x0d\0\x06\x80",
    u32(16), "colrprofABCD", "\0\0\0\0"
  );
  assert.equal(imageFormatName(avif), "avif");
  assert.deepEqual(read(await readColorProfile(avif)), ["cicp=\x0c\x0d", "icc=ABCD"]);
  assert.equal(readPhotoInfo(avif), null);
  const tiff = cat("II*\0", u32(0), u32(0));
  assert.equal(imageFormatName(tiff), "tiff");
  assert.equal(await readColorProfile(tiff), null);
  assert.equal(readPhotoInfo(jpeg().subarray(0, 3)), null);
});

test("details list only the photo info that is filled in", () => {
  const le16 = (n) => [n & 255, n >> 8];
  const entry = (tag, kind, count, value) =>
    cat(le16(tag), le16(kind), u32le(count), typeof value === "string" ? value : u32le(value));
  const exif = cat(
    "II*\0", u32le(8), le16(4),
    entry(0x010e, 2, 4, "   \0"), entry(0x010f, 2, 4, "Cam\0"),
    entry(0x8769, 4, 1, 62), entry(0x8825, 4, 1, 80), u32(0),
    le16(1), entry(0x9003, 2, 4, "202\0"), u32(0),
    le16(1), entry(2, 5, 3, 0), u32(0)
  );
  const expected = ["Date taken", "Location", "Camera"];
  assert.deepEqual(readPhotoDetails(png(chunk("eXIf", exif))), expected);
  assert.deepEqual(readPhotoDetails(jpeg(segment(0xe1, cat("Exif\0\0", exif)))), expected);
  assert.deepEqual(readPhotoDetails(exif), expected, "TIFF");
  for (let cut = 0; cut < exif.length; cut++) readPhotoDetails(exif.subarray(0, cut));

  const xmp = (body) => jpeg(segment(0xe1, `http://ns.adobe.com/xap/1.0/\0${body}`));
  assert.deepEqual(readPhotoDetails(xmp('<x xmp:Rating="0"/>')), []);
  assert.deepEqual(readPhotoDetails(xmp("<xmp:Rating>4</xmp:Rating><dc:subject>")), ["Keywords", "Rating"]);
  const iptc = segment(0xed, cat([0x1c, 2, 120, 0, 1], "x", [0x1c, 2, 80, 0, 0]));
  assert.deepEqual(readPhotoDetails(jpeg(iptc)), ["Description"]);
  assert.deepEqual(readPhotoDetails(png(chunk("tEXt", latin("Author\0Ann")))), ["Artist"]);
});
