// Sổ DUY NHẤT của các phân hệ quản lý: trang /app/quan-ly, mục menu "Quản lý" và "Duyệt" đều đọc từ đây.
// Thêm phân hệ = thêm một mục (docs/design/ADMIN-UI.md). `visible` chỉ quyết định hiện liên kết; trang tự kiểm bằng
// requirePageAccess và mọi thao tác vẫn qua can() ở server.
import { canSomewhere, type ActorContext } from "@/lib/authz";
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
    href: "/app/quan-ly/nhan-vien",
    title: t("employee.title"),
    description: t("manage.module.employees"),
    visible: (a) => canSomewhere(a, "employee.manage"),
  },
  {
    href: "/app/quan-ly/tai-khoan",
    title: t("account.title"),
    description: t("manage.module.accounts"),
    visible: (a) => canSomewhere(a, "account.manage"),
  },
  {
    href: "/app/quan-ly/phong-ban",
    title: t("org.departments"),
    description: t("manage.module.departments"),
    visible: (a) => canSomewhere(a, "org.manage"),
  },
  {
    href: "/app/quan-ly/chi-nhanh",
    title: t("org.branches"),
    description: t("manage.module.branches"),
    visible: (a) => canSomewhere(a, "org.manage"),
  },
  {
    href: "/app/quan-ly/dia-diem",
    title: t("org.worksites"),
    description: t("manage.module.worksites"),
    visible: (a) => canSomewhere(a, "org.manage"),
  },
];

export const visibleModules = (actor: ActorContext): AdminModule[] => MODULES.filter((m) => m.visible(actor));
