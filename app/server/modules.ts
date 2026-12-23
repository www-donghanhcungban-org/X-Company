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
    // Giờ dự án do quản lý dự án duyệt; người tạo được dự án thường cũng là quản lý của nó.
    visible: (a) =>
      canSomewhere(a, "attendance.approve") ||
      canSomewhere(a, "project.manage") ||
      canSomewhere(a, "project.create"),
  },
  {
    href: "/app/du-an",
    title: t("projects.title"),
    description: t("manage.module.projects"),
    visible: (a) => canSomewhere(a, "project.read") || canSomewhere(a, "project.create"),
  },
  {
    href: "/app/gio-du-an",
    title: t("timesheets.title"),
    description: t("manage.module.timesheets"),
    visible: (a) => canSomewhere(a, "attendance.read"),
  },
];

export const visibleModules = (actor: ActorContext): AdminModule[] => MODULES.filter((m) => m.visible(actor));
