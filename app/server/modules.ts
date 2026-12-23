// Sổ DUY NHẤT của các phân hệ quản lý: trang /app/quan-ly, mục menu "Quản lý" và "Duyệt" đều đọc từ đây.
// Thêm phân hệ = thêm một mục (docs/design/ADMIN-UI.md). `visible` chỉ quyết định hiện liên kết; trang tự kiểm bằng
// requirePageAccess và mọi thao tác vẫn qua can() ở server.
import { can, canSomewhere, type ActorContext } from "@/lib/authz";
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
  {
    href: "/app/quan-ly/ca",
    title: t("shifts.title"),
    description: t("manage.module.shifts"),
    visible: (a) => canSomewhere(a, "shift.manage"),
  },
  {
    href: "/app/quan-ly/mau-ca",
    title: t("shiftTemplates.title"),
    description: t("manage.module.shiftTemplates"),
    visible: (a) => can(a, "shift.manage", { companyId: a.companyId }),
  },
  {
    href: "/app/quan-ly/loai-nghi",
    title: t("leaveTypes.title"),
    description: t("manage.module.leaveTypes"),
    visible: (a) => can(a, "leave.type_manage", { companyId: a.companyId }),
  },
  {
    href: "/app/quan-ly/so-phep",
    title: t("leaveLedger.title"),
    description: t("manage.module.leaveLedger"),
    visible: (a) => canSomewhere(a, "leave.adjust"),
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
