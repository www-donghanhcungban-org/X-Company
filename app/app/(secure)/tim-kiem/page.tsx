import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { EmptyState, Field } from "@/app/components/ui";
import { PROJECT_STATUS, taskStatus } from "@/app/components/work-ui";
import { textParam, type SearchParams } from "@/app/server/page-params";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";
import { normalizeNfc } from "@/lib/nen/text";
import { search, SEARCH_LIMIT, SEARCH_MAX, SEARCH_MIN, SearchQuery, type Found } from "@/lib/search";

export const metadata: Metadata = { title: t("search.title") };

function Results<T extends { id: string }>({
  id,
  heading,
  found,
  children,
}: {
  id: string;
  heading: string;
  found: Found<T>;
  children: (item: T) => ReactNode;
}) {
  return (
    <section className="card" aria-labelledby={id}>
      <h2 id={id}>{heading}</h2>
      {found.items.length === 0 ? (
        <EmptyState>{t("search.empty")}</EmptyState>
      ) : (
        <ul className="list" aria-labelledby={id}>
          {found.items.map((item) => (
            <li key={item.id}>{children(item)}</li>
          ))}
        </ul>
      )}
      {found.more && <p className="muted">{t("search.more", { count: formatNumber(SEARCH_LIMIT) })}</p>}
    </section>
  );
}

/** Chỉ hiện mục người xem mở được: quyền lọc trong truy vấn (lib/search). */
export default async function SearchPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const typed = normalizeNfc(textParam((await searchParams).q)) as string;
  const q = SearchQuery.safeParse(typed);
  const r = q.success ? await search(getPool(), actor, q.data) : null;
  const inProject = (name: string) => <span className="muted">{t("search.in", { name })}</span>;
  return (
    <>
      <h1>{t("search.title")}</h1>
      {/* Form phải POST (tests/unit/forms-method.test.ts); ./tim/route.ts chuyển về địa chỉ có ?q=. Không cần JS. */}
      <form method="post" action="/app/tim-kiem/tim" role="search">
        <Field
          name="q"
          label={t("search.query")}
          hint={t("search.hint")}
          type="search"
          required
          minLength={SEARCH_MIN}
          maxLength={SEARCH_MAX}
          defaultValue={typed}
        />
        <button type="submit" className="btn btn-primary">
          {t("search.submit")}
        </button>
      </form>
      {typed !== "" && !q.success && (
        <p role="alert" className="err">
          {q.error.issues[0]!.message}
        </p>
      )}
      {r && (
        <>
          <Results id="viec" heading={t("search.tasks")} found={r.tasks}>
            {(x) => (
              <>
                <Link href={`/app/tasks/${x.id}`}>{x.title}</Link> · {taskStatus(x.status)}
                <br />
                {inProject(x.project_name)}
              </>
            )}
          </Results>
          <Results id="du-an" heading={t("search.projects")} found={r.projects}>
            {(x) => (
              <>
                <Link href={`/app/du-an/${x.id}`}>{x.name}</Link> · {PROJECT_STATUS[x.status]}
                <br />
                <span className="muted">{x.code}</span>
              </>
            )}
          </Results>
          <Results id="tai-lieu" heading={t("search.documents")} found={r.documents}>
            {(x) => (
              <>
                <Link
                  href={`/app/${x.object_type === "task" ? "tasks" : "du-an"}/${x.object_id}?tai-lieu=${x.id}#tai-lieu`}
                >
                  {x.title}
                </Link>
                <br />
                {inProject(x.object_name)}
              </>
            )}
          </Results>
        </>
      )}
    </>
  );
}
