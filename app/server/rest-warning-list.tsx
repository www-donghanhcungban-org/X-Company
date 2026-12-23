// Bảng cảnh báo nghỉ theo luật (S-AT-12) trên màn Ca làm việc và chi tiết kỳ công: chỉ nhắc, không có nút chặn (server component).
import { DataTable, Pager } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { dayLabel } from "@/app/server/week";
import { pageOfWarnings, restWarnings, restWarningText } from "@/lib/attendance/rest-warnings";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { formatNumber } from "@/lib/i18n/format";

export async function RestWarningList({
  actor,
  from,
  to,
  action,
  base,
  params,
}: {
  actor: ActorContext;
  from: string;
  to: string;
  action: "shift.manage" | "period.manage";
  base: string;
  params: SearchParams;
}) {
  const all = await restWarnings(getPool(), actor, { from, to, action });
  const page = pageOfWarnings(all, { limit: 20, offset: offsetOf(params.canh_bao) });
  return (
    <section aria-labelledby="canh-bao-nghi">
      <h2 id="canh-bao-nghi">{t("rest.heading")}</h2>
      <p className="muted">{t("rest.intro")}</p>
      {all.length > 0 && <p>{t("rest.summary", { count: formatNumber(all.length) })}</p>}
      <DataTable
        caption={t("rest.heading")}
        head={[t("shifts.date"), t("shifts.employee"), t("shifts.shift"), t("rest.problem")]}
        empty={t("rest.empty")}
      >
        {page.items.map((w) => (
          <tr key={`${w.shiftAssignmentId}:${w.code}`}>
            <td>{dayLabel(w.businessDate)}</td>
            <td>{t("shifts.employeeOption", { code: w.employeeCode, name: w.employeeName })}</td>
            <td>{w.shiftName}</td>
            <td>{restWarningText(w)}</td>
          </tr>
        ))}
      </DataTable>
      <Pager base={base} params={params} page={page} name="canh_bao" label={t("rest.pager")} />
    </section>
  );
}
