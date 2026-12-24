// Biểu mẫu công tác, làm từ xa (S-AT-65). Server component: chỉ dùng ApiForm, không thêm JS.
import { ApiForm } from "@/app/components/api-form";
import { EmptyState, Field, type Option } from "@/app/components/ui";
import { tripResponsibles, TRIP_KINDS, type TripKind } from "@/lib/attendance/trips";
import type { ActorContext } from "@/lib/authz";
import { getPool } from "@/lib/db";
import { t } from "@/lib/i18n";

export const TRIP_KIND_LABEL: Record<TripKind, string> = {
  business_trip: t("trips.kind.business_trip"),
  remote: t("trips.kind.remote"),
};

/** Ô nhập chung của đơn tự gửi và đơn tạo hộ. */
export function TripFields({ responsibles }: { responsibles: readonly Option[] }) {
  return (
    <>
      <Field
        name="kind"
        label={t("trips.kindLabel")}
        options={TRIP_KINDS.map((k) => ({ value: k, label: TRIP_KIND_LABEL[k] }))}
        required
      />
      <Field name="start_date" label={t("trips.from")} type="date" required />
      <Field name="end_date" label={t("trips.to")} type="date" hint={t("trips.toHint")} required />
      <Field
        name="responsible_employee_id"
        label={t("trips.responsible")}
        hint={t("trips.responsibleHint")}
        options={[{ value: "", label: t("onBehalf.choose") }, ...responsibles]}
        required
      />
      <Field name="reason" label={t("trips.reason")} rows={2} maxLength={1000} required />
    </>
  );
}

/** Đơn của chính mình, ở trang Chấm công. */
export async function TripForm({ actor }: { actor: ActorContext }) {
  if (!actor.employeeId) return null;
  const people = await tripResponsibles(getPool(), actor);
  return (
    <section className="card" aria-labelledby="cong-tac">
      <h2 id="cong-tac">{t("trips.title")}</h2>
      <p>{t("trips.intro")}</p>
      {people.length === 0 ? (
        <EmptyState>{t("trips.noResponsible")}</EmptyState>
      ) : (
        <ApiForm
          action="/api/app/trip-requests"
          submit={t("trips.submit")}
          success={t("trips.sent")}
          labelledBy="cong-tac"
          reset
        >
          <TripFields
            responsibles={people.map((e) => ({
              value: e.id,
              label: t("shifts.employeeOption", { code: e.code, name: e.fullName }),
            }))}
          />
        </ApiForm>
      )}
    </section>
  );
}
