"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { t } from "@/lib/i18n/client";
import { api } from "./api";
import { useConfirm, type ConfirmRequest } from "./confirm-dialog";
import { focusAfterUnmount } from "./focus";
import { controlFor, formToJson, setPath, type Control, type JsonObject } from "./form-json.pure";
import { useSession } from "./session-context";

type Issue = { path: string; message: string };
type Input = HTMLInputElement; // đủ cho select/textarea: chỉ dùng name, validity, dataset

export interface ApiFormProps {
  /** Đường dẫn API (POST), vd. `/api/app/approvals/leave/<id>/approve`. */
  action: string;
  /** Nhãn nút gửi (động từ). */
  submit: string;
  /** Thông điệp khi thành công (role=status). */
  success: string;
  /** Có → hỏi trước khi gửi. `reasonLabel` + `reasonField`: ô lý do bắt buộc, gửi vào trường đó của body. */
  confirm?: Omit<ConfirmRequest, "id"> & { reasonField?: string };
  /** Hằng số gửi kèm (vd. `version`); thắng ô nhập trùng tên. */
  values?: JsonObject;
  /** Đưa ô nhập về giá trị ban đầu sau khi thành công (form tạo mới). */
  reset?: boolean;
  /** Nút thường thay vì nút chính (hành động phụ trên dòng). */
  plain?: boolean;
  /** id của tiêu đề đặt tên cho form. */
  labelledBy?: string;
  /** Ô nhập, render ở server (`Field` trong ui.tsx). Không có = form một nút. */
  children?: ReactNode;
}

const inputs = (form: HTMLFormElement) => Array.from(form.elements) as Input[];

/** Gắn lỗi vào ô (chỗ chứa `[data-err]` mà Field dựng sẵn), focus ô đầu; trả thông điệp của lỗi không có ô. */
function showIssues(form: HTMLFormElement, issues: readonly Issue[]): string[] {
  const slots = new Map<string, HTMLElement>();
  for (const s of form.querySelectorAll<HTMLElement>("[data-err]")) {
    s.textContent = "";
    slots.set(s.dataset.err ?? "", s);
  }
  for (const el of inputs(form)) el.removeAttribute("aria-invalid");
  const general: string[] = [];
  for (const i of issues) {
    const name = controlFor(slots, i.path);
    const slot = name === null ? undefined : slots.get(name);
    if (!slot) general.push(i.message);
    else if (slot.textContent === "") {
      slot.textContent = i.message;
      inputs(form)
        .find((el) => el.name === name)
        ?.setAttribute("aria-invalid", "true");
    }
  }
  form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  return general;
}

/**
 * Biểu mẫu/nút hành động dùng chung cho màn hình quản lý (docs/design/ADMIN-UI.md): client DUY NHẤT, mọi chữ và ô nhập do
 * server truyền. Nút dùng aria-disabled khi đang gửi (không `disabled`) nên focus không rơi về <body>; bấm đúp chặn bằng ref.
 */
export function ApiForm(p: ApiFormProps) {
  const { csrf } = useSession();
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; err?: string }>({});
  const [refreshing, startRefresh] = useTransition();
  const sending = useRef(false);
  // Đặt khi thành công: form bị gỡ cùng dữ liệu mới (đơn đã duyệt…) → focus sang dòng chứa/dòng kế/tiêu đề trang.
  const onGone = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!refreshing) onGone.current = null; // làm mới xong mà form còn → không giật focus ở lần gỡ sau (AUD-CODE-010)
  }, [refreshing]);
  useEffect(() => () => onGone.current?.(), []);

  function fail(form: HTMLFormElement, issues: readonly Issue[], fallback: string) {
    const general = showIssues(form, issues);
    setMsg({ err: general.length > 0 ? general.join(" ") : fallback });
  }

  async function send(form: HTMLFormElement) {
    const bad = inputs(form).filter((el) => el.name !== "" && !el.validity.valid);
    if (bad.length > 0) {
      const text = (el: Input) => el.dataset[el.validity.valueMissing ? "missing" : "bad"];
      const issues = bad.map((el) => ({ path: el.name, message: text(el) ?? el.validationMessage }));
      return fail(form, issues, t("common.checkMarkedFields"));
    }
    const body = { ...formToJson(form.elements as unknown as Iterable<Control>), ...p.values };
    if (p.confirm) {
      const r = await ask(p.confirm);
      if (!r.confirmed) return;
      if (p.confirm.reasonField) setPath(body, p.confirm.reasonField, r.reason);
    }
    showIssues(form, []);
    setMsg({});
    setBusy(true);
    const r = await api("POST", p.action, { csrf, body });
    setBusy(false);
    if (!r.ok) {
      fail(form, r.fields ?? [], r.error ?? t("common.actionFailed"));
      // Form một nút: tải bản mới để bấm lại được. Form có ô nhập thì KHÔNG: phiên bản mới + nội dung cũ = ghi đè mất
      // bản của người khác.
      if (r.status === 409 && p.children === undefined) router.refresh();
      return;
    }
    setMsg({ ok: p.success });
    if (p.reset) form.reset();
    onGone.current = focusAfterUnmount(form);
    startRefresh(() => router.refresh());
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    await send(e.currentTarget);
    sending.current = false;
  }

  return (
    <>
      <form method="post" noValidate className="api-form" aria-labelledby={p.labelledBy} onSubmit={onSubmit}>
        {p.children}
        <button
          type="submit"
          className={p.plain ? "btn" : "btn btn-primary"}
          aria-disabled={busy}
          aria-busy={busy}
        >
          {p.submit}
        </button>
        <p role="status" className="ok">
          {msg.ok}
        </p>
        {msg.err && (
          <p role="alert" className="err">
            {msg.err}
          </p>
        )}
      </form>
      {p.confirm && dialog}
    </>
  );
}
