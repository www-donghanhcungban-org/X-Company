// AUD-XFEAT-001: giới hạn kích thước body phải chặn khi ĐỌC (request chunked không có Content-Length), không chỉ nhìn header.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { readCapped, readFormCapped, readJson } from "../../lib/http/index.ts";
import { requestHash } from "../../lib/http/idempotency.ts";
import { AppError } from "../../lib/nen/app-error.ts";
import { kb, mb } from "../../lib/nen/units.ts";

// requestHash dùng khoá server dẫn từ SESSION_SECRET (bắt buộc ở mọi môi trường thật).
process.env.SESSION_SECRET ??= "unit-test-session-secret-0123456789abcdef";

const CHUNK = mb(1);
/** Body stream `total` byte, không Content-Length; đếm số byte thực sự bị kéo ra khỏi nguồn. */
function chunked(total: number, headers: Record<string, string> = {}) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (sent >= total) return ctrl.close();
      const n = Math.min(CHUNK, total - sent);
      sent += n;
      ctrl.enqueue(new Uint8Array(n).fill(0x61));
    },
  });
  const req = new Request("http://x.test/api/app/x", {
    method: "POST",
    body: stream,
    headers,
    // @ts-expect-error — Node/undici: body stream cần duplex
    duplex: "half",
  });
  return { req, pulled: () => sent };
}
const isTooLarge = (e: unknown) =>
  e instanceof AppError && e.code === "PAYLOAD_TOO_LARGE" && e.status === 413;

describe("body có trần khi đọc", () => {
  test("readJson: 64 MiB chunked → 413 và không kéo quá trần + vài chunk", async () => {
    const { req, pulled } = chunked(mb(64));
    await assert.rejects(readJson(req, kb(16)), isTooLarge);
    assert.ok(pulled() <= kb(16) + 4 * CHUNK, `đã kéo ${pulled()} byte`);
  });
  test("readJson: body nhỏ vẫn đọc được; rỗng → {}", async () => {
    assert.deepEqual(await readJson(new Request("http://x.test/", { method: "POST", body: '{"a":1}' })), {
      a: 1,
    });
    assert.deepEqual(await readJson(new Request("http://x.test/", { method: "POST" })), {});
  });
  test("readJson: chuỗi/khoá chứa U+0000 (cả lồng nhau) → 400 VALIDATION; chữ \\u0000 viết thường thì hợp lệ (bao-mat-3)", async () => {
    const mk = (body: string) => new Request("http://x.test/", { method: "POST", body });
    const isNul = (e: unknown) => e instanceof AppError && e.code === "VALIDATION" && e.status === 400;
    for (const v of ["\0", { a: ["x", { b: "y\0" }] }, { "k\0": 1 }])
      await assert.rejects(readJson(mk(JSON.stringify(v))), isNul);
    assert.deepEqual(await readJson(mk(JSON.stringify({ a: "\\u0000" }))), { a: "\\u0000" });
    assert.deepEqual(await readJson(mk('{"a":"\\u0000"}'), kb(1), { allowNul: true }), { a: "\0" });
  });
  test("readCapped: đúng bằng trần qua, trần+1 bị chặn", async () => {
    const mk = (n: number) =>
      new Request("http://x.test/", { method: "POST", body: new Uint8Array(n).fill(1) });
    assert.equal((await readCapped(mk(100), 100)).byteLength, 100);
    await assert.rejects(readCapped(mk(101), 100), isTooLarge);
  });
  test("readFormCapped: multipart chunked quá trần → 413", async () => {
    const { req, pulled } = chunked(mb(64), { "content-type": "multipart/form-data; boundary=zz" });
    await assert.rejects(readFormCapped(req, mb(1)), isTooLarge);
    assert.ok(pulled() <= mb(1) + 4 * CHUNK);
  });
  test("requestHash: body chunked quá trần băm → 413, không đọc hết", async () => {
    const { req, pulled } = chunked(mb(64));
    await assert.rejects(requestHash(req), isTooLarge);
    assert.ok(pulled() <= mb(21) + 4 * CHUNK);
  });
  test("luồng bị ngắt giữa chừng → 400 BAD_REQUEST, không phải lỗi 500", async () => {
    let n = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        if (n++ === 0) ctrl.enqueue(new Uint8Array(kb(100)));
        else ctrl.error(new TypeError("terminated"));
      },
    });
    const req = new Request("http://x.test/", {
      method: "POST",
      body: stream,
      headers: { "content-type": "multipart/form-data; boundary=zz" },
      // @ts-expect-error — Node/undici: body stream cần duplex
      duplex: "half",
    });
    await assert.rejects(
      readFormCapped(req, mb(20)),
      (e: unknown) => e instanceof AppError && e.code === "BAD_REQUEST" && e.status === 400,
    );
  });
  test("multipart sai định dạng → 400 BAD_FORM", async () => {
    const req = new Request("http://x.test/", {
      method: "POST",
      body: "khong-phai-multipart",
      headers: { "content-type": "multipart/form-data; boundary=zz" },
    });
    await assert.rejects(
      readFormCapped(req, mb(1)),
      (e: unknown) => e instanceof AppError && e.code === "BAD_FORM" && e.status === 400,
    );
  });
  test("Content-Length khai nhỏ nhưng body thật lớn → vẫn 413", async () => {
    const { req } = chunked(mb(8), { "content-length": "10" });
    await assert.rejects(readCapped(req, mb(1)), isTooLarge);
  });
});

describe("requestHash có khoá server (review #100: body chứa mật khẩu khi xác thực lại)", () => {
  const body = '{"confirm":"XOA TAI KHOAN","password":"hunter2","totp":null}';
  const mk = () =>
    new Request("http://x.test/api/app/me/delete", {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    });
  const withSecret = async (s: string) => {
    const prev = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = s;
    try {
      return await requestHash(mk());
    } finally {
      process.env.SESSION_SECRET = prev;
    }
  };
  test("không phải SHA-256 trần (dò từ điển offline từ DB không ra mật khẩu); đổi khoá server → đổi hash; cùng khoá → ổn định", async () => {
    const naive = createHash("sha256").update(`POST\n/api/app/me/delete\n${body}`).digest("hex");
    const a = await withSecret("khoa-server-a-0123456789abcdef0123456789");
    assert.notEqual(a, naive);
    assert.equal(await withSecret("khoa-server-a-0123456789abcdef0123456789"), a);
    assert.notEqual(await withSecret("khoa-server-b-0123456789abcdef0123456789"), a);
  });
});
