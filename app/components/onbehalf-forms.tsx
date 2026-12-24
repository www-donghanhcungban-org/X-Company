// Tạo hộ đơn cho nhân viên trong phạm vi duyệt (S-AT-64), ở trang Phê duyệt. Server component: chỉ dùng ApiForm, không thêm JS.
// Người tạo không duyệt được đơn mình tạo; làm thêm còn chờ chính nhân viên đồng ý ở Đơn của tôi.
import { ApiForm } from "@/app/components/api-form";
import { KIND_LABEL } from "@/app/components/labels";
import { TripFields } from "@/app/components/trip-form";
import { EmptyState, Field, Pager, type Option } from "@/app/components/ui";
import { offsetOf, type SearchParams } from "@/app/server/page-params";
import { listLeaveTypes } from "@/lib/attendance/leave-admin";
import { adjustableEmployees } from "@/lib/attendance/scope";
import { shiftEmployees } from "@/lib/attendance/shifts";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";
import { MAX_PAGE } from "@/lib/nen/pagination";
import { localDate } from "@/lib/nen/time";

/** Tham số trang của danh sách nhân viên trên URL. */
const PAGE_PARAM = "nv";
const ADJUST_PAGE_PARAM = "sc";
const REASON_MAX = 1000;

export async function OnBehalfForms({ actor, params }: { actor: ActorContext; params: SearchParams }) {
  const pool = getPool();
  const [people, adjustable, types] = await Promise.all([
    shiftEmployees(
      pool,
      actor,
      localDate(new Date()),
      { limit: 200, offset: offsetOf(params[PAGE_PARAM]) },
      "attendance.approve",
    ),
    adjustableEmployees(pool, actor, { limit: 200, offset: offsetOf(params[ADJUST_PAGE_PARAM]) }),
    listLeaveTypes(pool, actor.companyId, MAX_PAGE, true),
  ]);
  const choose: Option = { value: "", label: t("onBehalf.choose") };
  const everyone = people.items.map((e) => ({
    value: e.id,
    label: t("shifts.employeeOption", { code: e.code, name: e.fullName }),
  }));
  const employees = [choose, ...everyone.filter((e) => e.value !== actor.employeeId)];
  const adjustees = adjustable.items
    .filter((e) => e.id !== actor.employeeId)
    .map((e) => {
      const person = t("shifts.employeeOption", { code: e.code, name: e.fullName });
      return { value: e.id, label: e.ended ? t("onBehalf.adjustment.ended", { person }) : person };
    });
  // Hàm, không phải một phần tử dùng chung: dùng chung thì bốn biểu mẫu trùng id và nhãn chỉ gắn với ô đầu tiên.
  const who = () => <Field name="employee_id" label={t("onBehalf.employee")} options={employees} required />;
  const shared = { success: t("onBehalf.sent"), reset: true };
  return (
    <section aria-labelledby="tao-ho">
      <h2 id="tao-ho">{t("onBehalf.title")}</h2>
      <p>{t("onBehalf.intro")}</p>
      {employees.length === 1 && adjustees.length === 0 ? (
        <EmptyState>{t("onBehalf.empty")}</EmptyState>
      ) : (
        <>
          <details>
            <summary>{t("onBehalf.adjustment.title")}</summary>
            <ApiForm
              {...shared}
              action="/api/app/adjustments"
              submit={t("onBehalf.adjustment.submit")}
              values={{ action: "add_event" }}
            >
              <Field
                name="employee_id"
                label={t("onBehalf.employee")}
                hint={t("onBehalf.adjustment.employeeHint")}
                options={[choose, ...adjustees]}
                required
              />
              <Field
                name="new_kind"
                label={t("onBehalf.adjustment.kind")}
                options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))}
                required
              />
              <Field name="new_at" label={t("onBehalf.adjustment.at")} type="datetime-local" required />
              <Field
                name="reason"
                label={t("onBehalf.adjustment.reason")}
                rows={2}
                maxLength={REASON_MAX}
                required
              />
            </ApiForm>
            <Pager
              base="/app/approvals"
              params={params}
              page={adjustable}
              name={ADJUST_PAGE_PARAM}
              label={t("onBehalf.adjustment.pager")}
            />
          </details>
          <details>
            <summary>{t("onBehalf.leave.title")}</summary>
            {types.items.length === 0 ? (
              <EmptyState>{t("onBehalf.leave.noType")}</EmptyState>
            ) : (
              <ApiForm {...shared} action="/api/app/leave-requests" submit={t("onBehalf.leave.submit")}>
                {who()}
                <Field
                  name="leave_type_id"
                  label={t("onBehalf.leave.type")}
                  options={types.items.map((x) => ({ value: x.id, label: x.name }))}
                  required
                />
                <Field name="start_at" label={t("onBehalf.leave.from")} type="datetime-local" required />
                <Field name="end_at" label={t("onBehalf.leave.to")} type="datetime-local" required />
                <Field name="minutes" label={t("onBehalf.leave.minutes")} type="number" min={1} required />
                <Field name="reason" label={t("onBehalf.leave.reason")} rows={2} maxLength={REASON_MAX} />
              </ApiForm>
            )}
          </details>
          <details>
            <summary>{t("onBehalf.ot.title")}</summary>
            <ApiForm
              {...shared}
              action="/api/app/ot-requests"
              submit={t("onBehalf.ot.submit")}
              success={t("onBehalf.ot.sent")}
              values={{ consent: false }}
            >
              {who()}
              <Field name="business_date" label={t("onBehalf.ot.date")} type="date" required />
              <Field
                name="minutes"
                label={t("onBehalf.ot.minutes")}
                type="number"
                min={1}
                max={720}
                required
              />
              <Field name="reason" label={t("onBehalf.ot.reason")} rows={2} maxLength={REASON_MAX} required />
              <Field
                name="exception_basis"
                label={t("onBehalf.ot.basis")}
                hint={t("onBehalf.ot.basisHint")}
                rows={2}
                maxLength={REASON_MAX}
              />
            </ApiForm>
          </details>
          <details>
            <summary>{t("onBehalf.trip.title")}</summary>
            <ApiForm {...shared} action="/api/app/trip-requests" submit={t("onBehalf.trip.submit")}>
              {who()}
              <TripFields responsibles={everyone} />
            </ApiForm>
          </details>
          <Pager
            base="/app/approvals"
            params={params}
            page={people}
            name={PAGE_PARAM}
            label={t("onBehalf.pager")}
          />
        </>
      )}
    </section>
  );
}
