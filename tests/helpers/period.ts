// Đưa một kỳ công tới bước HR đã chốt, đúng đường mà ứng dụng đi: mở đối chiếu có hạn, quản lý xác nhận người có ngoại lệ, rồi các bước kế.
import type { ActorContext } from "../../lib/authz/index.ts";
import { getPool, withTx } from "../../lib/db/index.ts";
import { reviewPeople, unsettled } from "../../lib/attendance/confirmations.ts";
import { confirmPeriod } from "../../lib/attendance/period-confirm.ts";
import { advancePeriod, loadPeriod, periodFacts } from "../../lib/attendance/period.ts";
import { localDate } from "../../lib/nen/time.ts";

export const openReview = (hr: ActorContext, periodId: string, deadline = localDate(new Date())) =>
  withTx((tx) => advancePeriod(tx, hr, periodId, "employee_review", deadline));

/** Quản lý (hoặc HR) xác nhận mọi người đang chặn chuyển bước, đúng số liệu hiện hành. */
export async function confirmRequired(approver: ActorContext, periodId: string): Promise<void> {
  const db = getPool();
  const p = await loadPeriod(db, approver.companyId, periodId);
  const facts = await periodFacts(db, approver.companyId, p);
  const people = await reviewPeople(db, approver.companyId, periodId, facts);
  for (const x of unsettled(p, people.values()))
    await withTx((tx) =>
      confirmPeriod(tx, approver, periodId, {
        employeeId: x.employeeId,
        decision: "confirmed",
        note: "Đã đối chiếu",
        lineHash: x.managerSeen,
        disputeId: x.employee?.decision === "disputed" ? x.employee.id : null,
      }),
    );
}

export async function walkToHrClosed(hr: ActorContext, periodId: string): Promise<void> {
  await openReview(hr, periodId);
  await confirmRequired(hr, periodId);
  await withTx((tx) => advancePeriod(tx, hr, periodId, "manager_confirmed"));
  await withTx((tx) => advancePeriod(tx, hr, periodId, "hr_closed"));
}
