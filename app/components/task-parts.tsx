// Khối server của trang việc và trang dự án (0 KB JS): checklist, tài liệu có phiên bản, bình luận, phản hồi kế hoạch. Tệp nạp chuỗi server: không import từ
// client component. Luật: SPEC-work §Checklist, §Tệp, §Kế hoạch tuần; mọi quyền do API kiểm lại.
import Link from "next/link";
import { pageHref, type SearchParams } from "@/app/server/page-params";
import type { listComments, ObjectType } from "@/lib/files";
import type { DocumentRow, DocumentVersion } from "@/lib/files/documents";
import { t } from "@/lib/i18n";
import { EMPTY, formatDateTime, formatNumber } from "@/lib/i18n/format";
import type { Page } from "@/lib/nen/pagination";
import { BYTES_PER_KB } from "@/lib/nen/units";
import { CHECKLIST_MAX, type ChecklistItem, type ChecklistOp } from "@/lib/work/checklist";
import { CHECKLIST_TEXT_MAX, type FeedbackKind } from "@/lib/work/schemas";
import { ApiForm } from "./api-form";
import { EmptyState, Field, Pager, StatusBadge } from "./ui";

export const CHECKLIST_OP: Record<ChecklistOp, string> = {
  check: t("tasks.checklist.check"),
  uncheck: t("tasks.checklist.uncheck"),
  up: t("tasks.checklist.up"),
  down: t("tasks.checklist.down"),
  remove: t("tasks.checklist.remove"),
};
export const FEEDBACK_KIND: Record<FeedbackKind, string> = {
  overload: t("tasks.feedback.overload"),
  missing_condition: t("tasks.feedback.missing"),
};

export function TaskChecklist({
  taskId,
  items,
  canEdit,
}: {
  taskId: string;
  items: readonly ChecklistItem[];
  canEdit: boolean;
}) {
  const ops = (item: ChecklistItem, at: number): ChecklistOp[] => [
    item.done ? "uncheck" : "check",
    ...(at > 0 ? (["up"] as const) : []),
    ...(at < items.length - 1 ? (["down"] as const) : []),
    "remove",
  ];
  return (
    <section className="card" aria-labelledby="checklist">
      <h2 id="checklist">{t("tasks.checklist.heading")}</h2>
      <p className="muted">{t("tasks.checklist.hint")}</p>
      {items.length === 0 ? (
        <EmptyState>{t("tasks.checklist.empty")}</EmptyState>
      ) : (
        <>
          <p>
            {t("tasks.checklist.progress", {
              done: formatNumber(items.filter((i) => i.done).length),
              total: formatNumber(items.length),
            })}
          </p>
          <ol className="list" aria-labelledby="checklist">
            {items.map((item, at) => (
              <li key={item.id}>
                <StatusBadge tone={item.done ? "ok" : undefined}>
                  {item.done ? t("tasks.checklist.done") : t("tasks.checklist.todo")}
                </StatusBadge>{" "}
                <span id={`muc-${item.id}`} className="pre">
                  {item.text}
                </span>
                {canEdit && (
                  <div className="row">
                    {ops(item, at).map((op) => (
                      <ApiForm
                        key={op}
                        action={`/api/app/tasks/${taskId}/checklist/${item.id}/${op}`}
                        submit={CHECKLIST_OP[op]}
                        success={t("tasks.checklist.saved")}
                        values={{ version: item.version }}
                        labelledBy={`muc-${item.id}`}
                        plain
                        confirm={
                          op === "remove"
                            ? {
                                title: t("tasks.checklist.removeTitle"),
                                object: item.text,
                                consequence: t("tasks.checklist.removeConsequence"),
                                confirmLabel: CHECKLIST_OP.remove,
                              }
                            : undefined
                        }
                      />
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {canEdit && (
        // Đủ mục: giữ form, bỏ nút, để câu "Đã thêm mục" của lần gửi cuối còn được đọc.
        <ApiForm
          action={`/api/app/tasks/${taskId}/checklist`}
          submit={items.length < CHECKLIST_MAX ? t("tasks.checklist.add") : undefined}
          success={t("tasks.checklist.added")}
          labelledBy="checklist"
          reset
        >
          {items.length < CHECKLIST_MAX ? (
            <Field name="text" label={t("tasks.checklist.text")} required maxLength={CHECKLIST_TEXT_MAX} />
          ) : (
            <EmptyState>{t("tasks.checklist.full", { max: CHECKLIST_MAX })}</EmptyState>
          )}
        </ApiForm>
      )}
    </section>
  );
}

/** Một phiên bản: tải về qua API (Content-Disposition: attachment, kiểm quyền mỗi lần), không phải trang nên dùng <a> thường. */
const Version = ({ v, latest }: { v: DocumentVersion; latest: boolean }) => (
  <li>
    <a href={`/api/app/files/${v.fileId}`} download className="pre">
      {t("tasks.docs.version", { version: v.version, name: v.name })}
    </a>{" "}
    {latest && <StatusBadge>{t("tasks.docs.latest")}</StatusBadge>}
    <br />
    <span className="muted">
      {t("tasks.docs.meta", {
        size: formatNumber(Math.max(1, Math.round(v.sizeBytes / BYTES_PER_KB))),
        name: v.uploadedBy ?? EMPTY,
        time: formatDateTime(v.at),
      })}
    </span>
  </li>
);

/** Ô ẩn thay cho `values`: form có tệp gửi multipart nên hằng số phải nằm trong biểu mẫu. */
const ObjectRef = ({ type, id, documentId }: { type: ObjectType; id: string; documentId?: string }) => (
  <>
    <input type="hidden" name="object_type" value={type} />
    <input type="hidden" name="object_id" value={id} />
    {documentId && <input type="hidden" name="document_id" value={documentId} />}
  </>
);

export function ObjectDocuments({
  type,
  id,
  base,
  params,
  docs,
  history,
  canAttach,
  canAddEvidence = false,
}: {
  type: ObjectType;
  id: string;
  /** Trang đang hiện khối này, để phân trang và quay lại. */
  base: string;
  params: SearchParams;
  docs: Page<DocumentRow>;
  /** Đang xem đủ lịch sử của một tài liệu (`?tai-lieu=<id>`). */
  history: { title: string; versions: Page<DocumentVersion> } | null;
  canAttach: boolean;
  /** Chỉ việc mới có bằng chứng. */
  canAddEvidence?: boolean;
}) {
  if (history)
    return (
      <section className="card" aria-labelledby="tai-lieu">
        <h2 id="tai-lieu" className="pre">
          {t("tasks.docs.historyOf", { title: history.title })}
        </h2>
        <ul className="list" aria-labelledby="tai-lieu">
          {history.versions.items.map((v, i) => (
            <Version key={v.fileId} v={v} latest={history.versions.offset === 0 && i === 0} />
          ))}
        </ul>
        <Pager
          base={base}
          params={params}
          page={history.versions}
          name="versions"
          label={t("tasks.docs.versionPager")}
        />
        <p>
          <Link className="btn" href={`${base}#tai-lieu`}>
            {t("tasks.docs.back")}
          </Link>
        </p>
      </section>
    );
  return (
    <section className="card" aria-labelledby="tai-lieu">
      <h2 id="tai-lieu">{t("tasks.docs.heading")}</h2>
      {docs.items.length === 0 ? (
        <EmptyState>{t("tasks.docs.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby="tai-lieu">
          {docs.items.map((d) => (
            <li key={d.id}>
              <h3 id={`tl-${d.id}`} className="pre">
                {d.title}
              </h3>
              {d.evidence && <StatusBadge>{t("tasks.docs.evidence")}</StatusBadge>}
              <ul className="list" aria-labelledby={`tl-${d.id}`}>
                {d.versions.map((v, i) => (
                  <Version key={v.fileId} v={v} latest={i === 0} />
                ))}
              </ul>
              {d.versionCount > d.versions.length && (
                <p>
                  <Link
                    className="btn"
                    href={`${pageHref(base, { ...params, "tai-lieu": d.id }, 0, "versions")}#tai-lieu`}
                  >
                    {t("tasks.docs.all", { count: formatNumber(d.versionCount) })}
                  </Link>
                </p>
              )}
              {canAttach && (!d.evidence || canAddEvidence) && (
                <ApiForm
                  action="/api/app/files"
                  submit={t("tasks.docs.replace")}
                  success={t("tasks.docs.replaced")}
                  labelledBy={`tl-${d.id}`}
                  plain
                  reset
                >
                  <ObjectRef type={type} id={id} documentId={d.id} />
                  <Field
                    name="file"
                    label={t("tasks.evidence.file")}
                    hint={t("tasks.docs.replaceHint")}
                    type="file"
                    required
                  />
                </ApiForm>
              )}
            </li>
          ))}
        </ul>
      )}
      <Pager base={base} params={params} page={docs} name="documents" label={t("tasks.docs.pager")} />
      {canAttach && (
        <>
          <h3 id="them-tai-lieu">{t("tasks.docs.add")}</h3>
          <ApiForm
            action="/api/app/files"
            submit={t("tasks.docs.add")}
            success={t("tasks.docs.added")}
            labelledBy="them-tai-lieu"
            reset
          >
            <ObjectRef type={type} id={id} />
            <Field
              name="title"
              label={t("tasks.docs.titleField")}
              hint={t("tasks.docs.titleHint")}
              maxLength={200}
            />
            <Field
              name="file"
              label={t("tasks.evidence.file")}
              hint={t("tasks.evidence.fileHint")}
              type="file"
              required
            />
          </ApiForm>
        </>
      )}
    </section>
  );
}

/** Bình luận của một việc hoặc dự án: ai đọc được đối tượng thì đọc và gửi được. */
export function ObjectComments({
  type,
  id,
  base,
  params,
  comments,
}: {
  type: ObjectType;
  id: string;
  base: string;
  params: SearchParams;
  comments: Awaited<ReturnType<typeof listComments>>;
}) {
  return (
    <section className="card" aria-labelledby="binh-luan">
      <h2 id="binh-luan">{t("tasks.comments.heading")}</h2>
      {comments.items.length === 0 ? (
        <EmptyState>{t("tasks.comments.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby="binh-luan">
          {comments.items.map((c) => (
            <li key={c.id}>
              <strong>{c.display_name}</strong> <span className="muted">{formatDateTime(c.created_at)}</span>
              <p className="pre">{c.body}</p>
            </li>
          ))}
        </ul>
      )}
      <Pager base={base} params={params} page={comments} name="comments" label={t("tasks.comments.pager")} />
      <ApiForm
        action="/api/app/comments"
        submit={t("tasks.comments.submit")}
        success={t("tasks.comments.done")}
        values={{ object_type: type, object_id: id }}
        labelledBy="binh-luan"
        reset
      >
        <Field name="body" label={t("tasks.comments.body")} rows={3} required maxLength={4000} />
      </ApiForm>
    </section>
  );
}

/** Phản hồi "quá tải" / "thiếu điều kiện" của người làm. `version`: form khác trên trang lưu xong thì gửi theo bản mới. */
export function TaskFeedbackForm({
  taskId,
  version,
  labelledBy,
}: {
  taskId: string;
  version: number;
  labelledBy: string;
}) {
  return (
    <ApiForm
      action={`/api/app/tasks/${taskId}/feedback`}
      submit={t("tasks.feedback.submit")}
      success={t("tasks.feedback.done")}
      values={{ version }}
      version={version}
      labelledBy={labelledBy}
      plain
      reset
    >
      <Field
        name="kind"
        label={t("tasks.feedback.kind")}
        required
        options={Object.entries(FEEDBACK_KIND).map(([value, label]) => ({ value, label }))}
      />
      <Field
        name="reason"
        label={t("projects.reason")}
        hint={t("tasks.feedback.reasonHint")}
        rows={2}
        required
        maxLength={1000}
      />
    </ApiForm>
  );
}
