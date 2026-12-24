// Hồ sơ công, đơn từ, giờ dự án và văn bản tự do gắn với NHÂN VIÊN: một nơi cho cả bản xuất DSAR (lib/privacy/index.ts) lẫn job hết
// hạn giữ (lib/worker/retention.ts). Thêm bảng/cột văn bản tự do về nhân viên → thêm ở đây, retained.ts và docs/privacy/data-map.yaml.
import { revealTextAsync } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";

/**
 * Giải trình ngoại lệ kỳ công thuộc các nhân viên $1 (uuid[]): bảng không có employee_id, chủ thể nằm trong `ref` =
 * `line:<nhân viên>:<ngày>[:in]` hoặc `<loại>:<id đơn/sự kiện>` (lib/attendance/period.ts periodExceptions).
 */
const EXCEPTION_NOTE_OF = `(split_part(n.ref, ':', 1) = 'line' AND split_part(n.ref, ':', 2) = ANY($1::uuid[]::text[])
  OR n.ref IN (SELECT 'event:' || id FROM attendance_event WHERE employee_id = ANY($1::uuid[])
    UNION ALL SELECT 'leave:' || id FROM leave_request WHERE employee_id = ANY($1::uuid[])
    UNION ALL SELECT 'ot:' || id FROM ot_request WHERE employee_id = ANY($1::uuid[])
    UNION ALL SELECT 'adjustment:' || id FROM attendance_adjustment WHERE employee_id = ANY($1::uuid[])))`;

/** Bình luận trên đơn nghỉ, làm thêm, sửa công của các nhân viên $1 (uuid[]). */
const COMMENT_ON_REQUEST_OF = `(c.object_type, c.object_id) IN (
    SELECT 'leave_request', id FROM leave_request WHERE employee_id = ANY($1::uuid[])
    UNION ALL SELECT 'ot_request', id FROM ot_request WHERE employee_id = ANY($1::uuid[])
    UNION ALL SELECT 'attendance_adjustment', id FROM attendance_adjustment WHERE employee_id = ANY($1::uuid[]))`;

/**
 * Các nhóm dữ liệu của MỘT nhân viên cho bản xuất DSAR. Không kèm id/tên người khác (người duyệt, người ghi). Ghi chú duyệt và giải
 * trình là lời người khác viết VỀ chủ thể nên có trong bản xuất; người gửi bản xuất đọc lại trước khi gửi (nhắc ở màn hình HR).
 */
export async function exportEmployeeRecords(
  tx: Queryable,
  companyId: string,
  employeeId: string,
): Promise<Record<string, unknown[]>> {
  const many = async (sql: string) =>
    (await tx.query<Record<string, unknown>>(sql, [companyId, employeeId])).rows;
  // Lý do nghỉ lưu dạng mã hoá (T-048): giải mã cho chính chủ thể, không đưa id dòng/bản mã ra ngoài.
  const leave = await revealTextAsync(
    "leave_request",
    "reason",
    await many(
      `SELECT r.id, t.name AS leave_type, r.start_at, r.end_at, r.minutes, r.reason, r.reason_enc, r.status, r.decided_at,
              r.cancelled_at, r.decision_note, r.created_at
         FROM leave_request r JOIN leave_type t ON t.id = r.leave_type_id
        WHERE r.company_id = $1 AND r.employee_id = $2 ORDER BY r.start_at, r.id`,
    ),
  );
  for (const r of leave) delete r.id;
  return {
    accounts: await many(
      "SELECT email, display_name, created_at FROM app_user WHERE company_id = $1 AND employee_id = $2 ORDER BY created_at",
    ),
    shift_assignments: await many(
      `SELECT a.business_date, s.name AS shift, s.start_time, s.end_time, w.name AS worksite
         FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id LEFT JOIN worksite w ON w.id = a.worksite_id
        WHERE a.company_id = $1 AND a.employee_id = $2 ORDER BY a.business_date, s.start_time`,
    ),
    // Bảng công đã chốt: chỉ phiên bản hiện hành của mỗi kỳ (bản cũ đã bị điều chỉnh thay thế). `day_type` = "holiday" là ngày lễ:
    // thiếu nó thì ca rơi vào ngày lễ đọc thành vắng mặt.
    period_lines: await many(
      `SELECT p.code AS period, l.business_date, l.status, l.present_minutes, l.ot_approved_minutes, l.leave_minutes, l.day_type,
              l.note
         FROM period_line l JOIN attendance_period p ON p.id = l.period_id AND p.current_version = l.version
        WHERE p.company_id = $1 AND l.employee_id = $2 ORDER BY l.business_date, l.id`,
    ),
    leave_requests: leave,
    leave_ledger: await many(
      `SELECT t.name AS leave_type, l.entry_type, l.minutes, l.reason, l.created_at
         FROM leave_ledger l JOIN leave_type t ON t.id = l.leave_type_id
        WHERE l.company_id = $1 AND l.employee_id = $2 ORDER BY l.id`,
    ),
    ot_requests: await many(
      `SELECT business_date, minutes, reason, employee_consent_at, exception_basis, status, decided_at, decision_note, created_at
         FROM ot_request WHERE company_id = $1 AND employee_id = $2 ORDER BY business_date, created_at`,
    ),
    attendance_adjustments: await many(
      `SELECT j.action, j.new_kind, j.new_at, e.kind AS target_kind, e.device_time AS target_at, j.reason, j.status,
              j.decided_at, j.decision_note, j.created_at
         FROM attendance_adjustment j LEFT JOIN attendance_event e ON e.id = j.target_event_id
        WHERE j.company_id = $1 AND j.employee_id = $2 ORDER BY j.created_at, j.id`,
    ),
    attendance_trips: await many(
      `SELECT kind, start_date, end_date, reason, status, decided_at, decision_note, created_at
         FROM attendance_trip WHERE company_id = $1 AND employee_id = $2 ORDER BY start_date, id`,
    ),
    timesheet_entries: await many(
      `SELECT p.name AS project, k.title AS task, s.business_date, s.minutes, s.note, s.status, s.decided_at, s.decision_note,
              s.created_at
         FROM timesheet_entry s JOIN project p ON p.id = s.project_id JOIN task k ON k.id = s.task_id
        WHERE s.company_id = $1 AND s.employee_id = $2 ORDER BY s.business_date, s.created_at`,
    ),
    reconciliation_notes: await many(
      `SELECT business_date, note, created_at FROM reconciliation_note
        WHERE company_id = $1 AND employee_id = $2 ORDER BY business_date`,
    ),
    period_exception_notes: (
      await tx.query(
        // sql-interp-allow: EXCEPTION_NOTE_OF là hằng SQL ngay phía trên; giá trị qua $1, $2.
        `SELECT p.code AS period, split_part(n.ref, ':', 1) AS about, n.note, n.created_at
           FROM period_exception_note n JOIN attendance_period p ON p.id = n.period_id
          WHERE p.company_id = $2 AND ${EXCEPTION_NOTE_OF} ORDER BY n.created_at, n.ref`,
        [[employeeId], companyId],
      )
    ).rows,
    // Xác nhận, báo sai bảng công của chủ thể và trả lời của quản lý: không kèm người trả lời.
    period_confirmations: await many(
      `SELECT p.code AS period, c.stage, c.decision, c.note, c.created_at
         FROM period_confirmation c JOIN attendance_period p ON p.id = c.period_id
        WHERE c.company_id = $1 AND c.employee_id = $2 ORDER BY c.id`,
    ),
    // Chỉ tên dịch vụ và lúc bật: địa chỉ đầy đủ và khoá là bí mật để gửi tới máy đó, ai cầm tệp xuất cũng dùng được.
    push_subscriptions: await many(
      `SELECT split_part(s.endpoint, '/', 3) AS service, s.created_at
         FROM push_subscription s JOIN app_user u ON u.id = s.user_id
        WHERE s.company_id = $1 AND u.employee_id = $2 ORDER BY s.created_at, s.id`,
    ),
    // Phần do tài khoản của nhân viên viết/tải lên.
    comments: await many(
      `SELECT c.object_type, c.body, c.created_at FROM comment c JOIN app_user u ON u.id = c.author_user_id
        WHERE c.company_id = $1 AND u.employee_id = $2 ORDER BY c.created_at, c.id`,
    ),
    // Lời người khác viết trên đơn của chủ thể: chỉ nội dung và giờ, không kèm người viết.
    request_comments: (
      await tx.query(
        // sql-interp-allow: COMMENT_ON_REQUEST_OF là hằng SQL đầu tệp; giá trị qua $1, $2.
        `SELECT c.object_type, c.body, c.created_at FROM comment c JOIN app_user u ON u.id = c.author_user_id
          WHERE c.company_id = $2 AND COALESCE(u.employee_id <> ALL($1::uuid[]), true) AND ${COMMENT_ON_REQUEST_OF}
          ORDER BY c.created_at, c.id`,
        [[employeeId], companyId],
      )
    ).rows,
    task_evidence: await many(
      `SELECT k.title AS task, v.kind, v.ref, v.added_at
         FROM task_evidence v JOIN app_user u ON u.id = v.added_by_user_id JOIN task k ON k.id = v.task_id
        WHERE v.company_id = $1 AND u.employee_id = $2 ORDER BY v.added_at, v.id`,
    ),
    task_checklist_items: await many(
      `SELECT k.title AS task, i.text, i.done, i.created_at
         FROM task_checklist_item i JOIN app_user u ON u.id = i.created_by_user_id JOIN task k ON k.id = i.task_id
        WHERE i.company_id = $1 AND u.employee_id = $2 ORDER BY i.created_at, i.id`,
    ),
    task_feedback: await many(
      `SELECT k.title AS task, h.changes->>'kind' AS kind, h.reason, h.at
         FROM task_history h JOIN app_user u ON u.id = h.actor_user_id JOIN task k ON k.id = h.task_id
        WHERE h.company_id = $1 AND u.employee_id = $2 AND h.action = 'feedback' ORDER BY h.id`,
    ),
    files_uploaded: await many(
      `SELECT f.original_name, d.title, f.mime, f.size_bytes, f.created_at
         FROM file_object f JOIN app_user u ON u.id = f.uploaded_by_user_id
         LEFT JOIN document_version v ON v.file_id = f.id AND v.version = 1 LEFT JOIN document d ON d.id = v.document_id
        WHERE f.company_id = $1 AND u.employee_id = $2 ORDER BY f.created_at, f.id`,
    ),
  };
}

/**
 * Hết thời hạn giữ hồ sơ lao động: xoá văn bản tự do về các nhân viên (có thể tự nó chứa tên, sức khoẻ) và tên tệp họ tải lên (giữ
 * phần đuôi để tải về còn mở được) cùng tiêu đề tài liệu họ tạo (mặc định là bản sao tên tệp, lib/files/index.ts). Số liệu (ngày, phút, trạng thái) giữ nguyên. Cột NOT NULL nhận `mark`. `leave_ledger.reason` và
 * nhật ký là sổ chỉ thêm nên không đụng (docs/DPIA.md §4). Gọi trong giao dịch của người gọi (người gọi ghi audit số đếm).
 */
export async function eraseEmployeeFreeText(
  tx: Queryable,
  employeeIds: readonly string[],
  mark: string,
): Promise<void> {
  if (employeeIds.length === 0) return;
  await tx.query(
    `UPDATE leave_request SET reason = NULL, reason_enc = NULL, decision_note = NULL WHERE employee_id = ANY($1::uuid[])`,
    [employeeIds],
  );
  await tx.query(
    "UPDATE timesheet_entry SET note = NULL, decision_note = NULL WHERE employee_id = ANY($1::uuid[])",
    [employeeIds],
  );
  for (const sql of [
    "UPDATE ot_request SET reason = $2, exception_basis = NULL, decision_note = NULL WHERE employee_id = ANY($1::uuid[])",
    "UPDATE attendance_adjustment SET reason = $2, decision_note = NULL WHERE employee_id = ANY($1::uuid[])",
    "UPDATE attendance_trip SET reason = $2, decision_note = NULL WHERE employee_id = ANY($1::uuid[])",
    // sql-interp-allow: COMMENT_ON_REQUEST_OF là hằng SQL đầu tệp; giá trị qua $1, $2.
    `UPDATE comment c SET body = $2 WHERE ${COMMENT_ON_REQUEST_OF}`,
    "UPDATE reconciliation_note SET note = $2 WHERE employee_id = ANY($1::uuid[])",
    // sql-interp-allow: EXCEPTION_NOTE_OF là hằng SQL đầu tệp; giá trị qua $1, $2.
    `UPDATE period_exception_note n SET note = $2 WHERE ${EXCEPTION_NOTE_OF}`,
    `UPDATE file_object f SET original_name = $2 || COALESCE(substring(f.original_name FROM '\\.[A-Za-z0-9]{1,8}$'), '')
       FROM app_user u WHERE u.id = f.uploaded_by_user_id AND u.employee_id = ANY($1::uuid[])`,
    `UPDATE document d SET title = $2 FROM document_version v JOIN app_user u ON u.id = v.uploaded_by_user_id
      WHERE v.document_id = d.id AND v.version = 1 AND u.employee_id = ANY($1::uuid[])`,
  ])
    await tx.query(sql, [employeeIds, mark]);
  // Bảng chỉ thêm: ứng dụng không có quyền UPDATE, đi qua hàm hẹp của migration 0053.
  await tx.query("SELECT period_confirmation_erase_notes($1, $2)", [employeeIds, mark]);
}
