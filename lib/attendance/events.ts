// Ghi sự kiện chấm công (SPEC-attendance I1–I4, C6, QR, AT04/AT05). Sự kiện gốc chỉ thêm; mọi nghi vấn lưu
// `needs_review` kèm lý do để điều tra thay vì bỏ — trừ QR sai chữ ký/hết hạn khi trực tuyến (422, không lưu).
import { createHash, createHmac, randomUUID } from "node:crypto";
import type pg from "pg";
import { appendAudit, canonicalJson } from "../audit/index.ts";
import { sealGeoAsync } from "../crypto/columns.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { sessionSecret } from "../nen/config.ts";
import { env } from "../nen/env.ts";
import { hasActiveConsent, PURPOSE_GEO_ATTENDANCE } from "../privacy/consent.ts";
import {
  addDays,
  byStart,
  computeShifts,
  counterpart,
  counterpartDevice,
  shiftAt,
  shiftWindows,
  type ShiftDefinition,
  type ShiftWindow,
} from "./compute.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { policyAt, type AttendancePolicy } from "./policy.ts";
import { qrExpired, verifyQrSignature } from "./qr.ts";
import { onApprovedTrip } from "./trips.ts";
import { msToSeconds, secondsToMs } from "../nen/units.ts";
import { t as msg } from "../i18n/index.ts";

export type Kind = "in" | "out" | "break_start" | "break_end";
export type Source = "qr" | "gps" | "kiosk" | "manual_request";

export interface EventInput {
  idempotencyKey: string;
  kind: Kind;
  deviceTime: Date;
  /** true = client không gửi giờ, `deviceTime` là giờ máy chủ lúc nhận (trang quét QR). Vân tay bỏ giờ để gửi lại vẫn là một. */
  serverTimed?: boolean;
  source: Source;
  queued?: boolean;
  device?: string | null;
  worksiteId?: string | null;
  qr?: string | null;
  geo?: { lat: number; lng: number; accuracyM: number; capturedAt: Date } | null;
}

export interface EventResult {
  eventId: string;
  /** `rejected` chỉ có ở lần gửi lặp: người quản lý đã bác lần chấm. */
  status: "accepted" | "needs_review" | "rejected";
  reviewReason: string | null;
  serverReceivedAt: Date;
  shiftAssignmentId: string | null;
  /** Toạ độ GPS đã được lưu (mã hoá) cho sự kiện này; false = client không gửi hoặc cổng GPS ở server đã bỏ toạ độ. */
  geoStored: boolean;
  replayed: boolean;
}

/** Lý do cổng GPS bỏ toạ độ (ghi vào audit, KHÔNG kèm toạ độ). */
export type GeoDropReason = "flag_off" | "no_consent";

/**
 * Cổng GPS ở server (T-051, D-032): chỉ nhận toạ độ khi cờ GEO_CAPTURE_ENABLED BẬT **và** nhân viên có đồng ý riêng
 * `geo_attendance` còn hiệu lực (rút đồng ý/bị hạn chế xử lý → dừng ngay). Ngược lại bỏ toạ độ, không lỗi (client cũ vẫn chấm công được).
 */
export async function geoGate(db: Queryable, employeeId: string): Promise<GeoDropReason | null> {
  if (!env("GEO_CAPTURE_ENABLED")) return "flag_off";
  return (await hasActiveConsent(db, "employee", employeeId, PURPOSE_GEO_ATTENDANCE)) ? null : "no_consent";
}

export interface EventActor {
  userId: string;
  companyId: string;
  employeeId: string;
  requestId?: string | null;
}

const fingerprint = (i: EventInput): string =>
  canonicalJson({
    kind: i.kind,
    deviceTime: i.serverTimed ? null : i.deviceTime.toISOString(),
    source: i.source,
    queued: !!i.queued,
    device: i.device ?? null,
    worksiteId: i.worksiteId ?? null,
    qr: i.qr ?? null,
    geo: i.geo ? { ...i.geo, capturedAt: i.geo.capturedAt.toISOString() } : null,
  });

/**
 * Vân tay nội dung gửi = HMAC-SHA256 với khoá dẫn xuất từ SESSION_SECRET (tách miền), KHÔNG phải SHA-256 trần (AUD-SEC-016):
 * vân tay tính cả toạ độ kể cả khi cổng GPS bỏ toạ độ, nên hash trần cho phép người đọc được DB dò ra vị trí.
 */
export function requestHash(i: EventInput): string {
  const key = createHmac("sha256", sessionSecret()).update("xc-attendance-request-hash/v1").digest();
  return createHmac("sha256", key).update(fingerprint(i)).digest("hex");
}

/** Vân tay kiểu cũ (SHA-256 trần) — CHỈ để nhận ra bản gửi lại của dòng ghi trước khi đổi sang HMAC; không bao giờ lưu mới. */
const legacyRequestHash = (i: EventInput): string =>
  createHash("sha256").update(fingerprint(i)).digest("hex");

interface Assignment {
  id: string;
  worksite_id: string | null;
  business_date: string;
  start_time: string;
  end_time: string;
  break_minutes: number;
  early_grace_minutes: number;
  late_grace_minutes: number;
  tz: string;
}

const definition = (a: Assignment): ShiftDefinition => ({
  businessDate: a.business_date,
  start: a.start_time,
  end: a.end_time,
  breakMinutes: a.break_minutes,
  tz: a.tz,
  earlyGraceMinutes: a.early_grace_minutes,
  lateGraceMinutes: a.late_grace_minutes,
});

/** Ca được giao kèm cửa sổ, và khoảng thời gian của cả nhóm ca liền kề (một cặp vào–ra có thể vắt nhiều ca). */
export type AssignedShift = Assignment &
  ShiftWindow & {
    groupFrom: Date;
    groupTo: Date;
    groupDates: string[];
    /** Định nghĩa các ca của nhóm, theo giờ bắt đầu. */
    groupShifts: ShiftDefinition[];
  };

/** Sự kiện đang xét: thiết bị (bỏ trống = chưa biết, vd sự kiện sắp thêm tay) và id nếu đã lưu. */
export interface EventMark {
  device?: string | null;
  eventId?: string | null;
}

/** Sự kiện được tính công của nhân viên trong khoảng của nhóm ca liền kề. */
async function groupEvents(db: Queryable, employeeId: string, from: Date, to: Date) {
  const { rows } = await db.query<{ id: string; kind: Kind; at: Date; device: string | null }>(
    `SELECT id, kind, device_time AS at, device FROM attendance_event
     WHERE employee_id = $1 AND status = 'accepted' AND voided_by_adjustment_id IS NULL
       AND device_time BETWEEN $2 AND $3`,
    [employeeId, from, to],
  );
  return rows;
}

/**
 * Ca được giao có cửa sổ [start − early, end + late] chứa thời điểm `t` (xét ngày trước cho ca qua đêm). Nhiều ca cùng chứa
 * `t` → cùng luật chọn ca với tính công (`shiftAt`): lần ra (hết nghỉ) theo ca của lần vào (bắt đầu nghỉ) còn mở mà nó khép.
 */
export async function findAssignment(
  db: Queryable,
  companyId: string,
  employeeId: string,
  t: Date,
  kind?: Kind,
  mark: EventMark = {},
): Promise<AssignedShift | null> {
  const d = localDate(t, BUSINESS_TZ);
  const { rows } = await db.query<Assignment>(
    `SELECT a.id, a.worksite_id, a.business_date, to_char(s.start_time, 'HH24:MI') AS start_time,
            to_char(s.end_time, 'HH24:MI') AS end_time, s.break_minutes, s.early_grace_minutes, s.late_grace_minutes, s.tz
     FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
     WHERE a.company_id = $1 AND a.employee_id = $2 AND a.business_date BETWEEN $3::date AND $4::date
     ORDER BY a.business_date, s.start_time`,
    [companyId, employeeId, addDays(d, -1), addDays(d, 1)],
  );
  const windows = shiftWindows(rows.map(definition));
  const all = rows.map((a, i) => ({ ...a, ...windows[i]! })).sort(byStart);
  let hit = shiftAt(all, t, kind);
  if (!hit) return null;
  const { group: groupId } = hit;
  const group = all.filter((w) => w.group === groupId);
  const groupFrom = new Date(Math.min(...group.map((w) => w.lo.getTime())));
  const groupTo = new Date(Math.max(...group.map((w) => w.hi.getTime())));
  if (group.length > 1 && (kind === "out" || kind === "break_end")) {
    const events = (await groupEvents(db, employeeId, groupFrom, groupTo)).filter(
      (e) => e.id !== mark.eventId && (mark.device === undefined || (e.device ?? "") === (mark.device ?? "")),
    );
    hit = shiftAt(all, t, kind, counterpart(events, kind, t)?.at) ?? hit;
  }
  return {
    ...hit,
    groupFrom,
    groupTo,
    groupDates: [...new Set(group.map((w) => w.business_date))],
    groupShifts: group.map(definition),
  };
}

/** Thêm một sự kiện, hoặc huỷ sự kiện có sẵn. */
export type ClockChange = { kind: Kind; at: Date; device: string | null } | { voidedId: string };

/**
 * Thêm hoặc huỷ một sự kiện có làm đổi số công của ca nào thuộc các ngày `dates` không: tính các ca của nhóm liền kề trước và sau.
 * Một cặp vào–ra vắt qua ranh kỳ đổi được số của kỳ bên cạnh dù sự kiện thuộc kỳ khác.
 */
export async function changesDates(
  db: Queryable,
  employeeId: string,
  a: AssignedShift,
  dates: ReadonlySet<string>,
  change: ClockChange,
): Promise<boolean> {
  const events = await groupEvents(db, employeeId, a.groupFrom, a.groupTo);
  const numbers = (list: typeof events) =>
    computeShifts(a.groupShifts, list)
      .filter((_, i) => dates.has(a.groupShifts[i]!.businessDate))
      .map((r) => `${r.status}:${r.presentMinutes}`)
      .join();
  const after =
    "voidedId" in change
      ? events.filter((e) => e.id !== change.voidedId)
      : [...events, { ...change, id: "" }];
  return numbers(events) !== numbers(after);
}

/** Thiết bị để gắn cho sự kiện thêm tay: thiết bị của lần vào/ra còn hở (trong nhóm ca liền kề) mà nó khép lại (C1). */
export async function manualEventDevice(
  db: Queryable,
  employeeId: string,
  a: AssignedShift,
  kind: Kind,
  at: Date,
): Promise<string | null> {
  return counterpartDevice(await groupEvents(db, employeeId, a.groupFrom, a.groupTo), kind, at);
}

/** Lý do cần xác minh theo thời gian thiết bị (C6) — null nếu ổn. */
export function timeReview(i: EventInput, now: Date, p: AttendancePolicy): string | null {
  const diffSec = msToSeconds(i.deviceTime.getTime() - now.getTime());
  if (diffSec > p.futureToleranceSec) return "FUTURE_TIME";
  if (i.queued) return -diffSec > p.offlineMaxAgeSec ? "OFFLINE_TOO_OLD" : null;
  return Math.abs(diffSec) > p.clockSkewMaxSec ? "CLOCK_SKEW" : null;
}

type Outcome = { conflict: string } | { result: EventResult };

/** Sự kiện đã có cùng (employee, idempotencyKey): cùng nội dung → kết quả cũ (replayed); khác nội dung → conflict. */
async function replayOrConflict(
  db: Queryable,
  actor: EventActor,
  input: EventInput,
  hash: string,
): Promise<Outcome | null> {
  const prev = await db.query<{
    id: string;
    request_hash: string;
    status: EventResult["status"];
    review_reason: string | null;
    server_received_at: Date;
    shift_assignment_id: string | null;
    geo_stored: boolean;
  }>(
    `SELECT id, request_hash, status, review_reason, server_received_at, shift_assignment_id,
            (geo_enc IS NOT NULL OR geo_lat IS NOT NULL) AS geo_stored
     FROM attendance_event WHERE employee_id = $1 AND idempotency_key = $2`,
    [actor.employeeId, input.idempotencyKey],
  );
  const p0 = prev.rows[0];
  if (!p0) return null;
  if (p0.request_hash !== hash && p0.request_hash !== legacyRequestHash(input)) return { conflict: p0.id };
  return {
    result: {
      eventId: p0.id,
      status: p0.status,
      reviewReason: p0.review_reason,
      serverReceivedAt: p0.server_received_at,
      shiftAssignmentId: p0.shift_assignment_id,
      geoStored: p0.geo_stored,
      replayed: true,
    },
  };
}

/**
 * Ghi một sự kiện của chính nhân viên (kiểm quyền `attendance.write_own` ở route). Idempotent theo
 * (employee, idempotencyKey): cùng nội dung → cùng kết quả; khác nội dung → 409 (có audit).
 */
export async function recordEvent(
  pool: pg.Pool,
  actor: EventActor,
  input: EventInput,
  now: Date = new Date(),
): Promise<EventResult> {
  const hash = requestHash(input);
  const outcome = await withTx(async (tx) => {
    // Tuần tự hoá theo nhân viên: kiểm "ca đang mở" (I3) không bị chen.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('att:' || $1, 0))", [actor.employeeId]);
    // Đường nhanh cho lần gửi lặp (không tính QR/ca lại); cổng chặn trùng thật sự là UNIQUE ở INSERT bên dưới.
    const dup = await replayOrConflict(tx, actor, input, hash);
    if (dup) return dup;

    const policy = await policyAt(tx, actor.companyId, now);
    const reasons: string[] = [];
    let worksiteId = input.worksiteId ?? null;
    let qrNonce: string | null = null;

    if (input.source === "qr") {
      if (!input.qr) throw new AppError("QR_REQUIRED", 422, msg("err.attendance.thieuMaQr"));
      const q = verifyQrSignature(input.qr); // sai chữ ký → 422 bất kể trực tuyến hay hàng chờ
      if (q.cid !== actor.companyId)
        throw new AppError("QR_INVALID", 422, msg("err.attendance.maQrKhongThuocCongTy"));
      const checkAt = input.queued ? input.deviceTime : now;
      if (qrExpired(q, checkAt, policy.qrClockLeewaySec)) {
        if (!input.queued) throw new AppError("QR_EXPIRED", 422, msg("err.attendance.maQrDaHetHanVui"));
        reasons.push("QR_EXPIRED");
      }
      if (worksiteId && worksiteId !== q.ws) reasons.push("QR_WORKSITE_MISMATCH");
      // Cờ `queued` do client tự khai: QR quét "ngoại tuyến" lệch giờ lớn có thể là ảnh chụp QR → cần xác minh.
      if (input.queued && msToSeconds(now.getTime() - input.deviceTime.getTime()) > policy.qrOfflineReviewSec)
        reasons.push("QR_OFFLINE");
      worksiteId = q.ws;
      qrNonce = q.n;
    }

    const tr = timeReview(input, now, policy);
    if (tr) reasons.push(tr);

    const assignment = await findAssignment(
      tx,
      actor.companyId,
      actor.employeeId,
      input.deviceTime,
      input.kind,
      { device: input.device ?? null },
    );

    // Log đến muộn thuộc kỳ đã khoá — theo NGÀY NGHIỆP VỤ của ca (ca qua đêm), không theo ngày lịch (review PR #8 #4).
    const businessDate = assignment?.business_date ?? localDate(input.deviceTime);
    // FOR SHARE, không lọc status trong WHERE: nếu kỳ ĐANG được khoá thì chờ xong rồi mới đọc trạng thái — nếu không sự kiện
    // được nhận "accepted" mà không có trong bảng công vừa chốt. Thứ tự khoá: nhân viên → kỳ → audit (khớp lockPeriod).
    // Xét cả kỳ của các ca liền kề (theo thứ tự ngày, để không khoá chéo với người duyệt).
    const days = [...new Set([businessDate, ...(assignment?.groupDates ?? [])])].sort();
    const periods = await tx.query<{ status: string; days: string[] }>(
      `SELECT status, ARRAY(SELECT d::text FROM unnest($2::date[]) AS d WHERE d BETWEEN p.start_date AND p.end_date) AS days
       FROM attendance_period p WHERE company_id = $1
         AND EXISTS (SELECT 1 FROM unnest($2::date[]) AS d WHERE d BETWEEN p.start_date AND p.end_date)
       ORDER BY start_date FOR SHARE OF p`,
      [actor.companyId, days],
    );
    const lockedDays = new Set(periods.rows.flatMap((p) => (p.status === "locked" ? p.days : [])));
    if (
      lockedDays.has(businessDate) ||
      (assignment !== null &&
        lockedDays.size > 0 &&
        (await changesDates(tx, actor.employeeId, assignment, lockedDays, {
          kind: input.kind,
          at: input.deviceTime,
          device: input.device ?? null,
        })))
    )
      reasons.push("LATE_FOR_LOCKED_PERIOD");
    // Đang công tác hoặc làm từ xa theo đơn đã duyệt: khác địa điểm và thiếu bằng chứng vị trí là bình thường (S-AT-66).
    const onTrip = await onApprovedTrip(tx, actor.employeeId, businessDate, now);
    if (!onTrip && assignment?.worksite_id && worksiteId && assignment.worksite_id !== worksiteId)
      reasons.push("WORKSITE_MISMATCH");

    if (input.kind === "in") {
      // I3 (D-011): vào từ thiết bị KHÁC trong cửa sổ trùng sau một lần vào còn mở → nghi trùng.
      const open = await tx.query<{ device: string | null; device_time: Date }>(
        `SELECT e.device, e.device_time FROM attendance_event e
         WHERE e.employee_id = $1 AND e.kind = 'in' AND e.status = 'accepted' AND e.voided_by_adjustment_id IS NULL
           AND e.device_time BETWEEN $2 AND $3
           AND NOT EXISTS (SELECT 1 FROM attendance_event o WHERE o.employee_id = e.employee_id AND o.kind = 'out'
             AND o.status = 'accepted' AND o.device IS NOT DISTINCT FROM e.device AND o.device_time > e.device_time
             AND o.device_time <= $4)`,
        [
          actor.employeeId,
          new Date(input.deviceTime.getTime() - secondsToMs(policy.duplicateWindowSec)),
          new Date(input.deviceTime.getTime() + secondsToMs(policy.duplicateWindowSec)),
          input.deviceTime,
        ],
      );
      if (open.rows.some((r) => (r.device ?? "") !== (input.device ?? ""))) reasons.push("DUPLICATE_OPEN");
    }

    // Cổng GPS: toạ độ chỉ được lưu khi cờ bật + có đồng ý riêng còn hiệu lực; lưu thì MÃ HOÁ (id dòng sinh trước vì AAD gắn id).
    const eventId = randomUUID();
    const geoDrop = input.geo ? await geoGate(tx, actor.employeeId) : null;
    const geoEnc =
      input.geo && geoDrop === null
        ? await sealGeoAsync(eventId, {
            lat: input.geo.lat,
            lng: input.geo.lng,
            accuracy_m: input.geo.accuracyM,
            captured_at: input.geo.capturedAt.toISOString(),
          })
        : null;
    // Bằng chứng vị trí = mã QR đã kiểm chữ ký, hoặc toạ độ được LƯU (cổng GPS bỏ thì không tính). Nguồn do client tự khai không tính.
    if (!onTrip && policy.requireLocationProof && qrNonce === null && geoEnc === null)
      reasons.push("NO_LOCATION_PROOF");
    const status = reasons.length > 0 ? "needs_review" : "accepted";
    const reviewReason = reasons.length > 0 ? reasons.join(",") : null;
    const { rows } = await tx.query<{ id: string; server_received_at: Date }>(
      `INSERT INTO attendance_event (id, company_id, employee_id, idempotency_key, request_hash, kind, device_time,
         server_received_at, source, queued, device, worksite_id, shift_assignment_id, policy_id, geo_enc, qr_nonce,
         status, review_reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (employee_id, idempotency_key) DO NOTHING
       RETURNING id, server_received_at`,
      [
        eventId,
        actor.companyId,
        actor.employeeId,
        input.idempotencyKey,
        hash,
        input.kind,
        input.deviceTime,
        now,
        input.source,
        !!input.queued,
        input.device ?? null,
        worksiteId,
        assignment?.id ?? null,
        policy.id,
        geoEnc,
        qrNonce,
        status,
        reviewReason,
      ],
    );
    const ev = rows[0];
    if (!ev) {
      // Thua cuộc đua cùng khoá (DB-TX-004): bản ghi của bên thắng đã commit → trả như lần gửi lặp.
      const raced = await replayOrConflict(tx, actor, input, hash);
      if (raced) return raced;
      throw new Error("INSERT ON CONFLICT không chèn mà cũng không thấy bản ghi trùng khoá");
    }
    await appendAudit(tx, {
      actorUserId: actor.userId,
      companyId: actor.companyId,
      action: "attendance.event",
      objectType: "attendance_event",
      objectId: ev.id,
      // Không bao giờ ghi toạ độ vào audit; chỉ ghi việc cổng GPS đã bỏ toạ độ và vì sao.
      after: {
        kind: input.kind,
        status,
        reviewReason,
        queued: !!input.queued,
        ...(input.geo ? { geoStored: geoEnc !== null, geoDropped: geoDrop } : {}),
      },
      requestId: actor.requestId ?? null,
    });
    return {
      result: {
        eventId: ev.id,
        status,
        reviewReason,
        serverReceivedAt: ev.server_received_at,
        shiftAssignmentId: assignment?.id ?? null,
        geoStored: geoEnc !== null,
        replayed: false,
      },
    } as const;
  }, pool);

  if ("conflict" in outcome) {
    // I2: ghi audit ở giao dịch riêng rồi mới báo lỗi.
    await withTx(
      (tx) =>
        appendAudit(tx, {
          actorUserId: actor.userId,
          companyId: actor.companyId,
          action: "attendance.event",
          objectType: "attendance_event",
          objectId: outcome.conflict,
          result: "denied",
          reason: "IDEMPOTENCY_CONFLICT",
          requestId: actor.requestId ?? null,
        }),
      pool,
    );
    throw new AppError("IDEMPOTENCY_CONFLICT", 409, msg("err.attendance.khoaGuiDaDungChoNoi"));
  }
  return outcome.result;
}
