import type { Metadata } from "next";
import { ApiForm } from "@/app/components/api-form";
import { DataTable, EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { noneOption, ProjectNav } from "@/app/components/work-ui";
import { idParam, orNotFound } from "@/app/server/load";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { can } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime, formatNumber } from "@/lib/i18n/format";
import {
  listBaselines,
  listMilestones,
  listWorkPackages,
  projectDetail,
  type BaselineRow,
} from "@/lib/work/project-read";

export const metadata: Metadata = { title: t("projects.plan.title") };

const BASELINE: Record<BaselineRow["status"], { label: string; tone?: "ok" | "warn" | "err" }> = {
  proposed: { label: t("projects.baseline.proposed"), tone: "warn" },
  approved: { label: t("projects.baseline.approved"), tone: "ok" },
  rejected: { label: t("projects.baseline.rejected"), tone: "err" },
};

export default async function PlanPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requireSession();
  const id = idParam((await params).id);
  const query = await searchParams;
  const pool = getPool();
  const project = await orNotFound(projectDetail(pool, actor, id));
  const manage = project.access.canManage;
  const canApprove = can(actor, "project.approve_baseline", { companyId: actor.companyId, projectId: id });
  const [packages, milestones, baselines, latest] = await Promise.all([
    listWorkPackages(pool, actor, id),
    listMilestones(pool, actor, id),
    listBaselines(pool, actor, id, { limit: 10, offset: offsetOf(query.offset) }),
    listBaselines(pool, actor, id, { limit: 1, offset: 0 }),
  ]);
  const names = new Map(packages.map((w) => [w.id, w.name]));
  const leaves = packages.filter((w) => w.leaf);
  return (
    <>
      <h1>{t("projects.plan.heading", { project: project.name })}</h1>
      <ProjectNav id={id} current="plan" />
      <section className="card" aria-labelledby="hang-muc">
        <h2 id="hang-muc">{t("projects.packages.heading")}</h2>
        <DataTable
          caption={t("projects.packages.heading")}
          head={[
            t("projects.packages.code"),
            t("projects.workPackage"),
            t("projects.packages.parent"),
            t("projects.packages.tasks"),
          ]}
          empty={t("projects.packages.empty")}
        >
          {packages.map((w) => (
            <tr key={w.id}>
              <td>{w.code}</td>
              <td>{w.name}</td>
              <td>{w.parentId ? names.get(w.parentId) : EMPTY}</td>
              <td>{formatNumber(w.tasks)}</td>
            </tr>
          ))}
        </DataTable>
        {manage && (
          <>
            <h3 id="them-hang-muc">{t("projects.packages.add")}</h3>
            <ApiForm
              action={`/api/app/projects/${id}/work-packages`}
              submit={t("projects.packages.addSubmit")}
              success={t("projects.packages.added")}
              labelledBy="them-hang-muc"
              reset
            >
              <Field name="code" label={t("projects.packages.code")} required maxLength={30} />
              <Field name="name" label={t("projects.workPackage")} required maxLength={200} />
              <Field
                name="parent_id"
                label={t("projects.packages.parent")}
                hint={t("projects.packages.parentHint")}
                options={[
                  noneOption(t("projects.packages.root")),
                  // Hạng mục đang có việc không nhận hạng mục con (`createWorkPackage`).
                  ...packages.filter((w) => w.tasks === 0).map((w) => ({ value: w.id, label: w.name })),
                ]}
              />
            </ApiForm>
          </>
        )}
      </section>
      <section className="card" aria-labelledby="moc">
        <h2 id="moc">{t("projects.milestones.heading")}</h2>
        {milestones.length === 0 ? (
          <EmptyState>{t("projects.milestones.empty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="moc">
            {milestones.map((m) => (
              <li key={m.id}>
                <strong>{m.name}</strong>{" "}
                <StatusBadge tone={m.achieved ? "ok" : undefined}>
                  {m.achieved ? t("dashboard.milestones.achieved") : t("dashboard.milestones.notAchieved")}
                </StatusBadge>
                <br />
                <span className="muted">
                  {t("projects.milestones.dates", {
                    due: formatDate(m.due_date),
                    baseline: formatDate(m.baseline_due_date),
                  })}
                </span>
                {manage && (
                  <details>
                    <summary>{t("projects.milestones.edit", { name: m.name })}</summary>
                    <ApiForm
                      action={`/api/app/milestones/${m.id}/update`}
                      submit={t("projects.milestones.editSubmit")}
                      success={t("projects.milestones.edited")}
                      values={{ version: m.version }}
                    >
                      <Field
                        name="name"
                        label={t("projects.milestones.name")}
                        required
                        maxLength={200}
                        defaultValue={m.name}
                      />
                      <Field
                        name="due_date"
                        label={t("projects.due")}
                        type="date"
                        required
                        defaultValue={m.due_date}
                      />
                      <Field
                        name="achieved"
                        label={t("projects.milestones.achieved")}
                        type="checkbox"
                        defaultChecked={m.achieved}
                      />
                      <Field name="reason" label={t("projects.reason")} required maxLength={1000} />
                    </ApiForm>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
        {manage && (
          <>
            <h3 id="them-moc">{t("projects.milestones.add")}</h3>
            <ApiForm
              action={`/api/app/projects/${id}/milestones`}
              submit={t("projects.milestones.addSubmit")}
              success={t("projects.milestones.added")}
              labelledBy="them-moc"
              reset
            >
              <Field name="name" label={t("projects.milestones.name")} required maxLength={200} />
              <Field name="due_date" label={t("projects.due")} type="date" required />
            </ApiForm>
          </>
        )}
      </section>
      <section className="card" aria-labelledby="baseline">
        <h2 id="baseline">{t("projects.baseline.heading")}</h2>
        <p className="muted">{t("projects.baseline.intro")}</p>
        {baselines.items.length === 0 ? (
          <EmptyState>{t("projects.baseline.empty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="baseline">
            {baselines.items.map((b) => (
              <li key={b.id}>
                <strong>{t("projects.baseline.version", { version: b.version })}</strong>{" "}
                <StatusBadge tone={BASELINE[b.status].tone}>{BASELINE[b.status].label}</StatusBadge>
                <br />
                {t("projects.baseline.by", {
                  name: b.proposed_by ?? EMPTY,
                  time: formatDateTime(b.created_at),
                  reason: b.reason,
                })}
                {b.approved_by && (
                  <>
                    <br />
                    {t("projects.baseline.approvedBy", { name: b.approved_by })}
                  </>
                )}
                {b.decision_note && (
                  <>
                    <br />
                    {t("projects.baseline.note", { note: b.decision_note })}
                  </>
                )}
                <ul>
                  {Object.entries(b.weights).map(([wp, w]) => (
                    <li key={wp}>
                      {t("projects.baseline.weight", {
                        name: names.get(wp) ?? EMPTY,
                        weight: formatNumber(w),
                      })}
                    </li>
                  ))}
                </ul>
                {b.status === "proposed" && !b.approvable && (
                  <p className="muted">{t("projects.baseline.outdated")}</p>
                )}
                {b.status === "proposed" && canApprove && b.proposed_by_user_id !== actor.userId && (
                  <div className="row row-actions">
                    {b.approvable && (
                      <ApiForm
                        action={`/api/app/baselines/${b.id}/approve`}
                        submit={t("projects.baseline.approve")}
                        success={t("projects.baseline.approvedDone")}
                        values={{ note: null }}
                        confirm={{
                          title: t("projects.baseline.approveTitle"),
                          object: t("projects.baseline.version", { version: b.version }),
                          consequence: t("projects.baseline.approveConsequence"),
                          confirmLabel: t("projects.baseline.approve"),
                        }}
                      />
                    )}
                    <ApiForm
                      action={`/api/app/baselines/${b.id}/reject`}
                      submit={t("projects.baseline.reject")}
                      success={t("projects.baseline.rejectedDone")}
                      plain
                      confirm={{
                        title: t("projects.baseline.rejectTitle"),
                        object: t("projects.baseline.version", { version: b.version }),
                        consequence: t("projects.baseline.rejectConsequence"),
                        confirmLabel: t("projects.baseline.reject"),
                        reasonLabel: t("approvals.rejectReason"),
                        reasonField: "note",
                      }}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <Pager base={`/app/du-an/${id}/ke-hoach`} params={query} page={baselines} />
        {manage &&
          (leaves.length === 0 ? (
            <p className="muted">{t("projects.baseline.needPackages")}</p>
          ) : (
            <>
              <h3 id="de-xuat">{t("projects.baseline.propose")}</h3>
              <ApiForm
                action={`/api/app/projects/${id}/baselines`}
                submit={t("projects.baseline.proposeSubmit")}
                success={t("projects.baseline.proposeDone")}
                labelledBy="de-xuat"
              >
                {leaves.map((w) => (
                  <Field
                    key={w.id}
                    name={`weights.${w.id}`}
                    label={t("projects.baseline.weightOf", { name: w.name })}
                    type="number"
                    min={0}
                    required
                    defaultValue={latest.items[0]?.weights[w.id]}
                  />
                ))}
                <Field name="reason" label={t("projects.reason")} required maxLength={1000} />
              </ApiForm>
            </>
          ))}
      </section>
    </>
  );
}
