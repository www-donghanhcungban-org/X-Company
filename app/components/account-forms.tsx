// Biểu mẫu tài khoản dùng ở nhiều trang — CHỈ server component (0 KB JS), xem ui.tsx.
import { t } from "@/lib/i18n";
import { ApiForm } from "./api-form";
import { Field } from "./ui";

/** Ô xác thực lại: mật khẩu của chính người đang thao tác + mã TOTP khi đã bật. */
export function ReauthFields() {
  return (
    <>
      <Field
        name="current_password"
        label={t("account.currentPassword")}
        type="password"
        autoComplete="current-password"
        maxLength={256}
        required
      />
      <Field
        name="totp"
        label={t("account.totp")}
        hint={t("account.totpHint")}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={16}
      />
    </>
  );
}

/** Tự đổi mật khẩu: ở trang Cá nhân và ở trang buộc đổi mật khẩu tạm. */
export function OwnPasswordForm() {
  return (
    <section className="card">
      <h2 id="doi-mat-khau">{t("account.changePassword")}</h2>
      <p className="muted">{t("account.changePasswordIntro")}</p>
      <ApiForm
        action="/api/app/me/password"
        submit={t("account.changePassword")}
        success={t("account.passwordChanged")}
        labelledBy="doi-mat-khau"
        reset
      >
        <ReauthFields />
        <Field
          name="new_password"
          label={t("account.newPassword")}
          hint={t("account.newPasswordHint")}
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={256}
          required
        />
        <Field
          name="confirm_password"
          label={t("account.confirmPassword")}
          type="password"
          autoComplete="new-password"
          maxLength={256}
          required
        />
      </ApiForm>
    </section>
  );
}

/** Tạo tài khoản. `employee` có = gắn sẵn nhân viên (từ hồ sơ); không có = nhập mã nhân viên, để trống được. */
export function CreateUserForm({
  employee,
}: {
  employee?: { code: string; name: string; email: string | null };
}) {
  return (
    <section className="card">
      <h2 id="tao-tai-khoan">{t("account.create")}</h2>
      <p className="muted">{t("account.createIntro")}</p>
      <ApiForm
        action="/api/app/users"
        submit={t("account.create")}
        success={t("account.created")}
        reveal="temporary_password"
        values={employee ? { employee_code: employee.code } : undefined}
        labelledBy="tao-tai-khoan"
        reset
      >
        <Field
          name="email"
          label={t("account.email")}
          type="email"
          autoComplete="off"
          maxLength={254}
          defaultValue={employee?.email ?? undefined}
          required
        />
        <Field
          name="display_name"
          label={t("account.displayName")}
          maxLength={200}
          defaultValue={employee?.name}
          required
        />
        {!employee && (
          <Field
            name="employee_code"
            label={t("account.employeeCode")}
            hint={t("account.employeeCodeHint")}
            maxLength={50}
          />
        )}
      </ApiForm>
    </section>
  );
}
