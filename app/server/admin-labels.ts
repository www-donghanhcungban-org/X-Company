// Nhãn vai trò và phạm vi quyền dùng chung cho trang Cá nhân và các trang quản lý tài khoản (chỉ phía server).
import type { Role, ScopeType } from "@/lib/authz";
import { t } from "@/lib/i18n";

export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  employee: t("me.role.employee"),
  team_lead: t("me.role.team_lead"),
  project_manager: t("me.role.project_manager"),
  hr: t("me.role.hr"),
  accountant: t("me.role.accountant"),
  editor: t("me.role.editor"),
  sales: t("me.role.sales"),
  executive: t("me.role.executive"),
  sysadmin: t("me.role.sysadmin"),
  sensitive_exporter: t("me.role.sensitive_exporter"),
};

export const SCOPE_LABEL: Readonly<Record<ScopeType, string>> = {
  company: t("account.scope.company"),
  branch: t("account.scope.branch"),
  department: t("account.scope.department"),
  project: t("account.scope.project"),
  self: t("account.scope.self"),
};

/** "Chi nhánh: Hà Nội", "Toàn công ty". */
export const scopeText = (type: ScopeType, name: string | null): string =>
  name === null ? SCOPE_LABEL[type] : t("account.scope.named", { type: SCOPE_LABEL[type], name });
