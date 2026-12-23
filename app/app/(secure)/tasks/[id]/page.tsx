import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm, type ApiFormProps } from "@/app/components/api-form";
import {
  CHECKLIST_OP,
  FEEDBACK_KIND,
  TaskChecklist,
  TaskDocuments,
  TaskFeedbackForm,
} from "@/app/components/task-parts";
import { EmptyState, Field, Pager, StatusBadge } from "@/app/components/ui";
import {
  Facts,
  noneOption,
  personOption,
  PRIORITY_OPTIONS,
  priorityLabel,
  taskStatus,
  TaskStatusBadge,
} from "@/app/components/work-ui";
import { idParam, orNotFound } from "@/app/server/load";
import { isUuid, offsetOf, textParam, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { listComments } from "@/lib/files";
import { documentVersions, listDocuments } from "@/lib/files/documents";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime, formatList, formatNumber } from "@/lib/i18n/format";
import { listChecklist } from "@/lib/work/checklist";
import { listMembers, listProjectTasks, listWorkPackages } from "@/lib/work/project-read";
import {
  listEvidence,
  listHistory,
  taskDetail,
  type HistoryRow,
  type TaskDetail,
} from "@/lib/work/task-read";
import type { TaskAction } from "@/lib/work/tasks";

export const metadata: Metadata = { title: t("tasks.detail.title") };

const ACTION: Record<TaskAction, string> = {
  start: t("tasks.action.start"),
  submit: t("tasks.action.submit"),
  block: t("tasks.action.block"),
  unblock: t("tasks.action.unblock"),
  accept: t("tasks.action.accept"),
  return: t("tasks.action.return"),
  reopen: t("tasks.action.reopen"),
  cancel: t("tasks.action.cancel"),
};
const HISTORY: Record<string, string> = {
  ...ACTION,
  create: t("tasks.history.create"),
  update: t("tasks.history.update"),
  evidence: t("tasks.history.evidence"),
  dependency: t("tasks.history.dependency"),
  feedback: t("tasks.history.feedback"),
  checklist: t("tasks.history.checklist"),
};
/** Loại phản hồi, thao tác checklist trong lịch sử → chữ đọc được. */
const DETAIL: Record<string, string> = { ...FEEDBACK_KIND, ...CHECKLIST_OP, add: t("tasks.checklist.add") };
const CHANGE: Record<string, string> = {
  title: t("tasks.field.title"),
  dueDate: t("projects.due"),
  responsibleEmployeeId: t("tasks.field.responsible"),
  reviewerEmployeeId: t("tasks.field.reviewer"),
  collaborators: t("tasks.field.collaborators"),
  priority: t("tasks.field.priority"),
  acceptanceCriteria: t("tasks.field.criteria"),
  workPackageId: t("projects.workPackage"),
  estimateMinutes: t("tasks.field.estimate"),
  evidenceRequired: t("tasks.field.evidenceRequired"),
  reportedPct: t("tasks.field.reported"),
};
const reasonLabel = t("projects.reason");
/** Thao tác cần xác nhận: nêu việc, hậu quả; chặn/trả lại/mở lại/huỷ bắt buộc có lý do (W1–W5). */
const CONFIRM: Partial<Record<TaskAction, NonNullable<ApiFormProps["confirm"]>>> = {
  block: {
    title: t("tasks.confirm.blockTitle"),
    consequence: t("tasks.confirm.blockConsequence"),
    confirmLabel: t("tasks.confirm.blockButton"),
    reasonLabel,
    reasonField: "reason",
  },
  accept: {
    title: t("tasks.confirm.acceptTitle"),
    consequence: t("tasks.confirm.acceptConsequence"),
    confirmLabel: t("tasks.confirm.acceptButton"),
  },
  return: {
    title: t("tasks.confirm.returnTitle"),
    consequence: t("tasks.confirm.returnConsequence"),
    confirmLabel: t("tasks.confirm.returnButton"),
    reasonLabel,
    reasonField: "reason",
  },
  reopen: {
    title: t("tasks.confirm.reopenTitle"),
    consequence: t("tasks.confirm.reopenConsequence"),
    confirmLabel: t("tasks.confirm.reopenButton"),
    reasonLabel,
    reasonField: "reason",
  },
  cancel: {
    title: t("tasks.confirm.cancelTitle"),
    consequence: t("tasks.confirm.cancelConsequence"),
    confirmLabel: t("tasks.confirm.cancelButton"),
    cancelLabel: t("tasks.confirm.cancelKeep"),
    reasonLabel,
    reasonField: "reason",
  },
};

/** Giá trị trước/sau trong lịch sử → chữ đọc được. */
function show(key: string, v: unknown): string {
  if (v === null || v === undefined) return EMPTY;
  if (typeof v === "boolean") return v ? t("tasks.history.yes") : t("tasks.history.no");
  if (Array.isArray(v)) return formatList(v.map(String));
  if (key === "dueDate") return formatDate(v as string);
  if (key === "priority") return priorityLabel(Number(v));
  if (key === "reportedPct") return t("projects.pct", { value: formatNumber(Number(v)) });
  return String(v as string | number);
}

function changesOf(h: HistoryRow): string[] {
  const detail = DETAIL[h.changes?.kind ?? h.changes?.op ?? ""];
  if (h.action !== "update") return detail === undefined ? [] : [detail];
  const { before = {}, after = {} } = h.changes ?? {};
  return Object.keys(after).flatMap((k) =>
    k === "descriptionChanged"
      ? [t("tasks.history.descriptionChanged")]
      : CHANGE[k] === undefined
        ? []
        : k in before
          ? [t("tasks.history.change", { field: CHANGE[k], from: show(k, before[k]), to: show(k, after[k]) })]
          : [t("tasks.history.set", { field: CHANGE[k], to: show(k, after[k]) })],
  );
}

/** Form sửa việc của quản lý dự án. Người đang được giao luôn có trong danh sách chọn, kể cả khi đã nghỉ việc. */
async function EditTask({
  task,
  actor,
}: {
  task: TaskDetail;
  actor: Awaited<ReturnType<typeof requireSession>>["actor"];
}) {
  const pool = getPool();
  const [members, packages, siblings] = await Promise.all([
    listMembers(pool, actor, task.projectId),
    listWorkPackages(pool, actor, task.projectId),
    listProjectTasks(pool, actor, task.projectId),
  ]);
  const active = members.items.filter((m) => m.active).map(personOption);
  const withCurrent = (...people: ({ id: string; name: string } | null)[]) => [
    ...people.flatMap((p) =>
      p && !active.some((o) => o.value === p.id) ? [{ value: p.id, label: p.name }] : [],
    ),
    ...active,
  ];
  const others = siblings.items.filter(
    (s) => s.id !== task.id && !task.predecessors.some((p) => p.id === s.id),
  );
  return (
    <>
      <section className="card" aria-labelledby="sua">
        <h2 id="sua">{t("tasks.edit.heading")}</h2>
        <ApiForm
          action={`/api/app/tasks/${task.id}/update`}
          submit={t("tasks.edit.submit")}
          success={t("tasks.edit.done")}
          values={{ version: task.version }}
          version={task.version}
          labelledBy="sua"
        >
          <Field
            name="title"
            label={t("tasks.field.title")}
            required
            maxLength={300}
            defaultValue={task.title}
          />
          <Field
            name="description"
            label={t("tasks.field.description")}
            rows={3}
            maxLength={5000}
            defaultValue={task.description ?? undefined}
          />
          <Field
            name="responsible_employee_id"
            label={t("tasks.field.responsible")}
            hint={task.status === "awaiting_acceptance" ? t("tasks.edit.reassignHint") : undefined}
            required
            options={withCurrent(task.responsible)}
            defaultValue={task.responsible.id}
          />
          <Field
            name="reviewer_employee_id"
            label={t("tasks.field.reviewer")}
            hint={t("tasks.field.reviewerHint")}
            options={[noneOption(), ...withCurrent(task.reviewer)]}
            defaultValue={task.reviewer?.id ?? ""}
          />
          <Field
            name="collaborator_ids"
            label={t("tasks.field.collaborators")}
            hint={t("tasks.field.collaboratorsHint")}
            multiple
            options={withCurrent(...task.collaborators)}
            selected={task.collaborators.map((c) => c.id)}
          />
          <Field
            name="due_date"
            label={t("projects.due")}
            type="date"
            defaultValue={task.dueDate ?? undefined}
          />
          <Field
            name="priority"
            label={t("tasks.field.priority")}
            kind="int"
            options={PRIORITY_OPTIONS}
            defaultValue={String(task.priority)}
          />
          <Field
            name="work_package_id"
            label={t("projects.workPackage")}
            options={[
              noneOption(),
              ...packages
                .filter((w) => w.leaf || w.id === task.workPackageId)
                .map((w) => ({ value: w.id, label: w.name })),
            ]}
            defaultValue={task.workPackageId ?? ""}
          />
          <Field
            name="estimate_minutes"
            label={t("tasks.field.estimate")}
            type="number"
            min={1}
            defaultValue={task.estimateMinutes ?? undefined}
          />
          <Field
            name="acceptance_criteria"
            label={t("tasks.field.criteria")}
            required={task.requiresAcceptance}
            rows={3}
            maxLength={5000}
            defaultValue={task.acceptanceCriteria ?? undefined}
          />
          <Field
            name="evidence_required"
            label={t("tasks.field.evidenceRequired")}
            type="checkbox"
            defaultChecked={task.evidenceRequired}
          />
          <Field
            name="reason"
            label={reasonLabel}
            hint={t("tasks.edit.reasonHint")}
            required
            maxLength={1000}
          />
        </ApiForm>
      </section>
      {others.length > 0 && (
        <section className="card" aria-labelledby="phu-thuoc">
          <h2 id="phu-thuoc">{t("tasks.dependency.add")}</h2>
          <ApiForm
            action={`/api/app/tasks/${task.id}/dependencies`}
            submit={t("tasks.dependency.submit")}
            success={t("tasks.dependency.done")}
            labelledBy="phu-thuoc"
            reset
          >
            <Field
              name="predecessor_id"
              label={t("tasks.dependency.predecessor")}
              hint={t("tasks.dependency.hint")}
              required
              options={others.map((s) => ({ value: s.id, label: s.title }))}
            />
          </ApiForm>
        </section>
      )}
    </>
  );
}

export default async function TaskPage({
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
  const task = await orNotFound(taskDetail(pool, actor, id));
  const docId = textParam(query["tai-lieu"]);
  const [evidence, comments, history, checklist, docs, versions] = await Promise.all([
    listEvidence(pool, actor, id, { limit: 20, offset: offsetOf(query.evidence) }),
    listComments(pool, actor, "task", id, { limit: 50, offset: offsetOf(query.comments) }),
    listHistory(pool, actor, id, { limit: 20, offset: offsetOf(query.history) }),
    listChecklist(pool, actor, id),
    listDocuments(pool, actor, "task", id, { limit: 10, offset: offsetOf(query.documents) }),
    isUuid(docId)
      ? orNotFound(
          documentVersions(pool, actor, "task", id, docId, { limit: 20, offset: offsetOf(query.versions) }),
        )
      : null,
  ]);
  const base = `/app/tasks/${id}`;
  const open = task.status !== "done" && task.status !== "cancelled";
  return (
    <>
      <h1>{task.title}</h1>
      <p>
        <TaskStatusBadge status={task.status} />{" "}
        <Link href={`/app/du-an/${task.projectId}`}>{task.projectName}</Link>
      </p>
      {task.blockedReason && (
        <p className="err">{t("tasks.detail.blocked", { reason: task.blockedReason })}</p>
      )}
      {task.warnings.map((w) => (
        <p key={w.code} className="warn">
          {t("tasks.detail.onLeave", { name: task.responsible.name, date: formatDate(w.date) })}
        </p>
      ))}
      <Facts
        items={[
          [t("tasks.field.responsible"), task.responsible.name],
          [t("tasks.field.reviewer"), task.reviewer?.name ?? EMPTY],
          [t("tasks.field.collaborators"), formatList(task.collaborators.map((c) => c.name))],
          [t("projects.due"), formatDate(task.dueDate)],
          [t("tasks.field.priority"), priorityLabel(task.priority)],
          [t("projects.workPackage"), task.workPackageName ?? EMPTY],
          [t("tasks.field.estimate"), formatNumber(task.estimateMinutes)],
          [t("tasks.field.reported"), t("projects.pct", { value: formatNumber(task.reportedPct) })],
        ]}
      />
      {task.description && <p className="pre">{task.description}</p>}
      <section className="card" aria-labelledby="tieu-chi">
        <h2 id="tieu-chi">{t("tasks.field.criteria")}</h2>
        <p className="pre">{task.acceptanceCriteria ?? t("tasks.detail.noCriteria")}</p>
        {task.evidenceRequired && <p className="muted">{t("tasks.detail.evidenceRequired")}</p>}
      </section>
      {task.actions.length > 0 && (
        <section className="card" aria-labelledby="thao-tac">
          <h2 id="thao-tac">{t("tasks.detail.actions")}</h2>
          <div className="row">
            {task.actions.map((a) => {
              const ask = CONFIRM[a];
              return (
                <ApiForm
                  key={a}
                  action={`/api/app/tasks/${id}/${a}`}
                  submit={ACTION[a]}
                  success={t("tasks.detail.actionDone")}
                  values={{ version: task.version }}
                  plain={a !== "start" && a !== "submit" && a !== "accept"}
                  confirm={ask && { ...ask, object: task.title }}
                />
              );
            })}
          </div>
        </section>
      )}
      {task.canReport && (
        <section className="card" aria-labelledby="bao">
          <h2 id="bao">{t("tasks.report.heading")}</h2>
          <ApiForm
            action={`/api/app/tasks/${id}/update`}
            submit={t("tasks.report.submit")}
            success={t("tasks.report.done")}
            values={{ version: task.version }}
            version={task.version}
            labelledBy="bao"
          >
            <Field
              name="reported_pct"
              label={t("tasks.field.reported")}
              hint={t("tasks.report.hint")}
              type="number"
              min={0}
              max={100}
              required
              defaultValue={task.reportedPct}
            />
          </ApiForm>
        </section>
      )}
      {task.canAddEvidence && (
        <section className="card" aria-labelledby="phan-hoi">
          <h2 id="phan-hoi">{t("tasks.feedback.heading")}</h2>
          <TaskFeedbackForm taskId={id} version={task.version} labelledBy="phan-hoi" />
        </section>
      )}
      <TaskChecklist taskId={id} items={checklist} canEdit={task.canEditChecklist} />
      <section className="card" aria-labelledby="bang-chung">
        <h2 id="bang-chung">{t("tasks.evidence.heading")}</h2>
        {evidence.items.length === 0 ? (
          <EmptyState>{t("tasks.evidence.empty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="bang-chung">
            {evidence.items.map((e) => (
              <li key={e.id}>
                {e.kind === "file" && e.file_id ? (
                  // Tải tệp qua API (Content-Disposition: attachment), không phải trang → <a> thường.
                  <a href={`/api/app/files/${e.file_id}`} download>
                    {e.file_name}
                  </a>
                ) : e.kind === "link" ? (
                  <a href={e.ref} rel="noopener noreferrer nofollow" target="_blank">
                    {e.ref}
                  </a>
                ) : (
                  <span className="pre">{e.kind === "note" ? e.ref : t("tasks.evidence.missing")}</span>
                )}
                <br />
                <span className="muted">
                  {t("tasks.evidence.by", { name: e.added_by ?? EMPTY, time: formatDateTime(e.added_at) })}
                </span>
              </li>
            ))}
          </ul>
        )}
        <Pager base={base} params={query} page={evidence} name="evidence" label={t("tasks.evidence.pager")} />
        {task.canAddEvidence && (
          <>
            <h3 id="them-tep">{t("tasks.evidence.addFile")}</h3>
            <ApiForm
              action={`/api/app/tasks/${id}/evidence-file`}
              submit={t("tasks.evidence.fileSubmit")}
              success={t("tasks.evidence.done")}
              labelledBy="them-tep"
              reset
            >
              <Field
                name="file"
                label={t("tasks.evidence.file")}
                hint={t("tasks.evidence.fileHint")}
                type="file"
                required
              />
            </ApiForm>
            <h3 id="them-lien-ket">{t("tasks.evidence.addText")}</h3>
            <ApiForm
              action={`/api/app/tasks/${id}/evidence`}
              submit={t("tasks.evidence.textSubmit")}
              success={t("tasks.evidence.done")}
              labelledBy="them-lien-ket"
              reset
            >
              <Field
                name="kind"
                label={t("tasks.evidence.kind")}
                required
                options={[
                  { value: "link", label: t("tasks.evidence.link") },
                  { value: "note", label: t("tasks.evidence.note") },
                ]}
              />
              <Field name="ref" label={t("tasks.evidence.ref")} rows={2} required maxLength={2000} />
            </ApiForm>
          </>
        )}
      </section>
      <TaskDocuments
        taskId={id}
        params={query}
        docs={docs}
        history={versions}
        canAttach={task.canAttach}
        canAddEvidence={task.canAddEvidence}
      />
      {task.predecessors.length > 0 && (
        <section className="card" aria-labelledby="viec-truoc">
          <h2 id="viec-truoc">{t("tasks.dependency.heading")}</h2>
          <ul className="list" aria-labelledby="viec-truoc">
            {task.predecessors.map((p) => (
              <li key={p.id}>
                <Link href={`/app/tasks/${p.id}`}>{p.title}</Link> · {taskStatus(p.status)} ·{" "}
                {t("tasks.due", { date: formatDate(p.dueDate) })}
                {p.dueAfter && (
                  <>
                    <br />
                    <StatusBadge tone="warn">{t("tasks.dependency.late")}</StatusBadge>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="card" aria-labelledby="binh-luan">
        <h2 id="binh-luan">{t("tasks.comments.heading")}</h2>
        {comments.items.length === 0 ? (
          <EmptyState>{t("tasks.comments.empty")}</EmptyState>
        ) : (
          <ul className="list" aria-labelledby="binh-luan">
            {comments.items.map((c) => (
              <li key={c.id}>
                <strong>{c.display_name}</strong>{" "}
                <span className="muted">{formatDateTime(c.created_at)}</span>
                <p className="pre">{c.body}</p>
              </li>
            ))}
          </ul>
        )}
        <Pager base={base} params={query} page={comments} name="comments" label={t("tasks.comments.pager")} />
        <ApiForm
          action="/api/app/comments"
          submit={t("tasks.comments.submit")}
          success={t("tasks.comments.done")}
          values={{ object_type: "task", object_id: id }}
          labelledBy="binh-luan"
          reset
        >
          <Field name="body" label={t("tasks.comments.body")} rows={3} required maxLength={4000} />
        </ApiForm>
      </section>
      {task.canManage && open && <EditTask task={task} actor={actor} />}
      <section className="card" aria-labelledby="lich-su">
        <h2 id="lich-su">{t("tasks.history.heading")}</h2>
        <ul className="list" aria-labelledby="lich-su">
          {history.items.map((h) => (
            <li key={h.id}>
              <strong>{HISTORY[h.action] ?? h.action}</strong>
              {h.to_status !== null && h.to_status !== h.from_status && <> → {taskStatus(h.to_status)}</>}
              <br />
              <span className="muted">
                {t("tasks.evidence.by", { name: h.actor ?? EMPTY, time: formatDateTime(h.at) })}
              </span>
              {changesOf(h).map((c) => (
                <p key={c} className="pre">
                  {c}
                </p>
              ))}
              {h.reason && <p className="pre">{t("tasks.history.reason", { reason: h.reason })}</p>}
            </li>
          ))}
        </ul>
        <Pager base={base} params={query} page={history} name="history" label={t("tasks.history.pager")} />
      </section>
    </>
  );
}
