// Web Push tự viết (adapters/web-push.ts): vector chính thức của RFC 8291, chữ ký VAPID kiểm bằng khoá công khai, máy chủ push giả
// (https trong tiến trình) giải mã lại nội dung, và chặn SSRF (endpoint, địa chỉ phân giải ra mạng nội bộ).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { encryptPayload, isPublicAddress, webPushSender } from "../../adapters/web-push.ts";
import { parsePushEndpoint, validSubscriptionKeys } from "../../lib/notify/push.ts";
import { PermanentJobError, RecipientRejectedError } from "../../lib/worker/index.ts";

const b = (s: string) => Buffer.from(s, "base64url");

test("RFC 8291 phụ lục A: cùng khoá và salt → đúng bản mã của chuẩn", () => {
  // Số liệu công khai in trong RFC, không phải khoá của hệ thống. Để dạng danh sách: gitleaks nhận nhầm cặp `tên: "chuỗi"` là khoá thật.
  const [salt, serverPrivate, browserPublic, browserAuth] = [
    "DGv6ra1nlYgDCS1FRnbzlw",
    "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    "BTBZMqHH6r4Tts7J_aSIgg",
  ] as const;
  const out = encryptPayload(
    Buffer.from("When I grow up, I want to be a watermelon"),
    { p256dh: browserPublic, auth: browserAuth },
    { salt: b(salt), privateKey: b(serverPrivate) },
  );
  assert.equal(
    out.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});

describe("chống SSRF", () => {
  test("isPublicAddress: loopback, nội bộ, link-local, metadata, CGNAT, multicast, v4 lồng trong v6 → chặn", () => {
    for (const ip of [
      "127.0.0.1",
      "127.8.8.8",
      "0.0.0.0",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:8.8.8.8",
      "64:ff9b::7f00:1",
      "fe80::1",
      "fe80::1%eth0",
      "fd00:ec2::254",
      "ff02::1",
      "2002:7f00:1::",
      "2001:0:1::1",
      "2001:db8::1",
      "",
      "khong-phai-ip",
    ])
      assert.equal(isPublicAddress(ip), false, ip);
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2607:f8b0:4005:80a::200a"])
      assert.equal(isPublicAddress(ip), true, ip);
  });

  test("parsePushEndpoint: chỉ https cổng 443, tên miền công khai; không IP, không tên nội bộ, không thông tin đăng nhập", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc:def",
      "https://updates.push.services.mozilla.com/wpush/v2/x",
      "https://web.push.apple.com/Q",
    ])
      assert.equal(parsePushEndpoint(ok), ok);
    for (const bad of [
      "http://fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://2130706433/x",
      "https://0x7f.1/x",
      "https://[::1]/x",
      "https://8.8.8.8/x",
      "https://localhost/x",
      "https://localhost./x",
      "https://a.localhost/x",
      "https://db/x",
      "https://db.internal/x",
      "https://nas.local/x",
      "https://nas.local./x",
      `https://user:mk${"@"}push.example.com/x`,
      "https://push.example.com:8443/x",
      "https://push.example.com/x#a",
      `https://push.example.com/${"a".repeat(1000)}`,
      "HTTPS://push.example.com/x",
      " https://push.example.com/x",
      "https:push.example.com/x",
      "https://push.example.com/a\u0000b",
      "file:///etc/passwd",
      "khong phai url",
      "",
    ])
      assert.equal(parsePushEndpoint(bad), null, bad);
  });

  test("validSubscriptionKeys: đúng độ dài và là điểm trên đường cong", () => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    const auth = randomBytes(16).toString("base64url");
    assert.equal(validSubscriptionKeys(e.getPublicKey("base64url"), auth), true);
    assert.equal(validSubscriptionKeys(Buffer.alloc(65, 4).toString("base64url"), auth), false);
    assert.equal(validSubscriptionKeys(e.getPublicKey("base64url"), "ngan"), false);
    assert.equal(validSubscriptionKeys("", ""), false);
  });
});

describe("gửi tới máy chủ push giả", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const vapidPublic = Buffer.concat([Buffer.from([4]), b(jwk.x!), b(jwk.y!)]).toString("base64url");
  const browser = createECDH("prime256v1");
  browser.generateKeys();
  const auth = randomBytes(16);
  const sub = {
    endpoint: "https://push.example.com/gui/abc",
    p256dh: browser.getPublicKey("base64url"),
    auth: auth.toString("base64url"),
  };
  let dir: string, cert: string, server: https.Server;
  let status = 201;
  let hits: { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];

  before(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "xc-push-"));
    const [k, c] = [path.join(dir, "k.pem"), path.join(dir, "c.pem")];
    const gen = `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout ${k} -out ${c} -days 2 -subj /CN=push.example.com -addext subjectAltName=DNS:push.example.com`;
    execFileSync("openssl", gen.split(" "), { stdio: "ignore" });
    cert = readFileSync(c, "utf8");
    server = https.createServer({ key: readFileSync(k), cert }, (rq, rs) => {
      const parts: Buffer[] = [];
      rq.on("data", (d: Buffer) => parts.push(d));
      rq.on("end", () => {
        hits.push({ method: rq.method!, url: rq.url!, headers: rq.headers, body: Buffer.concat(parts) });
        if (status === 0) return; // im lặng
        rs.writeHead(status, status === 302 ? { location: "https://127.0.0.1/noi-bo" } : {});
        rs.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  const sender = (over: Partial<Parameters<typeof webPushSender>[0]> = {}) =>
    webPushSender({
      publicKey: vapidPublic,
      privateKey: jwk.d!,
      subject: "https://xc.example",
      transport: {
        resolve: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
        allow: () => true,
        port: (server.address() as AddressInfo).port,
        ca: cert,
      },
      ...over,
    });

  test("201: trình duyệt giải mã được; VAPID ký đúng, aud = gốc của endpoint, hạn ≤ 24 giờ", async () => {
    hits = [];
    status = 201;
    assert.equal(await sender().send(sub, '{"title":"Tiếng Việt"}'), "sent");
    const h = hits[0]!;
    assert.deepEqual([h.method, h.url], ["POST", "/gui/abc"]);
    assert.equal(h.headers["content-encoding"], "aes128gcm");
    assert.ok(Number(h.headers.ttl) > 0);
    // Giải mã như trình duyệt (RFC 8291 §3.4).
    const [salt, idlen] = [h.body.subarray(0, 16), h.body[20]!];
    const asPublic = h.body.subarray(21, 21 + idlen);
    const ecdh = browser.computeSecret(asPublic);
    const info = Buffer.concat([Buffer.from("WebPush: info\0"), browser.getPublicKey(), asPublic]);
    const ikm = Buffer.from(hkdfSync("sha256", ecdh, auth, info, 32));
    const cek = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
    const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
    const cipher = h.body.subarray(21 + idlen);
    const d = createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(cipher.subarray(-16));
    const plain = Buffer.concat([d.update(cipher.subarray(0, -16)), d.final()]);
    assert.equal(plain.toString("utf8"), '{"title":"Tiếng Việt"}\u0002');
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h.headers.authorization!)!;
    assert.equal(m[4], vapidPublic);
    const claims = JSON.parse(b(m[2]!).toString()) as { aud: string; exp: number; sub: string };
    assert.equal(claims.aud, "https://push.example.com");
    assert.equal(claims.sub, "https://xc.example");
    assert.ok(claims.exp * 1000 > Date.now() && claims.exp * 1000 < Date.now() + 86_400_000);
    assert.ok(
      verify(
        "sha256",
        Buffer.from(`${m[1]}.${m[2]}`),
        { key: createPublicKey(privateKey), dsaEncoding: "ieee-p1363" },
        b(m[3]!),
      ),
    );
  });

  test("404/410 → gone; 429/5xx → lỗi tạm; 3xx/4xx khác → từ chối hẳn đăng ký; 401/413 (lỗi phía mình) → vĩnh viễn; 302 không đi theo", async () => {
    for (const [code, kind] of [
      [404, "gone"],
      [410, "gone"],
      [429, "tam"],
      [503, "tam"],
      [408, "tam"],
      [400, "tu-choi"],
      [403, "tu-choi"],
      [405, "tu-choi"],
      [302, "tu-choi"],
      [401, "vinh-vien"],
      [413, "vinh-vien"],
    ] as const) {
      hits = [];
      status = code;
      if (kind === "gone") assert.equal(await sender().send(sub, "x"), "gone");
      else
        await assert.rejects(sender().send(sub, "x"), (e: Error) => {
          assert.equal(e instanceof RecipientRejectedError, kind === "tu-choi", String(code));
          assert.equal(e instanceof PermanentJobError, kind !== "tam", String(code));
          assert.ok(!e.message.includes("abc"), "không chép endpoint (có khoá) vào lỗi");
          return true;
        });
      assert.equal(hits.length, 1);
    }
  });

  test("mặc định: tên miền phân giải ra địa chỉ nội bộ (kể cả lẫn địa chỉ công khai) → không kết nối", async () => {
    hits = [];
    status = 201;
    for (const addrs of [
      [{ address: "127.0.0.1", family: 4 }],
      [
        { address: "8.8.8.8", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
      [{ address: "::1", family: 6 }],
      [],
    ])
      await assert.rejects(
        sender({
          transport: {
            resolve: () => Promise.resolve(addrs),
            port: (server.address() as AddressInfo).port,
            ca: cert,
          },
        }).send(sub, "x"),
        /địa chỉ nội bộ|không phân giải/,
      );
    assert.equal(hits.length, 0);
  });

  test("endpoint đã lưu mà nay không hợp lệ (IP, http) → chặn lần nữa lúc gửi", async () => {
    hits = [];
    for (const endpoint of ["https://127.0.0.1/x", "http://push.example.com/x"])
      await assert.rejects(sender().send({ ...sub, endpoint }, "x"), PermanentJobError);
    assert.equal(hits.length, 0);
  });

  test("im lặng → hết giờ; khoá riêng không khớp khoá công khai → báo ngay lúc dựng kênh", async () => {
    status = 0;
    await assert.rejects(sender({ timeoutMs: 200 }).send(sub, "x"), /hết thời gian chờ/);
    const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    assert.throws(() => sender({ privateKey: other.d! }), /VAPID/);
  });
});
