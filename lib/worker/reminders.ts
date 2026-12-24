// Nhắc việc định kỳ (chạy bằng `runEvery` ở scripts/worker.ts): quét mục đang chờ rồi ghi sự kiện outbox; người nhận tính lúc worker xử lý
// (lib/worker/handlers.ts), nên quyền luôn là quyền hiện tại.
//  - đơn nghỉ/làm thêm/sửa công/công tác/giờ dự án và baseline chờ duyệt → `approval.requested` cho người duyệt được;
//  - làm thêm do người khác tạo hộ, chưa có đồng ý → `approval.consent_needed` cho chính người lao động;
//  - việc chưa xong có hạn hôm nay/ngày mai → `task.due_soon`, đã quá hạn → `task.overdue` cho người được giao.
// Chống trùng: `job_key` duy nhất theo mục (và theo hạn, trạng thái, người được giao với việc) — chạy lại hay chạy hai worker vẫn một lần.
// Hàng outbox đã xong bị retention xoá, nên chỉ xét mục trong `windowDays` ngày: người gọi truyền số ngày ≤ thời hạn giữ outbox.
import type { Queryable } from "../db/index.ts";
import { localDate } from "../nen/time.ts";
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
): Promise<{ approvals: number; tasks: number }> {
  const since = new Date(now.getTime() - windowDays * MS_PER_DAY);
  const approvals = await db.query(APPROVALS_SQL, [since]);
  const tasks = await db.query(TASKS_SQL, [localDate(now), windowDays]);
  return { approvals: approvals.rowCount ?? 0, tasks: tasks.rowCount ?? 0 };
}
