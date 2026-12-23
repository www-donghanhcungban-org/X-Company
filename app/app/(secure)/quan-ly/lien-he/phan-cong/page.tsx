import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, Pager } from "@/app/components/ui";
import { canCompany } from "@/app/server/modules";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { requirePageAccess } from "@/app/server/session";
import { listPublished } from "@/lib/cms";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { listInquiryHandlers, listInquiryRoutes, userNames, type RouteRow } from "@/lib/inquiry/inbox";

export const metadata: Metadata = { title: t("inbox.routes") };
const BASE = "/app/quan-ly/lien-he";

const scopeOf = (r: RouteRow) =>
  r.service_slug === null ? t("inbox.route.default") : t("inbox.route.service", { slug: r.service_slug });

export default async function InquiryRoutesPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess((a) => canCompany(a, "inquiry.manage"));
  const params = await searchParams;
  const db = getPool();
  const [page, handlers, services] = await Promise.all([
    listInquiryRoutes(db, actor.companyId, { limit: 20, offset: offsetOf(params.offset) }),
    listInquiryHandlers(db, actor.companyId),
    listPublished(db, actor.companyId, { type: "service" }),
  ]);
  const names = await userNames(
    db,
    actor.companyId,
    page.items.map((r) => r.assignee_user_id),
  );
  const people = handlers.map((h) => ({ value: h.id, label: h.name }));
  const used = new Set(page.items.map((r) => r.service_slug));
  const scopes = [
    { value: "", label: t("inbox.route.default"), slug: null },
    ...services.map((s) => ({ value: s.slug, label: s.title, slug: s.slug })),
  ].filter((s) => !used.has(s.slug));
  return (
    <>
      <p>
        <Link href={BASE}>{t("inbox.back")}</Link>
      </p>
      <h1>{t("inbox.routes")}</h1>
      <p>{t("inbox.route.intro")}</p>
      {page.items.length === 0 && <EmptyState>{t("inbox.route.empty")}</EmptyState>}
      <ul className="list">
        {page.items.map((r) => {
          const valid = handlers.some((h) => h.id === r.assignee_user_id);
          return (
            <li key={r.id} className="card row-actions">
              <h2 id={`qt-${r.id}`}>{scopeOf(r)}</h2>
              <p>
                {t("inbox.route.current", {
                  name: names.get(r.assignee_user_id) ?? t("inbox.none"),
                })}
              </p>
              {!valid && <p className="warn">{t("inbox.route.stale")}</p>}
              {people.length > 0 && (
                <ApiForm
                  action="/api/app/inquiry-routes"
                  submit={t("inbox.route.change")}
                  success={t("inbox.route.changed")}
                  labelledBy={`qt-${r.id}`}
                  version={r.assignee_user_id}
                  values={{ service_slug: r.service_slug, current_assignee_user_id: r.assignee_user_id }}
                  plain
                >
                  <Field
                    name="assignee_user_id"
                    label={t("inbox.route.assignee")}
                    required
                    defaultValue={valid ? r.assignee_user_id : ""}
                    options={valid ? people : [{ value: "", label: t("inbox.pickAssignee") }, ...people]}
                  />
                </ApiForm>
              )}
              <ApiForm
                action={`/api/app/inquiry-routes/${r.id}/delete`}
                submit={t("inbox.route.delete")}
                success={t("inbox.route.deleted")}
                plain
                confirm={{
                  title: t("inbox.route.deleteTitle"),
                  object: scopeOf(r),
                  consequence: t("inbox.route.deleteConsequence"),
                  confirmLabel: t("inbox.route.delete"),
                }}
              />
            </li>
          );
        })}
      </ul>
      <Pager base={`${BASE}/phan-cong`} params={params} page={page} />

      <section className="card row-actions">
        <h2 id="them">{t("inbox.route.add")}</h2>
        {people.length === 0 ? (
          <EmptyState>{t("inbox.route.noHandlers")}</EmptyState>
        ) : (
          <ApiForm
            version={scopes.map((s) => s.value).join()}
            action="/api/app/inquiry-routes"
            submit={scopes.length > 0 ? t("inbox.route.add") : undefined}
            success={t("inbox.route.changed")}
            labelledBy="them"
            values={{ current_assignee_user_id: null }}
            reset
          >
            {scopes.length === 0 ? (
              <EmptyState>{t("inbox.route.allSet")}</EmptyState>
            ) : (
              <>
                <Field
                  name="service_slug"
                  label={t("inbox.route.scope")}
                  hint={t("inbox.route.scopeHint")}
                  options={scopes.map(({ value, label }) => ({ value, label }))}
                />
                <Field
                  name="assignee_user_id"
                  label={t("inbox.route.assignee")}
                  required
                  options={[{ value: "", label: t("inbox.pickAssignee") }, ...people]}
                />
              </>
            )}
          </ApiForm>
        )}
      </section>
    </>
  );
}
