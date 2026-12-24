// Bỏ metadata khỏi ảnh trước khi lưu: ảnh chụp bằng điện thoại mang toạ độ GPS, tên máy, giờ chụp, ảnh thu nhỏ của bản chưa cắt.
// Không giải mã điểm ảnh: chỉ chép lại các khối CẦN để hiển thị (danh sách cho phép), nên khối lạ cũng bị bỏ. Dữ liệu sau điểm kết thúc
// của ảnh (ảnh phụ MPF, video của "motion photo") cũng bị bỏ. Cấu trúc hỏng → null, người gọi từ chối.

type ImageMime = "image/png" | "image/jpeg" | "image/webp";

export function stripMetadata(data: Buffer, mime: ImageMime): Buffer | null {
  if (mime === "image/jpeg") return stripJpeg(data);
  if (mime === "image/png") return stripPng(data);
  return stripWebp(data);
}

// ---- JPEG ------------------------------------------------------------------------------------------------------------

const APP0 = 0xe0;
const APP1 = 0xe1;
const APP2 = 0xe2;
const APP14 = 0xee;
const COM = 0xfe;
const SOS = 0xda;
const EOI = 0xd9;
const EXIF = Buffer.from("Exif\0\0", "latin1");

/** Phần đầu cố định của khối JFIF (hai byte cuối là cỡ ảnh thu nhỏ) và của khối Adobe. */
const JFIF_LENGTH = 14;
const ADOBE_LENGTH = 12;

/**
 * Phần cần giữ của một khối ứng dụng để hiện đúng màu: JFIF, hồ sơ màu ICC, biến đổi màu Adobe; null = bỏ cả khối. JFIF có thể kèm ảnh
 * thu nhỏ của bản chưa cắt, nên chỉ chép phần đầu và ghi cỡ ảnh thu nhỏ bằng 0.
 */
function keptApp(marker: number, body: Buffer): Buffer | null {
  const is = (m: number, id: string) => marker === m && body.subarray(0, id.length).toString("latin1") === id;
  if (is(APP2, "ICC_PROFILE\0")) return body;
  if (is(APP14, "Adobe") && body.length >= ADOBE_LENGTH) return body.subarray(0, ADOBE_LENGTH);
  if (is(APP0, "JFIF\0") && body.length >= JFIF_LENGTH)
    return Buffer.concat([body.subarray(0, JFIF_LENGTH - 2), Buffer.alloc(2)]);
  return null;
}

/** Khung ảnh (SOF0…SOF15), trừ DHT, JPG, DAC cùng dải mã. */
const isFrame = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function stripJpeg(b: Buffer): Buffer | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const out: Buffer[] = [];
  let orientation = 1;
  let hasFrame = false;
  let hasScan = false;
  let at = 2;
  for (;;) {
    if (b[at] !== 0xff) return null;
    while (b[at] === 0xff) at++; // byte độn 0xFF trước mã khối
    const marker = b[at++];
    if (marker === undefined) return null;
    if (marker === EOI) break;
    if (at + 2 > b.length) return null;
    const end = at + b.readUInt16BE(at);
    if (end < at + 2 || end > b.length) return null;
    const body = b.subarray(at + 2, end);
    const isApp = marker >= APP0 && marker <= 0xef;
    if (marker === APP1 && orientation === 1) orientation = exifOrientation(body);
    const kept = isApp ? keptApp(marker, body) : marker === COM ? null : body;
    if (kept !== null) {
      const head = Buffer.from([0xff, marker, 0, 0]);
      head.writeUInt16BE(kept.length + 2, 2);
      out.push(head, kept);
      hasFrame ||= isFrame(marker);
    }
    at = end;
    if (marker !== SOS) continue;
    // Dữ liệu nén chạy tới mã khối kế: FF00 là byte dữ liệu, FFD0…FFD7 là mốc đồng bộ nằm trong dữ liệu.
    hasScan = true;
    const from = at;
    for (;;) {
      at = b.indexOf(0xff, at);
      if (at === -1 || at + 1 >= b.length) return null;
      const next = b[at + 1]!;
      if (next !== 0x00 && !(next >= 0xd0 && next <= 0xd7)) break;
      at += 2;
    }
    out.push(b.subarray(from, at));
  }
  if (!hasFrame || !hasScan) return null;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...(orientation === 1 ? [] : [orientationSegment(orientation)]),
    ...out,
    Buffer.from([0xff, EOI]),
  ]);
}

/** Hướng xoay (1–8) trong EXIF; không có hoặc hỏng → 1. */
function exifOrientation(body: Buffer): number {
  if (!body.subarray(0, 6).equals(EXIF)) return 1;
  const tiff = body.subarray(6);
  if (tiff.length < 8) return 1;
  const little = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (little ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const ifd = little ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
  if (ifd + 2 > tiff.length) return 1;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return 1;
    if (u16(entry) !== 0x0112) continue;
    const v = u16(entry + 8);
    return v >= 1 && v <= 8 ? v : 1;
  }
  return 1;
}

/** EXIF tối thiểu chỉ có hướng xoay: thiếu nó thì ảnh chụp dọc hiện nằm ngang. */
function orientationSegment(orientation: number): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write("MM", 0, "latin1");
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8); // một mục
  tiff.writeUInt16BE(0x0112, 10);
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(orientation, 18);
  const head = Buffer.from([0xff, APP1, 0, 2 + EXIF.length + tiff.length]);
  return Buffer.concat([head, EXIF, tiff]);
}

// ---- PNG -------------------------------------------------------------------------------------------------------------

/** Khối hiển thị: bắt buộc, trong suốt, màu, tỉ lệ điểm ảnh, ảnh động. Không có eXIf, tEXt, iTXt, zTXt, tIME. */
const PNG_KEEP = new Set(
  "IHDR PLTE IDAT IEND tRNS gAMA cHRM sRGB iCCP cICP sBIT bKGD pHYs acTL fcTL fdAT".split(" "),
);

function stripPng(b: Buffer): Buffer | null {
  const out: Buffer[] = [b.subarray(0, 8)];
  let hasData = false;
  let at = 8;
  for (let first = true; ; first = false) {
    if (at + 12 > b.length) return null;
    const end = at + 12 + b.readUInt32BE(at);
    if (end > b.length) return null;
    const type = b.toString("latin1", at + 4, at + 8);
    if (first && type !== "IHDR") return null;
    if (PNG_KEEP.has(type)) out.push(b.subarray(at, end));
    hasData ||= type === "IDAT";
    at = end;
    if (type === "IEND") break;
  }
  return hasData ? Buffer.concat(out) : null;
}

// ---- WebP ------------------------------------------------------------------------------------------------------------

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
/** Cờ "có EXIF" (0x08) và "có XMP" (0x04) ở byte đầu của VP8X. */
const VP8X_METADATA = 0x0c;
/** Đầu cố định của một khung ảnh động (vị trí, kích thước, thời lượng) trước các khối con. */
const ANMF_HEADER = 16;

function webpChunks(b: Buffer): Buffer | null {
  const out: Buffer[] = [];
  let at = 0;
  while (at < b.length) {
    if (at + 8 > b.length) return null;
    const type = b.toString("latin1", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    const end = at + 8 + size;
    if (end > b.length) return null;
    let body = b.subarray(at + 8, end);
    at = end + (size % 2);
    if (!WEBP_KEEP.has(type)) continue;
    if (type === "VP8X") {
      if (size < 10) return null;
      body = Buffer.from(body);
      body[0]! &= ~VP8X_METADATA;
    } else if (type === "ANMF") {
      const frame = webpChunks(body.subarray(ANMF_HEADER));
      if (size < ANMF_HEADER || frame === null) return null;
      body = Buffer.concat([body.subarray(0, ANMF_HEADER), frame]);
    }
    const head = Buffer.alloc(8);
    head.write(type, 0, "latin1");
    head.writeUInt32LE(body.length, 4);
    out.push(head, body, Buffer.alloc(body.length % 2));
  }
  return Buffer.concat(out);
}

function stripWebp(b: Buffer): Buffer | null {
  if (b.length < 20) return null;
  const end = 8 + b.readUInt32LE(4);
  if (end < 20 || end > b.length) return null;
  const first = b.toString("latin1", 12, 16);
  if (first !== "VP8 " && first !== "VP8L" && first !== "VP8X") return null;
  const chunks = webpChunks(b.subarray(12, end));
  if (chunks === null) return null;
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(4 + chunks.length, 4);
  head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, chunks]);
}
