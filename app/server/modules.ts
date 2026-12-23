// Sổ DUY NHẤT của các phân hệ quản lý: trang /app/quan-ly, mục menu "Quản lý" và "Duyệt" đều đọc từ đây.
// Thêm phân hệ = thêm một mục (docs/design/ADMIN-UI.md). `visible` chỉ quyết định hiện liên kết; trang tự kiểm bằng
// requirePageAccess và mọi thao tác vẫn qua can() ở server.
import { can, canSomewhere, type Action, type ActorContext } from "@/lib/authz";
import { t } from "@/lib/i18n";

export interface AdminModule {
  href: string;
  title: string;
  description: string;
  visible: (actor: ActorContext) => boolean;
}

/** Quyền trên cả công ty (phân hệ không chia theo phòng ban) — cùng quyết định với API; grant hẹp hơn thì không thấy mục. */
export const canCompany = (a: ActorContext, action: Action): boolean =>
  can(a, action, { companyId: a.companyId });

export const MODULES: readonly AdminModule[] = [
  {
    href: "/app/approvals",
    title: t("approvals.title"),
    description: t("manage.module.approvals"),
    visible: (a) => canSomewhere(a, "attendance.approve"),
  },
  {
    href: "/app/quan-ly/noi-dung",
    title: t("content.title"),
    description: t("manage.module.content"),
    visible: (a) => canCompany(a, "cms.edit") || canCompany(a, "cms.approve"),
  },
  {
    href: "/app/quan-ly/lien-he",
    title: t("inbox.title"),
    description: t("manage.module.inquiries"),
    visible: (a) => canCompany(a, "inquiry.manage"),
  },
  {
    href: "/app/quan-ly/ung-vien",
    title: t("candidates.title"),
    description: t("manage.module.applications"),
    visible: (a) => canCompany(a, "application.read"),
  },
  {
    href: "/app/quan-ly/quyen-du-lieu",
    title: t("dsar.title"),
    description: t("manage.module.dsar"),
    visible: (a) => canCompany(a, "privacy.manage"),
  },
  {
    href: "/app/quan-ly/loi",
    title: t("errorsAdmin.title"),
    description: t("manage.module.errors"),
    visible: (a) => canCompany(a, "errors.read"),
  },
];

export const visibleModules = (actor: ActorContext): AdminModule[] => MODULES.filter((m) => m.visible(actor));
