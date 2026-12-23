// Ô nhập chung của form giao ca và bỏ giao ca: mẫu ca, khoảng ngày, thứ, nhân viên trong phạm vi (server component).
import { Field, type Option } from "@/app/components/ui";
import { WEEKDAY_OPTIONS, weekOf } from "@/app/server/week";
import { listShiftTemplates, shiftEmployees } from "@/lib/attendance/shifts";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { MAX_PAGE, type Page } from "@/lib/nen/pagination";
import { localDate } from "@/lib/nen/time";

const PAGE_SIZE = 50;

/** `activeOnly`: giao ca chỉ dùng mẫu đang dùng; bỏ giao cần thấy cả mẫu đã ngừng. */
export async function rangeOptions(
  actor: ActorContext,
  offset: number,
  activeOnly: boolean,
): Promise<{ templates: Option[]; employees: Page<Option> }> {
  const pool = getPool();
  const [templates, employees] = await Promise.all([
    listShiftTemplates(pool, actor, MAX_PAGE, activeOnly),
    shiftEmployees(pool, actor, localDate(new Date()), { limit: PAGE_SIZE, offset }),
  ]);
  return {
    templates: templates.items.map((s) => ({ value: s.id, label: s.name })),
    employees: {
      ...employees,
      items: employees.items.map((e) => ({
        value: e.id,
        label: e.department
          ? t("shifts.employeeOptionDept", { code: e.code, name: e.fullName, department: e.department })
          : t("shifts.employeeOption", { code: e.code, name: e.fullName }),
      })),
    },
  };
}

export function RangeFields({ templates, employees }: { templates: Option[]; employees: Option[] }) {
  const week = weekOf(undefined);
  return (
    <>
      <Field name="shift_template_id" label={t("shifts.template")} options={templates} required />
      <Field name="from" label={t("shifts.from")} type="date" defaultValue={week.next} required />
      <Field name="to" label={t("shifts.to")} type="date" defaultValue={weekOf(week.next).to} required />
      <Field
        name="weekdays"
        label={t("shifts.weekdays")}
        type="checkbox"
        options={WEEKDAY_OPTIONS}
        selected={["1", "2", "3", "4", "5"]}
        required
      />
      <Field name="employee_ids" label={t("shifts.employees")} type="checkbox" options={employees} required />
    </>
  );
}
