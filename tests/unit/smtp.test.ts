// Client SMTP tự viết (adapters/smtp.ts) với máy chủ SMTP giả chạy ngay trong tiến trình test (net/tls), không gọi mạng ngoài.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net, { type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import tls from "node:tls";
import { smtpSender } from "../../adapters/smtp.ts";
import { PermanentJobError, RecipientRejectedError } from "../../lib/worker/index.ts";

let dir: string;
let key: string, cert: string;
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "xc-smtp-"));
  const k = path.join(dir, "k.pem");
  const c = path.join(dir, "c.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      k,
      "-out",
      c,
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  key = readFileSync(k, "utf8");
  cert = readFileSync(c, "utf8");
});
after(() => rmSync(dir, { recursive: true, force: true }));

interface FakeOpts {
  starttls?: boolean;
  auth?: string;
  /** Trả lời thay cho mặc định theo lệnh đầu dòng (vd RCPT) hoặc nguyên dòng. */
  replies?: Record<string, string>;
  /** Không trả lời gì (kiểm hết giờ). */
  mute?: boolean;
}
interface Seen {
  commands: string[];
  data: string;
  secure: boolean;
}

async function fakeSmtp(o: FakeOpts = {}) {
  const seen: Seen = { commands: [], data: "", secure: false };
  const sockets = new Set<Socket>();
  const serve = (s: Socket, secure: boolean) => {
    let buf = "";
    let inData = false;
    s.on("error", () => undefined);
    s.on("data", (d) => {
      buf += d.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          seen.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          s.write(o.replies?.END ?? "250 2.0.0 nhan\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        seen.commands.push(line);
        const verb = line.split(/[ :]/)[0]!.toUpperCase();
        const custom = o.replies?.[line] ?? o.replies?.[verb];
        if (custom !== undefined) s.write(custom);
        else if (verb === "EHLO") {
          const ext = [
            "fake",
            ...(o.starttls && !secure ? ["STARTTLS"] : []),
            ...(o.auth ? [`AUTH ${o.auth}`] : []),
          ];
          s.write(ext.map((x, i) => `250${i === ext.length - 1 ? " " : "-"}${x}\r\n`).join(""));
        } else if (verb === "STARTTLS") {
          s.write("220 san sang\r\n");
          s.removeAllListeners("data");
          const t = new tls.TLSSocket(s, { isServer: true, key, cert });
          seen.secure = true;
          serve(t, true);
          return;
        } else if (verb === "DATA") {
          inData = true;
          s.write("354 gui di\r\n");
        } else if (verb === "AUTH") s.write("235 ok\r\n");
        else if (verb === "QUIT") {
          s.write("221 tam biet\r\n");
          s.end();
        } else s.write("250 ok\r\n");
      }
    });
  };
  const server = net.createServer((s) => {
    sockets.add(s);
    if (o.mute) return void s.on("error", () => undefined);
    s.write("220 fake ESMTP\r\n");
    serve(s, false);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const MAIL = {
  to: "nv@x.test",
  subject: "Bạn có thông báo mới",
  text: "Dòng một\n.dòng bắt đầu bằng chấm\nHết",
  id: "digest-7",
};
const decode = (data: string) =>
  Buffer.from(data.slice(data.indexOf("\r\n\r\n") + 4).replace(/\r\n/g, ""), "base64").toString("utf8");

describe("gửi email qua SMTP", () => {
  test("STARTTLS + AUTH PLAIN; tiêu đề/thân tiếng Việt; Message-ID ổn định theo sự kiện", async () => {
    const srv = await fakeSmtp({ starttls: true, auth: "LOGIN PLAIN" });
    try {
      await smtpSender({
        url: `smtp://user:m%40t@localhost:${srv.port}`,
        from: "no-reply@x.test",
        ca: cert,
      }).send(MAIL);
      const c = srv.seen.commands;
      assert.equal(srv.seen.secure, true);
      assert.ok(c.indexOf("STARTTLS") < c.findIndex((x) => x.startsWith("AUTH")), "chỉ gửi mật khẩu sau TLS");
      assert.ok(c.includes(`AUTH PLAIN ${Buffer.from("\0user\0m@t").toString("base64")}`));
      assert.ok(c.includes("MAIL FROM:<no-reply@x.test>"));
      assert.ok(c.includes("RCPT TO:<nv@x.test>"));
      assert.equal(decode(srv.seen.data), MAIL.text.replace(/\n/g, "\r\n"));
      assert.match(srv.seen.data, /^Message-ID: <digest-7@x\.test>\r$/m);
      assert.match(srv.seen.data, /^Auto-Submitted: auto-generated\r$/m);
      const subject = [...srv.seen.data.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
        .map((m) => Buffer.from(m[1]!, "base64").toString("utf8"))
        .join("");
      assert.equal(subject, MAIL.subject);
      assert.ok(srv.seen.data.split("\r\n").every((l) => l.length <= 78));
    } finally {
      await srv.close();
    }
  });

  test("AUTH LOGIN khi máy chủ không có PLAIN", async () => {
    const srv = await fakeSmtp({ auth: "LOGIN", replies: { AUTH: "334 VXNlcm5hbWU6\r\n" } });
    try {
      // Máy chủ giả trả 250 cho hai dòng tên/mật khẩu; client phải nhận mã sai và báo lỗi mà không lộ mật khẩu.
      await assert.rejects(
        smtpSender({ url: `smtp://user:bi-mat@localhost:${srv.port}`, from: "a@x.test" }).send(MAIL),
        (e: Error) => !e.message.includes("bi-mat") && !e.message.includes("nv@x.test"),
      );
      assert.ok(srv.seen.commands.includes("AUTH LOGIN"));
      assert.ok(srv.seen.commands.includes(Buffer.from("user").toString("base64")));
    } finally {
      await srv.close();
    }
  });

  test("máy chủ xa không có STARTTLS → từ chối gửi, không lộ mật khẩu lên đường truyền", async () => {
    const srv = await fakeSmtp({ auth: "PLAIN" });
    try {
      const send = smtpSender({
        url: `smtp://user:bi-mat@mail.x.test:${srv.port}`,
        from: "a@x.test",
        connectHost: "127.0.0.1",
      }).send(MAIL);
      await assert.rejects(send, /STARTTLS/);
      assert.ok(!srv.seen.commands.some((c) => c.startsWith("AUTH") || c.startsWith("MAIL")));
    } finally {
      await srv.close();
    }
  });

  test("chứng chỉ không tin cậy → lỗi, không gửi", async () => {
    const srv = await fakeSmtp({ starttls: true });
    try {
      await assert.rejects(
        smtpSender({ url: `smtp://localhost:${srv.port}`, from: "a@x.test" }).send(MAIL),
        (e: Error) => !(e instanceof PermanentJobError),
      );
      assert.equal(srv.seen.data, "");
    } finally {
      await srv.close();
    }
  });

  test("AUTH LOGIN đủ ba bước thành công → gửi được", async () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    const srv = await fakeSmtp({
      auth: "LOGIN",
      replies: {
        AUTH: "334 VXNlcm5hbWU6\r\n",
        [b64("user")]: "334 UGFzc3dvcmQ6\r\n",
        [b64("mk")]: "235 ok\r\n",
      },
    });
    try {
      await smtpSender({ url: `smtp://user:mk@localhost:${srv.port}`, from: "a@x.test" }).send(MAIL);
      assert.equal(decode(srv.seen.data), MAIL.text.replace(/\n/g, "\r\n"));
    } finally {
      await srv.close();
    }
  });

  test("RCPT trả 251/252 là chấp nhận (RFC 5321 §4.2.3) → vẫn gửi", async () => {
    for (const reply of ["251 User not local; will forward\r\n", "252 se thu giao\r\n"]) {
      const srv = await fakeSmtp({ replies: { RCPT: reply } });
      try {
        await smtpSender({ url: `smtp://localhost:${srv.port}`, from: "a@x.test" }).send(MAIL);
        assert.notEqual(srv.seen.data, "", reply);
      } finally {
        await srv.close();
      }
    }
  });

  test("5xx ở RCPT → hộp thư bị từ chối; vì chính sách (5.7.x) → lỗi vận hành; không chép nguyên văn địa chỉ; 4xx → lỗi tạm", async () => {
    for (const [reply, permanent, rejected] of [
      ["550 5.1.1 <nv@x.test> khong ton tai\r\n", true, true],
      ["550 khong co hop thu\r\n", true, true],
      ["550 5.7.1 khong duoc chuyen tiep\r\n", true, false],
      ["530 phai xac thuc\r\n", true, false],
      ["451 4.3.0 thu lai\r\n", false, false],
    ] as const) {
      const srv = await fakeSmtp({ replies: { RCPT: reply } });
      try {
        await assert.rejects(
          smtpSender({ url: `smtp://localhost:${srv.port}`, from: "a@x.test" }).send(MAIL),
          (e: Error) => {
            assert.equal(e instanceof PermanentJobError, permanent, reply);
            assert.equal(e instanceof RecipientRejectedError, rejected, reply);
            assert.doesNotMatch(e.message, /nv@x\.test/);
            assert.match(e.message, new RegExp(reply.slice(0, 3)));
            return true;
          },
        );
      } finally {
        await srv.close();
      }
    }
  });

  test("địa chỉ có xuống dòng hoặc dấu <> → từ chối trước khi mở kết nối (chống chèn lệnh)", async () => {
    const srv = await fakeSmtp();
    try {
      for (const to of ["a@x.test\r\nRCPT TO:<b@x.test>", "a@x.test> SIZE=1", "việt@x.test", ""])
        await assert.rejects(
          smtpSender({ url: `smtp://localhost:${srv.port}`, from: "a@x.test" }).send({ ...MAIL, to }),
          PermanentJobError,
        );
      assert.deepEqual(srv.seen.commands, []);
    } finally {
      await srv.close();
    }
  });

  test("máy chủ im lặng → hết giờ, lỗi tạm; không kết nối được → lỗi tạm", async () => {
    const srv = await fakeSmtp({ mute: true });
    const cfg = { url: `smtp://localhost:${srv.port}`, from: "a@x.test", timeoutMs: 200 };
    try {
      await assert.rejects(smtpSender(cfg).send(MAIL), /hết thời gian chờ/);
    } finally {
      await srv.close();
    }
    await assert.rejects(smtpSender(cfg).send(MAIL), (e: Error) => !(e instanceof PermanentJobError));
  });
});
