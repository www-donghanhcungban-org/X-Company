// Nhắc việc định kỳ (chạy bằng `runEvery` ở scripts/worker.ts): quét mục đang chờ rồi ghi sự kiện outbox; người nhận tính lúc worker xử lý
// (lib/worker/handlers.ts), nên quyền luôn là quyền hiện tại.
//  - đơn nghỉ/làm thêm/sửa công/công tác/giờ dự án và baseline chờ duyệt → `approval.requested` cho người duyệt được;
//  - mục chờ duyệt đã quá hạn → `approval.overdue` cho người duyệt được, tối đa 4 lần, mỗi 3 ngày; không bao giờ tự duyệt hay tự từ chối;
//    mục đã quá hạn từ trước khi có lời nhắc này (migration 0056) thì tính từ ngày áp 0056, không thì mục tồn lâu nhất lại im lặng;
//  - làm thêm do người khác tạo hộ, chưa có đồng ý → `approval.consent_needed` cho chính người lao động;
//  - việc chưa xong có hạn hôm nay/ngày mai → `task.due_soon`, đã quá hạn → `task.overdue` cho người được giao.
// Chống trùng: `job_key` duy nhất theo mục (và theo hạn, trạng thái, người được giao với việc) — chạy lại hay chạy hai worker vẫn một lần.
// Hàng outbox đã xong bị retention xoá, nên chỉ xét mục trong `windowDays` ngày: người gọi truyền số ngày ≤ thời hạn giữ outbox.
import { APPROVAL_SLA_HOURS, APPROVAL_TYPES } from "../attendance/approvals.ts";
import type { Queryable } from "../db/index.ts";
import { BUSINESS_TZ, localDate } from "../nen/time.ts";
import { MS_PER_DAY } from "../nen/units.ts";

/** Mục cũ hơn ngần này ngày không nhắc nữa (đã nằm trong hộp duyệt/danh sách việc). */
export const REMINDER_WINDOW_DAYS = 7;

// Làm thêm chưa có đồng ý thì chưa duyệt được: báo người lao động trước, có đồng ý rồi mới báo người duyệt.
const APPROVALS_SQL = `INSERT INTO outbox_event (company_id, topic, payload, job_key)
 SELECT q.company_id, q.topic, q.payload, q.job_key FROM (
   SELECT company_id, 'approval.requested' AS topic, jsonb_build_object('requestType', 'leave', 'requestId', id) AS payload,
          'approval-new:leave:' || id AS job_key
     FROM leave_request WHERE status = 'pending' AND created_at > $1
   UNION ALL
   SELECT company_id, 'approval.requested', jsonb_build_object('requestType', 'adjustment', 'requestId', id), 'approval-new:adjustment:' || id
     FROM attendance_adjustment WHERE status = 'pending' AND created_at > $1
   UNION ALL
   SELECT company_id, 'approval.requested', jsonb_build_object('requestType', 'trip', 'requestId', id), 'approval-new:trip:' || id
     FROM attendance_trip WHERE status = 'pending' AND created_at > $1
   UNION ALL
   SELECT company_id, 'approval.requested', jsonb_build_object('requestType', 'ot', 'requestId', id), 'approval-new:ot:' || id
     FROM ot_request WHERE status = 'pending' AND employee_consent_at > $1
   UNION ALL
   SELECT company_id, 'approval.consent_needed', jsonb_build_object('requestId', id), 'approval-consent:ot:' || id
     FROM ot_request WHERE status = 'pending' AND employee_consent_at IS NULL AND created_at > $1
   UNION ALL
   SELECT company_id, 'approval.requested', jsonb_build_object('requestType', 'timesheet', 'requestId', id), 'approval-new:timesheet:' || id
     FROM timesheet_entry WHERE status = 'submitted' AND created_at > $1
   UNION ALL
   SELECT company_id, 'approval.requested', jsonb_build_object('requestType', 'baseline', 'requestId', id, 'projectId', project_id),
          'approval-new:baseline:' || id
     FROM plan_baseline WHERE status = 'proposed' AND created_at > $1
 ) q
 WHERE NOT EXISTS (SELECT 1 FROM outbox_event o WHERE o.job_key = q.job_key)
 ON CONFLICT (job_key) DO NOTHING`;

/** Baseline chờ duyệt không nằm trong hộp Phê duyệt (duyệt ở trang kế hoạch dự án) nhưng cùng cách nhắc. */
const BASELINE_SLA_HOURS = 168;
const OVERDUE_EVERY_DAYS = 3;
const OVERDUE_TIMES = 4;

// Kỳ nhắc n = số lần tròn 3 ngày kể từ hạn (`since`, không sớm hơn ngày áp 0056). Chỉ ghi trong `windowDays` đầu của mỗi kỳ: sau đó hàng outbox có thể đã bị dọn, ghi lại là trùng.
const OVERDUE_SQL = `INSERT INTO outbox_event (company_id, topic, payload, job_key)
 SELECT q.company_id, 'approval.overdue', q.payload || jsonb_build_object('requestType', q.type, 'requestId', q.id), k.job_key FROM (
   SELECT company_id, 'leave' AS type, id, '{}'::jsonb AS payload, approval_due_at(created_at, start_at, ($2::int[])[1]) AS due_at
     FROM leave_request WHERE status = 'pending'
   UNION ALL
   SELECT company_id, 'ot', id, '{}', approval_due_at(employee_consent_at, NULL, ($2::int[])[2]) FROM ot_request WHERE status = 'pending'
   UNION ALL
   SELECT company_id, 'adjustment', id, '{}', approval_due_at(created_at, NULL, ($2::int[])[3])
     FROM attendance_adjustment WHERE status = 'pending'
   UNION ALL
   SELECT company_id, 'timesheet', id, '{}', approval_due_at(created_at, NULL, ($2::int[])[4])
     FROM timesheet_entry WHERE status = 'submitted'
   UNION ALL
   SELECT company_id, 'trip', id, '{}', approval_due_at(created_at, start_date::timestamp AT TIME ZONE $7, ($2::int[])[5])
     FROM attendance_trip WHERE status = 'pending'
   UNION ALL
   SELECT company_id, 'baseline', id, jsonb_build_object('projectId', project_id), approval_due_at(created_at, NULL, $3::int)
     FROM plan_baseline WHERE status = 'proposed'
 ) q
 CROSS JOIN LATERAL (SELECT GREATEST(q.due_at,
   (SELECT applied_at FROM schema_migrations WHERE name = '0056_approval_followup.sql')) AS since) s
 CROSS JOIN LATERAL (SELECT floor(extract(day FROM $1::timestamptz - s.since) / $4::int)::int AS n) p
 CROSS JOIN LATERAL (SELECT 'approval-overdue:' || q.type || ':' || q.id || ':' || p.n AS job_key) k
 WHERE q.due_at <= $1 AND p.n < $5::int AND $1::timestamptz - s.since < make_interval(days => p.n * $4::int + $6::int)
   AND NOT EXISTS (SELECT 1 FROM outbox_event o WHERE o.job_key = k.job_key)
 ON CONFLICT (job_key) DO NOTHING`;

// Khoá gồm hạn và người được giao: dời hạn hoặc giao người khác thì nhắc lại cho đúng hạn/đúng người.
const TASKS_SQL = `INSERT INTO outbox_event (company_id, topic, payload, job_key)
 SELECT q.company_id, q.topic, jsonb_build_object('taskId', q.id, 'employeeIds', jsonb_build_array(q.employee_id)), q.job_key FROM (
   SELECT k.company_id, k.id, k.responsible_employee_id AS employee_id,
          CASE WHEN k.due_date < $1::date THEN 'task.overdue' ELSE 'task.due_soon' END AS topic,
          CASE WHEN k.due_date < $1::date THEN 'task-overdue:' ELSE 'task-due-soon:' END
            || k.id || ':' || to_char(k.due_date, 'YYYY-MM-DD') || ':' || k.responsible_employee_id AS job_key
     FROM task k JOIN project p ON p.id = k.project_id
    WHERE k.due_date BETWEEN $1::date - $2::int AND $1::date + 1
      AND k.status IN ('todo', 'in_progress', 'blocked') AND p.status = 'active'
 ) q
 WHERE NOT EXISTS (SELECT 1 FROM outbox_event o WHERE o.job_key = q.job_key)
 ON CONFLICT (job_key) DO NOTHING`;

/** Một lượt quét; trả số sự kiện mới. `db` là pool: mỗi câu là một giao dịch riêng. */
export async function scanReminders(
  db: Queryable,
  now: Date = new Date(),
  windowDays: number = REMINDER_WINDOW_DAYS,
): Promise<{ approvals: number; overdue: number; tasks: number }> {
  const since = new Date(now.getTime() - windowDays * MS_PER_DAY);
  const approvals = await db.query(APPROVALS_SQL, [since]);
  const overdue = await db.query(OVERDUE_SQL, [
    now,
    APPROVAL_TYPES.map((type) => APPROVAL_SLA_HOURS[type]),
    BASELINE_SLA_HOURS,
    OVERDUE_EVERY_DAYS,
    OVERDUE_TIMES,
    windowDays,
    BUSINESS_TZ,
  ]);
  const tasks = await db.query(TASKS_SQL, [localDate(now), windowDays]);
  return {
    approvals: approvals.rowCount ?? 0,
    overdue: overdue.rowCount ?? 0,
    tasks: tasks.rowCount ?? 0,
  };
}
