// Bộ lọc loại đơn dùng chung cho hộp Phê duyệt và trang Đơn đã xử lý (server component, liên kết, không JS).
import Link from "next/link";
import { Filters } from "@/app/components/admin-parts";
import { EmptyState } from "@/app/components/ui";
import { pageHref, textParam, type SearchParams } from "@/app/server/page-params";
import { APPROVAL_TYPES, type ApprovalType } from "@/lib/attendance/approvals";
import { t } from "@/lib/i18n";

export const APPROVAL_TYPE_LABEL: Record<ApprovalType, string> = {
  leave: t("approvals.type.leave"),
  ot: t("approvals.type.ot"),
  adjustment: t("approvals.type.adjustment"),
  timesheet: t("approvals.type.timesheet"),
  trip: t("approvals.type.trip"),
};

/** `?loai=` hợp lệ, hoặc null = mọi loại. */
export const approvalTypeOf = (params: SearchParams): ApprovalType | null =>
  APPROVAL_TYPES.find((x) => x === textParam(params.loai)) ?? null;

/** `keep`: tham số khác giữ lại khi đổi loại (khoảng ngày); số trang luôn về đầu. */
export function ApprovalTypeFilter({
  base,
  current,
  keep = {},
}: {
  base: string;
  current: ApprovalType | null;
  keep?: SearchParams;
}) {
  return (
    <Filters
      items={[null, ...APPROVAL_TYPES].map((type) => ({
        href: pageHref(base, { ...keep, loai: type ?? undefined }, 0),
        label: type === null ? t("approvals.all") : APPROVAL_TYPE_LABEL[type],
        current: type === current,
      }))}
    />
  );
}

/** Danh sách rỗng: ở trang đầu thì `text`; vượt trang cuối (vừa xử lý hết trang này) thì nói đúng như vậy và dẫn về trang đầu. */
export function NoApprovals({ offset, first, text }: { offset: number; first: string; text: string }) {
  if (offset <= 0) return <EmptyState>{text}</EmptyState>;
  return (
    <EmptyState>
      {t("approvals.emptyPage")} <Link href={first}>{t("approvals.firstPage")}</Link>
    </EmptyState>
  );
}
