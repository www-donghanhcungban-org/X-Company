import { Field } from "@/app/components/ui";
import { t } from "@/lib/i18n";
import type { DepartmentRow } from "@/lib/org/directory";

/** Ô phân công dùng chung cho tạo nhân viên và phân công tiếp (server component). */
export function PlacementFields({ departments }: { departments: readonly DepartmentRow[] }) {
  return (
    <>
      <Field
        name="department_id"
        label={t("employee.department")}
        required
        options={[
          { value: "", label: t("org.choose") },
          ...departments.map((d) => ({ value: d.id, label: `${d.code} · ${d.name}` })),
        ]}
      />
      <Field name="title" label={t("employee.jobTitle")} maxLength={200} />
      <Field
        name="manager_code"
        label={t("employee.managerCode")}
        hint={t("employee.managerCodeHint")}
        maxLength={50}
      />
    </>
  );
}
