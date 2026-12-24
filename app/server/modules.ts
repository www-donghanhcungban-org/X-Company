// Sổ DUY NHẤT của các phân hệ quản lý: trang /app/quan-ly, mục menu "Quản lý" và "Duyệt" đều đọc từ đây.
// Thêm phân hệ = thêm một mục (docs/design/ADMIN-UI.md). `visible` chỉ quyết định hiện liên kết; trang tự kiểm bằng
// requirePageAccess và mọi thao tác vẫn qua can() ở server.
import { can, canSomewhere, type Action, type ActorContext } from "@/lib/authz";
import { canManagePeriods, canViewPeriods } from "@/lib/attendance/period-view";
import { canShowQr } from "@/lib/attendance/qr-display";
import { t } from "@/lib/i18n";
import { teamPlanByRole } from "@/lib/work/week-plan";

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
    href: "/app/ke-hoach-tuan/nhom",
    title: t("weekPlan.teamTitle"),
    description: t("manage.module.weekPlan"),
    visible: teamPlanByRole,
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
    href: "/app/quan-ly/don-nghi",
    title: t("approvedLeave.title"),
    description: t("manage.module.approvedLeave"),
    visible: (a) => canSomewhere(a, "attendance.approve"),
  },
  {
    href: "/app/quan-ly/chinh-sach-cong",
    title: t("attendancePolicy.title"),
    description: t("manage.module.attendancePolicy"),
    visible: canManagePeriods,
  },
  {
    href: "/app/quan-ly/han-muc-lam-them",
    title: t("otPolicy.title"),
    description: t("manage.module.otPolicy"),
    visible: canManagePeriods,
  },
  {
    href: "/app/quan-ly/ky-cong",
    title: t("period.title"),
    description: t("manage.module.periods"),
    visible: canViewPeriods,
  },
  {
    href: "/app/quan-ly/ngay-le",
    title: t("holidays.title"),
    description: t("manage.module.holidays"),
    visible: canManagePeriods,
  },
  {
    href: "/app/quan-ly/diem-qr",
    title: t("qr.title"),
    description: t("manage.module.qr"),
    visible: canShowQr,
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
