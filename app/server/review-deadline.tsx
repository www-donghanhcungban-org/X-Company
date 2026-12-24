// Hạn đối chiếu kỳ công: chỉ thông báo và đánh dấu quá hạn, không chặn và không tự chuyển bước (server component).
import { StatusBadge } from "@/app/components/ui";
import type { PeriodStatus } from "@/lib/attendance/period";
import { t } from "@/lib/i18n";
import { formatDate } from "@/lib/i18n/format";
import { localDate } from "@/lib/nen/time";

export function ReviewDeadline({ status, deadline }: { status: PeriodStatus; deadline: string | null }) {
  if (deadline === null) return null;
  const overdue = status === "employee_review" && deadline < localDate(new Date());
  return (
    <p>
      {t("period.deadlineValue", { date: formatDate(deadline) })}
      {overdue && (
        <>
          {" "}
          <StatusBadge tone="err">{t("period.overdue")}</StatusBadge>
        </>
      )}
    </p>
  );
}
