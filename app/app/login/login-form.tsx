"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api } from "@/app/components/api";
import { DEVICE_KEY, dropExpired, type Drafts } from "@/lib/offline/drafts.pure";
import {
  codeOrNull,
  isMfaChallenge,
  MfaStepView,
  mfaFailure,
  withWait,
  type MfaChallenge,
  type MfaText,
} from "./mfa-step";

/**
 * Vào app bằng điều hướng CỨNG: bỏ Router Cache trong bộ nhớ của phiên trước trên cùng tab (giao-dien-1). Quét QR khi chưa đăng
 * nhập: trình duyệt giữ fragment `#qr=…` qua chuyển hướng tới đây → trả về trang xác nhận chấm công.
 */
const enterApp = () => {
  const { hash } = window.location;
  window.location.replace(hash.startsWith("#qr=") ? `/app/cham-qr${hash}` : "/app/today");
};

/** Chữ của bước mật khẩu, dịch ở server (login/page.tsx) như `MfaText`. */
export interface LoginText {
  email: string;
  password: string;
  submit: string;
  submitting: string;
  failed: string;
}

/** Đăng nhập hai bước (AUD-SEC-002): mật khẩu → (nếu vai trò cần) mã TOTP / đăng ký lần đầu → /app/today. */
export function LoginForm({
  text,
  mfaText,
  sharedText,
}: {
  text: LoginText;
  mfaText: MfaText;
  sharedText: { label: string; hint: string };
}) {
  const ids = { email: useId(), pw: useId(), mfa: useId(), hint: useId() };
  // Đọc từ form lúc gửi như email/mật khẩu (ô không điều khiển): tích trước khi trang hydrate xong vẫn được tính.
  const [shared, setShared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<MfaChallenge | null>(null);
  const [codeError, setCodeError] = useState<{ message: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [backTick, setBackTick] = useState(0);
  const codeRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  // Người trước hết phiên mà không đăng xuất: nháp đơn quá hạn của họ không nằm lại chờ có người đăng nhập (S-PWA-10).
  useEffect(() => {
    try {
      const m = JSON.parse(localStorage.getItem(DEVICE_KEY) ?? "null") as { drafts?: Drafts } | null;
      if (m) localStorage.setItem(DEVICE_KEY, JSON.stringify(dropExpired(m, Date.now())));
    } catch {
      // Dấu hỏng hoặc trình duyệt chặn localStorage: không có nháp nào đọc được.
    }
  }, []);
  // Focus theo bước: vào bước mã / mã bị từ chối → ô mã (chọn sẵn để gõ lại); quay lại → ô email.
  useEffect(() => {
    if (!step) return;
    codeRef.current?.focus();
    codeRef.current?.select();
  }, [step, codeError]);
  useEffect(() => {
    if (backTick > 0) emailRef.current?.focus();
  }, [backTick]);

  function backToPassword(message: string | null) {
    setStep(null);
    setCodeError(null);
    setCopied(false);
    setError(message);
    setBackTick((n) => n + 1);
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const sharedNow = f.has("shared");
    setEmail(String(f.get("email") ?? ""));
    setShared(sharedNow); // dùng lại ở bước mã và khi quay lại
    setBusy(true);
    setError(null);
    const r = await api("POST", "/api/app/auth/login", {
      body: { email: f.get("email"), password: f.get("password"), shared: sharedNow },
    });
    if (r.ok && !isMfaChallenge(r.data)) return enterApp(); // nút vẫn khoá tới khi trang mới mở
    setBusy(false);
    if (r.ok && isMfaChallenge(r.data)) setStep(r.data);
    else setError(withWait(r.error ?? text.failed, mfaText.wait, r.retryAfter));
  }

  async function onCode(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!step) return;
    const code = codeOrNull(new FormData(e.currentTarget).get("code"));
    if (code === null) {
      setCodeError({ message: mfaText.badFormat });
      return;
    }
    setBusy(true);
    setCodeError(null);
    const r = await api("POST", "/api/app/auth/mfa", {
      body: { challenge: step.challenge, code, shared },
    });
    if (r.ok) return enterApp();
    setBusy(false);
    const fail = mfaFailure(r, text.failed, mfaText.wait);
    if (fail.kind === "restart") backToPassword(fail.message);
    else setCodeError({ message: fail.message });
  }

  if (step) {
    const secret = step.secret;
    const canCopy = secret !== undefined && typeof navigator !== "undefined" && "clipboard" in navigator;
    return (
      <MfaStepView
        base={ids.mfa}
        text={mfaText}
        step={step}
        error={codeError?.message ?? null}
        busy={busy}
        copied={copied}
        codeRef={codeRef}
        onSubmit={onCode}
        onBack={() => backToPassword(null)}
        {...(canCopy
          ? {
              onCopy: () =>
                void navigator.clipboard.writeText(secret).then(
                  () => setCopied(true),
                  () => undefined,
                ),
            }
          : {})}
      />
    );
  }

  return (
    <form
      method="post"
      onSubmit={onSubmit}
      className="card"
      aria-describedby={error ? "login-error" : undefined}
    >
      {error && (
        <p id="login-error" role="alert" className="err">
          {error}
        </p>
      )}
      <label className="field" htmlFor={ids.email}>
        {text.email}
        <input
          ref={emailRef}
          id={ids.email}
          name="email"
          type="email"
          autoComplete="username"
          defaultValue={email}
          required
        />
      </label>
      <label className="field" htmlFor={ids.pw}>
        {text.password}
        <input id={ids.pw} name="password" type="password" autoComplete="current-password" required />
      </label>
      <div className="field check">
        <label>
          <input type="checkbox" name="shared" defaultChecked={shared} aria-describedby={ids.hint} />
          {sharedText.label}
        </label>
        <p id={ids.hint} className="muted">
          {sharedText.hint}
        </p>
      </div>
      <button className="btn btn-primary btn-big" type="submit" disabled={busy}>
        {busy ? text.submitting : text.submit}
      </button>
    </form>
  );
}
