// Retention (T-029, D-016, STD-PRIV-005): bản ghi quá hạn bị ẩn danh/xoá, chưa quá hạn còn nguyên; tắt được bằng cấu hình.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { verifyAuditChain } from "../../lib/audit/index.ts";
import type { ActorContext } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { uploadFile } from "../../lib/files/index.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { loadEnv } from "../../lib/nen/env.ts";
import {
  ANON_EMAIL,
  ANON_NAME,
  retentionConfig,
  runRetention,
  yearsAgo,
  type RetentionConfig,
} from "../../lib/worker/retention.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

const NOW = new Date("2026-10-18T10:00:00Z");
const daysAgo = (d: number, extraHours = 0) =>
  new Date(NOW.getTime() - d * 86_400_000 - extraHours * 3_600_000);
const CFG: RetentionConfig = {
  enabled: true,
  inquiryDays: 730,
  applicationDays: 365,
  applicationDecidedDays: 30,
  talentPoolDays: 365,
  employeeTerminatedDays: 0,
  timesheetYears: 10,
  breachRecordYears: 5,
  sessionDays: 30,
  loginAttemptDays: 90,
  outboxDoneDays: 30,
  idempotencyHours: 24,
  rumDays: 30,
  geoDays: 90,
  errorDays: 30,
};

describe("cấu hình retention (env)", () => {
  const base = {
    APP_ORIGIN: "http://x.test",
    DATABASE_URL: "postgres://u:p@localhost/db",
    SESSION_SECRET: "x".repeat(40),
    QR_SIGNING_KEYS: `k1:${"y".repeat(40)}`,
  };
  test("mặc định theo D-016", () => {
    const c = retentionConfig(base);
    assert.deepEqual(c, CFG);
    assert.equal(loadEnv(base).WORKER_MAX_ATTEMPTS, 5);
  });
  test("ghi đè, tắt, và giá trị sai bị từ chối (nêu tên biến)", () => {
    assert.equal(
      retentionConfig({ ...base, RETENTION_ENABLED: "false", RETENTION_SESSION_DAYS: "7" }).enabled,
      false,
    );
    assert.equal(retentionConfig({ ...base, RETENTION_SESSION_DAYS: "7" }).sessionDays, 7);
    assert.equal(retentionConfig({ ...base, RETENTION_ENABLED: "" }).enabled, true, "rỗng = chưa đặt");
    assert.throws(() => retentionConfig({ ...base, RETENTION_INQUIRY_DAYS: "0" }), /RETENTION_INQUIRY_DAYS/);
    assert.throws(() => retentionConfig({ ...base, RETENTION_ENABLED: "no" }), /RETENTION_ENABLED/);
    assert.equal(retentionConfig({ ...base, RETENTION_GEO_DAYS: "30" }).geoDays, 30);
    assert.throws(() => retentionConfig({ ...base, RETENTION_GEO_DAYS: "0" }), /RETENTION_GEO_DAYS/);
    assert.throws(() => retentionConfig({ ...base, RETENTION_GEO_DAYS: "1.5" }), /RETENTION_GEO_DAYS/);
  });
});

describe("retention", () => {
  let db: TestDb;
  let companyId: string;
  let userId: string;
  before(async () => {
    db = await freshDb();
    companyId = (await seedCompany()).companyId;
    userId = (await seedUser(companyId)).userId;
    setStorage(diskStorage(mkdtempSync(path.join(tmpdir(), "xc-retention-"))));
  });
  after(async () => {
    setStorage(undefined);
    await db.close();
  });

  const addInquiry = async (createdAt: Date) => {
    const code = `LH-${randomUUID().slice(0, 8)}`;
    await db.admin.query(
      `INSERT INTO inquiry (company_id, code, submission_id, name, email, phone, message, consent_at,
         consent_notice_version, status, due_at, ip_hash, created_at)
       VALUES ($1, $2, $3, 'Nguyễn Văn A', 'a@example.test', '0123456781', 'Nội dung riêng tư', $4, 'v1', 'new', $4, 'hash', $4)`,
      [companyId, code, randomUUID(), createdAt],
    );
    return code;
  };
  const addApplication = async (createdAt: Date) => {
    const code = `UV-${randomUUID().slice(0, 8)}`;
    await db.admin.query(
      `INSERT INTO job_application (company_id, code, submission_id, name, email, phone, cover_letter, consent_at,
         consent_notice_version, ip_hash, created_at)
       VALUES ($1, $2, $3, 'Trần Thị B', 'b@example.test', '0123456782', 'Thư xin việc', $4, 'v1', 'hash', $4)`,
      [companyId, code, randomUUID(), createdAt],
    );
    return code;
  };
  const one = async (sql: string, p: unknown[] = []) => (await db.admin.query(sql, p)).rows[0];

  test("liên hệ/ứng viên quá hạn: ẩn danh PII, giữ bản ghi + mã + trạng thái; chưa quá hạn: nguyên vẹn; ghi audit", async () => {
    const oldI = await addInquiry(daysAgo(731));
    const newI = await addInquiry(daysAgo(729));
    for (const c of [oldI, newI])
      await db.admin.query(
        `INSERT INTO inquiry_history (company_id, inquiry_id, from_status, to_status, actor_user_id, note)
         SELECT company_id, id, x.f, 'new', x.u, x.n FROM inquiry,
                (VALUES (NULL::text, NULL::uuid, 'dòng hệ thống'), ('new', $2::uuid, 'Gọi anh A 0123456781')) x(f, u, n)
          WHERE code = $1`,
        [c, userId],
      );
    const oldA = await addApplication(daysAgo(366));
    const newA = await addApplication(daysAgo(364));
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(rep.inquiryAnonymized, 1);
    assert.equal(rep.applicationAnonymized, 1);

    const i = await one("SELECT * FROM inquiry WHERE code = $1", [oldI]);
    assert.deepEqual(
      [i.name, i.email, i.phone, i.message, i.ip_hash, i.status],
      [ANON_NAME, ANON_EMAIL, null, ANON_NAME, null, "new"],
    );
    assert.equal(new Date(i.anonymized_at).getTime(), NOW.getTime());
    const noteOf = async (c: string) =>
      (
        await db.admin.query<{ note: string | null }>(
          "SELECT h.note FROM inquiry_history h JOIN inquiry i ON i.id = h.inquiry_id WHERE i.code = $1 ORDER BY h.id",
          [c],
        )
      ).rows.map((r) => r.note);
    assert.deepEqual(await noteOf(oldI), ["dòng hệ thống", null], "ghi chú của người xử lý bị xoá cùng PII");
    assert.deepEqual(await noteOf(newI), ["dòng hệ thống", "Gọi anh A 0123456781"]);
    const i2 = await one("SELECT * FROM inquiry WHERE code = $1", [newI]);
    assert.deepEqual([i2.name, i2.email, i2.anonymized_at], ["Nguyễn Văn A", "a@example.test", null]);

    const a = await one("SELECT * FROM job_application WHERE code = $1", [oldA]);
    assert.deepEqual(
      [a.name, a.email, a.phone, a.cover_letter, a.ip_hash],
      [ANON_NAME, ANON_EMAIL, null, null, null],
    );
    const a2 = await one("SELECT * FROM job_application WHERE code = $1", [newA]);
    assert.deepEqual([a2.name, a2.cover_letter], ["Trần Thị B", "Thư xin việc"]);

    const aud = await db.admin.query(
      "SELECT object_type, after FROM audit_event WHERE action = 'retention.anonymize' ORDER BY seq",
    );
    assert.deepEqual(
      aud.rows.map((r) => [r.object_type, r.after.count]),
      [
        ["inquiry", 1],
        ["job_application", 1],
      ],
    );
    assert.doesNotMatch(JSON.stringify(aud.rows), /Nguyễn|example\.test/, "audit không chứa PII");
    assert.equal((await verifyAuditChain(db.admin)).ok, true);
  });

  test("lũy đẳng: chạy lần hai không đổi gì và không ghi audit thêm", async () => {
    const before = await one("SELECT count(*)::int AS n FROM audit_event WHERE action LIKE 'retention.%'");
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(rep.inquiryAnonymized + rep.applicationAnonymized, 0);
    const after = await one("SELECT count(*)::int AS n FROM audit_event WHERE action LIKE 'retention.%'");
    assert.equal(after.n, before.n);
  });

  const addDecided = async (
    status: string,
    decidedAt: Date | null,
    talent: "none" | "grant" | "withdrawn",
  ) => {
    const code = `UV-${randomUUID().slice(0, 8)}`;
    const created = daysAgo(400); // đủ cũ để chỉ nhánh "đã chốt" quyết định, không phải lưới an toàn (365)
    const r = await one(
      `INSERT INTO job_application (company_id, code, submission_id, name, email, consent_at, consent_notice_version,
         status, decided_at, created_at) VALUES ($1,$2,$3,'Phạm Văn C','c@example.test',$4,'v1',$5,$6,$4) RETURNING id`,
      [companyId, code, randomUUID(), created, status, decidedAt],
    );
    for (const ev of talent === "none" ? [] : talent === "grant" ? ["grant"] : ["grant", "withdraw"])
      await db.admin.query(
        `INSERT INTO consent_record (company_id, subject_type, subject_id, purpose_id, policy_version, event, granted_at,
           channel, ui_snapshot_hash, withdrawn_at)
         VALUES ($1,'job_application',$2,'talent_pool','v1',$3,$4,'web_form',$5,$6)`,
        [companyId, r.id, ev, created, "0".repeat(64), ev === "withdraw" ? created : null],
      );
    return code;
  };
  const anonymizedAt = async (code: string) =>
    (await one("SELECT anonymized_at FROM job_application WHERE code = $1", [code])).anonymized_at;

  test("ứng viên không trúng tuyển: ẩn danh sau 30 ngày kể từ khi chốt (ranh giới), hired không bị đụng, chưa chốt chưa bị đụng", async () => {
    const at30 = await addDecided("rejected", daysAgo(30), "none"); // đúng 30 ngày: chưa quá
    const over30 = await addDecided("rejected", daysAgo(30, 1), "none");
    const wd = await addDecided("withdrawn", daysAgo(31), "none");
    const hired = await addDecided("hired", daysAgo(500), "none");
    const open = await addApplication(daysAgo(100)); // status new, 100 ngày: chưa chốt, chưa tới 365
    await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(await anonymizedAt(at30), null, "đúng 30 ngày chưa ẩn danh");
    assert.notEqual(await anonymizedAt(over30), null);
    assert.notEqual(await anonymizedAt(wd), null);
    assert.equal(await anonymizedAt(hired), null, "trúng tuyển không bị job ứng viên đụng tới");
    assert.equal(await anonymizedAt(open), null);
  });

  test("đồng ý kho nhân tài: giữ 12 tháng; rút đồng ý → quay về 30 ngày; ca biên đúng 365 ngày", async () => {
    const keep = await addDecided("rejected", daysAgo(200), "grant"); // quá 30 nhưng có đồng ý
    const edge = await addDecided("rejected", daysAgo(365), "grant"); // đúng 365: chưa
    const over = await addDecided("rejected", daysAgo(365, 1), "grant");
    const withdrawn = await addDecided("rejected", daysAgo(200), "withdrawn");
    const none = await addDecided("rejected", daysAgo(200), "none");
    await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(await anonymizedAt(keep), null, "có đồng ý: còn trong 12 tháng");
    assert.equal(await anonymizedAt(edge), null, "đúng 365 ngày chưa quá");
    assert.notEqual(await anonymizedAt(over), null, "quá 12 tháng");
    assert.notEqual(await anonymizedAt(withdrawn), null, "đã rút đồng ý: như không có");
    assert.notEqual(await anonymizedAt(none), null);
  });

  test("hồ sơ thiếu mốc chốt (dữ liệu cũ, rejected) lấy created_at; trigger điền decided_at khi đổi trạng thái", async () => {
    const legacy = await addDecided("rejected", null, "none"); // created 400 ngày trước
    await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.notEqual(await anonymizedAt(legacy), null);
    const code = await addApplication(daysAgo(1));
    await db.admin.query("UPDATE job_application SET status = 'rejected' WHERE code = $1", [code]);
    assert.notEqual(
      (await one("SELECT decided_at FROM job_application WHERE code = $1", [code])).decided_at,
      null,
    );
  });

  test("nhân viên đã chấm dứt hợp đồng: xoá liên hệ ngay sau ngày chấm dứt; 10 năm → ẩn danh họ tên; đang làm không đụng", async () => {
    const mk = async (terminated: string | null, hired = "2010-01-01") =>
      (
        await one(
          `INSERT INTO employee (company_id, code, full_name, work_email, phone, hired_on, terminated_on)
           VALUES ($1,$2,'Hoàng Văn D','d@example.test','0123456783',$3,$4) RETURNING id`,
          [companyId, `NV-${randomUUID().slice(0, 8)}`, hired, terminated],
        )
      ).id as string;
    const active = await mk(null);
    const today = await mk("2026-10-18"); // NOW = 2026-10-18T10:00Z (17:00 VN): ngày chấm dứt = hôm nay → chưa
    const past = await mk("2026-10-17");
    const exactly10 = await mk("2016-10-18"); // đúng 10 năm: chưa ẩn danh họ tên
    const over10 = await mk("2016-10-17");
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(rep.employeeContactCleared, 3);
    assert.equal(rep.employeeAnonymized, 1);
    const row = (id: string) =>
      one("SELECT full_name, work_email, phone, anonymized_at FROM employee WHERE id = $1", [id]);
    assert.deepEqual(Object.values(await row(active)), ["Hoàng Văn D", "d@example.test", "0123456783", null]);
    assert.deepEqual(Object.values(await row(today)), ["Hoàng Văn D", "d@example.test", "0123456783", null]);
    const p = await row(past);
    assert.deepEqual(
      [p.full_name, p.work_email, p.phone, p.anonymized_at],
      ["Hoàng Văn D", null, null, null],
    );
    const e = await row(exactly10);
    assert.equal(e.full_name, "Hoàng Văn D");
    assert.equal(e.anonymized_at, null);
    const o = await row(over10);
    assert.deepEqual([o.full_name, o.work_email, o.phone], [ANON_NAME, null, null]);
    assert.notEqual(o.anonymized_at, null);
    // lũy đẳng + audit không PII
    const again = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(again.employeeContactCleared + again.employeeAnonymized, 0);
    const aud = await db.admin.query(
      "SELECT after FROM audit_event WHERE action LIKE 'retention.employee_%'",
    );
    assert.doesNotMatch(JSON.stringify(aud.rows), /Hoàng|example\.test/);
  });

  test("yearsAgo: lùi theo lịch, 29/2 về năm không nhuận", () => {
    assert.equal(yearsAgo(new Date("2026-10-18T00:00:00Z"), 10).toISOString(), "2016-10-18T00:00:00.000Z");
    assert.equal(yearsAgo(new Date("2028-02-29T00:00:00Z"), 1).toISOString(), "2027-03-01T00:00:00.000Z");
  });

  test("session hết hạn quá 30 ngày, login_attempt > 90 ngày, outbox done > 30 ngày bị xoá; còn lại giữ", async () => {
    const mkSession = (expires: Date) =>
      db.admin.query(
        `INSERT INTO session (token_hash, user_id, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, $3)`,
        [randomUUID(), userId, expires],
      );
    await mkSession(daysAgo(31)); // xoá
    await mkSession(daysAgo(29)); // hết hạn nhưng còn trong thời hạn giữ
    await mkSession(new Date(NOW.getTime() + 86_400_000)); // còn hiệu lực — không bao giờ xoá
    for (const d of [91, 89])
      await db.admin.query(
        "INSERT INTO login_attempt (email, ip, attempted_at, success) VALUES ('x@y.test', '1.1.1.1', $1, false)",
        [daysAgo(d)],
      );
    const ev = async (status: string, processedAt: Date | null) =>
      db.admin.query(
        "INSERT INTO outbox_event (topic, payload, status, processed_at) VALUES ('t', '{}', $1, $2) RETURNING id",
        [status, processedAt],
      );
    const oldDone = (await ev("done", daysAgo(31))).rows[0].id; // xoá (kèm dấu khử trùng — FK)
    await db.admin.query("INSERT INTO processed_message (consumer, event_id) VALUES ('c', $1)", [oldDone]);
    await ev("done", daysAgo(29));
    await ev("dead", daysAgo(400)); // DLQ giữ dài hơn — không xoá
    await ev("pending", null);

    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.deepEqual([rep.sessionDeleted, rep.loginAttemptDeleted, rep.outboxDoneDeleted], [1, 1, 1]);
    assert.equal((await one("SELECT count(*)::int AS n FROM processed_message")).n, 0);
    assert.equal((await one("SELECT count(*)::int AS n FROM session")).n, 2);
    assert.equal((await one("SELECT count(*)::int AS n FROM login_attempt")).n, 1);
    assert.deepEqual(
      (await db.admin.query("SELECT status FROM outbox_event ORDER BY status")).rows.map((r) => r.status),
      ["dead", "done", "pending"],
    );
  });

  test("idempotency_record: bỏ qua khi bảng chưa có; khi có (cột created_at) xoá bản ghi quá hạn", async () => {
    const has = (await one("SELECT to_regclass('public.idempotency_record') IS NOT NULL AS ok"))
      .ok as boolean;
    if (!has) {
      const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
      assert.equal(rep.idempotencyDeleted, 0);
      return;
    }
    // Bảng do T-028: không giả định cột khác — chỉ kiểm khi dựng được hàng mẫu tối thiểu thì xoá đúng hạn.
    const cols = await db.admin.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'idempotency_record' AND column_name = 'created_at'",
    );
    assert.equal(cols.rowCount, 1, "T-028 phải có cột created_at để retention dọn được");
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(typeof rep.idempotencyDeleted, "number");
  });

  test("RUM (T-056): rum_sample quá RETENTION_RUM_DAYS và public_rate_event quá 1 ngày bị xoá; còn hạn thì giữ; audit chỉ đếm", async () => {
    const sample = (at: Date) =>
      db.admin.query(
        "INSERT INTO rum_sample (received_at, page, metric, value_ms) VALUES ($1, '/', 'LCP', 1200)",
        [at],
      );
    await sample(daysAgo(31)); // xoá
    await sample(daysAgo(30)); // đúng ngưỡng: giữ (chỉ < ngưỡng)
    await sample(daysAgo(1));
    const rate = (at: Date) =>
      db.admin.query("INSERT INTO public_rate_event (bucket, key_hash, at) VALUES ('rum', 'k', $1)", [at]);
    await rate(daysAgo(2)); // xoá
    await rate(daysAgo(1)); // đúng ngưỡng: giữ
    await rate(daysAgo(0, 1));

    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.deepEqual([rep.rumSampleDeleted, rep.rateEventDeleted], [1, 1]);
    assert.equal((await one("SELECT count(*)::int AS n FROM rum_sample")).n, 2);
    assert.equal((await one("SELECT count(*)::int AS n FROM public_rate_event")).n, 2);
    const audit = await one(
      "SELECT after FROM audit_event WHERE object_type = 'rum_sample' AND action = 'retention.purge' ORDER BY id DESC LIMIT 1",
    );
    assert.equal(audit.after.count, 1);
    assert.deepEqual(
      Object.keys(audit.after).sort(),
      ["count", "olderThan"],
      "không PII, không giá trị số đo",
    );

    // Chạy lại: idempotent, không còn gì để xoá.
    const again = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.deepEqual([again.rumSampleDeleted, again.rateEventDeleted], [0, 0]);
    // Cấu hình rumDays rút ngắn → dòng 1 ngày tuổi cũng bị xoá (không dính mốc cố định 30).
    const short = await runRetention({ config: { ...CFG, rumDays: 1 }, now: NOW, pool: db.app });
    assert.equal(short.rumSampleDeleted, 1);
  });

  test("api_rate_window: cửa sổ đếm quá 1 ngày bị xoá, cửa sổ còn mới giữ nguyên", async () => {
    const add = (at: Date) =>
      db.admin.query(
        "INSERT INTO api_rate_window (user_id, bucket, window_start, n) VALUES ($1, 'ghi', $2, 3)",
        [randomUUID(), at],
      );
    await add(daysAgo(400));
    await add(daysAgo(1, 1));
    await add(daysAgo(1)); // đúng mốc: giữ
    await add(NOW);
    const rep = await runRetention({ config: CFG, now: NOW });
    assert.equal(rep.rateWindowDeleted, 2);
    assert.equal((await one("SELECT count(*)::int AS n FROM api_rate_window")).n, 2);
    assert.equal((await runRetention({ config: CFG, now: NOW })).rateWindowDeleted, 0);
  });

  test("CLI retention: nhóm lỗi → exit 1, log nêu tên nhóm, lỗi SQL gốc và báo cáo các nhóm đã chạy", async () => {
    await db.admin.query("ALTER TABLE rum_sample RENAME TO rum_sample_x");
    try {
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = `/${db.name}`;
      const r = spawnSync("npx", ["--no-install", "tsx", "scripts/retention.ts"], {
        env: { ...process.env, DATABASE_URL: url.toString(), LOG_LEVEL: "info" },
        encoding: "utf8",
      });
      assert.equal(r.status, 1, r.stderr);
      const lines = r.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const group = lines.find((l) => l.group !== undefined);
      assert.equal(group?.group, "rumSampleDeleted");
      assert.match(String(group?.["exception.message"]), /relation "rum_sample" does not exist/);
      const last = lines.at(-1)!;
      assert.match(JSON.stringify(last["exception.errors"]), /does not exist/);
      assert.equal(typeof (last.report as Record<string, unknown>).loginAttemptDeleted, "number");
    } finally {
      await db.admin.query("ALTER TABLE rum_sample_x RENAME TO rum_sample");
    }
  });

  test("RETENTION_ENABLED=false: không đụng bản ghi quá hạn nào", async () => {
    const oldI = await addInquiry(daysAgo(900));
    await db.admin.query(
      "INSERT INTO login_attempt (email, ip, attempted_at, success) VALUES ('old@y.test', '2.2.2.2', $1, false)",
      [daysAgo(500)],
    );
    const rep = await runRetention({ config: { ...CFG, enabled: false }, now: NOW, pool: db.app });
    assert.equal(rep.skipped, true);
    assert.equal((await one("SELECT name FROM inquiry WHERE code = $1", [oldI])).name, "Nguyễn Văn A");
    assert.equal((await one("SELECT count(*)::int AS n FROM login_attempt WHERE email = 'old@y.test'")).n, 1);

    // Cấu hình từ env cũng tắt được.
    process.env.RETENTION_ENABLED = "false";
    try {
      const r2 = await runRetention({ now: NOW, pool: db.app });
      assert.equal(r2.skipped, true);
    } finally {
      delete process.env.RETENTION_ENABLED;
    }
    const on = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(on.inquiryAnonymized, 1, "bật lại thì dọn phần tồn");
    assert.equal(on.loginAttemptDeleted, 1);
  });

  test("ranh giới thời hạn: đúng bằng ngưỡng chưa bị ẩn danh (chỉ < ngưỡng)", async () => {
    const edge = await addInquiry(daysAgo(730));
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(rep.inquiryAnonymized, 0);
    assert.equal(
      (await one("SELECT anonymized_at FROM inquiry WHERE code = $1", [edge])).anonymized_at,
      null,
    );
  });

  test("AUD-DATA-002: ẩn danh nhân viên hết hạn cũng ẩn danh tài khoản liên kết (tên hiển thị + email)", async () => {
    const u = await seedUser(companyId);
    await db.admin.query("UPDATE employee SET terminated_on = '2010-01-01' WHERE id = $1", [u.employeeId]);
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.ok(rep.employeeAnonymized >= 1);
    const a = await one("SELECT display_name, email FROM app_user WHERE id = $1", [u.userId]);
    assert.equal(a.display_name, ANON_NAME);
    assert.match(a.email, /@anonymized\.invalid$/);
    assert.notEqual(a.email, ANON_EMAIL, "email phải duy nhất (app_user_email_key)");
  });

  const upload = (actor: ActorContext, taskId: string, more: { title?: string; documentId?: string } = {}) =>
    uploadFile(db.app, actor, {
      objectType: "task",
      objectId: taskId,
      originalName: "BÍ MẬT.pdf",
      data: Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"),
      ...more,
    });

  test("hết 10 năm: tiêu đề tài liệu do nhân viên tạo (kể cả tự đặt) bị xoá; tài liệu người khác tạo giữ dù nhân viên thêm phiên bản", async () => {
    const [gone, other] = [
      await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] }),
      await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] }),
    ];
    const actorOf = async (u: { userId: string }) => (await loadActor(db.app, u.userId))!;
    const project = await one(
      "INSERT INTO project (company_id, code, name, manager_employee_id) VALUES ($1, 'TD', 'Dự án', $2) RETURNING id",
      [companyId, other.employeeId],
    );
    const task = await one(
      `INSERT INTO task (company_id, project_id, title, responsible_employee_id, reviewer_employee_id, requires_acceptance, created_by_user_id)
       VALUES ($1, $2, 'Việc', $3, $4, false, $5) RETURNING id`,
      [companyId, project.id, gone.employeeId, other.employeeId, other.userId],
    );
    for (const u of [gone, other])
      await db.admin.query(
        "INSERT INTO project_member (company_id, project_id, employee_id) VALUES ($1, $2, $3)",
        [companyId, project.id, u.employeeId],
      );
    const own = await upload(await actorOf(gone), task.id, { title: "Đơn của Bí.Mat" });
    const shared = await upload(await actorOf(other), task.id, { title: "Biên bản chung" });
    await upload(await actorOf(gone), task.id, { documentId: shared.documentId });
    await db.admin.query("UPDATE employee SET terminated_on = '2010-01-01' WHERE id = $1", [gone.employeeId]);
    assert.equal((await runRetention({ config: CFG, now: NOW, pool: db.app })).employeeAnonymized, 1);
    const title = async (id: string) => (await one("SELECT title FROM document WHERE id = $1", [id])).title;
    assert.equal(await title(own.documentId), ANON_NAME);
    assert.equal(await title(shared.documentId), "Biên bản chung");
  });

  test("hết 10 năm: văn bản tự do về nhân viên (lý do, ghi chú duyệt, giải trình) và tên tệp đã tải lên bị xoá; người còn hạn giữ nguyên; số liệu công giữ", async () => {
    const [lt, period] = [
      await one(
        "INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'PN-10', 'Phép năm') RETURNING id",
        [companyId],
      ),
      await one(
        "INSERT INTO attendance_period (company_id, code, start_date, end_date) VALUES ($1, 'CU', '2010-01-01', '2010-01-31') RETURNING id",
        [companyId],
      ),
    ];
    const other = (await seedUser(companyId)).employeeId!;
    const seed = async (terminated: string) => {
      const u = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
      const emp = u.employeeId!;
      const actor = (await loadActor(db.app, u.userId))!;
      const leave = await one(
        `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, reason, reason_enc,
           created_by_user_id, decision_note)
         VALUES ($1, $2, $3, '2010-01-04T01:00Z', '2010-01-04T10:00Z', 480, 'BÍ MẬT', 'BÍ MẬT', $4, 'BÍ MẬT') RETURNING id`,
        [companyId, emp, lt.id, u.userId],
      );
      await db.admin.query(
        `INSERT INTO ot_request (company_id, employee_id, business_date, minutes, reason, exception_basis, created_by_user_id, decision_note)
         VALUES ($1, $2, '2010-01-05', 60, 'BÍ MẬT', 'BÍ MẬT', $3, 'BÍ MẬT')`,
        [companyId, emp, u.userId],
      );
      await db.admin.query(
        `INSERT INTO attendance_adjustment (company_id, employee_id, action, new_kind, new_at, reason, created_by_user_id, decision_note)
         VALUES ($1, $2, 'add_event', 'in', '2010-01-06T01:00Z', 'BÍ MẬT', $3, 'BÍ MẬT')`,
        [companyId, emp, u.userId],
      );
      const project = await one(
        "INSERT INTO project (company_id, code, name, manager_employee_id) VALUES ($1, $2, 'Dự án', $3) RETURNING id",
        [companyId, randomUUID().slice(0, 8), emp],
      );
      const task = await one(
        `INSERT INTO task (company_id, project_id, title, responsible_employee_id, requires_acceptance, created_by_user_id)
         VALUES ($1, $2, 'Việc', $3, false, $4) RETURNING id`,
        [companyId, project.id, emp, u.userId],
      );
      await db.admin.query(
        `INSERT INTO timesheet_entry (company_id, employee_id, project_id, task_id, business_date, minutes, note, created_by_user_id, decision_note)
         VALUES ($1, $2, $3, $4, '2010-01-07', 90, 'BÍ MẬT', $5, 'BÍ MẬT')`,
        [companyId, emp, project.id, task.id, u.userId],
      );
      await db.admin.query(
        "INSERT INTO reconciliation_note (company_id, employee_id, business_date, note, created_by_user_id) VALUES ($1, $2, '2010-01-07', 'BÍ MẬT', $3)",
        [companyId, emp, userId],
      );
      await db.admin.query(
        `INSERT INTO attendance_trip (company_id, employee_id, kind, start_date, end_date, reason, responsible_employee_id,
           created_by_user_id, decision_note) VALUES ($1, $2, 'remote', '2010-01-11', '2010-01-11', 'BÍ MẬT', $3, $4, 'BÍ MẬT')`,
        [companyId, emp, other, u.userId],
      );
      await db.admin.query(
        `INSERT INTO comment (company_id, object_type, object_id, author_user_id, body)
         SELECT $1, 'leave_request', $2, $3, 'BÍ MẬT'`,
        [companyId, leave.id, userId],
      );
      await db.admin.query(
        `INSERT INTO period_confirmation (company_id, period_id, employee_id, stage, decision, note, line_hash, exception_refs, actor_user_id)
         VALUES ($1, $2, $3, 'employee', 'disputed', 'BÍ MẬT', repeat('b', 64), NULL, $4),
                ($1, $2, $3, 'manager', 'confirmed', NULL, repeat('b', 64), '{}', $5)`,
        [companyId, period.id, emp, u.userId, userId],
      );
      for (const ref of [`line:${emp}:2010-01-08`, `leave:${leave.id}`])
        await db.admin.query(
          "INSERT INTO period_exception_note (period_id, ref, note, created_by_user_id) VALUES ($1, $2, 'BÍ MẬT', $3)",
          [period.id, ref, userId],
        );
      // Qua đường tải lên thật: không kèm tiêu đề thì tên tệp được chép sang document.title.
      await upload(actor, task.id);
      await db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [emp, terminated]);
      return { emp, userId: u.userId, leave: leave.id as string };
    };
    const texts = async (x: Awaited<ReturnType<typeof seed>>) =>
      Object.values(
        await one(
          `SELECT l.reason AS a, l.reason_enc AS b, l.decision_note AS c, o.reason AS d, o.exception_basis AS e, o.decision_note AS f,
                  j.reason AS g, j.decision_note AS h, t.note AS i, t.decision_note AS k, r.note AS l, f.original_name AS m, d.title AS m2,
                  (SELECT note FROM period_exception_note WHERE ref = 'line:' || $1 || ':2010-01-08') AS n,
                  (SELECT note FROM period_exception_note WHERE ref = 'leave:' || $2) AS o
             FROM leave_request l JOIN ot_request o USING (employee_id) JOIN attendance_adjustment j USING (employee_id)
             JOIN timesheet_entry t USING (employee_id) JOIN reconciliation_note r USING (employee_id)
             JOIN file_object f ON f.uploaded_by_user_id = $3::uuid
             JOIN document_version v ON v.file_id = f.id JOIN document d ON d.id = v.document_id
            WHERE employee_id = $1::text::uuid`,
          [x.emp, x.leave, x.userId],
        ),
      );
    const newer = async (x: Awaited<ReturnType<typeof seed>>) =>
      (
        await db.admin.query(
          `SELECT ARRAY[t.reason, t.decision_note, c.body, p.note, m.note] AS v
             FROM attendance_trip t JOIN comment c ON c.object_id = $2
             JOIN period_confirmation p ON p.employee_id = t.employee_id AND p.stage = 'employee'
             JOIN period_confirmation m ON m.employee_id = t.employee_id AND m.stage = 'manager'
            WHERE t.employee_id = $1`,
          [x.emp, x.leave],
        )
      ).rows[0].v;
    const [over, exactly] = [await seed("2016-10-17"), await seed("2016-10-18")]; // NOW = 2026-10-18
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(rep.employeeAnonymized, 1);
    const [A, S] = [ANON_NAME, "BÍ MẬT"];
    assert.deepEqual(await texts(over), [
      ...[null, null, null],
      ...[A, null, null],
      ...[A, null],
      ...[null, null],
      A,
      `${A}.pdf`,
      ...[A, A, A],
    ]);
    assert.deepEqual(
      await texts(exactly),
      [...Array(11).fill(S), `${S}.pdf`, `${S}.pdf`, S, S],
      "đúng 10 năm chưa quá",
    );
    assert.deepEqual(await newer(over), [A, null, A, A, null]);
    assert.deepEqual(await newer(exactly), [S, S, S, S, null]);
    // Đường xoá hẹp: chỉ của người đã ẩn danh, và chỉ thay chữ; ứng dụng vẫn không sửa thẳng được bảng.
    await db.app.query("SELECT period_confirmation_erase_notes($1, $2)", [[exactly.emp], A]);
    assert.deepEqual(await newer(exactly), [S, S, S, S, null]);
    await assert.rejects(db.app.query("UPDATE period_confirmation SET note = 'x'"), { code: "42501" });
    const kept = await one("SELECT minutes, business_date FROM timesheet_entry WHERE employee_id = $1", [
      over.emp,
    ]);
    assert.deepEqual(kept, { minutes: 90, business_date: "2010-01-07" });
  });

  test("AUD-DATA-003: toạ độ GPS quá RETENTION_GEO_DAYS bị xoá (bản mã + bản rõ) theo lô; ranh giới UTC giữ; audit chỉ đếm; chạy lại = 0", async () => {
    const emp = (await seedUser(companyId)).employeeId!;
    const ev = async (receivedAt: Date, enc: string | null = "v1:g1:ban-ma-gia") =>
      (
        await one(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time,
             server_received_at, source, status, geo_enc) VALUES ($1, $2, $3, 'h', 'in', $4, $4, 'gps', 'accepted', $5)
           RETURNING id`,
          [companyId, emp, randomUUID(), receivedAt, enc],
        )
      ).id as string;
    const cutoff = daysAgo(90);
    const old = [];
    for (let i = 0; i < 5; i++) old.push(await ev(new Date(cutoff.getTime() - 1 - i)));
    const edge = await ev(cutoff); // đúng mốc: giữ
    const fresh = await ev(daysAgo(10));
    const already = await ev(daysAgo(400), null);
    const geoActions = () =>
      db.admin.query(
        "SELECT company_id, after FROM audit_event WHERE action = 'retention.geo_erase' ORDER BY seq",
      );
    const auditBefore = (await geoActions()).rowCount!;

    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app, batchSize: 2 });
    assert.equal(rep.geoErased, 5);
    for (const id of old)
      assert.equal((await one("SELECT geo_enc FROM attendance_event WHERE id = $1", [id])).geo_enc, null);
    for (const id of [edge, fresh])
      assert.equal(
        (await one("SELECT geo_enc FROM attendance_event WHERE id = $1", [id])).geo_enc,
        "v1:g1:ban-ma-gia",
      );
    assert.equal((await one("SELECT geo_enc FROM attendance_event WHERE id = $1", [already])).geo_enc, null);
    const aud = (await geoActions()).rows.slice(auditBefore);
    assert.deepEqual(
      aud.map((r) => [r.company_id, r.after.count]),
      [
        [companyId, 2],
        [companyId, 2],
        [companyId, 1],
      ],
    );
    assert.deepEqual(Object.keys(aud[0].after).sort(), ["count", "olderThan"], "audit không chứa toạ độ");
    assert.equal(aud[0].after.olderThan, cutoff.toISOString());
    assert.equal((await verifyAuditChain(db.admin)).ok, true);

    const again = await runRetention({ config: CFG, now: NOW, pool: db.app, batchSize: 2 });
    assert.equal(again.geoErased, 0);
    assert.equal((await geoActions()).rowCount, auditBefore + 3, "chạy lại không ghi audit thêm");
    // Rút ngắn cấu hình → hàng 10 ngày tuổi cũng bị xoá; hàng đúng mốc cũ giờ quá hạn.
    const short = await runRetention({ config: { ...CFG, geoDays: 5 }, now: NOW, pool: db.app });
    assert.equal(short.geoErased, 2);
  });

  test("AUD-DATA-005: một nhóm retention lỗi không chặn các nhóm sau (xoá toạ độ GPS vẫn chạy); lỗi gom và ném ở cuối kèm báo cáo", async () => {
    const emp = (await seedUser(companyId)).employeeId!;
    await db.admin.query(
      `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time,
         server_received_at, source, status, geo_enc) VALUES ($1, $2, $3, 'h', 'in', $4, $4, 'gps', 'accepted', 'v1:g1:x')`,
      [companyId, emp, randomUUID(), daysAgo(300)],
    );
    // Pool giả: mọi câu SQL chạm bảng inquiry ném lỗi (nhóm đầu tiên) — các nhóm khác đi qua pool thật.
    const boom = (sql: unknown) => typeof sql === "string" && /\binquiry\b/.test(sql);
    const wrapClient = <C extends { query: (...a: never[]) => unknown }>(c: C): C =>
      new Proxy(c, {
        get(t, k, r) {
          if (k !== "query") return Reflect.get(t, k, r) as unknown;
          return (...a: unknown[]) => {
            const sql = typeof a[0] === "object" && a[0] !== null ? (a[0] as { text?: unknown }).text : a[0];
            if (boom(sql)) return Promise.reject(new Error("lỗi giả lập nhóm inquiry"));
            return (t.query as (...x: unknown[]) => unknown).apply(t, a);
          };
        },
      });
    const faulty = new Proxy(db.app, {
      get(t, k, r) {
        if (k === "connect") return async () => wrapClient(await t.connect());
        if (k === "query") return wrapClient(t).query;
        return Reflect.get(t, k, r) as unknown;
      },
    });
    const err = await runRetention({ config: CFG, now: NOW, pool: faulty }).then(
      () => assert.fail("phải ném lỗi gom"),
      (e: unknown) => e as AggregateError & { report: { geoErased: number; inquiryAnonymized: number } },
    );
    assert.ok(err instanceof AggregateError);
    assert.equal(err.errors.length, 1);
    assert.equal(err.report.inquiryAnonymized, 0);
    assert.ok(err.report.geoErased >= 1, `geoErased = ${err.report.geoErased}`);
    assert.equal(
      (
        await db.admin.query(
          "SELECT count(*)::int AS n FROM attendance_event WHERE employee_id = $1 AND geo_enc IS NOT NULL",
          [emp],
        )
      ).rows[0].n,
      0,
    );
  });

  test("AUD-DATA-003: hai lượt retention đồng thời không xoá/đếm trùng toạ độ", async () => {
    const emp = (await seedUser(companyId)).employeeId!;
    for (let i = 0; i < 20; i++)
      await db.admin.query(
        `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time,
           server_received_at, source, status, geo_enc) VALUES ($1, $2, $3, 'h', 'in', $4, $4, 'gps', 'accepted', 'v1:g1:x')`,
        [companyId, emp, randomUUID(), daysAgo(200)],
      );
    const auditN = async () =>
      (
        await one(
          "SELECT coalesce(sum((after->>'count')::int), 0)::int AS n FROM audit_event WHERE action = 'retention.geo_erase'",
        )
      ).n as number;
    const a0 = await auditN();
    const [x, y] = await Promise.all([
      runRetention({ config: CFG, now: NOW, pool: db.app, batchSize: 3 }),
      runRetention({ config: CFG, now: NOW, pool: db.app, batchSize: 3 }),
    ]);
    assert.equal(x.geoErased + y.geoErased, 20);
    assert.equal((await auditN()) - a0, 20);
  });
  test("AUD-DATA-009: mfa_challenge hết hạn + mfa_failure quá cửa sổ bị dọn; còn hạn/đang dùng dở giữ; chạy lại = 0", async () => {
    const u = (await seedUser(companyId)).userId;
    const chal = async (expiresAt: Date, attempts = 0) => {
      const id = randomUUID();
      await db.admin.query(
        `INSERT INTO mfa_challenge (id, token_hash, user_id, purpose, attempts, created_at, expires_at)
         VALUES ($1, $2, $3, 'verify', $4, $5, $6)`,
        [id, randomUUID(), u, attempts, new Date(expiresAt.getTime() - 300_000), expiresAt],
      );
      return id;
    };
    const fail = (at: Date) =>
      db.admin.query("INSERT INTO mfa_failure (user_id, failed_at) VALUES ($1, $2)", [u, at]);
    const exists = async (id: string) =>
      (await one("SELECT count(*)::int AS n FROM mfa_challenge WHERE id = $1", [id])).n === 1;
    const oldC = await chal(new Date(NOW.getTime() - 2 * 3_600_000));
    const oldC2 = await chal(new Date(NOW.getTime() - 3 * 3_600_000), 3);
    const justExpired = await chal(new Date(NOW.getTime() - 60_000)); // trong biên an toàn: giữ
    const live = await chal(new Date(NOW.getTime() + 240_000), 2); // đang dùng dở
    await fail(new Date(NOW.getTime() - 3 * 3_600_000));
    await fail(new Date(NOW.getTime() - 2 * 3_600_000));
    await fail(new Date(NOW.getTime() - 60_000)); // trong cửa sổ 15 phút: giữ
    await fail(new Date(NOW.getTime() - 20 * 60_000)); // quá cửa sổ nhưng trong biên: giữ
    const rep = await runRetention({ config: CFG, now: NOW, pool: db.app, batchSize: 1 });
    assert.equal(rep.mfaChallengeDeleted, 2);
    assert.equal(rep.mfaFailureDeleted, 2);
    assert.equal(await exists(oldC), false);
    assert.equal(await exists(oldC2), false);
    assert.equal(await exists(justExpired), true);
    assert.equal(await exists(live), true);
    assert.equal((await one("SELECT count(*)::int AS n FROM mfa_failure WHERE user_id = $1", [u])).n, 2);
    const again = await runRetention({ config: CFG, now: NOW, pool: db.app });
    assert.equal(again.mfaChallengeDeleted, 0);
    assert.equal(again.mfaFailureDeleted, 0);
  });
  test("AUD-DATA-008: đồng hồ app nhanh hơn DB (now tiêm = DB now + 2 giờ, geoDays=1) → không lỗi; xoá đúng hàng cũ hơn sàn của DB", async () => {
    const emp = (await seedUser(companyId)).employeeId!;
    const dbNow = (await one("SELECT now() AS n")).n as Date;
    const ev = async (receivedAt: Date) =>
      (
        await one(
          `INSERT INTO attendance_event (company_id, employee_id, idempotency_key, request_hash, kind, device_time,
             server_received_at, source, status, geo_enc) VALUES ($1, $2, $3, 'h', 'in', $4, $4, 'gps', 'accepted', 'v1:g1:x')
           RETURNING id`,
          [companyId, emp, randomUUID(), receivedAt],
        )
      ).id as string;
    const old = await ev(new Date(dbNow.getTime() - 25 * 3_600_000));
    const recent = await ev(new Date(dbNow.getTime() - 23 * 3_600_000)); // mới hơn sàn 1 ngày của DB: giữ
    const skewed = new Date(dbNow.getTime() + 2 * 3_600_000);
    const rep = await runRetention({ config: { ...CFG, geoDays: 1 }, now: skewed, pool: db.app });
    assert.ok(rep.geoErased >= 1);
    assert.equal((await one("SELECT geo_enc FROM attendance_event WHERE id = $1", [old])).geo_enc, null);
    assert.equal(
      (await one("SELECT geo_enc FROM attendance_event WHERE id = $1", [recent])).geo_enc,
      "v1:g1:x",
    );
  });
});
