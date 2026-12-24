// Khối bình luận của một đơn ở Đơn của tôi và Phê duyệt (S-AT-67). Server component: mỗi lúc mở một đơn qua tham số trên URL, nên
// danh sách đơn chỉ tốn một truy vấn đếm gom và không thêm JS.
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager } from "@/app/components/ui";
import { offsetOf, pageHref, textParam, type SearchParams } from "@/app/server/page-params";
import type { ApprovalType } from "@/lib/attendance/approvals";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { listComments, requestCommentCounts, type RequestObjectType } from "@/lib/files";
import { t } from "@/lib/i18n";
import { formatDateTime } from "@/lib/i18n/format";

/** Loại đơn nhận bình luận; loại khác không có khối này. */
const OBJECT: Partial<Record<ApprovalType, RequestObjectType>> = {
  leave: "leave_request",
  ot: "ot_request",
  adjustment: "attendance_adjustment",
};
/** Đơn đang mở bình luận, và trang bình luận của nó. */
const OPEN_PARAM = "bl";
const PAGE_PARAM = "blt";
const ANCHOR = "binh-luan";

/** Số bình luận của các đơn đang hiện (người gọi đã lọc đơn theo quyền). */
export const commentCounts = (actor: ActorContext, items: readonly { id: string }[]) =>
  requestCommentCounts(
    getPool(),
    actor.companyId,
    items.map((i) => i.id),
  );

export async function CommentBlock({
  actor,
  base,
  params,
  type,
  id,
  counts,
}: {
  actor: ActorContext;
  base: string;
  params: SearchParams;
  type: ApprovalType;
  id: string;
  counts: ReadonlyMap<string, number>;
}) {
  const objectType = OBJECT[type];
  if (objectType === undefined) return null;
  const { [OPEN_PARAM]: opened, [PAGE_PARAM]: offset, ...rest } = params;
  if (textParam(opened) !== id)
    return (
      <p>
        <Link href={`${pageHref(base, { ...rest, [OPEN_PARAM]: id }, 0, PAGE_PARAM)}#${ANCHOR}`}>
          {t("requestComments.open", { count: counts.get(id) ?? 0 })}
        </Link>
      </p>
    );
  const page = await listComments(getPool(), actor, objectType, id, { limit: 50, offset: offsetOf(offset) });
  return (
    <section aria-labelledby={ANCHOR}>
      <p id={ANCHOR}>
        <strong>{t("requestComments.title")}</strong>
      </p>
      {page.items.length === 0 ? (
        <EmptyState>{t("requestComments.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby={ANCHOR}>
          {page.items.map((c) => (
            <li key={c.id}>
              <strong>{c.display_name}</strong> <span className="muted">{formatDateTime(c.created_at)}</span>
              <p className="pre">{c.body}</p>
            </li>
          ))}
        </ul>
      )}
      <Pager base={base} params={params} page={page} name={PAGE_PARAM} label={t("requestComments.pager")} />
      <ApiForm
        action="/api/app/comments"
        submit={t("requestComments.submit")}
        success={t("requestComments.done")}
        values={{ object_type: objectType, object_id: id }}
        labelledBy={ANCHOR}
        reset
      >
        <Field
          name="body"
          label={t("requestComments.body")}
          hint={t("requestComments.hint")}
          rows={3}
          maxLength={4000}
          required
        />
      </ApiForm>
      <p>
        <Link href={pageHref(base, rest, 0, PAGE_PARAM)}>{t("requestComments.close")}</Link>
      </p>
    </section>
  );
}
