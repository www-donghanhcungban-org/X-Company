// Nghỉ phép (F-005, AT07): sổ biến động (số dư = tổng), đơn nghỉ trùng đơn đã duyệt bị chặn trước duyệt,
// duyệt ghi `taken` trong cùng giao dịch; người tạo không tự duyệt.
import { randomUUID } from "node:crypto";
import { isSelfApproval, type ActorContext } from "../authz/index.ts";
import { sealTextAsync, textColumn } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { localDate } from "../nen/time.ts";
import { guardPeriodChange } from "./period.ts";
import {
  auditDecision,
  employeeResource,
  notifyDecision,
  requireNotSelf,
  requireOn,
  requirePendingRoom,
} from "./scope.ts";
import { t } from "../i18n/index.ts";
import { MS_PER_MINUTE } from "../nen/units.ts";

/** Số dư phép = tổng sổ — xuất ra để test EXPLAIN (DB-PERF-001). */
export const LEAVE_BALANCE_SQL =
  "SELECT sum(minutes) AS total FROM leave_ledger WHERE employee_id = $1 AND leave_type_id = $2";

export async function leaveBalance(db: Queryable, employeeId: string, leaveTypeId: string): Promise<number> {
  const { rows } = await db.query<{ total: string | null }>(LEAVE_BALANCE_SQL, [employeeId, leaveTypeId]);
  return Number(rows[0]?.total ?? 0);
}

/**
 * Khoá số dư phép của các nhân viên (cùng khoá với duyệt nghỉ), theo thứ tự id. Phải lấy HẾT trước dòng audit đầu tiên của giao
 * dịch: audit giữ khoá chung cả công ty tới khi commit, nên khoá phép lấy sau audit sẽ khoá chéo với `decideLeave`.
 */
export async function lockLeave(tx: Queryable, employeeIds: readonly string[]): Promise<void> {
  for (const id of [...new Set(employeeIds)].sort())
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('leave:' || $1, 0))", [id]);
}

/** Bút toán sổ phép (cộng dồn kỳ, điều chỉnh có lý do) — quyền leave.adjust. */
export async function postLedger(
  tx: Queryable,
  actor: ActorContext,
  e: {
    employeeId: string;
    leaveTypeId: string;
    entryType: "accrual" | "adjustment";
    minutes: number;
    reason: string;
  },
): Promise<void> {
  const res = await employeeResource(tx, actor.companyId, e.employeeId);
  await requireOn(tx, actor, "leave.adjust", res, { type: "leave_ledger", id: e.employeeId });
  if (e.entryType === "adjustment" && e.reason.trim() === "")
    throw new AppError("VALIDATION", 422, t("err.attendance.dieuChinhCanLyDo"));
  // Không tự cộng phép cho mình (cùng luật với huỷ nghỉ để hoàn phép): người có quyền khác làm.
  if (isSelfApproval(actor, { employeeId: e.employeeId }))
    throw new AppError("SELF_APPROVAL", 409, t("err.attendance.khongTuDieuChinhPhep"));
  const type = await tx.query("SELECT 1 FROM leave_type WHERE company_id = $1 AND id = $2", [
    actor.companyId,
    e.leaveTypeId,
  ]);
  if (type.rows.length === 0) throw new AppError("VALIDATION", 422, t("err.attendance.loaiPhepKhongTonTai"));
  if (e.minutes < 0) {
    // Cùng khoá với duyệt nghỉ: trừ phép và duyệt đơn đồng thời không cùng tiêu một số dư.
    await lockLeave(tx, [e.employeeId]);
    const balance = await leaveBalance(tx, e.employeeId, e.leaveTypeId);
    if (balance + e.minutes < 0)
      throw new AppError("INSUFFICIENT_BALANCE", 422, t("err.attendance.dieuChinhAmSoDu", { balance }), {
        balance,
      });
  }
  try {
    await tx.query(
      `INSERT INTO leave_ledger (company_id, employee_id, leave_type_id, entry_type, minutes, reason, created_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actor.companyId, e.employeeId, e.leaveTypeId, e.entryType, e.minutes, e.reason, actor.userId],
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23514")
      throw new AppError("VALIDATION", 422, t("err.attendance.butToanKhongHopLe"));
    throw err;
  }
  await auditDecision(tx, actor, "leave.ledger", "employee", e.employeeId, { after: e, reason: e.reason });
}

export async function requestLeave(
  tx: Queryable,
  actor: ActorContext,
  r: {
    employeeId?: string;
    leaveTypeId: string;
    startAt: Date;
    endAt: Date;
    minutes: number;
    reason?: string | null;
  },
): Promise<string> {
  const employeeId = r.employeeId ?? actor.employeeId;
  if (!employeeId) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  const res = await employeeResource(tx, actor.companyId, employeeId);
  // Tự xin nghỉ (self) hoặc người có quyền duyệt tạo hộ.
  if (employeeId !== actor.employeeId)
    await requireOn(tx, actor, "attendance.approve", res, { type: "employee", id: employeeId });
  else await requireOn(tx, actor, "leave.request", res, { type: "employee", id: employeeId });
  await requirePendingRoom(tx, actor.companyId, employeeId);
  if (r.endAt <= r.startAt) throw new AppError("VALIDATION", 422, t("err.attendance.thoiGianKetThucPhaiSau"));
  // Số phút không thể lớn hơn khoảng thời gian xin nghỉ (sổ phép/kỳ công dùng số này; người duyệt thấy cả hai).
  if (r.minutes > Math.floor((r.endAt.getTime() - r.startAt.getTime()) / MS_PER_MINUTE))
    throw new AppError("VALIDATION", 422, t("err.attendance.soPhutNghiVuotKhoang"));
  const type = await tx.query("SELECT 1 FROM leave_type WHERE company_id = $1 AND id = $2 AND active", [
    actor.companyId,
    r.leaveTypeId,
  ]);
  if (type.rowCount === 0) throw new AppError("VALIDATION", 422, t("err.attendance.loaiPhepKhongTonTai"));
  // Lý do nghỉ có thể lộ thông tin sức khoẻ (nhạy cảm): ghi dạng mã hoá (T-048), cột bản rõ để NULL; id sinh trước vì AAD gắn id dòng.
  const newId = randomUUID();
  const sealedReason = await sealTextAsync(textColumn("leave_request", "reason"), newId, r.reason);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO leave_request (id, company_id, employee_id, leave_type_id, start_at, end_at, minutes, reason_enc, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [
      newId,
      actor.companyId,
      employeeId,
      r.leaveTypeId,
      r.startAt,
      r.endAt,
      r.minutes,
      sealedReason.enc,
      actor.userId,
    ],
  );
  const id = rows[0]!.id;
  // Audit KHÔNG chứa lý do (nhạy cảm; audit_event là bản sao rõ) — chỉ cho biết có lý do hay không.
  const { reason, ...audited } = r;
  await auditDecision(tx, actor, "leave.request", "leave_request", id, {
    after: { ...audited, employeeId, hasReason: reason !== null && reason !== undefined && reason !== "" },
  });
  return id;
}

interface LeaveRow {
  id: string;
  employee_id: string;
  leave_type_id: string;
  start_at: Date;
  end_at: Date;
  minutes: number;
  status: string;
  created_by_user_id: string;
  requires_balance: boolean;
}

export async function decideLeave(
  tx: Queryable,
  actor: ActorContext,
  requestId: string,
  decision: "approve" | "reject",
  note?: string | null,
): Promise<void> {
  const { rows } = await tx.query<LeaveRow>(
    `SELECT r.*, t.requires_balance FROM leave_request r JOIN leave_type t ON t.id = r.leave_type_id
     WHERE r.company_id = $1 AND r.id = $2 FOR UPDATE OF r`,
    [actor.companyId, requestId],
  );
  const req = rows[0];
  if (!req) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDon"));
  const res = await employeeResource(tx, actor.companyId, req.employee_id);
  await requireOn(tx, actor, "attendance.approve", res, { type: "leave_request", id: requestId });
  requireNotSelf(actor, req.created_by_user_id, req.employee_id);
  if (req.status !== "pending") throw new AppError("INVALID_STATE", 409, t("err.attendance.donDaDuocXuLy"));
  let afterWrite: (() => Promise<number | null>) | null = null;
  if (decision === "reject") {
    if (!note?.trim()) throw new AppError("VALIDATION", 422, t("err.shared.tuChoiCanLyDo"));
  } else {
    // Khoá theo nhân viên rồi kiểm trùng: hai người duyệt đồng thời hai đơn chồng nhau không lọt.
    await lockLeave(tx, [req.employee_id]);
    const overlap = await tx.query(
      `SELECT 1 FROM leave_request WHERE employee_id = $1 AND status = 'approved' AND id <> $2
       AND tstzrange(start_at, end_at, '[)') && tstzrange($3, $4, '[)')`,
      [req.employee_id, req.id, req.start_at, req.end_at],
    );
    if ((overlap.rowCount ?? 0) > 0)
      throw new AppError("LEAVE_OVERLAP", 409, t("err.attendance.trungThoiGianVoiDonNghi"));
    // Phút phép tính vào ngày (giờ VN) bắt đầu đơn (D-012) — kỳ chứa ngày đó; đã khoá → chỉ HR, phiên bản mới.
    const guard = await guardPeriodChange(
      tx,
      actor,
      req.employee_id,
      localDate(req.start_at),
      t("msg.attendance.leavePeriodRef", { id: requestId }),
    );
    afterWrite = guard.finish;
    if (req.requires_balance) {
      const bal = await leaveBalance(tx, req.employee_id, req.leave_type_id);
      if (bal < req.minutes)
        throw new AppError("INSUFFICIENT_BALANCE", 422, t("err.attendance.soDuPhepKhongDu"), {
          balance: bal,
          requested: req.minutes,
        });
    }
    await tx.query(
      `INSERT INTO leave_ledger (company_id, employee_id, leave_type_id, entry_type, minutes, reason, leave_request_id, created_by_user_id)
       VALUES ($1, $2, $3, 'taken', $4, $7, $5, $6)`,
      [
        actor.companyId,
        req.employee_id,
        req.leave_type_id,
        -req.minutes,
        req.id,
        actor.userId,
        t("msg.attendance.leaveTakenLedger"),
      ],
    );
  }
  await tx.query(
    "UPDATE leave_request SET status = $2, decided_by_user_id = $3, decided_at = now(), decision_note = $4 WHERE id = $1",
    [requestId, decision === "approve" ? "approved" : "rejected", actor.userId, note ?? null],
  );
  await afterWrite?.();
  await notifyDecision(tx, actor, "leave", requestId, req.employee_id, decision);
  await auditDecision(tx, actor, `leave.${decision}`, "leave_request", requestId, { reason: note ?? null });
}

/** Huỷ đơn đã duyệt: bút toán `reversal` trả lại phép (không sửa dòng `taken`). */
export async function cancelApprovedLeave(
  tx: Queryable,
  actor: ActorContext,
  requestId: string,
  reason: string,
): Promise<void> {
  const { rows } = await tx.query<LeaveRow>(
    `SELECT r.*, true AS requires_balance FROM leave_request r WHERE r.company_id = $1 AND r.id = $2 FOR UPDATE`,
    [actor.companyId, requestId],
  );
  const req = rows[0];
  if (!req) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDon"));
  const res = await employeeResource(tx, actor.companyId, req.employee_id);
  await requireOn(tx, actor, "attendance.approve", res, { type: "leave_request", id: requestId });
  // Không tự huỷ đơn của mình để hoàn phép (review PR #8, nghi vấn) — người duyệt khác làm.
  requireNotSelf(actor, req.created_by_user_id, req.employee_id);
  if (req.status !== "approved")
    throw new AppError("INVALID_STATE", 409, t("err.attendance.chiHuyDonDaDuyet"));
  if (reason.trim() === "") throw new AppError("VALIDATION", 422, t("err.attendance.huyCanLyDo"));
  const guard = await guardPeriodChange(
    tx,
    actor,
    req.employee_id,
    localDate(req.start_at),
    t("msg.attendance.leaveCancelPeriodRef", { id: requestId }),
  );
  const taken = await tx.query<{ minutes: number }>(
    "SELECT minutes FROM leave_ledger WHERE leave_request_id = $1 AND entry_type = 'taken'",
    [requestId],
  );
  if (taken.rows[0]) {
    await tx.query(
      `INSERT INTO leave_ledger (company_id, employee_id, leave_type_id, entry_type, minutes, reason, leave_request_id, created_by_user_id)
       VALUES ($1, $2, $3, 'reversal', $4, $5, $6, $7)`,
      [
        actor.companyId,
        req.employee_id,
        req.leave_type_id,
        -taken.rows[0].minutes,
        reason,
        requestId,
        actor.userId,
      ],
    );
  }
  // Người và lúc duyệt giữ nguyên; ghi chú cũ của người duyệt còn trong nhật ký.
  await tx.query(
    `UPDATE leave_request SET status = 'cancelled', decision_note = $2, cancelled_at = now(), cancelled_by_user_id = $3 WHERE id = $1`,
    [requestId, reason, actor.userId],
  );
  await guard.finish();
  await notifyDecision(tx, actor, "leave", requestId, req.employee_id, "cancel");
  await auditDecision(tx, actor, "leave.cancel", "leave_request", requestId, { reason });
}
