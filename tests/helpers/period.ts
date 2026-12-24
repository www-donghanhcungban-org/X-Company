// Đưa một kỳ công tới bước HR đã chốt, đúng đường mà ứng dụng đi: mở đối chiếu có hạn, rồi các bước kế.
import type { ActorContext } from "../../lib/authz/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { advancePeriod } from "../../lib/attendance/period.ts";
import { localDate } from "../../lib/nen/time.ts";

export const openReview = (hr: ActorContext, periodId: string, deadline = localDate(new Date())) =>
  withTx((tx) => advancePeriod(tx, hr, periodId, "employee_review", deadline));

export async function walkToHrClosed(hr: ActorContext, periodId: string): Promise<void> {
  await openReview(hr, periodId);
  await withTx((tx) => advancePeriod(tx, hr, periodId, "manager_confirmed"));
  await withTx((tx) => advancePeriod(tx, hr, periodId, "hr_closed"));
}
