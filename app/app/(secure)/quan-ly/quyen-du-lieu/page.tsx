import type { Metadata } from "next";
import Link from "next/link";
import { Filters, pick } from "@/app/components/admin-parts";
import { ApiForm } from "@/app/components/api-form";
import { completeConsequence, correctedLabel } from "@/app/components/dsar-parts";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatDateTime, formatNumber } from "@/lib/i18n/format";
import {
  countOverdue,
  KINDS,
  listRequestsPage,
  type Overdue,
  type RequestKind,
  type RequestRow,
  type RequestStatus,
} from "@/lib/privacy";

export const metadata: Metadata = { title: t("dsar.title") };
const BASE = "/app/quan-ly/quyen-du-lieu";
const API = "/api/app/privacy/requests";
/** Mục đích "kho nhân tài" của hồ sơ ứng viên (lib/privacy/consent.ts). */
const TALENT_ONLY = {
  subject_type: "job_application",
  kind: "withdraw_consent",
  purposes: ["talent_pool"],
};

const STATUSES: readonly RequestStatus[] = ["received", "in_progress", "done", "rejected"];
const STATUS_LABEL: Record<RequestStatus, string> = {
  received: t("dsar.status.received"),
  in_progress: t("dsar.status.in_progress"),
  done: t("dsar.status.done"),
  rejected: t("dsar.status.rejected"),
};
const KIND_LABEL: Record<RequestKind, string> = {
  access: t("dsar.kind.access"),
  export: t("dsar.kind.export"),
  rectify: t("dsar.kind.rectify"),
  withdraw_consent: t("dsar.kind.withdraw_consent"),
  restrict: t("dsar.kind.restrict"),
  object: t("dsar.kind.object"),
  delete: t("dsar.kind.delete"),
};
const SUBJECT_LABEL = {
  inquiry: t("dsar.subject.inquiry"),
  job_application: t("dsar.subject.job_application"),
  employee: t("dsar.subject.employee"),
};

/** Kết quả xoá có danh sách dữ liệu phải giữ kèm căn cứ: người xử lý cần nó để trả lời chủ thể. */
function retainedOf(result: unknown): { category: string; reason: string }[] {
  const list = (result as { retained?: unknown } | null)?.retained;
  return Array.isArray(list)
    ? list.filter((x) => typeof x?.category === "string" && typeof x?.reason === "string")
    : [];
}

function RequestCard({ r, now }: { r: RequestRow & Overdue; now: Date }) {
  const open = r.status === "received" || r.status === "in_progress";
  const object = `${KIND_LABEL[r.kind]} · ${SUBJECT_LABEL[r.subject_type]} ${r.subject_ref}`;
  const retained = retainedOf(r.result);
  const action = (name: string) => `${API}/${r.id}/${name}`;
  return (
    <li className="card row-actions">
      <h3>{object}</h3>
      <p>
        <StatusBadge>{STATUS_LABEL[r.status]}</StatusBadge>{" "}
        {r.overdue && <StatusBadge tone="err">{t("dsar.overdue")}</StatusBadge>}{" "}
        {r.respond_overdue && <StatusBadge tone="err">{t("dsar.respondOverdue")}</StatusBadge>}
      </p>
      <p>{t("dsar.due", { time: formatDateTime(r.due_at) })}</p>
      <p className="muted">
        {t("dsar.receivedAt", { time: formatDateTime(r.received_at) })}
        <br />
        {r.responded_at
          ? t("dsar.respondedAt", { time: formatDateTime(r.responded_at) })
          : r.respond_due_at && t("dsar.respondDue", { time: formatDateTime(r.respond_due_at) })}
      </p>
      {r.closed_at && <p className="muted">{t("dsar.closedAt", { time: formatDateTime(r.closed_at) })}</p>}
      {r.purposes?.join() === TALENT_ONLY.purposes.join() && <p>{t("dsar.talentOnly")}</p>}
      {r.extended_at && (
        <p className="prewrap">
          {t("dsar.extended", { days: formatNumber(r.extension_days), reason: r.extension_reason ?? "" })}
        </p>
      )}
      {r.note && <p className="prewrap">{t("dsar.note", { note: r.note })}</p>}
      {r.reject_reason && <p className="prewrap">{t("dsar.rejected", { reason: r.reject_reason })}</p>}
      {retained.length > 0 && (
        <details>
          <summary>{t("dsar.retained")}</summary>
          <ul>
            {retained.map((x) => (
              <li key={x.category}>
                {x.category}: {x.reason}
              </li>
            ))}
          </ul>
        </details>
      )}
      {r.status !== "rejected" && (r.kind === "access" || r.kind === "export" || r.kind === "rectify") && (
        <>
          <a className="btn" href={action("export")} download={`du-lieu-${r.subject_ref}.json`}>
            {t("dsar.exportLink")}
          </a>
          {r.subject_type === "employee" && <p className="muted">{t("dsar.exportEmployeeHint")}</p>}
        </>
      )}
      {r.kind === "rectify" && open && (
        <p>
          {r.subject_type === "employee" ? (
            <Link className="btn" href={`/app/quan-ly/nhan-vien/${r.subject_id}`}>
              {t("dsar.rectify.openEmployee")}
            </Link>
          ) : (
            <Link className="btn" href={`${BASE}/${r.id}`}>
              {t("dsar.rectify.open")}
            </Link>
          )}
        </p>
      )}
      {r.kind === "rectify" && r.status !== "rejected" && !(open && r.subject_type === "employee") && (
        <p>{correctedLabel(r.result)}</p>
      )}
      {r.status === "received" && (
        <ApiForm action={action("start")} submit={t("dsar.start")} success={t("dsar.started")} />
      )}
      {open && r.responded_at === null && (
        <ApiForm
          action={action("respond")}
          submit={t("dsar.respond")}
          success={t("dsar.responded")}
          plain
          confirm={{
            title: t("dsar.respondTitle"),
            object,
            consequence: t("dsar.respondConsequence"),
            confirmLabel: t("dsar.respond"),
          }}
        />
      )}
      {open && r.extended_at === null && r.due_at >= now && (
        <ApiForm
          action={action("extend")}
          submit={t("dsar.extend")}
          success={t("dsar.extendDone")}
          plain
          confirm={{
            title: t("dsar.extendTitle"),
            object,
            consequence: t("dsar.extendConsequence"),
            confirmLabel: t("dsar.extend"),
            reasonLabel: t("dsar.extendReason"),
            reasonField: "reason",
          }}
        />
      )}
      {open && (
        <ApiForm
          action={action("reject")}
          submit={t("dsar.reject")}
          success={t("dsar.rejectDone")}
          plain
          confirm={{
            title: t("dsar.rejectTitle"),
            object,
            consequence: t("dsar.rejectConsequence"),
            confirmLabel: t("dsar.reject"),
            reasonLabel: t("dsar.rejectReason"),
            reasonField: "reason",
          }}
        />
      )}
      {r.status === "in_progress" && (
        <ApiForm
          action={action("complete")}
          submit={t("dsar.complete")}
          success={t("dsar.completeDone")}
          confirm={{
            title: t("dsar.completeTitle"),
            object,
            consequence: completeConsequence(r.kind, r.subject_type),
            confirmLabel: t("dsar.complete"),
          }}
        />
      )}
    </li>
  );
}

export default async function DsarPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "privacy.manage"));
  const params = await searchParams;
  const overdueOnly = pick(params.overdue, ["1"]) !== null;
  const status = pick(params.status, STATUSES) ?? undefined;
  const db = getPool();
  const now = new Date();
  const [page, overdue] = await Promise.all([
    listRequestsPage(db, actor.companyId, {
      status,
      overdueOnly,
      now,
      page: { limit: 10, offset: offsetOf(params.offset) },
    }),
    countOverdue(db, actor.companyId, now),
  ]);
  const ref = (
    <Field
      name="subject_ref"
      label={t("dsar.field.ref")}
      hint={t("dsar.field.refHint")}
      required
      maxLength={64}
      pattern="[A-Za-z0-9_\-]{1,64}"
      autoComplete="off"
      spellCheck={false}
    />
  );
  return (
    <>
      <h1>{t("dsar.title")}</h1>
      {overdue > 0 && <p className="err">{t("dsar.overdueSummary", { count: formatNumber(overdue) })}</p>}
      <Filters
        items={[
          { href: BASE, label: t("manage.filter.all"), current: status === undefined && !overdueOnly },
          {
            href: pageHref(BASE, { overdue: "1" }, 0),
            label: t("dsar.filterOverdue"),
            current: overdueOnly,
          },
          ...STATUSES.map((s) => ({
            href: pageHref(BASE, { status: s }, 0),
            label: STATUS_LABEL[s],
            current: status === s && !overdueOnly,
          })),
        ]}
      />
      <h2>{t("dsar.list")}</h2>
      {page.items.length === 0 ? (
        <EmptyState>{t("dsar.empty")}</EmptyState>
      ) : (
        <ul className="list">
          {page.items.map((r) => (
            <RequestCard key={r.id} r={r} now={now} />
          ))}
        </ul>
      )}
      <Pager base={BASE} params={params} page={page} />

      <section className="card row-actions">
        <h2 id="tao">{t("dsar.create")}</h2>
        <ApiForm
          action={API}
          submit={t("dsar.createSubmit")}
          success={t("dsar.created")}
          labelledBy="tao"
          reset
        >
          <Field
            name="subject_type"
            label={t("dsar.field.subject")}
            required
            options={Object.entries(SUBJECT_LABEL).map(([value, label]) => ({ value, label }))}
          />
          {ref}
          <Field
            name="kind"
            label={t("dsar.field.kind")}
            hint={t("dsar.field.kindHint")}
            required
            options={KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
          />
          <Field name="note" label={t("dsar.field.note")} rows={3} maxLength={1000} />
        </ApiForm>
      </section>
      <section className="card row-actions">
        <h2 id="kho-nhan-tai">{t("dsar.talentHeading")}</h2>
        <p>{t("dsar.talentIntro")}</p>
        <ApiForm
          action={API}
          submit={t("dsar.talentSubmit")}
          success={t("dsar.created")}
          labelledBy="kho-nhan-tai"
          values={TALENT_ONLY}
          reset
          plain
        >
          {ref}
        </ApiForm>
      </section>
    </>
  );
}
