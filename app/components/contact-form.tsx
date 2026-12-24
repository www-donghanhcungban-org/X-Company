"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { t } from "@/lib/i18n/client-site";
import { API_FETCH_TIMEOUT_MS } from "@/lib/nen/timeouts";
import { focusOnMount } from "./focus";
import {
  FieldError,
  fieldA11y,
  useFocusFirstInvalid,
  SubmitButton,
  textOrNull,
  type FieldErrors,
} from "./form-parts";
import { intakeResult, invalidInput, type IntakeState } from "./intake-form";

/**
 * Nguồn của yêu cầu: đường dẫn trang + CHỈ các tham số utm_* (F-003). Tham số khác (fbclid, gclid, email…) không cần cho
 * nguồn, thường rất dài hoặc chứa dữ liệu cá nhân nên không gửi đi; trần độ dài do schema cắt ở server.
 */
export function inquirySource(pathname: string, search: string): string {
  const utm = [...new URLSearchParams(search)].filter(([k]) => k.toLowerCase().startsWith("utm_"));
  const query = new URLSearchParams(utm).toString();
  return query === "" ? pathname : `${pathname}?${query}`;
}

export type ContactState = IntakeState;

/** Ô nhập thật của form; lỗi ở trường khác (vd. submission_id) chỉ hiện ở thông báo chung. */
const INPUTS: ReadonlySet<string> = new Set(["name", "email", "phone", "message", "consent"]);

/** Phản hồi của POST /api/public/inquiries → trạng thái form. */
export const contactResult = (status: number, text: string): ContactState =>
  intakeResult(status, text, INPUTS);

/** Thân gửi đi từ các ô của biểu mẫu; ô dịch vụ bỏ trống (hoặc trang không có ô này) = null. */
export const contactPayload = (f: FormData, meta: Record<string, unknown>) => ({
  ...meta,
  name: f.get("name"),
  email: textOrNull(f.get("email")),
  phone: textOrNull(f.get("phone")),
  message: f.get("message"),
  service: textOrNull(f.get("service")),
  consent: f.get("consent") === "on",
  website: textOrNull(f.get("website")) ?? "",
});

/** Biểu mẫu liên hệ (SPEC-website-cms): submission_id sinh khi mở form → gửi lại không tạo hồ sơ trùng.
 *  `children`: ô chọn dịch vụ do trang dựng ở máy chủ (service-field.tsx), không tốn JS. */
export function ContactForm({ children }: { children?: ReactNode }) {
  const base = useId();
  const [state, setState] = useState<ContactState>({ kind: "idle" });
  const focusFirstInvalid = useFocusFirstInvalid();
  const submissionId = useRef<string>("");
  const openedAt = useRef<number>(0);
  useEffect(() => {
    submissionId.current = crypto.randomUUID();
    openedAt.current = Date.now();
  }, []);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const payload = contactPayload(new FormData(form), {
      submission_id: submissionId.current,
      elapsed_ms: Date.now() - openedAt.current,
      source: inquirySource(window.location.pathname, window.location.search),
    });
    // Cùng schema với server (lib/inquiry/schema.pure.ts): sai thì báo theo ô, không gửi. Nạp động lúc gửi để zod
    // không vào JS tải đầu của trang công khai (FE-PERF-004); nạp lỗi (mất mạng) → bỏ kiểm phía client, server vẫn kiểm.
    const schema = await import("@/lib/inquiry/schema.pure").then((m) => m.InquiryInput).catch(() => null);
    const parsed = schema?.safeParse(payload);
    if (parsed && !parsed.success) {
      setState(invalidInput(parsed.error.issues, INPUTS));
      focusFirstInvalid(form);
      return;
    }
    setState({ kind: "sending" });
    try {
      const res = await fetch("/api/public/inquiries", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(API_FETCH_TIMEOUT_MS),
        body: JSON.stringify(payload),
      });
      const next = contactResult(res.status, await res.text());
      setState(next);
      if (next.kind === "error") focusFirstInvalid(form);
    } catch {
      setState({
        kind: "error",
        message: t("contact.offline"),
        fields: {},
      });
    }
  }

  return (
    <ContactFormView base={base} state={state} onSubmit={onSubmit}>
      {children}
    </ContactFormView>
  );
}

/** Phần hiển thị thuần (test được bằng renderToStaticMarkup — FE-TEST-001). */
export function ContactFormView({
  base,
  state,
  onSubmit,
  children,
}: {
  base: string;
  state: ContactState;
  onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
  children?: ReactNode;
}) {
  const id = (n: string) => `${base}-${n}`;
  if (state.kind === "done") {
    return (
      <p role="status" ref={focusOnMount}>
        {t("contact.thanksPrefix")}
        <strong>{state.code}</strong>
        {t("contact.thanksSuffix")}
      </p>
    );
  }
  const err = state.kind === "error" ? state : null;
  const errors: FieldErrors = err?.fields ?? {};
  const sending = state.kind === "sending";
  return (
    <form
      method="post"
      onSubmit={onSubmit}
      noValidate
      aria-describedby={err ? `${base}-form-error` : undefined}
      className="contact-form"
    >
      <h2>{t("contact.heading")}</h2>
      {err && (
        <p id={`${base}-form-error`} role="alert" className="form-error">
          {err.message}
        </p>
      )}
      <p>
        <label htmlFor={id("name")}>{t("contact.name")}</label>
        <br />
        <input
          id={id("name")}
          name="name"
          required
          maxLength={120}
          autoComplete="name"
          {...fieldA11y(base, "name", errors)}
        />
        <FieldError base={base} name="name" errors={errors} />
      </p>
      <p>
        <label htmlFor={id("email")}>{t("contact.email")}</label>
        <br />
        <input
          id={id("email")}
          name="email"
          type="email"
          maxLength={254}
          autoComplete="email"
          {...fieldA11y(base, "email", errors)}
        />
        <FieldError base={base} name="email" errors={errors} />
      </p>
      <p>
        <label htmlFor={id("phone")}>{t("contact.phone")}</label>
        <br />
        <input
          id={id("phone")}
          name="phone"
          type="tel"
          maxLength={20}
          autoComplete="tel"
          {...fieldA11y(base, "phone", errors, id("phone-hint"))}
        />
        <FieldError base={base} name="phone" errors={errors} />
        <br />
        <small id={id("phone-hint")} className="muted">
          {t("contact.phoneHint")}
        </small>
      </p>
      {children}
      <p>
        <label htmlFor={id("message")}>{t("contact.message")}</label>
        <br />
        <textarea
          id={id("message")}
          name="message"
          required
          maxLength={4000}
          rows={6}
          {...fieldA11y(base, "message", errors)}
        />
        <FieldError base={base} name="message" errors={errors} />
      </p>
      <p className="hp" aria-hidden="true">
        <label htmlFor={id("hp")}>{t("contact.honeypot")}</label>
        <input id={id("hp")} name="website" tabIndex={-1} autoComplete="off" />
      </p>
      <p>
        <input
          id={id("consent")}
          name="consent"
          type="checkbox"
          required
          {...fieldA11y(base, "consent", errors)}
        />{" "}
        <label htmlFor={id("consent")}>
          {t("contact.consent")}
          <Link href="/chinh-sach-du-lieu">{t("contact.consentLink")}</Link>.
        </label>
        <FieldError base={base} name="consent" errors={errors} />
      </p>
      <SubmitButton busy={sending} busyText={t("contact.submitting")}>
        {t("contact.submit")}
      </SubmitButton>
    </form>
  );
}
