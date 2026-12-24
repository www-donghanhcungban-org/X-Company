// i18n-ignore-file: lỗi gửi thư cho vận hành (last_error của outbox), không tới người dùng cuối
// Client SMTP tối thiểu (D-005) bằng node:net/tls, không phụ thuộc gói ngoài; tách khỏi lib/ vì lib/ không chứa client mạng (DB-TX-003).
// Mỗi thư một kết nối: EHLO → STARTTLS → AUTH → MAIL/RCPT/DATA → QUIT (RFC 5321, 3207, 4954). Luật an toàn:
//  - `smtp://` phải nâng lên TLS, có kiểm chứng chỉ; máy chủ xa không có STARTTLS → không gửi gì. Chỉ loopback được miễn;
//  - thông điệp lỗi chỉ có mã trả lời, không chép câu của máy chủ (thường chứa địa chỉ người nhận) và không có thông tin đăng nhập;
//  - địa chỉ chỉ nhận ASCII in được, không khoảng trắng, không `<>` → không chèn được lệnh SMTP.
import net, { type Socket } from "node:net";
import tls from "node:tls";
import {
  PermanentJobError,
  RecipientRejectedError,
  type MailMessage,
  type MailSender,
} from "../lib/worker/index.ts";

export interface SmtpConfig {
  /** smtp://[user:pass@]host[:587] (STARTTLS) hoặc smtps://…[:465] (TLS ngay). */
  url: string;
  /** Địa chỉ người gửi (không kèm tên hiển thị). */
  from: string;
  /** Trần cho CẢ phiên gửi; phải nhỏ hơn thời gian thuê việc của worker (60 s). */
  timeoutMs?: number;
  /** CA riêng (PEM), ngoài kho CA hệ thống. */
  ca?: string;
  /** Nối tới địa chỉ này thay cho host của URL (tên kiểm chứng chỉ vẫn theo URL). */
  connectHost?: string;
}

const ADDRESS_RE = /^[\x21-\x3b\x3d\x3f-\x7e]+@[A-Za-z0-9.-]+$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MAX_REPLY_CHARS = 64 * 1024;

interface Reply {
  code: number;
  lines: string[];
}

/** Đọc trả lời theo dòng; mỗi lúc chỉ một lời chờ (giao thức hỏi–đáp). */
class Conversation {
  private buf = "";
  private lines: string[] = [];
  private replies: Reply[] = [];
  private failure: Error | null = null;
  private waiter: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private readonly onData = (d: Buffer) => this.feed(d.toString("utf8"));
  private readonly onError = (e: Error) => this.fail(e);
  private readonly onClose = () => this.fail(new Error("SMTP: máy chủ đóng kết nối"));

  constructor(private socket: Socket) {
    this.listen(socket);
  }

  private listen(s: Socket): void {
    s.on("data", this.onData).on("error", this.onError).on("close", this.onClose);
  }

  fail(e: Error): void {
    this.failure ??= e;
    this.waiter?.reject(this.failure);
    this.waiter = null;
    this.socket.destroy();
  }

  private feed(text: string): void {
    this.buf += text;
    if (this.buf.length > MAX_REPLY_CHARS) return this.fail(new Error("SMTP: trả lời quá dài"));
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const line = this.buf.slice(0, nl).replace(/\r$/, "");
      this.buf = this.buf.slice(nl + 1);
      const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!m) return this.fail(new Error("SMTP: trả lời sai định dạng"));
      this.lines.push(m[3]!);
      if (m[2] === "-") {
        if (this.lines.length > 200) return this.fail(new Error("SMTP: trả lời quá dài"));
        continue;
      }
      const reply = { code: Number(m[1]), lines: this.lines };
      this.lines = [];
      if (this.waiter) {
        this.waiter.resolve(reply);
        this.waiter = null;
      } else this.replies.push(reply);
    }
  }

  read(): Promise<Reply> {
    const ready = this.replies.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => (this.waiter = { resolve, reject }));
  }

  ask(line: string): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.read();
  }

  write(data: string): void {
    this.socket.write(data);
  }

  /** Nâng lên TLS. Byte tới sớm trước bắt tay (chèn trả lời, CVE-2021-38371) → từ chối. */
  async upgrade(options: tls.ConnectionOptions): Promise<void> {
    if (this.buf !== "" || this.lines.length > 0 || this.replies.length > 0)
      throw new Error("SMTP: dữ liệu thừa trước khi bắt tay TLS");
    const raw = this.socket;
    raw.off("data", this.onData).off("close", this.onClose);
    const secure = tls.connect({ ...options, socket: raw });
    this.socket = secure;
    await new Promise<void>((resolve, reject) => {
      secure.once("secureConnect", resolve);
      secure.once("error", reject);
      secure.once("close", () => reject(new Error("SMTP: đứt kết nối khi bắt tay TLS")));
    });
    this.listen(secure);
  }

  /** Gửi nốt phần đã ghi rồi đóng, không chờ máy chủ. */
  end(): void {
    this.socket.destroySoon();
  }
}

/** Từ mã hoá RFC 2047, mỗi đoạn ≤ 75 ký tự, không cắt giữa một ký tự. */
function encodeHeader(text: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const ch of text.replace(/[\r\n]+/g, " ")) {
    if (Buffer.byteLength(chunk + ch) > 39) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString("base64")}?=`).join("\r\n ");
}

function buildMessage(from: string, m: MailMessage, now: Date): string {
  const body = Buffer.from(m.text.replace(/\r?\n/g, "\r\n")).toString("base64");
  return [
    `From: <${from}>`,
    `To: <${m.to}>`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${now.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${m.id}@${from.slice(from.lastIndexOf("@") + 1)}>`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    // base64 không bao giờ có dòng bắt đầu bằng dấu chấm nên không cần dot-stuffing.
    ...(body.match(/.{1,76}/g) ?? [""]),
  ].join("\r\n");
}

/**
 * RCPT bị từ chối 5xx là lỗi của chính hộp thư (không tồn tại, đầy, tên sai), không phải của cấu hình gửi? Mã mở rộng (RFC 3463) nói rõ nhất:
 * 5.1/5.2 = địa chỉ/hộp thư; còn lại (5.7 = chính sách, vd "relay access denied") phải tới tay vận hành vì có thể hỏng với mọi người.
 */
function mailboxRejected(r: Reply): boolean {
  const enhanced = /^5\.(\d{1,3})\.\d/.exec(r.lines[0] ?? "");
  return enhanced ? enhanced[1] === "1" || enhanced[1] === "2" : r.code >= 550 && r.code <= 553;
}

export function smtpSender(cfg: SmtpConfig): MailSender {
  const u = new URL(cfg.url);
  const implicit = u.protocol === "smtps:";
  const host = u.hostname;
  const port = Number(u.port === "" ? (implicit ? 465 : 587) : u.port);
  const user = decodeURIComponent(u.username);
  const pass = decodeURIComponent(u.password);
  const bareHost = host.replace(/^\[|\]$/g, "");
  const tlsOptions: tls.ConnectionOptions = {
    ...(net.isIP(bareHost) === 0 ? { servername: bareHost } : {}),
    host: bareHost,
    ...(cfg.ca ? { ca: cfg.ca } : {}),
  };
  const domain = cfg.from.slice(cfg.from.lastIndexOf("@") + 1);

  return {
    async send(m) {
      if (!ADDRESS_RE.test(m.to))
        throw new RecipientRejectedError("SMTP: địa chỉ người nhận không dùng được");
      const target = { host: cfg.connectHost ?? bareHost, port };
      const socket = implicit ? tls.connect({ ...tlsOptions, ...target }) : net.connect(target);
      const c = new Conversation(socket);
      const timer = setTimeout(() => c.fail(new Error("SMTP: hết thời gian chờ")), cfg.timeoutMs ?? 20_000);
      /** `rejects`: 5xx ở bước này là từ chối chính thư này (vĩnh viễn); bước khác là lỗi cấu hình/máy chủ → thử lại. */
      const expect = (r: Reply, code: number, step: string, rejects = false) => {
        if (r.code === code) return r;
        const text = `SMTP: ${step} bị trả ${r.code}`;
        throw rejects && r.code >= 500 ? new PermanentJobError(text) : new Error(text);
      };
      try {
        expect(await c.read(), 220, "lời chào");
        let ehlo = expect(await c.ask(`EHLO ${domain}`), 250, "EHLO");
        const has = (name: string) => ehlo.lines.find((l) => l.toUpperCase().split(/[ =]/)[0] === name);
        if (!implicit) {
          if (has("STARTTLS") !== undefined) {
            expect(await c.ask("STARTTLS"), 220, "STARTTLS");
            await c.upgrade(tlsOptions);
            ehlo = expect(await c.ask(`EHLO ${domain}`), 250, "EHLO");
          } else if (!LOOPBACK.has(host))
            throw new Error("SMTP: máy chủ không hỗ trợ STARTTLS, không gửi qua kênh không mã hoá");
        }
        if (user !== "") {
          const methods = (has("AUTH") ?? "").toUpperCase().split(/[ =]/).slice(1);
          const b64 = (s: string) => Buffer.from(s).toString("base64");
          if (methods.includes("PLAIN"))
            expect(await c.ask(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`), 235, "AUTH");
          else if (methods.includes("LOGIN")) {
            expect(await c.ask("AUTH LOGIN"), 334, "AUTH");
            expect(await c.ask(b64(user)), 334, "AUTH");
            expect(await c.ask(b64(pass)), 235, "AUTH");
          } else throw new Error("SMTP: máy chủ không có cách xác thực PLAIN/LOGIN");
        }
        expect(await c.ask(`MAIL FROM:<${cfg.from}>`), 250, "MAIL");
        const rcpt = await c.ask(`RCPT TO:<${m.to}>`);
        if (mailboxRejected(rcpt)) throw new RecipientRejectedError(`SMTP: RCPT bị trả ${rcpt.code}`);
        // 251 (sẽ chuyển tiếp) và 252 (không kiểm được nhưng nhận) cũng là chấp nhận (RFC 5321 §4.2.3).
        if (rcpt.code !== 251 && rcpt.code !== 252) expect(rcpt, 250, "RCPT", true);
        expect(await c.ask("DATA"), 354, "DATA");
        c.write(`${buildMessage(cfg.from, m, new Date())}\r\n.\r\n`);
        expect(await c.read(), 250, "nội dung", true);
        // Thư đã được nhận: lỗi khi chào tạm biệt không được làm gửi lại.
        c.write("QUIT\r\n");
        c.end();
      } catch (err) {
        c.fail(err instanceof Error ? err : new Error("SMTP: lỗi không rõ"));
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
