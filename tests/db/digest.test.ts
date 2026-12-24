// Bản gộp email/Web Push (D-005): giờ yên lặng hoãn chứ không bỏ, một bản cho nhiều thông báo, không gửi trùng, kênh tắt không mất gì,
// nội dung không có thông tin của đối tượng. Postgres thật, đi trọn outbox; người gửi là hàm giả.
import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, test } from "node:test";
import { withTx } from "../../lib/db/index.ts";
import { disableUser } from "../../lib/identity/auth.ts";
import { createSession } from "../../lib/identity/session.ts";
import { isQuietHour, queueDigests } from "../../lib/notify/digest.ts";
import { addNotifications, markRead } from "../../lib/notify/index.ts";
import { subscribePush } from "../../lib/notify/push.ts";
import {
  PermanentJobError,
  RecipientRejectedError,
  registerDigests,
  Registry,
  runLoops,
  runOnce,
  type MailMessage,
  type OutboundChannels,
} from "../../lib/worker/index.ts";
import { z } from "zod";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

const at = (hhmm: string, day = "2026-12-01") => new Date(`${day}T${hhmm}+07:00`);

test("giờ yên lặng 21:00–07:00 giờ Việt Nam: đúng biên", () => {
  for (const q of ["21:00:00", "23:59:59", "00:00:00", "06:59:59"]) assert.equal(isQuietHour(at(q)), true, q);
  for (const d of ["07:00:00", "12:00:00", "20:59:59"]) assert.equal(isQuietHour(at(d)), false, d);
});

describe("bản gộp", () => {
  let db: TestDb;
  let companyId: string;
  let a: { userId: string; email: string }, b: { userId: string; email: string };
  let seq = 0;
  let mails: MailMessage[] = [];
  let pushes: { endpoint: string; payload: string }[] = [];
  let pushResult: "sent" | "gone" | Error = "sent";
  let mailError: Error | null = null;
  const channels: OutboundChannels = {
    mail: { send: (m) => (mailError ? Promise.reject(mailError) : Promise.resolve(void mails.push(m))) },
    push: {
      send: (t, payload) => {
        pushes.push({ endpoint: t.endpoint, payload });
        return pushResult instanceof Error ? Promise.reject(pushResult) : Promise.resolve(pushResult);
      },
    },
  };
  const both = { mail: true, push: true };

  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany()).companyId;
    a = await seedUser(companyId);
    b = await seedUser(companyId);
  });
  after(async () => {
    await db.close();
  });
  beforeEach(async () => {
    for (const t of ["notification", "processed_message", "outbox_event", "push_subscription"])
      await db.admin.query(`DELETE FROM ${t}`);
    mails = [];
    pushes = [];
    pushResult = "sent";
    mailError = null;
    await db.admin.query("UPDATE app_user SET mail_rejected_at = NULL");
  });

  /** Thông báo tạo lúc `when` cho từng người. */
  const notify = async (when: Date, ...users: { userId: string }[]) => {
    const sourceEventId = ++seq;
    await withTx((tx) =>
      addNotifications(
        tx,
        {
          companyId,
          topic: "inquiry.assigned",
          refType: "inquiry",
          refId: randomUUID(),
          code: "LH-MAT",
          sourceEventId,
        },
        users.map((u) => u.userId),
      ),
    );
    await db.admin.query("UPDATE notification SET created_at = $1 WHERE source_event_id = $2", [
      when,
      sourceEventId,
    ]);
  };
  const subscribe = async (u: { userId: string }) => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    const endpoint = `https://push.example.com/${randomUUID()}`;
    await withTx(async (tx) => {
      const s = await createSession(tx, u.userId);
      await subscribePush(
        tx,
        { companyId, userId: u.userId, sessionId: s.id, requestId: randomUUID() },
        {
          endpoint,
          keys: { p256dh: e.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") },
        },
      );
    });
    return endpoint;
  };
  /** Đồng hồ outbox đi theo giờ thật (next_attempt_at = now()); `clock` là giờ xét giờ yên lặng. */
  const work = (clock: Date, ch: OutboundChannels = channels, o: { maxAttempts?: number } = {}) =>
    runOnce({
      registry: registerDigests(new Registry(), ch, () => clock),
      batchSize: 100,
      now: () => new Date(Date.now() + 3_600_000),
      ...o,
    });

  test("ban đêm không gửi; 07:00 gửi MỘT bản cho cả ba thông báo, đúng số chưa đọc; quét lại không gửi nữa", async () => {
    const endpoint = await subscribe(a);
    for (const h of ["21:30:00", "22:00:00", "23:00:00"]) await notify(at(h), a);
    assert.deepEqual(await queueDigests(db.app, both, at("23:30:00")), { mail: 0, push: 0 });
    const morning = at("07:00:00", "2026-12-02");
    assert.deepEqual(await queueDigests(db.app, both, morning), { mail: 1, push: 1 });
    assert.equal((await work(morning)).done, 2);
    assert.equal(mails.length, 1);
    assert.equal(mails[0]!.to, a.email);
    assert.match(mails[0]!.text, /3 thông báo chưa đọc/);
    assert.match(mails[0]!.text, /http:\/\/xc\.test\/app\/thong-bao/);
    assert.deepEqual(
      pushes.map((p) => p.endpoint),
      [endpoint],
    );
    // Không lộ gì của đối tượng ra kênh ngoài.
    assert.doesNotMatch(JSON.stringify([mails, pushes]), /LH-MAT|inquiry/);
    assert.deepEqual(await queueDigests(db.app, both, new Date(morning.getTime() + 60_000)), {
      mail: 0,
      push: 0,
    });
  });

  test("hai worker quét cùng lúc → mỗi người vẫn một bản", async () => {
    await notify(at("09:00:00"), a, b);
    const r = await Promise.all([1, 2, 3].map(() => queueDigests(db.app, both, at("09:01:00"))));
    assert.equal(
      r.reduce((n, x) => n + x.mail, 0),
      2,
    );
    await work(at("09:01:00"));
    assert.deepEqual(mails.map((m) => m.to).sort(), [a.email, b.email].sort());
  });

  test("email cách nhau ít nhất một giờ, phần đến giữa chừng gộp vào bản sau; push thì đi ngay", async () => {
    await subscribe(a);
    await notify(at("09:00:00"), a);
    assert.deepEqual(await queueDigests(db.app, both, at("09:01:00")), { mail: 1, push: 1 });
    assert.equal((await work(at("09:01:00"))).done, 2);
    await notify(at("09:10:00"), a);
    assert.deepEqual(await queueDigests(db.app, both, at("09:11:00")), { mail: 0, push: 1 });
    assert.deepEqual(await queueDigests(db.app, both, at("10:02:00")), { mail: 1, push: 0 });
  });

  test("đã đọc trước khi gom hoặc trước khi gửi → không gửi; không có trình duyệt nào → push không gom, bật sau vẫn còn", async () => {
    await notify(at("09:00:00"), a);
    assert.deepEqual(await queueDigests(db.app, both, at("09:01:00")), { mail: 1, push: 0 });
    await markRead(db.app, companyId, a.userId, "all");
    assert.equal((await work(at("09:01:00"))).done, 1);
    assert.equal(mails.length, 0);
    await notify(at("11:00:00"), a);
    await queueDigests(db.app, { mail: false, push: true }, at("11:01:00"));
    await subscribe(a);
    assert.equal((await queueDigests(db.app, { mail: false, push: true }, at("11:05:00"))).push, 1);
    await markRead(db.app, companyId, a.userId, "all");
    assert.equal((await queueDigests(db.app, both, at("13:00:00"))).mail, 0);
  });

  test("việc đã gom mà tới lượt trong giờ yên lặng, hoặc kênh vừa bị gỡ cấu hình → chờ, không tính lỗi, gửi sau đúng một lần", async () => {
    await notify(at("20:58:00"), a);
    await queueDigests(db.app, both, at("20:59:00"));
    assert.equal((await work(at("21:00:00"))).deferred, 1);
    assert.equal((await work(at("20:59:30"), {})).claimed, 0, "đang chờ tới hạn thử lại");
    await db.admin.query("UPDATE outbox_event SET next_attempt_at = now()");
    assert.equal((await work(at("08:00:00", "2026-12-02"), {})).deferred, 1);
    assert.equal(mails.length, 0);
    await db.admin.query("UPDATE outbox_event SET next_attempt_at = now()");
    assert.equal((await work(at("08:00:00", "2026-12-02"))).done, 1);
    assert.equal(mails.length, 1);
    assert.equal((await db.admin.query("SELECT attempts FROM outbox_event")).rows[0].attempts, 1);
  });

  test("push: 410 → xoá đúng đăng ký đó, có audit hệ thống; lỗi vĩnh viễn → DLQ; trình duyệt khác không bị gửi lặp", async () => {
    const [one, two] = [await subscribe(a), await subscribe(a)];
    await notify(at("09:00:00"), a);
    assert.equal((await queueDigests(db.app, both, at("09:01:00"))).push, 2);
    pushResult = "gone";
    await work(at("09:01:00"));
    assert.deepEqual(pushes.map((p) => p.endpoint).sort(), [one, two].sort());
    assert.equal((await db.admin.query("SELECT 1 FROM push_subscription")).rowCount, 0);
    const audit = await db.admin.query("SELECT actor_user_id FROM audit_event WHERE action = 'push.expire'");
    assert.deepEqual(
      audit.rows.map((r) => r.actor_user_id),
      [null, null],
    );
    pushes = [];
    await subscribe(a);
    await notify(at("10:00:00"), a);
    await queueDigests(db.app, { mail: false, push: true }, at("10:01:00"));
    pushResult = new PermanentJobError("Web Push: dịch vụ trả HTTP 400");
    assert.equal((await work(at("10:01:00"))).dead, 1);
    assert.equal(pushes.length, 1);
  });

  test("tài khoản bị vô hiệu sau khi gom → không gửi gì; đăng ký push mất theo phiên", async () => {
    const c = await seedUser(companyId);
    await subscribe(c);
    await notify(at("09:00:00"), c);
    assert.deepEqual(await queueDigests(db.app, both, at("09:01:00")), { mail: 1, push: 1 });
    await withTx((tx) => disableUser(tx, null, c.userId, "nghỉ"));
    assert.equal((await db.admin.query("SELECT 1 FROM push_subscription")).rowCount, 0);
    assert.equal((await work(at("09:01:00"))).done, 2);
    assert.deepEqual([mails.length, pushes.length], [0, 0]);
    await notify(at("09:05:00"), c);
    assert.deepEqual(await queueDigests(db.app, both, at("12:00:00")), { mail: 0, push: 0 });
  });

  test("bật kênh lần đầu: chỉ phần chưa đọc trong ba ngày gần nhất, một bản", async () => {
    await notify(at("09:00:00", "2026-11-20"), a);
    assert.equal((await queueDigests(db.app, both, at("09:00:00"))).mail, 0);
    await notify(at("09:00:00", "2026-11-29"), a);
    assert.equal((await queueDigests(db.app, { mail: false, push: false }, at("09:00:00"))).mail, 0);
    assert.equal((await queueDigests(db.app, both, at("09:00:00"))).mail, 1);
  });

  /** Trạng thái các việc bản gộp còn trong outbox. */
  const jobs = async () =>
    (await db.admin.query("SELECT topic, status, attempts, last_error FROM outbox_event ORDER BY id")).rows;

  test("kênh ngoài treo: việc khác trong outbox vẫn chạy ngay; email treo không chặn push (AUD-ARCH-005)", async () => {
    await subscribe(a);
    await notify(at("09:00:00"), a, b);
    assert.deepEqual(await queueDigests(db.app, both, at("09:01:00")), { mail: 2, push: 1 });
    let release = () => {};
    const hung = new Promise<void>((r) => (release = r));
    let probed = () => {};
    const probe = new Promise<string>((r) => (probed = () => r("đã chạy")));
    let pushed = () => {};
    const push = new Promise<string>((r) => (pushed = () => r("đã đẩy")));
    const ctl = new AbortController();
    const registry = new Registry().register({
      consumer: "probe",
      match: "probe.in_app",
      schema: z.object({}),
      handle: () => Promise.resolve(probed()),
    });
    const running = runLoops(ctl.signal, {
      registry: registerDigests(
        registry,
        {
          mail: { send: () => hung },
          push: { send: () => (pushed(), hung.then(() => "sent" as const)) },
        },
        () => at("09:01:00"),
      ),
      pollMs: 20,
    });
    const late = new Promise<string>((r) => setTimeout(() => r("bị chặn"), 5_000).unref());
    try {
      assert.equal(await Promise.race([push, late]), "đã đẩy");
      await db.admin.query("INSERT INTO outbox_event (topic, payload) VALUES ('probe.in_app', '{}')");
      assert.equal(await Promise.race([probe, late]), "đã chạy");
    } finally {
      ctl.abort();
      release();
      await running;
    }
  });

  test("máy chủ thư/push hỏng tạm mười phút rồi hồi phục → vẫn gửi đúng một bản; hỏng mãi mới vào DLQ", async () => {
    await subscribe(a);
    await notify(at("09:00:00"), a);
    await queueDigests(db.app, both, at("09:01:00"));
    const start = Date.now() + 1_000;
    let clock = start;
    const tick = () =>
      runOnce({
        registry: registerDigests(new Registry(), channels, () => at("09:01:00")),
        now: () => new Date(clock),
        rand: () => 0,
      });
    mailError = new Error("SMTP: RCPT bị trả 451");
    pushResult = new Error("Web Push: dịch vụ trả HTTP 503");
    for (; clock < start + 600_000; clock += 5_000) assert.equal((await tick()).dead, 0);
    assert.equal(mails.length, 0);
    pushes = [];
    mailError = null;
    pushResult = "sent";
    for (; clock < start + 1_800_000; clock += 60_000) await tick();
    assert.deepEqual([mails.length, pushes.length], [1, 1]);
    assert.deepEqual(
      (await jobs()).map((j) => j.status),
      ["done", "done"],
    );

    await notify(at("13:00:00"), a);
    await queueDigests(db.app, { mail: true, push: false }, at("13:01:00"));
    mailError = new Error("SMTP: RCPT bị trả 451");
    const again = clock;
    let dead = 0;
    for (; dead === 0 && clock < again + 24 * 3_600_000; clock += 60_000) dead = (await tick()).dead;
    assert.equal(dead, 1, "có trần, không thử mãi");
    assert.ok(clock - again > 2 * 3_600_000, "phủ được vài giờ hỏng");
  });

  test("hộp thư bị từ chối → đóng việc, ghi audit, ngừng gom email cho người đó bảy ngày; không vào DLQ, người khác không ảnh hưởng", async () => {
    await notify(at("09:00:00"), a);
    await queueDigests(db.app, both, at("09:01:00"));
    mailError = new RecipientRejectedError("SMTP: RCPT bị trả 550");
    assert.equal((await work(at("09:01:00"))).done, 1);
    const audit = await db.admin.query(
      "SELECT actor_user_id, object_id FROM audit_event WHERE action = 'mail.reject'",
    );
    assert.deepEqual(audit.rows, [{ actor_user_id: null, object_id: a.userId }]);
    mailError = null;
    await notify(at("11:00:00"), a, b);
    assert.equal((await queueDigests(db.app, both, at("11:01:00"))).mail, 1, "chỉ người kia");
    await db.admin.query("DELETE FROM notification");
    await notify(at("09:00:00", "2026-12-08"), a);
    assert.equal(
      (await queueDigests(db.app, both, at("09:00:30", "2026-12-08"))).mail,
      0,
      "chưa đủ bảy ngày",
    );
    assert.equal(
      (await queueDigests(db.app, both, at("09:01:01", "2026-12-08"))).mail,
      1,
      "hết hạn thì thử lại",
    );
  });

  test("dịch vụ push từ chối hẳn đăng ký → xoá đăng ký có audit, không vào DLQ, lần sau không gom", async () => {
    await subscribe(a);
    await notify(at("09:00:00"), a);
    await queueDigests(db.app, { mail: false, push: true }, at("09:01:00"));
    pushResult = new RecipientRejectedError("Web Push: dịch vụ trả HTTP 403");
    assert.equal((await work(at("09:01:00"))).done, 1);
    assert.equal((await db.admin.query("SELECT 1 FROM push_subscription")).rowCount, 0);
    await notify(at("09:10:00"), a);
    assert.equal((await queueDigests(db.app, both, at("09:11:00"))).push, 0);
  });

  test("bản gộp còn chờ qua đêm → 07:00 chỉ một email và một push, đủ số chưa đọc; phút sau không gửi thêm", async () => {
    await subscribe(a);
    await notify(at("20:58:00"), a);
    assert.deepEqual(await queueDigests(db.app, both, at("20:59:58")), { mail: 1, push: 1 });
    assert.equal((await work(at("21:00:00"))).deferred, 2);
    await notify(at("23:00:00"), a);
    const morning = at("07:00:00", "2026-12-02");
    assert.deepEqual(await queueDigests(db.app, both, morning), { mail: 0, push: 0 });
    await db.admin.query("UPDATE outbox_event SET next_attempt_at = now()");
    assert.equal((await work(morning)).done, 2);
    assert.deepEqual([mails.length, pushes.length], [1, 1]);
    assert.match(mails[0]!.text, /2 thông báo chưa đọc/);
    for (const later of ["07:01:00", "07:59:00", "08:30:00"])
      assert.deepEqual(
        await queueDigests(db.app, both, at(later, "2026-12-02")),
        { mail: 0, push: 0 },
        later,
      );
  });

  test("câu đóng việc ở RUNBOOK Rollback: chỉ đóng việc worker tự sinh, việc khác giữ nguyên", async () => {
    const runbook = readFileSync(new URL("../../docs/ops/RUNBOOK.md", import.meta.url), "utf8");
    const sql = /-c "(update outbox_event set status = 'done'[^"]+)"/.exec(runbook)?.[1];
    assert.ok(sql, "RUNBOOK phải có câu đóng việc");
    await db.admin.query(
      "INSERT INTO outbox_event (topic, payload) SELECT x, '{}' FROM unnest($1::text[]) AS x",
      [
        [
          "notify.digest_mail",
          "notify.digest_push",
          "approval.requested",
          "approval.consent_needed",
          "task.due_soon",
          "task.overdue",
          "task.assigned",
          "request.approved",
          "files.blob_delete",
        ],
      ],
    );
    await db.admin.query(sql);
    const open = await db.admin.query(
      "SELECT topic FROM outbox_event WHERE status = 'pending' ORDER BY topic",
    );
    assert.deepEqual(
      open.rows.map((r) => r.topic),
      ["files.blob_delete", "request.approved", "task.assigned"],
    );
  });
});
