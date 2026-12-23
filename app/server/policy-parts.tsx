// Khối chung của hai trang chính sách có ngày hiệu lực: chấm công và hạn mức làm thêm (server component).
import { DataTable, Pager, StatusBadge } from "@/app/components/ui";
import type { SearchParams } from "@/app/server/page-params";
import type { PolicyState } from "@/lib/attendance/policy";
import { t } from "@/lib/i18n";
import { EMPTY } from "@/lib/i18n/format";
import type { Page } from "@/lib/nen/pagination";

const STATE: Record<PolicyState, { label: string; tone?: "ok" | "warn" }> = {
  upcoming: { label: t("policy.stateUpcoming"), tone: "warn" },
  current: { label: t("policy.stateCurrent"), tone: "ok" },
  past: { label: t("policy.statePast") },
};

export type Level = readonly [label: string, value: string];

export function Levels({ items }: { items: readonly Level[] }) {
  return (
    <ul className="list">
      {items.map(([label, value]) => (
        <li key={label}>{t("policy.pair", { label, value })}</li>
      ))}
    </ul>
  );
}

/** Lịch các phiên bản, mốc muộn nhất trước. */
export function PolicyHistory({
  base,
  params,
  page,
}: {
  base: string;
  params: SearchParams;
  page: Page<{
    id: string;
    from: string;
    levels: readonly Level[];
    source: string | null;
    state: PolicyState;
  }>;
}) {
  return (
    <>
      <h2>{t("policy.history")}</h2>
      <DataTable
        caption={t("policy.history")}
        head={[t("policy.from"), t("policy.state"), t("policy.values"), t("policy.source")]}
        empty={t("policy.empty")}
      >
        {page.items.map((v) => (
          <tr key={v.id}>
            <td>{v.from}</td>
            <td>
              <StatusBadge tone={STATE[v.state].tone}>{STATE[v.state].label}</StatusBadge>
            </td>
            <td>
              <Levels items={v.levels} />
            </td>
            <td>{v.source ?? EMPTY}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={base} params={params} page={page} />
    </>
  );
}
