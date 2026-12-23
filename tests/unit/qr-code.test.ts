// Bộ sinh mã QR tự viết: véc-tơ của ISO/IEC 18004 (sửa lỗi, thông tin định dạng, thông tin phiên bản) và ma trận đối chiếu với
// bộ sinh độc lập (python-qrcode 8, 25 chuỗi × 8 mặt nạ khớp hết ngày 2026-12-23; ba băm dưới đây lấy từ bộ đó).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import {
  formatBits,
  qrMatrix,
  qrSvgPath,
  reedSolomon,
  versionBits,
} from "../../lib/attendance/qr-code.pure.ts";

const hex = (s: string) => s.split(" ").map((x) => Number.parseInt(x, 16));
const rows = (m: boolean[][]) => m.map((r) => r.map((b) => (b ? "1" : "0")).join(""));
const urlOf = (n: number) => ("https://x.test/#" + "aZ09-_.".repeat(120)).slice(0, n);

describe("mã QR (ISO/IEC 18004)", () => {
  test("S-AT-42: sửa lỗi Reed–Solomon khớp ví dụ 01234567, 1-M của chuẩn (Phụ lục I)", () => {
    assert.deepEqual(
      reedSolomon(hex("10 20 0c 56 61 80 ec 11 ec 11 ec 11 ec 11 ec 11"), 10),
      hex("a5 24 d4 c1 ed 36 c7 87 2c 55"),
    );
  });

  test("thông tin định dạng mức M đủ 8 mặt nạ và thông tin phiên bản 7, 8, 20 khớp bảng của chuẩn", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 6, 7].map(formatBits),
      [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0],
    );
    assert.deepEqual([7, 8, 20].map(versionBits), [0x07c94, 0x085bc, 0x149a6]);
  });

  test("ma trận khớp bộ sinh độc lập: phiên bản 1 (UTF-8), 11 (có thông tin phiên bản, nhiều khối), 20 (đầy)", () => {
    const sha = (text: string, mask: number) =>
      createHash("sha256")
        .update(rows(qrMatrix(text, mask)).join("\n"))
        .digest("hex");
    assert.equal(sha("Chấm công", 2), "71add3be6076e4319b62253277bf5f91a4a443c13593af93ffb02a73c5ec56db");
    assert.equal(sha(urlOf(214), 5), "e263c7ea874c43b53f39e0c7a7c2fffea39a210d6c65d4d0f6ad084c52779b3c");
    assert.equal(sha(urlOf(666), 7), "38fac1e70fd42549357b66576a63e2b24ff5016514abebb15ef028b4d1a64084");
  });

  test("biên: đúng sức chứa thì giữ phiên bản, thêm một byte thì lên phiên bản; quá trần → ném lỗi", () => {
    const side = (n: number) => qrMatrix(urlOf(n)).length;
    assert.deepEqual([14, 15, 213, 214].map(side), [21, 25, 57, 61]);
    assert.throws(() => qrMatrix(urlOf(667)), RangeError);
  });

  test("tự chọn mặt nạ: kết quả là một trong 8 ma trận hợp lệ của cùng nội dung", () => {
    const text = urlOf(300);
    const all = Array.from({ length: 8 }, (_, k) => rows(qrMatrix(text, k)).join("\n"));
    assert.ok(all.includes(rows(qrMatrix(text)).join("\n")));
  });

  test("đường SVG phủ đúng các mô-đun đen, chừa vùng trắng 4 mô-đun", () => {
    const m = qrMatrix("A");
    const { size, d } = qrSvgPath("A");
    assert.equal(size, m.length + 8);
    const got = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
    for (const [, x, y, w] of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g))
      for (let i = 0; i < Number(w); i++) got[Number(y)]![Number(x) + i] = true;
    assert.deepEqual(rows(got.slice(4, -4).map((r) => r.slice(4, -4))), rows(m));
    assert.equal(got.flat().filter(Boolean).length, m.flat().filter(Boolean).length);
  });
});
