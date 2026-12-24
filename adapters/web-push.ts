// i18n-ignore-file: lỗi gửi Web Push cho vận hành (last_error của outbox), không tới người dùng cuối
// Gửi Web Push (D-005) bằng node:crypto + node:https, không phụ thuộc gói ngoài; tách khỏi lib/ vì lib/ không chứa client mạng (DB-TX-003).
// Mã hoá nội dung: RFC 8291 (aes128gcm, RFC 8188); xác thực máy chủ: VAPID, RFC 8292 (JWT ES256). Kiểm bằng vector của RFC ở
// tests/unit/web-push.test.ts.
// SSRF: endpoint do trình duyệt (tức người dùng) gửi lên. Kiểm hình thức (parsePushEndpoint) lúc đăng ký và lần nữa lúc gửi; tên miền
// được phân giải MỘT lần, mọi địa chỉ phải công khai và kết nối dùng đúng địa chỉ đã kiểm (chống DNS rebinding); không theo chuyển hướng.
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
  type ECDH,
} from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import net from "node:net";
import { hoursToMs, msToSeconds } from "../lib/nen/units.ts";
import { parsePushEndpoint } from "../lib/notify/push.ts";
import {
  PermanentJobError,
  RecipientRejectedError,
  type PushSender,
  type PushTarget,
} from "../lib/worker/index.ts";

interface Address {
  address: string;
  family: number;
}

export interface WebPushConfig {
  /** Khoá VAPID base64url: công khai = điểm không nén 65 byte, riêng = 32 byte. */
  publicKey: string;
  privateKey: string;
  /** Địa chỉ liên hệ trong JWT (https: của ứng dụng). */
  subject: string;
  /** Phải nhỏ hơn thời gian thuê việc của worker (60 s). */
  timeoutMs?: number;
  /** Chỉ để thử với máy chủ giả; production không truyền. */
  transport?: {
    resolve?: (host: string) => Promise<Address[]>;
    allow?: (ip: string) => boolean;
    port?: number;
    ca?: string;
  };
}

const V4_BLOCKED = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  V4_BLOCKED.addSubnet(addr, bits);
// IPv6: chỉ nhận 2000::/3 (unicast toàn cầu), trừ dải tài liệu và dải lồng địa chỉ IPv4 (Teredo, 6to4).
const V6_GLOBAL = new net.BlockList();
V6_GLOBAL.addSubnet("2000::", 3, "ipv6");
const V6_BLOCKED = new net.BlockList();
for (const [addr, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  V6_BLOCKED.addSubnet(addr, bits, "ipv6");

/** Địa chỉ Internet công khai? Loopback, nội bộ, link-local, metadata, multicast, IPv4 lồng trong IPv6, chuỗi lạ → false. */
export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return !V4_BLOCKED.check(ip);
  if (!net.isIPv6(ip) || ip.includes("%")) return false;
  return V6_GLOBAL.check(ip, "ipv6") && !V6_BLOCKED.check(ip, "ipv6");
}

const RECORD_SIZE = 4096;

/** Bản mã một record. `fixed` chỉ để đối chiếu vector của chuẩn; mặc định khoá tạm và salt ngẫu nhiên mỗi lần. */
export function encryptPayload(
  plaintext: Buffer,
  target: Pick<PushTarget, "p256dh" | "auth">,
  fixed?: { salt: Buffer; privateKey: Buffer },
): Buffer {
  const browserKey = Buffer.from(target.p256dh, "base64url");
  const ecdh: ECDH = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.privateKey);
  else ecdh.generateKeys();
  const serverKey = ecdh.getPublicKey();
  const salt = fixed?.salt ?? randomBytes(16);
  const derive = (key: Buffer, s: Buffer, info: Buffer | string, n: number) =>
    Buffer.from(hkdfSync("sha256", key, s, info, n));
  const ikm = derive(
    ecdh.computeSecret(browserKey),
    Buffer.from(target.auth, "base64url"),
    Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, serverKey]),
    32,
  );
  const cipher = createCipheriv(
    "aes-128-gcm",
    derive(ikm, salt, "Content-Encoding: aes128gcm\0", 16),
    derive(ikm, salt, "Content-Encoding: nonce\0", 12),
  );
  const header = Buffer.alloc(5);
  header.writeUInt32BE(RECORD_SIZE, 0);
  header.writeUInt8(serverKey.length, 4);
  return Buffer.concat([
    salt,
    header,
    serverKey,
    cipher.update(plaintext),
    cipher.update(Buffer.from([2])), // dấu record cuối
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

export function webPushSender(cfg: WebPushConfig): PushSender {
  const pub = Buffer.from(cfg.publicKey, "base64url");
  const own = createECDH("prime256v1");
  own.setPrivateKey(Buffer.from(cfg.privateKey, "base64url"));
  if (!own.getPublicKey().equals(pub))
    throw new Error("VAPID_PUBLIC_KEY không khớp VAPID_PRIVATE_KEY (hai khoá phải sinh cùng nhau)");
  const signingKey = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: cfg.privateKey,
      x: pub.subarray(1, 33).toString("base64url"),
      y: pub.subarray(33).toString("base64url"),
    },
  });
  const resolve = cfg.transport?.resolve ?? ((host: string) => lookup(host, { all: true }));
  const allow = cfg.transport?.allow ?? isPublicAddress;
  const timeoutMs = cfg.timeoutMs ?? 15_000;

  const authorization = (origin: string): string => {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const exp = Math.floor(msToSeconds(Date.now() + hoursToMs(12)));
    const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: origin, exp, sub: cfg.subject })}`;
    const sig = sign("sha256", Buffer.from(unsigned), { key: signingKey, dsaEncoding: "ieee-p1363" });
    return `vapid t=${unsigned}.${sig.toString("base64url")}, k=${cfg.publicKey}`;
  };

  return {
    async send(target, payload) {
      const endpoint = parsePushEndpoint(target.endpoint);
      if (endpoint === null) throw new RecipientRejectedError("Web Push: endpoint không hợp lệ");
      const url = new URL(endpoint);
      const body = encryptPayload(Buffer.from(payload), target);
      const signal = AbortSignal.timeout(timeoutMs);
      const status = await new Promise<number>((done, reject) => {
        const timedOut = () => reject(new Error("Web Push: hết thời gian chờ"));
        signal.addEventListener("abort", timedOut, { once: true });
        resolve(url.hostname)
          .then((addrs) => {
            if (signal.aborted) return;
            if (addrs.length === 0) throw new Error("Web Push: không phân giải được tên miền");
            if (!addrs.every((a) => allow(a.address)))
              throw new RecipientRejectedError("Web Push: endpoint trỏ vào địa chỉ nội bộ");
            const pinned = addrs[0]!;
            const rq = https.request(
              {
                host: pinned.address, // đúng địa chỉ vừa kiểm, không phân giải lần hai
                servername: url.hostname,
                port: cfg.transport?.port ?? 443,
                method: "POST",
                path: `${url.pathname}${url.search}`,
                agent: false,
                signal,
                ...(cfg.transport?.ca ? { ca: cfg.transport.ca } : {}),
                headers: {
                  host: url.host,
                  authorization: authorization(url.origin),
                  "content-type": "application/octet-stream",
                  "content-encoding": "aes128gcm",
                  "content-length": body.length,
                  // Máy tắt lâu hơn một ngày thì bỏ (thông báo vẫn nằm trong ứng dụng); `topic` thay bản cũ chưa nhận.
                  ttl: String(msToSeconds(hoursToMs(24))),
                  urgency: "normal",
                  topic: "xc-digest",
                },
              },
              (rs) => {
                done(rs.statusCode ?? 0);
                rs.destroy(); // không đọc thân: máy chủ lạ không giữ được kết nối
              },
            );
            rq.on("error", (e: NodeJS.ErrnoException) =>
              // Thông điệp gốc có thể chứa endpoint (đường dẫn là khoá gửi) → chỉ nêu mã lỗi.
              reject(new Error(`Web Push: lỗi kết nối ${e.code ?? e.name}`)),
            );
            rq.end(body);
          })
          .catch((e: unknown) =>
            reject(
              e instanceof PermanentJobError || (e instanceof Error && e.message.startsWith("Web Push"))
                ? e
                : new Error("Web Push: không phân giải được tên miền"),
            ),
          );
      });
      if (status >= 200 && status < 300) return "sent";
      if (status === 404 || status === 410) return "gone";
      const text = `Web Push: dịch vụ trả HTTP ${status}`;
      if (status === 408 || status === 429 || status >= 500) throw new Error(text);
      // 401 (chữ ký VAPID/đồng hồ máy chủ) và 413 (nội dung quá dài) là lỗi phía mình → DLQ. Còn lại (400, 403 sai khoá, 405, chuyển hướng…)
      // là endpoint này không dùng được nữa.
      throw status === 401 || status === 413 ? new PermanentJobError(text) : new RecipientRejectedError(text);
    },
  };
}
