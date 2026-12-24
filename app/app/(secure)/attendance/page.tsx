import type { Metadata } from "next";
import Link from "next/link";
import { ApiForm } from "@/app/components/api-form";
import { reviewReasonText } from "@/lib/attendance/labels";
import { requestText } from "@/app/server/request-text";
import { requireSession } from "@/app/server/session";
import { getPool } from "@/lib/db";
import { EVENT_STATUS, KIND_LABEL } from "@/app/components/labels";
import { formatDateTime } from "@/lib/i18n/format";
import { t } from "@/lib/i18n";
import { RequestForms } from "@/app/components/request-forms";
import { TripForm } from "@/app/components/trip-form";

export const metadata: Metadata = { title: t("attendance.title") };

export default async function AttendancePage() {
  const { actor, shared } = await requireSession();
  const pool = getPool();
  const events = actor.employeeId
    ? (
        await pool.query<{
          id: string;
          kind: string;
          device_time: Date;
          status: string;
          review_reason: string | null;
          voiding: boolean;
        }>(
          `SELECT id, kind, device_time, status, review_reason,
                  EXISTS (SELECT 1 FROM attendance_adjustment j WHERE j.target_event_id = e.id
                    AND j.company_id = e.company_id AND j.status = 'pending') AS voiding
           FROM attendance_event e WHERE employee_id = $1 AND device_time >= now() - interval '14 days' AND voided_by_adjustment_id IS NULL
           ORDER BY device_time DESC LIMIT 100`,
          [actor.employeeId],
        )
      ).rows
    : [];
  const types = (
    await pool.query<{ id: string; name: string }>(
      "SELECT id, name FROM leave_type WHERE company_id = $1 AND active ORDER BY name",
      [actor.companyId],
    )
  ).rows;
  return (
    <>
      <h1>{t("attendance.title")}</h1>
      <p className="row">
        <Link className="btn" href="/app/don-cua-toi">
          {t("today.myRequests")}
        </Link>
        <Link className="btn" href="/app/ca-cua-toi">
          {t("today.myShifts")}
        </Link>
      </p>
      <section className="card" aria-labelledby="lich-su">
        <h2 id="lich-su">{t("attendance.historyHeading")}</h2>
        {events.length === 0 ? (
          <p className="muted">{t("attendance.historyEmpty")}</p>
        ) : (
          <ul className="list">
            {events.map((e) => (
              <li key={e.id}>
                {KIND_LABEL[e.kind] ?? e.kind} · {formatDateTime(e.device_time)} ·{" "}
                <span className={`badge ${EVENT_STATUS[e.status]?.cls ?? ""}`}>
                  {EVENT_STATUS[e.status]?.label ?? e.status}
                </span>
                {e.review_reason && <span className="muted"> ({reviewReasonText(e.review_reason)})</span>}
                {e.voiding ? (
                  <>
                    {" · "}
                    <span className="badge warn">{t("attendance.voidPending")}</span>
                  </>
                ) : (
                  <div className="row row-actions">
                    <ApiForm
                      action="/api/app/adjustments"
                      submit={t("attendance.voidEvent")}
                      success={t("attendance.voidSent")}
                      values={{ action: "void_event", target_event_id: e.id }}
                      plain
                      confirm={{
                        title: t("attendance.voidTitle"),
                        object: t("attendance.voidObject", {
                          kind: KIND_LABEL[e.kind] ?? e.kind,
                          time: formatDateTime(e.device_time),
                        }),
                        consequence: t("attendance.voidConsequence"),
                        confirmLabel: t("attendance.voidConfirm"),
                        cancelLabel: t("attendance.voidCancel"),
                        reasonLabel: t("attendance.voidReason"),
                        reasonField: "reason",
                      }}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      {/* Đơn công tác không giữ nháp nên đứng trước câu nói về nháp. */}
      <TripForm actor={actor} />
      {!shared && <p className="muted">{t("attendance.draftNotice")}</p>}
      <RequestForms leaveTypes={types} text={requestText()} />
    </>
  );
}
