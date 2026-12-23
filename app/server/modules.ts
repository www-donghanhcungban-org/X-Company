// Sổ DUY NHẤT của các phân hệ quản lý: trang /app/quan-ly, mục menu "Quản lý" và "Duyệt" đều đọc từ đây.
// Thêm phân hệ = thêm một mục (docs/design/ADMIN-UI.md). `visible` chỉ quyết định hiện liên kết; trang tự kiểm bằng
// requirePageAccess và mọi thao tác vẫn qua can() ở server.
import { canSomewhere, type ActorContext } from "@/lib/authz";
import { canReadPeriods } from "@/lib/attendance/period-view";
import { canShowQr } from "@/lib/attendance/qr-display";
import { t } from "@/lib/i18n";

export interface AdminModule {
  href: string;
  title: string;
  description: string;
  visible: (actor: ActorContext) => boolean;
}

export const MODULES: readonly AdminModule[] = [
  {
    href: "/app/approvals",
    title: t("approvals.title"),
    description: t("manage.module.approvals"),
    visible: (a) => canSomewhere(a, "attendance.approve"),
  },
  {
    href: "/app/quan-ly/ky-cong",
    title: t("period.title"),
    description: t("manage.module.periods"),
    visible: canReadPeriods,
  },
  {
    href: "/app/quan-ly/diem-qr",
    title: t("qr.title"),
    description: t("manage.module.qr"),
    visible: canShowQr,
  },
];

export const visibleModules = (actor: ActorContext): AdminModule[] => MODULES.filter((m) => m.visible(actor));
