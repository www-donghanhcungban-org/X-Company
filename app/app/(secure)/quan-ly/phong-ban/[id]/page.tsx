import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActiveBadge } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { Field } from "@/app/components/ui";
import { isUuid } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { departmentSubtree } from "@/lib/org";
import { departmentOptions, getDepartment } from "@/lib/org/directory";

export const metadata: Metadata = { title: t("org.moveDepartment") };

export default async function DepartmentPage({ params }: { params: Promise<{ id: string }> }) {
  const { actor } = await requirePageAccess("org.manage");
  const { id } = await params;
  const db = getPool();
  const d = isUuid(id) ? await getDepartment(db, actor, id) : null;
  if (!d) notFound();
  const [all, subtree] = await Promise.all([
    departmentOptions(db, actor, "org.manage"),
    departmentSubtree(db, actor.companyId, id),
  ]);
  // Cùng chi nhánh, không phải chính nó hay phòng ban con (server kiểm lại).
  const targets = all.filter((x) => x.branch_id === d.branch_id && !subtree.includes(x.id));
  const toRoot = can(actor, "org.manage", { companyId: actor.companyId, branchId: d.branch_id });
  // Quyền như lúc tạo: tại phòng ban cha, hoặc tại chi nhánh khi ở cấp cao nhất.
  const canEdit = can(actor, "org.manage", {
    companyId: actor.companyId,
    branchId: d.branch_id,
    departmentId: d.parent_id,
  });
  // Cha hiện tại ngoài phạm vi thì không có trong danh sách: thêm vào để biểu mẫu không ngầm chọn sang nơi khác.
  const current =
    d.parent_id !== null && !targets.some((x) => x.id === d.parent_id)
      ? [{ value: d.parent_id, label: d.parent_name ?? "" }]
      : [];
  return (
    <>
      <p>
        <Link href="/app/quan-ly/phong-ban">{t("org.backToDepartments")}</Link>
      </p>
      <h1>{d.name}</h1>
      <p className="muted">
        {t("org.departmentSummary", {
          code: d.code,
          branch: d.branch_name,
          parent: d.parent_name ?? t("org.noParent"),
        })}
      </p>
      <p>
        <ActiveBadge active={d.active} />
      </p>
      {canEdit && (
        <section className="card" aria-labelledby="sua">
          <h2 id="sua">{t("org.edit", { name: d.name })}</h2>
          <ApiForm
            action={`/api/app/org/departments/${d.id}/update`}
            submit={t("org.save")}
            success={t("org.saved")}
            values={{ version: d.version }}
            version={d.version}
            labelledBy="sua"
          >
            <Field name="name" label={t("org.name")} required maxLength={200} defaultValue={d.name} />
            <Field
              name="active"
              label={t("org.activeField")}
              hint={t("org.activeDepartmentHint")}
              type="checkbox"
              defaultChecked={d.active}
            />
          </ApiForm>
        </section>
      )}
      <section className="card">
        <h2 id="chuyen">{t("org.moveDepartment")}</h2>
        <p className="muted">{t("org.moveIntro")}</p>
        <ApiForm
          action={`/api/app/org/departments/${d.id}/move`}
          submit={t("org.moveDepartment")}
          success={t("org.departmentMoved")}
          values={{ expected_parent_id: d.parent_id }}
          labelledBy="chuyen"
        >
          <Field
            name="parent_id"
            label={t("org.newParent")}
            defaultValue={d.parent_id ?? ""}
            options={[
              ...(toRoot || d.parent_id === null ? [{ value: "", label: t("org.noParent") }] : []),
              ...current,
              ...targets.map((x) => ({ value: x.id, label: `${x.code} · ${x.name}` })),
            ]}
          />
        </ApiForm>
      </section>
    </>
  );
}
