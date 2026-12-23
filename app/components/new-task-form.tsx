// Biểu mẫu giao việc mới (server component), dùng chung cho trang dự án và kế hoạch tuần. API kiểm lại quyền quản lý dự án.
import { t } from "@/lib/i18n";
import type { PersonRow, WorkPackageRow } from "@/lib/work/project-read";
import { ApiForm } from "./api-form";
import { Field } from "./ui";
import { noneOption, personOption, PRIORITY_OPTIONS } from "./work-ui";

export function NewTaskForm({
  projectId,
  packages,
  members,
  labelledBy,
  dueDate,
}: {
  projectId: string;
  packages: readonly WorkPackageRow[];
  /** Thành viên còn làm việc của dự án. */
  members: readonly PersonRow[];
  labelledBy: string;
  /** Hạn điền sẵn (YYYY-MM-DD). */
  dueDate?: string;
}) {
  return (
    <ApiForm
      action="/api/app/tasks"
      submit={t("projects.newTask.submit")}
      success={t("projects.newTask.done")}
      values={{ project_id: projectId }}
      labelledBy={labelledBy}
      reset
    >
      <Field name="title" label={t("tasks.field.title")} required maxLength={300} />
      <Field name="description" label={t("tasks.field.description")} rows={3} maxLength={5000} />
      <Field
        name="work_package_id"
        label={t("projects.workPackage")}
        options={[
          noneOption(),
          ...packages.filter((w) => w.leaf).map((w) => ({ value: w.id, label: w.name })),
        ]}
      />
      <Field
        name="responsible_employee_id"
        label={t("tasks.field.responsible")}
        required
        options={members.map(personOption)}
      />
      <Field
        name="reviewer_employee_id"
        label={t("tasks.field.reviewer")}
        hint={t("tasks.field.reviewerHint")}
        options={[noneOption(), ...members.map(personOption)]}
      />
      <Field name="due_date" label={t("projects.due")} type="date" defaultValue={dueDate} />
      <Field
        name="priority"
        label={t("tasks.field.priority")}
        kind="int"
        options={PRIORITY_OPTIONS}
        defaultValue="2"
      />
      <Field name="estimate_minutes" label={t("tasks.field.estimate")} type="number" min={1} />
      <Field
        name="requires_acceptance"
        label={t("tasks.field.requiresAcceptance")}
        type="checkbox"
        defaultChecked
      />
      <Field
        name="acceptance_criteria"
        label={t("tasks.field.criteria")}
        hint={t("tasks.field.criteriaHint")}
        rows={3}
        maxLength={5000}
      />
      <Field name="evidence_required" label={t("tasks.field.evidenceRequired")} type="checkbox" />
    </ApiForm>
  );
}
