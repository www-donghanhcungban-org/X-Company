// Chính sách chấm công và hạn mức làm thêm theo ngày hiệu lực (F-004, F-005; S-AT-50…53) qua route thật, Postgres thật.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  getOtPolicy,
  getAttendancePolicy,
  postAttendancePolicy,
  postOtPolicy,
} from "../../lib/attendance/policy-routes.ts";
import { postLocationProof } from "../../lib/attendance/period-routes.ts";
import { postOt } from "../../lib/attendance/request-routes.ts";
import { addDays } from "../../lib/attendance/compute.ts";
import { DEFAULT_POLICY, policyAt, setThresholds, THRESHOLDS } from "../../lib/attendance/policy.ts";
import { withTx } from "../../lib/db/index.ts";
import { localDate } from "../../lib/nen/time.ts";
import { attendanceWorld, expectError, type Session, type World } from "../helpers/attendance.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();
const P = "/attendance/policy";
const O = "/attendance/ot-policy";
const LEVELS = {
  clock_skew_max_sec: 300,
  offline_max_age_sec: 259_200,
  future_tolerance_sec: 300,
  qr_ttl_sec: 60,
  qr_clock_leeway_sec: 10,
  duplicate_window_sec: 120,
  qr_offline_review_sec: 1800,
};
const LIMITS = {
  max_ot_day_minutes: 240,
  max_total_day_minutes: 720,
  max_month_minutes: 2400,
  max_year_minutes: 12_000,
};

describe("chính sách có ngày hiệu lực", () => {
  let w: World;
  const today = localDate(new Date());
  const day = (n: number) => addDays(today, n);
  before(async () => {
    w = await attendanceWorld();
  });
  after(async () => {
    await w.db.close();
  });
  const tagOf = async (s: Session, h = getAttendancePolicy, url = P) =>
    (await w.get(h, url, s)).body.tag as string;
  const setPolicy = async (patch: object, effective_on: string, s = w.hr, tag?: string) =>
    w.post(postAttendancePolicy, P, s, { ...LEVELS, ...patch, effective_on, tag: tag ?? (await tagOf(s)) });
  const setOt = async (patch: object, effective_on: string, extra: object = {}) =>
    w.post(postOtPolicy, O, w.hr, {
      ...LIMITS,
      ...patch,
      effective_on,
      source_note: "Nội quy 2027",
      tag: await tagOf(w.hr, getOtPolicy, O),
      ...extra,
    });
  const at = (date: string) => policyAt(w.db.app, w.org.companyId, new Date(`${date}T12:00:00+07:00`));

  test("S-AT-50 đặt ngưỡng từ hôm nay và hẹn ngày sau: thêm phiên bản, bản đang áp dụng không đổi; đặt lại đúng ngày hẹn thì thay bản hẹn", async () => {
    const first = (await w.get(getAttendancePolicy, P, w.hr)).body;
    assert.deepEqual([first.items, first.current.qr_ttl_sec], [[], DEFAULT_POLICY.qrTtlSec]);
    assert.equal((await setPolicy({ qr_ttl_sec: 45 }, today)).status, 200);
    assert.equal((await setPolicy({ qr_ttl_sec: 90 }, day(1))).status, 200);
    const again = await setPolicy({ qr_ttl_sec: 80 }, day(1));
    assert.equal(again.status, 200);
    assert.equal(again.body.valid_from, new Date(`${day(1)}T00:00:00+07:00`).toISOString());
    const list = (await w.get(getAttendancePolicy, P, w.hr)).body;
    assert.deepEqual(
      list.items.map((x: { state: string; qr_ttl_sec: number }) => [x.state, x.qr_ttl_sec]),
      [
        ["upcoming", 80],
        ["current", 45],
      ],
    );
    assert.equal(list.current.qr_ttl_sec, 45);
    const { rows } = await w.db.admin.query(
      "SELECT count(*)::int AS n FROM audit_event WHERE company_id = $1 AND action = 'attendance.policy.thresholds'",
      [w.org.companyId],
    );
    assert.equal(rows[0].n, 3);
  });

  test("S-AT-50 bản hẹn muộn hơn chưa tự đổi ngưỡng thì nhận giá trị mới, đã tự đổi thì giữ; cờ bằng chứng vị trí không mất", async () => {
    assert.equal(
      (
        await w.post(postLocationProof, "/attendance/location-proof", w.hr, {
          require: true,
          effective_on: day(10),
        })
      ).status,
      200,
    );
    // Ngày +10 chép qr_ttl 80 của bản +1. Đổi từ ngày +5: +10 phải theo, vẫn bật bằng chứng vị trí.
    assert.equal((await setPolicy({ qr_ttl_sec: 80, clock_skew_max_sec: 600 }, day(5))).status, 200);
    const later = await at(day(10));
    assert.deepEqual([later.clockSkewMaxSec, later.qrTtlSec, later.requireLocationProof], [600, 80, true]);
    assert.equal((await at(day(5))).requireLocationProof, false);
    // Bản +10 nay tự đặt 900; đổi lại từ ngày +5 không đè lên quyết định đó.
    assert.equal((await setPolicy({ qr_ttl_sec: 80, clock_skew_max_sec: 900 }, day(10))).status, 200);
    assert.equal((await setPolicy({ qr_ttl_sec: 80, clock_skew_max_sec: 700 }, day(5))).status, 200);
    assert.deepEqual([(await at(day(5))).clockSkewMaxSec, (await at(day(10))).clockSkewMaxSec], [700, 900]);
  });

  test("S-AT-51 ngày đã qua, ngưỡng ngoài khoảng, trường lạ, dấu cũ → bị từ chối", async () => {
    expectError(await setPolicy({}, day(-1)), 422, "VALIDATION");
    for (const bad of [
      { qr_ttl_sec: 14 },
      { qr_ttl_sec: 601 },
      { clock_skew_max_sec: 1.5 },
      { offline_max_age_sec: null },
      { la: 1 },
    ])
      assert.equal((await setPolicy(bad, day(1))).status, 400, JSON.stringify(bad));
    const tag = await tagOf(w.hr);
    assert.equal((await setPolicy({ qr_ttl_sec: 70 }, day(20), w.hr, tag)).status, 200);
    expectError(await setPolicy({ qr_ttl_sec: 71 }, day(20), w.hr, tag), 409, "VERSION_CONFLICT");
    assert.equal((await at(day(20))).qrTtlSec, 70);
  });

  test("S-AT-51 hai HR lưu cùng lúc từ cùng một dấu: đúng một bên được", async () => {
    const hr = await w.actor(w.hr);
    const tag = await tagOf(w.hr);
    const values = Object.fromEntries(THRESHOLDS.map((k) => [k, DEFAULT_POLICY[k]])) as Parameters<
      typeof setThresholds
    >[2]["values"];
    const save = (qrTtlSec: number) =>
      withTx((tx) =>
        setThresholds(tx, hr, {
          values: { ...values, qrTtlSec },
          effectiveOn: day(30),
          sourceNote: null,
          tag,
        }),
      );
    const done = await Promise.allSettled([save(100), save(110)]);
    assert.deepEqual(done.map((r) => (r.status === "fulfilled" ? "ok" : r.reason.code)).sort(), [
      "VERSION_CONFLICT",
      "ok",
    ]);
  });

  test("S-AT-51 phiên bản đã có hiệu lực: cơ sở dữ liệu từ chối sửa và xoá, kể cả bằng quyền quản trị; bản hẹn không đổi được ngày", async () => {
    const run = (sql: string) => w.db.admin.query(sql, [w.org.companyId]);
    await run(
      "INSERT INTO ot_policy (company_id, valid_from, max_ot_day_minutes, max_total_day_minutes, max_month_minutes, max_year_minutes, source_note) VALUES ($1, '2026-01-01', 240, 720, 2400, 12000, 'gốc')",
    );
    for (const table of ["attendance_policy", "ot_policy"]) {
      const past = `WHERE company_id = $1 AND valid_from <= now()`;
      await assert.rejects(run(`UPDATE ${table} SET source_note = 'sửa' ${past}`), /đã có hiệu lực/);
      await assert.rejects(run(`DELETE FROM ${table} ${past}`), /đã có hiệu lực/);
      await assert.rejects(
        w.db.app.query(`DELETE FROM ${table} WHERE company_id = $1`, [w.org.companyId]),
        /permission denied/,
      );
    }
    await assert.rejects(
      run(
        "UPDATE attendance_policy SET valid_from = now() - interval '1 day' WHERE company_id = $1 AND valid_from > now()",
      ),
      /không đổi được ngày hiệu lực/,
    );
  });

  test("S-AT-52 hạn mức mới từ ngày mai: đơn ngày mai xét theo mức mới, đơn hôm nay theo mức cũ", async () => {
    assert.equal((await setOt({ max_ot_day_minutes: 120 }, day(1))).status, 201);
    const ot = (business_date: string, minutes: number) =>
      w.post(postOt, "/ot-requests", w.emp, { business_date, minutes, reason: "gấp", consent: true });
    assert.equal((await ot(today, 150)).status, 201);
    expectError(await ot(day(1), 121), 422, "OT_LIMIT_DAY");
    assert.equal((await ot(day(1), 120)).status, 201);
    const list = (await w.get(getOtPolicy, O, w.hr)).body;
    assert.deepEqual(
      list.items.map((x: { state: string; valid_from: string; source_note: string }) => [
        x.state,
        x.valid_from,
        x.source_note,
      ]),
      [
        ["upcoming", day(1), "Nội quy 2027"],
        ["current", "2026-01-01", "gốc"],
      ],
    );
    assert.deepEqual([list.current, list.ceiling, list.earliest_on], [LIMITS, LIMITS, day(1)]);
  });

  test("S-AT-53 vượt trần luật dù 1 phút, tổng ngày dưới một ngày làm, hiệu lực hôm nay, thiếu nguồn → từ chối; đúng trần thì nhận", async () => {
    for (const k of Object.keys(LIMITS) as (keyof typeof LIMITS)[])
      expectError(await setOt({ [k]: LIMITS[k] + 1 }, day(2)), 422, "OT_POLICY_OVER_LAW");
    expectError(await setOt({ max_total_day_minutes: 479 }, day(2)), 422, "VALIDATION");
    expectError(await setOt({}, today), 422, "VALIDATION");
    assert.equal((await setOt({}, day(2), { source_note: "  " })).status, 400);
    assert.equal((await setOt({ max_ot_day_minutes: -1 }, day(2))).status, 400);
    expectError(await setOt({}, day(2), { tag: "0".repeat(64) }), 409, "VERSION_CONFLICT");
    assert.equal((await setOt({ max_total_day_minutes: 480, max_ot_day_minutes: 0 }, day(2))).status, 201);
    assert.equal((await setOt({}, day(2))).status, 201, "đúng trần");
  });

  test("api5-bfla GET /api/app/attendance/policy POST /api/app/attendance/policy GET /api/app/attendance/ot-policy POST /api/app/attendance/ot-policy — nhân viên, trưởng nhóm → 403; HR công ty khác chỉ chạm lịch của mình", async () => {
    const tag = await tagOf(w.hr);
    const otTag = await tagOf(w.hr, getOtPolicy, O);
    for (const s of [w.emp, w.lead]) {
      expectError(await w.get(getAttendancePolicy, P, s), 403, "FORBIDDEN");
      expectError(await w.get(getOtPolicy, O, s), 403, "FORBIDDEN");
      expectError(await setPolicy({}, day(1), s, tag), 403, "FORBIDDEN");
      const body = { ...LIMITS, effective_on: day(3), source_note: "x", tag: otTag };
      expectError(await w.post(postOtPolicy, O, s, body), 403, "FORBIDDEN");
    }
    assert.deepEqual((await w.get(getAttendancePolicy, P, w.hrOther)).body.items, []);
    assert.deepEqual((await w.get(getOtPolicy, O, w.hrOther)).body.items, []);
    assert.equal((await setPolicy({ qr_ttl_sec: 33 }, day(1), w.hrOther)).status, 200);
    assert.equal(await tagOf(w.hr), tag, "lịch công ty này không đổi");
  });

  test("S-AT-59 bật rồi tắt cờ bằng chứng vị trí khi đã hẹn ngưỡng muộn hơn: bản hẹn theo cả hai chiều, ngưỡng của nó giữ nguyên, phản hồi và audit nêu bản đổi theo", async () => {
    const s = w.hrOther; // đã hẹn qr_ttl 33 từ ngày mai
    assert.equal((await setPolicy({ qr_ttl_sec: 44 }, day(5), s)).status, 200);
    const flag = (require: boolean, effective_on: string) =>
      w.post(postLocationProof, "/attendance/location-proof", s, { require, effective_on });
    const at = (n: number) =>
      policyAt(w.db.app, w.other.companyId, n === 0 ? new Date() : new Date(`${day(n)}T12:00:00+07:00`));
    const flags = async (...n: number[]) =>
      Promise.all(n.map(async (x) => (await at(x)).requireLocationProof));
    const on = await flag(true, today);
    assert.equal(on.status, 200);
    assert.deepEqual(await flags(0, 1, 5), [true, true, true]);
    assert.deepEqual([(await at(1)).qrTtlSec, (await at(5)).qrTtlSec], [33, 44]);
    const dmy = (d: string) => d.split("-").reverse().join("/");
    assert.match(on.body.carried_note, new RegExp(dmy(day(1))));
    assert.match(on.body.carried_note, new RegExp(dmy(day(5))));
    const { rows } = await w.db.admin.query(
      `SELECT jsonb_array_length((after::jsonb)->'carriedTo') AS n FROM audit_event
       WHERE company_id = $1 AND action = 'attendance.policy.location_proof'`,
      [w.other.companyId],
    );
    assert.deepEqual(rows, [{ n: 2 }]);
    assert.equal((await flag(false, today)).status, 200);
    assert.deepEqual(await flags(0, 1, 5), [false, false, false]);
    // Bản hẹn đã tự đổi cờ thì chặn việc lan: bật từ ngày +5, tắt từ ngày +8; bật sớm hơn không đè ngày +8.
    assert.equal((await flag(true, day(5))).status, 200);
    assert.equal((await flag(false, day(8))).status, 200);
    assert.equal((await flag(true, day(2))).status, 200);
    assert.deepEqual(await flags(1, 2, 5, 8), [false, true, true, false]);
  });

  test("S-AT-50 lưu ngưỡng: phản hồi nêu các ngày đã hẹn bị đổi theo, không có thì nói rõ", async () => {
    const dmy = (d: string) => d.split("-").reverse().join("/");
    const some = await setPolicy({ qr_ttl_sec: 33, clock_skew_max_sec: 500 }, day(1), w.hrOther);
    assert.match(some.body.carried_note, new RegExp(dmy(day(5))));
    const none = await setPolicy({ qr_ttl_sec: 33, clock_skew_max_sec: 500 }, day(1), w.hrOther);
    assert.equal(none.body.carried_note, "Không bản hẹn nào khác phải đổi theo.");
  });

  test("S-AT-51 S-AT-53 ngày hiệu lực chạm kỳ đã khoá → 409 PERIOD_LOCKED; sau kỳ thì được", async () => {
    await w.lockedPeriod(day(40), day(45));
    for (const d of [day(39), day(45)]) {
      expectError(await setPolicy({}, d), 409, "PERIOD_LOCKED");
      expectError(await setOt({}, d), 409, "PERIOD_LOCKED");
      const proof = { require: true, effective_on: d };
      expectError(
        await w.post(postLocationProof, "/attendance/location-proof", w.hr, proof),
        409,
        "PERIOD_LOCKED",
      );
    }
    assert.equal((await setPolicy({}, day(46))).status, 200);
    assert.equal((await setOt({}, day(46))).status, 201);
  });
});
