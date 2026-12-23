import type { Metadata } from "next";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { listMine, unreadCount } from "@/lib/notify";
import { MarkAllButton, MarkOneButton } from "@/app/components/notification-actions";
import { NotificationsView } from "@/app/components/notification-list";
import { offsetOf, pageHref, type SearchParams } from "@/app/server/page-params";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: t("notifications.title") };
const PAGE_SIZE = 20;

export default async function NotificationsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requireSession();
  const offset = offsetOf((await searchParams).offset);
  const pool = getPool();
  const [page, unread] = await Promise.all([
    listMine(pool, actor.companyId, actor.userId, { limit: PAGE_SIZE, offset }),
    unreadCount(pool, actor.companyId, actor.userId),
  ]);
  const href = (o: number) => pageHref("/app/thong-bao", {}, o);
  return (
    <NotificationsView
      items={page.items}
      unread={unread}
      markAll={<MarkAllButton />}
      markOne={(n, text) => <MarkOneButton id={n.id} text={text} />}
      prevHref={offset > 0 ? href(Math.max(0, offset - PAGE_SIZE)) : null}
      nextHref={page.next_offset === null ? null : href(page.next_offset)}
    />
  );
}
