// Sinh mã QR (ISO/IEC 18004:2015) cho màn hình hiển thị QR chấm công: chế độ byte, mức sửa lỗi M, phiên bản 1–20 (tối đa
// 666 byte — URL kèm token chỉ khoảng 300). Tự viết, không thêm phụ thuộc; chỉ chạy ở server. Kiểm bằng véc-tơ của chuẩn và
// ma trận đối chiếu với bộ sinh độc lập ở tests/unit/qr-code.test.ts.

const MAX_VERSION = 20;
/** Mức M: số từ mã sửa lỗi mỗi khối và số khối theo phiên bản (bảng 9 của chuẩn); phần tử 0 bỏ trống. */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];

/** Số mô-đun dành cho dữ liệu + sửa lỗi (đã trừ mọi hoa văn chức năng). */
function rawModules(ver: number): number {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36;
  }
  return n;
}
const dataCodewords = (ver: number) => Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver]! * BLOCKS[ver]!;

// ---- Reed–Solomon trên GF(2^8), đa thức 0x11D ------------------------------------------------------------------------

function mul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** `degree` từ mã sửa lỗi của `data` (phần dư chia cho đa thức sinh ∏(x − 2^i)). */
export function reedSolomon(data: readonly number[], degree: number): number[] {
  const gen = [...Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) gen[j] = mul(gen[j]!, root) ^ (gen[j + 1] ?? 0);
    root = mul(root, 2);
  }
  const rem = Array<number>(degree).fill(0);
  for (const b of data) {
    const f = b ^ rem.shift()!;
    rem.push(0);
    gen.forEach((g, i) => (rem[i]! ^= mul(g, f)));
  }
  return rem;
}

// ---- Dữ liệu → từ mã ---------------------------------------------------------------------------------------------------

/** Từ mã dữ liệu của chuỗi byte ở phiên bản `ver`: chỉ thị 0100, độ dài, dữ liệu, kết thúc, đệm EC/11. */
function encodeData(bytes: Uint8Array, ver: number): number[] {
  const bits: number[] = [];
  const put = (v: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, ver < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const capacity = dataCodewords(ver) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  return out;
}

/** Chia khối, tính sửa lỗi từng khối rồi đan xen. Khối ngắn đứng trước và ít hơn khối dài một từ mã. */
function interleave(data: readonly number[], ver: number): number[] {
  const n = BLOCKS[ver]!;
  const ecc = ECC_PER_BLOCK[ver]!;
  const short = Math.floor(data.length / n);
  const longFrom = n - (data.length % n);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < n; i++) {
    const len = short + (i >= longFrom ? 1 : 0);
    blocks.push(data.slice(k, k + len));
    k += len;
  }
  const checks = blocks.map((b) => reedSolomon(b, ecc));
  const out: number[] = [];
  for (let i = 0; i <= short; i++) for (const b of blocks) if (i < b.length) out.push(b[i]!);
  for (let i = 0; i < ecc; i++) for (const c of checks) out.push(c[i]!);
  return out;
}

// ---- Ma trận -----------------------------------------------------------------------------------------------------------

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** 15 bit thông tin định dạng: mức M (00) + mặt nạ, mã BCH(15,5), XOR 0x5412. */
export function formatBits(mask: number): number {
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((mask << 10) | rem) ^ 0x5412;
}

/** 18 bit thông tin phiên bản (từ phiên bản 7): mã Golay(18,6). */
export function versionBits(ver: number): number {
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

type Grid = boolean[][];
type Mark = (x: number, y: number, on: boolean) => void;

function alignmentCenters(ver: number, size: number): number[] {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

function drawFormat(size: number, mask: number, mark: Mark): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) mark(8, i, bit(i));
  mark(8, 7, bit(6));
  mark(8, 8, bit(7));
  mark(7, 8, bit(8));
  for (let i = 9; i < 15; i++) mark(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) mark(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) mark(8, size - 15 + i, bit(i));
  mark(8, size - 8, true); // mô-đun luôn đen
}

/** Khung hoa văn chức năng; `fixed` đánh dấu ô không được đặt dữ liệu hay áp mặt nạ. */
function skeleton(ver: number): { m: Grid; fixed: Grid } {
  const size = ver * 4 + 17;
  const grid = (): Grid => Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const m = grid();
  const fixed = grid();
  const mark: Mark = (x, y, on) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    m[y]![x] = on;
    fixed[y]![x] = true;
  };
  /** Hình vuông đồng tâm: vòng cách tâm `d` có trong `light` thì trắng. */
  const rings = (cx: number, cy: number, r: number, light: readonly number[]) => {
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++)
        mark(cx + dx, cy + dy, !light.includes(Math.max(Math.abs(dx), Math.abs(dy))));
  };
  for (let i = 0; i < size; i++) {
    mark(6, i, i % 2 === 0);
    mark(i, 6, i % 2 === 0);
  }
  rings(3, 3, 4, [2, 4]);
  rings(size - 4, 3, 4, [2, 4]);
  rings(3, size - 4, 4, [2, 4]);
  const centers = alignmentCenters(ver, size);
  const last = centers.length - 1;
  centers.forEach((cx, i) =>
    centers.forEach((cy, j) => {
      const onFinder = (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0);
      if (!onFinder) rings(cx, cy, 2, [1]);
    }),
  );
  drawFormat(size, 0, mark); // giữ chỗ; giá trị thật ghi sau khi chọn mặt nạ
  if (ver >= 7)
    for (let i = 0; i < 18; i++) {
      const on = ((versionBits(ver) >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(a, b, on);
      mark(b, a, on);
    }
  return { m, fixed };
}

/** Đặt bit theo cặp cột chạy dích dắc từ góc phải dưới, bỏ cột định thời 6. */
function placeData(m: Grid, fixed: Grid, codewords: readonly number[]): void {
  const size = m.length;
  let i = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < size; v++) {
      const y = upward ? size - 1 - v : v;
      for (const x of [right, right - 1]) {
        if (fixed[y]![x]) continue;
        m[y]![x] = (((codewords[i >>> 3] ?? 0) >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
    upward = !upward;
  }
}

/** Phạt N1 (dải ≥ 5 ô cùng màu) và N3 (giống hoa văn định vị) của một hàng/cột. */
function linePenalty(line: string): number {
  let score = 0;
  for (const run of line.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
  for (const p of ["10111010000", "00001011101"])
    for (let k = line.indexOf(p); k >= 0; k = line.indexOf(p, k + 1)) score += 40;
  return score;
}

/** Điểm phạt N1–N4 (mục 7.8.3 của chuẩn): thấp hơn thì dễ đọc hơn. */
function penalty(m: Grid): number {
  const size = m.length;
  const text = (cells: readonly boolean[]) => cells.map((c) => (c ? "1" : "0")).join("");
  let score = 0;
  let dark = 0;
  for (let y = 0; y < size; y++) {
    score += linePenalty(text(m[y]!)) + linePenalty(text(m.map((row) => row[y]!)));
    for (let x = 0; x < size; x++) {
      const c = m[y]![x]!;
      if (c) dark++;
      if (x + 1 < size && y + 1 < size && c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1])
        score += 3;
    }
  }
  return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
}

/** Ma trận mô-đun (true = đen), chưa gồm vùng trắng bao quanh. `mask` chỉ để đối chiếu véc-tơ; bỏ trống → chọn tốt nhất. */
export function qrMatrix(text: string, mask?: number): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  while (ver <= MAX_VERSION && bytes.length + (ver < 10 ? 2 : 3) > dataCodewords(ver)) ver++;
  if (ver > MAX_VERSION) throw new RangeError("nội dung quá dài cho mã QR");
  const { m, fixed } = skeleton(ver);
  placeData(m, fixed, interleave(encodeData(bytes, ver), ver));
  let best: Grid = m;
  let bestScore = Infinity;
  for (const k of mask === undefined ? MASKS.keys() : [mask]) {
    const flip = MASKS[k]!;
    const cand = m.map((row, y) => row.map((v, x) => (fixed[y]![x] ? v : v !== flip(x, y))));
    drawFormat(cand.length, k, (x, y, on) => (cand[y]![x] = on));
    const score = penalty(cand);
    if (score < bestScore) [best, bestScore] = [cand, score];
  }
  return best;
}

/** Vùng trắng bắt buộc quanh mã (mô-đun). */
const QUIET = 4;

/** Hình SVG: cạnh `size` (đơn vị mô-đun, đã gồm vùng trắng) và `d` của <path> phủ mọi mô-đun đen, gom theo đoạn ngang. */
export function qrSvgPath(text: string): { size: number; d: string } {
  const m = qrMatrix(text);
  let d = "";
  m.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      let w = 1;
      while (row[x + w]) w++;
      d += `M${x + QUIET} ${y + QUIET}h${w}v1h-${w}z`;
      x += w;
    }
  });
  return { size: m.length + QUIET * 2, d };
}
