// Bảng công của một nhân viên trong một kỳ: dòng công, ngoại lệ, lần xác nhận gần nhất. Dùng ở Bảng công của tôi và ở chi tiết kỳ công
// khi quản lý xem trước lúc xác nhận (server component).
import { DataTable, StatusBadge } from "@/app/components/ui";
import { EXCEPTION_KIND, REVIEW_STATE } from "@/app/server/period-labels";
import { dayLabel } from "@/app/server/week";
import type { Mark } from "@/lib/attendance/confirmations";
import type { Sheet, SheetLine } from "@/lib/attendance/period-confirm";
import { durationText } from "@/lib/attendance/rest-warnings";
import { t } from "@/lib/i18n";
import { EMPTY, formatDate, formatDateTime } from "@/lib/i18n/format";

/** Tên tình trạng của dòng: ca vắng ở ngày lễ là Nghỉ lễ, ca vắng có đơn phép đã duyệt là Nghỉ phép. */
function lineStatus(l: SheetLine): string {
  switch (l.status) {
    case "ok":
      return l.dayType === "holiday" ? t("sheet.line.okHoliday") : t("sheet.line.ok");
    case "incomplete":
      if (l.missing === null) return t("sheet.line.incomplete");
      return l.missing === "checkin" ? t("period.kind.MISSING_CHECKIN") : t("period.kind.MISSING_CHECKOUT");
    case "absent":
      if (l.dayType === "holiday") return t("sheet.line.holiday");
      return l.leaveMinutes > 0 ? t("sheet.line.leave") : t("sheet.line.absent");
    case "leave_only":
      return t("sheet.line.leave");
    case "ot_only":
      return t("sheet.line.ot");
  }
}

const time = (minutes: number | null) => (minutes === null ? EMPTY : durationText(minutes));

export function SheetTables({ sheet }: { sheet: Sheet }) {
  return (
    <>
      <DataTable
        caption={t("sheet.linesCaption")}
        head={[
          t("period.date"),
          t("shifts.shift"),
          t("sheet.status"),
          t("sheet.present"),
          t("sheet.break"),
          t("sheet.late"),
          t("sheet.early"),
          t("sheet.ot"),
          t("sheet.leave"),
        ]}
        empty={t("sheet.empty")}
      >
        {sheet.lines.map((l) => (
          <tr key={l.key}>
            <td>{dayLabel(l.date)}</td>
            <td>{l.shiftName ?? EMPTY}</td>
            <td>{lineStatus(l)}</td>
            <td>{time(l.presentMinutes)}</td>
            <td>{time(l.breakMinutes)}</td>
            <td>{time(l.lateMinutes)}</td>
            <td>{time(l.earlyMinutes)}</td>
            <td>{time(l.otApprovedMinutes)}</td>
            <td>{time(l.leaveMinutes)}</td>
          </tr>
        ))}
      </DataTable>
      {sheet.exceptions.length > 0 && (
        <>
          <h3 id="can-xu-ly">{t("sheet.exceptions")}</h3>
          <ul className="list" aria-labelledby="can-xu-ly">
            {sheet.exceptions.map((e) => (
              <li key={e.ref}>
                {t("sheet.exception", { date: formatDate(e.date), problem: EXCEPTION_KIND[e.kind] })}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

const markText = (m: Mark, who: "employee" | "manager") => {
  const p = { time: formatDateTime(m.at) };
  if (who === "employee")
    return m.decision === "confirmed" ? t("sheet.employeeConfirmed", p) : t("sheet.employeeDisputed", p);
  return m.decision === "confirmed" ? t("sheet.managerConfirmed", p) : t("sheet.managerDisputed", p);
};

/** Tình trạng đối chiếu và nội dung hai bên đã ghi. */
export function ReviewSummary({ review }: { review: NonNullable<Sheet["review"]> }) {
  const s = REVIEW_STATE[review.state];
  return (
    <>
      <p>
        {t("sheet.stateLabel")} <StatusBadge tone={s.tone}>{s.label}</StatusBadge>
      </p>
      {(["employee", "manager"] as const).map((who) => {
        const m = review[who];
        return (
          m && (
            <div key={who}>
              <p className="muted">
                {markText(m, who)}
                {who === "manager" && review.managerState === "stale" && ` ${t("sheet.managerStale")}`}
              </p>
              {m.note && <p className="pre">{m.note}</p>}
            </div>
          )
        );
      })}
    </>
  );
}
