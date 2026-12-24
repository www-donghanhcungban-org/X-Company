import type { Metadata } from "next";
import { ActiveBadge, EditLink } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, Field, Pager } from "@/app/components/ui";
import { offsetOf, pageHref, textParam, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatNumber } from "@/lib/i18n/format";
import { branchOptions, listWorksites, type BranchRow, type WorksiteRow } from "@/lib/org/directory";

export const metadata: Metadata = { title: t("org.worksites") };

/** Ô vị trí dùng chung cho tạo và sửa; `value` = địa điểm đang sửa. */
function PlaceFields({
  companyWide,
  branches,
  value,
}: {
  companyWide: boolean;
  branches: readonly BranchRow[];
  value?: WorksiteRow;
}) {
  // Chi nhánh hiện tại đã ngừng dùng thì không có trong danh sách: thêm vào để biểu mẫu không ngầm chọn nơi khác.
  const current =
    value && value.branch_id !== null && !branches.some((b) => b.id === value.branch_id)
      ? [{ value: value.branch_id, label: value.branch_name ?? "" }]
      : [];
  return (
    <>
      <Field
        name="branch_id"
        label={t("org.branch")}
        required={!companyWide}
        defaultValue={value?.branch_id ?? ""}
        options={[
          { value: "", label: companyWide ? t("org.wholeCompany") : t("org.choose") },
          ...current,
          ...branches.map((b) => ({ value: b.id, label: `${b.code} · ${b.name}` })),
        ]}
      />
      <Field
        name="address"
        label={t("org.address")}
        maxLength={500}
        defaultValue={value?.address ?? undefined}
      />
      <Field
        name="lat"
        label={t("org.lat")}
        hint={t("org.latHint")}
        inputMode="decimal"
        maxLength={20}
        defaultValue={value?.lat ?? undefined}
      />
      <Field
        name="lng"
        label={t("org.lng")}
        hint={t("org.lngHint")}
        inputMode="decimal"
        maxLength={20}
        defaultValue={value?.lng ?? undefined}
      />
      <Field
        name="radius_m"
        label={t("org.radius")}
        type="number"
        min={1}
        max={100000}
        defaultValue={value?.radius_m ?? undefined}
      />
    </>
  );
}

export default async function WorksitesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("org.manage");
  const params = await searchParams;
  const db = getPool();
  const [page, branches] = await Promise.all([
    listWorksites(db, actor, { limit: 20, offset: offsetOf(params.offset) }),
    branchOptions(db, actor),
  ]);
  const companyWide = can(actor, "org.manage", { companyId: actor.companyId });
  const editing = page.items.find((w) => w.id === textParam(params.sua));
  return (
    <>
      <h1>{t("org.worksites")}</h1>
      <DataTable
        caption={t("org.worksites")}
        head={[
          t("org.code"),
          t("org.name"),
          t("org.branch"),
          t("org.address"),
          t("org.radius"),
          t("org.status"),
          t("org.action"),
        ]}
        empty={t("org.noWorksites")}
      >
        {page.items.map((w) => (
          <tr key={w.id}>
            <td>{w.code}</td>
            <td>{w.name}</td>
            <td>{w.branch_name ?? EMPTY}</td>
            <td>{w.address ?? EMPTY}</td>
            <td>{w.lat !== null ? formatNumber(w.radius_m) : t("org.noLocation")}</td>
            <td>
              <ActiveBadge active={w.active} />
            </td>
            <td>
              <EditLink
                href={pageHref("/app/quan-ly/dia-diem", { ...params, sua: w.id }, page.offset)}
                name={w.name}
              />
            </td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/dia-diem" params={params} page={page} />
      {editing && (
        <section className="card" aria-labelledby="sua">
          <h2 id="sua">{t("org.edit", { name: editing.name })}</h2>
          <ApiForm
            key={editing.id}
            action={`/api/app/org/worksites/${editing.id}/update`}
            submit={t("org.save")}
            success={t("org.saved")}
            values={{ version: editing.version }}
            version={editing.version}
            labelledBy="sua"
          >
            <Field name="name" label={t("org.name")} required maxLength={200} defaultValue={editing.name} />
            <PlaceFields companyWide={companyWide} branches={branches} value={editing} />
            <Field
              name="active"
              label={t("org.activeField")}
              hint={t("org.activeWorksiteHint")}
              type="checkbox"
              defaultChecked={editing.active}
            />
          </ApiForm>
        </section>
      )}
      {(companyWide || branches.length > 0) && (
        <section className="card">
          <h2 id="tao">{t("org.createWorksite")}</h2>
          <ApiForm
            action="/api/app/org/worksites"
            submit={t("org.createWorksite")}
            success={t("org.worksiteCreated")}
            labelledBy="tao"
            reset
          >
            <Field name="code" label={t("org.code")} required maxLength={50} />
            <Field name="name" label={t("org.name")} required maxLength={200} />
            <PlaceFields companyWide={companyWide} branches={branches} />
          </ApiForm>
        </section>
      )}
    </>
  );
}
