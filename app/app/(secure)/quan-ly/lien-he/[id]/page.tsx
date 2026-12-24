import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Facts, isUuid } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { PeoplePager, personOption } from "@/app/components/work-ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";
import { INQUIRY_TRANSITIONS, inquiryStatusLabel } from "@/lib/inquiry";
import { projectOfInquiry } from "@/lib/inquiry/convert";
import { getInquiry, inquiryHistory, listInquiryHandlers, userNames } from "@/lib/inquiry/inbox";
import { MAX_PAGE } from "@/lib/nen/pagination";
import { listPeople } from "@/lib/work/project-read";
import { projectAccess } from "@/lib/work/tasks";

export const metadata: Metadata = { title: t("inbox.title") };
const BASE = "/app/quan-ly/lien-he";

export default async function InquiryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "inquiry.manage"));
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const db = getPool();
  const q = await getInquiry(db, actor.companyId, id);
  if (!q) notFound();
  const query = await searchParams;
  const [history, handlers, names, project] = await Promise.all([
    inquiryHistory(db, actor.companyId, id, { limit: 20, offset: offsetOf(query.offset) }),
    listInquiryHandlers(db, actor.companyId),
    userNames(db, actor.companyId, [q.assignee_user_id]),
    projectOfInquiry(db, actor.companyId, id),
  ]);
  const assignee = q.assignee_user_id;
  const options = handlers.map((h) => ({ value: h.id, label: h.name }));
  if (assignee === null) options.unshift({ value: "", label: t("inbox.pickAssignee") });
  else if (!handlers.some((h) => h.id === assignee))
    options.unshift({
      value: assignee,
      label: t("inbox.noRight", { name: names.get(assignee) ?? t("inbox.none") }),
    });
  const editable = !q.blocked && !q.anonymized_at && q.status !== "processing_stopped";
  const canConvert =
    editable && q.status === "qualified" && project === null && canCompany(actor, "project.create");
  const people = canConvert
    ? await listPeople(db, actor, null, { ...MAX_PAGE, offset: offsetOf(query.people) })
    : null;
  // Người ở hộp tiếp nhận có thể không đọc được dự án: vẫn thấy mã, không có liên kết dẫn tới trang 404.
  const projectReadable = project !== null && (await projectAccess(db, actor, project.id)).canRead;
  const statuses = [...new Set([q.status, ...(INQUIRY_TRANSITIONS[q.status] ?? [])])];
  return (
    <>
      <p>
        <Link href={BASE}>{t("inbox.back")}</Link>
      </p>
      <h1>{q.code}</h1>
      <p>
        <StatusBadge>{inquiryStatusLabel(q.status)}</StatusBadge>{" "}
        {q.suspected_spam && <StatusBadge tone="warn">{t("inbox.spam")}</StatusBadge>}
      </p>
      {q.anonymized_at ? (
        <p className="warn">{t("inbox.anonymized")}</p>
      ) : (
        (q.blocked || q.status === "processing_stopped") && <p className="warn">{t("inbox.blocked")}</p>
      )}
      <Facts
        items={[
          [t("inbox.col.who"), q.name],
          [t("inbox.email"), q.email],
          [t("inbox.phone"), q.phone],
          [t("inbox.service"), q.service_slug],
          [t("inbox.source"), q.source],
          [t("inbox.receivedAt"), formatDateTime(q.created_at)],
          [t("inbox.col.due"), formatDateTime(q.due_at)],
          [t("inbox.col.assignee"), assignee === null ? t("inbox.unassigned") : names.get(assignee)],
        ]}
      />
      {project && (
        <p>
          {t("inbox.convert.linked")}{" "}
          {projectReadable ? <Link href={`/app/du-an/${project.id}`}>{project.code}</Link> : project.code}
        </p>
      )}
      <h2>{t("inbox.message")}</h2>
      <p className="prewrap">{q.message}</p>

      {editable && (
        <section className="card row-actions">
          <h2 id="cap-nhat">{t("inbox.update")}</h2>
          <ApiForm
            action={`/api/app/inquiries/${id}/update`}
            submit={t("inbox.save")}
            success={t("inbox.saved")}
            labelledBy="cap-nhat"
            values={{ version: history.total }}
            version={history.total}
          >
            <Field
              name="status"
              label={t("inbox.col.status")}
              required
              defaultValue={q.status}
              options={statuses.map((s) => ({ value: s, label: inquiryStatusLabel(s) }))}
            />
            <Field
              name="assignee_user_id"
              label={t("inbox.col.assignee")}
              defaultValue={assignee ?? ""}
              options={options}
            />
            <Field name="note" label={t("inbox.note")} hint={t("inbox.noteHint")} rows={3} maxLength={2000} />
          </ApiForm>
        </section>
      )}

      {people && (
        <section className="card" aria-labelledby="tao-du-an">
          <h2 id="tao-du-an">{t("inbox.convert.title")}</h2>
          <p className="muted">{t("inbox.convert.intro")}</p>
          <PeoplePager base={`${BASE}/${id}`} params={query} page={people} />
          <ApiForm
            key={people.offset}
            action={`/api/app/inquiries/${id}/convert`}
            submit={t("inbox.convert.submit")}
            success={t("inbox.convert.done")}
            labelledBy="tao-du-an"
          >
            <Field
              name="code"
              label={t("projects.code")}
              hint={t("projects.codeHint")}
              required
              maxLength={30}
            />
            <Field
              name="name"
              label={t("projects.name")}
              hint={t("inbox.convert.nameHint")}
              required
              maxLength={200}
            />
            <Field
              name="manager_employee_id"
              label={t("projects.manager")}
              required
              options={people.items.map(personOption)}
            />
            <Field name="start_date" label={t("projects.start")} type="date" />
            <Field name="due_date" label={t("projects.due")} type="date" />
          </ApiForm>
        </section>
      )}

      <h2>{t("inbox.history")}</h2>
      {history.page.items.length === 0 ? (
        <EmptyState>{t("inbox.historyEmpty")}</EmptyState>
      ) : (
        <ul className="list">
          {history.page.items.map((h) => (
            <li key={h.id} className="card">
              <strong>{inquiryStatusLabel(h.to_status)}</strong>{" "}
              <span className="muted">
                {h.actor_name ?? t("inbox.system")} · {formatDateTime(h.at)}
              </span>
              {h.note && <p className="prewrap">{h.note}</p>}
            </li>
          ))}
        </ul>
      )}
      <Pager base={`${BASE}/${id}`} params={query} page={history.page} />
    </>
  );
}
