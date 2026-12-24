// Người nhận thông báo về tổ chức: nhân viên sắp nghỉ hoặc đã nghỉ mà còn việc chưa bàn giao, vai trò cần xem lại sau điều chuyển. Tính LÚC
// WORKER XỬ LÝ theo quyền hiện tại; payload chỉ có id và mã nhân viên.
import { z } from "zod";
import type { Queryable } from "../db/index.ts";
import { usersOfEmployees, usersWhoCan } from "../notify/index.ts";
import { employeeScope } from "../org/directory.ts";
import { employmentAt } from "../org/index.ts";
import { localDate } from "../nen/time.ts";

export const EMPLOYEE_TOPIC = /^employee\.(leaving|handover_open)(_team)?$/;
export const EmployeeNotice = z.object({
  employeeId: z.uuid(),
  code: z.string().min(1).max(64),
  /** Người thao tác; vắng = worker đóng khi tới ngày. */
  byUserId: z.uuid().optional(),
});
export const GrantOutdated = z.object({ userId: z.uuid() });

/**
 * `team` = quản lý trực tiếp; không phải `team` = người quản lý hồ sơ (`employee.manage`). Quản lý trực tiếp cũng là nhân sự thì chỉ nhận
 * bản của nhân sự, vì bản đó dẫn tới hồ sơ. Lịch nghỉ đã huỷ trước khi worker chạy → không báo ai.
 */
export async function employeeNoticeRecipients(
  tx: Queryable,
  companyId: string,
  p: z.output<typeof EmployeeNotice>,
  team: boolean,
  now: Date = new Date(),
): Promise<string[]> {
  const { rows } = await tx.query(
    "SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 AND terminated_on IS NOT NULL",
    [companyId, p.employeeId],
  );
  if (rows.length === 0) return [];
  const staff = await usersWhoCan(
    tx,
    "employee.manage",
    await employeeScope(tx, companyId, p.employeeId, now),
    now,
  );
  const leaver = await usersOfEmployees(tx, companyId, [p.employeeId]);
  const skip = new Set([p.byUserId, ...leaver, ...(team ? staff : [])]);
  let to = staff;
  if (team) {
    const boss = (await employmentAt(tx, companyId, p.employeeId, localDate(now)))?.managerEmployeeId;
    to = boss ? await usersOfEmployees(tx, companyId, [boss]) : [];
  }
  return to.filter((u) => !skip.has(u));
}
