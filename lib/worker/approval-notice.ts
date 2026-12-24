// Người nhận thông báo "có mục chờ duyệt": tính LÚC WORKER XỬ LÝ bằng đúng luật quyền của hàm quyết định (lib/attendance/approvals.ts,
// decideTimesheet, decideBaseline), trừ người tạo và chủ đơn (R5). Mục đã xử lý xong hoặc không còn → không báo ai.
import { z } from "zod";
import { employeeResource } from "../attendance/scope.ts";
import type { Queryable } from "../db/index.ts";
import { usersOfEmployees, usersWhoCan, type RefType } from "../notify/index.ts";

export const ApprovalRequested = z.discriminatedUnion("requestType", [
  z.object({ requestType: z.enum(["leave", "ot", "adjustment", "timesheet", "trip"]), requestId: z.uuid() }),
  z.object({ requestType: z.literal("baseline"), requestId: z.uuid(), projectId: z.uuid() }),
]);
export type ApprovalRequested = z.output<typeof ApprovalRequested>;
export const ConsentNeeded = z.object({ requestId: z.uuid() });

type EmployeeRequest = Exclude<ApprovalRequested["requestType"], "baseline">;
export const REQUEST_REF: Record<EmployeeRequest, RefType> = {
  leave: "leave_request",
  ot: "ot_request",
  adjustment: "attendance_adjustment",
  timesheet: "timesheet_entry",
  trip: "attendance_trip",
};

/** Mục còn chờ: chủ đơn, người tạo; `on_date` = ngày xét phạm vi như hàm quyết định (làm thêm, sửa công: ngày công; còn lại: hôm nay). */
const PENDING_SQL: Record<ApprovalRequested["requestType"], string> = {
  leave: `SELECT employee_id, created_by_user_id AS creator, NULL::text AS on_date, NULL::uuid AS project_id, NULL::uuid AS manager_id
            FROM leave_request WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
  adjustment: `SELECT employee_id, created_by_user_id AS creator, scope_date::text AS on_date, NULL::uuid AS project_id, NULL::uuid AS manager_id
            FROM attendance_adjustment WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
  ot: `SELECT employee_id, created_by_user_id AS creator, business_date::text AS on_date, NULL::uuid AS project_id, NULL::uuid AS manager_id
            FROM ot_request WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
  timesheet: `SELECT s.employee_id, s.created_by_user_id AS creator, NULL::text AS on_date, s.project_id, p.manager_employee_id AS manager_id
            FROM timesheet_entry s JOIN project p ON p.id = s.project_id
           WHERE s.company_id = $1 AND s.id = $2 AND s.status = 'submitted'`,
  trip: `SELECT employee_id, created_by_user_id AS creator, NULL::text AS on_date, NULL::uuid AS project_id, NULL::uuid AS manager_id
            FROM attendance_trip WHERE company_id = $1 AND id = $2 AND status = 'pending'`,
  baseline: `SELECT NULL::uuid AS employee_id, proposed_by_user_id AS creator, NULL::text AS on_date, project_id, NULL::uuid AS manager_id
            FROM plan_baseline WHERE company_id = $1 AND id = $2 AND status = 'proposed'`,
};

export async function approvalRecipients(
  tx: Queryable,
  companyId: string,
  p: ApprovalRequested,
): Promise<string[]> {
  const { rows } = await tx.query<{
    employee_id: string | null;
    creator: string;
    on_date: string | null;
    project_id: string | null;
    manager_id: string | null;
  }>(PENDING_SQL[p.requestType], [companyId, p.requestId]);
  const r = rows[0];
  if (!r) return [];
  const users = new Set<string>();
  const add = (ids: string[]) => ids.forEach((id) => users.add(id));
  if (p.requestType === "baseline")
    add(await usersWhoCan(tx, "project.approve_baseline", { companyId, projectId: r.project_id }));
  else if (p.requestType === "timesheet") {
    add(await usersWhoCan(tx, "project.manage", { companyId, projectId: r.project_id }));
    if (r.manager_id) add(await usersOfEmployees(tx, companyId, [r.manager_id]));
  } else if (r.employee_id) {
    const scope = await employeeResource(tx, companyId, r.employee_id, r.on_date ?? undefined);
    add(await usersWhoCan(tx, "attendance.approve", scope));
  }
  users.delete(r.creator);
  if (r.employee_id)
    for (const id of await usersOfEmployees(tx, companyId, [r.employee_id])) users.delete(id);
  return [...users];
}

/** Người lao động phải đồng ý cho đơn làm thêm tạo hộ; đã đồng ý/đã xử lý → không báo. */
export async function consentRecipients(
  tx: Queryable,
  companyId: string,
  requestId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ employee_id: string }>(
    `SELECT employee_id FROM ot_request
      WHERE company_id = $1 AND id = $2 AND status = 'pending' AND employee_consent_at IS NULL`,
    [companyId, requestId],
  );
  return usersOfEmployees(
    tx,
    companyId,
    rows.map((x) => x.employee_id),
  );
}
