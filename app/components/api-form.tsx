"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { t } from "@/lib/i18n/client-app";
import { api } from "./api";
import { useConfirm, type ConfirmRequest } from "./confirm-dialog";
import { focusAfterUnmount, useRestoreFocus } from "./focus";
import { controlFor, formToJson, setPath, type Control, type JsonObject } from "./form-json.pure";
import { useSession } from "./session-context";

type Issue = { path: string; message: string };
type Input = HTMLInputElement; // đủ cho select/textarea: chỉ dùng name, validity, dataset

export interface ApiFormProps {
  /** Đường dẫn API (POST), vd. `/api/app/approvals/leave/<id>/approve`. */
  action: string;
  /** Nhãn nút gửi (động từ). Bỏ trống khi hết thứ để gửi: nút biến mất, câu thành công của lần gửi cuối còn đó. */
  submit?: string;
  /** Thông điệp khi thành công (role=status). */
  success: string;
  /** Có → hỏi trước khi gửi. `reasonLabel` + `reasonField`: ô lý do bắt buộc, gửi vào trường đó của body. */
  /** `dateField`: tên ô ngày; hộp thoại nối ngày đã chọn (dd/mm/yyyy) vào sau `object`. */
  confirm?: Omit<ConfirmRequest, "id"> & { reasonField?: string; dateField?: string };
  /** Hằng số gửi kèm (vd. `version`); thắng ô nhập trùng tên. Form có ô nhập gửi bản đi cùng nội dung đang hiện (`Fields`). */
  values?: JsonObject;
  /**
   * Phiên bản của bản ghi đang sửa: đổi (form khác trên trang vừa lưu) → dựng lại ô nhập cùng `values` mới, câu thành công còn
   * nguyên. Đừng đặt `key` theo phiên bản: cả form bị gỡ, mất luôn câu "Đã lưu".
   */
  version?: string | number;
  /** Xoá trắng ngay khi thành công, không đợi tải lại xong (form tạo mới). */
  reset?: boolean;
  /**
   * Tên trường của phản hồi chỉ hiện MỘT lần (mật khẩu tạm): nối vào sau `success` và KHÔNG làm mới trang (làm mới có thể gỡ
   * form cùng giá trị đang hiện; nơi khác làm mới thì `KeepRevealed` giữ). Không có (bản phát lại) → "—".
   */
  reveal?: string;
  /** Tên trường chuỗi của phản hồi nối sau `success` (vd. câu cảnh báo). Khác `reveal`: trang vẫn làm mới, lần gửi sau thì mất. */
  note?: string;
  /** Nút thường thay vì nút chính (hành động phụ trên dòng). */
  plain?: boolean;
  /** id của tiêu đề đặt tên cho form. */
  labelledBy?: string;
  /** Ô nhập, render ở server (`Field` trong ui.tsx). Không có = form một nút. */
  children?: ReactNode;
}

const inputs = (form: HTMLFormElement) => Array.from(form.elements) as Input[];

/**
 * Ô thiếu/sai theo ràng buộc HTML. "Trống" cùng định nghĩa với formToJson: chỉ có khoảng trắng cũng là thiếu. HTML không có
 * ràng buộc "ít nhất một ô tích" nên nhóm bắt buộc khai qua `<fieldset data-required="<tên>">` (Field dựng sẵn).
 */
function problems(form: HTMLFormElement): Issue[] {
  const out: Issue[] = [];
  for (const el of inputs(form)) {
    const group = el.dataset.required;
    const missing =
      group !== undefined
        ? el.querySelector(":checked") === null
        : el.validity.valueMissing || (el.required && el.willValidate && el.value.trim() === "");
    const path = group ?? el.name;
    if (path !== "" && (missing || !el.validity.valid))
      out.push({ path, message: el.dataset[missing ? "missing" : "bad"] ?? el.validationMessage });
  }
  return out;
}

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
 * Ô nhập cùng `values` của đúng lần render đã dựng chúng. Ô không điều khiển giữ nội dung cũ khi trang được làm mới từ nơi
 * khác, nên phiên bản gửi đi cũng phải là bản cũ: phiên bản mới + nội dung cũ = ghi đè mất bản của người khác, không có 409.
 */
function Fields(p: {
  values?: JsonObject;
  shownRef: RefObject<JsonObject | undefined>;
  children: ReactNode;
}) {
  const [values] = useState(p.values);
  const { shownRef } = p;
  useEffect(() => {
    shownRef.current = values;
  }, [shownRef, values]);
  return p.children;
}

const Hold = createContext(() => {});
/**
 * Bọc form có `reveal` mà trang gỡ đi theo dữ liệu mới: từ lúc gửi, form ở lại cùng giá trị đang hiện tới khi rời trang. Gửi
 * lỗi cũng không thả: trang có thể đã làm mới, thả là form biến mất cùng câu lỗi.
 */
export function KeepRevealed({ children }: { children: ReactNode }) {
  const [held, setHeld] = useState<ReactNode>(null);
  return <Hold value={() => setHeld(held ?? children)}>{held ?? children}</Hold>;
}

/** Đổi `action` (bản ghi khác ở cùng chỗ trên trang) → dựng form mới, không mang nội dung của bản ghi cũ sang. */
export function ApiForm(p: ApiFormProps) {
  return <Form key={p.action} {...p} />;
}

/**
 * Biểu mẫu/nút hành động dùng chung cho màn hình quản lý (docs/design/ADMIN-UI.md): client DUY NHẤT, mọi chữ và ô nhập do
 * server truyền. Nút dùng aria-disabled khi đang gửi (không `disabled`) nên focus không rơi về <body>; bấm đúp chặn bằng ref.
 */
function Form(p: ApiFormProps) {
  const { csrf } = useSession();
  const hold = useContext(Hold);
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok?: string; err?: string; stale?: boolean }>({});
  const [refreshing, startRefresh] = useTransition();
  const [saves, setSaves] = useState(0);
  const shown = useRef(p.values);
  const target = useRef<HTMLFormElement & HTMLButtonElement>(null); // nút gửi; không còn nút thì chính form
  const sending = useRef(false);
  const locked = busy || refreshing; // đang tải lại vẫn khoá: khoá Idempotency-Key đã bỏ sau 2xx, bấm nữa là thao tác mới
  // Đặt trước khi tải lại: form bị gỡ cùng dữ liệu mới (đơn đã duyệt…) → focus sang dòng chứa/dòng kế/tiêu đề trang.
  const onGone = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!refreshing) onGone.current = null; // làm mới xong mà form còn → không giật focus ở lần gỡ sau (AUD-CODE-010)
  }, [refreshing]);
  useEffect(() => () => onGone.current?.(), []);
  useRestoreFocus(refreshing, target); // ô đang focus bị dựng lại, hoặc nút Tải lại mất đi → về nút gửi

  /** Tải dữ liệu mới. `after` có hiệu lực CÙNG LÚC với dữ liệu mới (chung transition với router.refresh). */
  function refresh(form: HTMLFormElement, after: () => void) {
    onGone.current = focusAfterUnmount(form);
    startRefresh(() => {
      router.refresh();
      after();
    });
  }

  /** Thay thông báo cũ, trừ giá trị chỉ hiện một lần: giữ tới khi có giá trị mới, vì lần gửi lại có thể bị từ chối. */
  const clear = (err?: string) => setMsg((m) => ({ ok: p.reveal && m.ok, err }));

  function fail(form: HTMLFormElement, issues: readonly Issue[], fallback: string) {
    const general = showIssues(form, issues);
    clear(general.length > 0 ? general.join(" ") : fallback);
  }

  async function send(form: HTMLFormElement) {
    const issues = problems(form);
    if (issues.length > 0) return fail(form, issues, t("common.checkMarkedFields"));
    const values = p.children === undefined ? p.values : shown.current;
    const body: JsonObject = { ...formToJson(form.elements as unknown as Iterable<Control>), ...values };
    if (p.confirm) {
      const day = p.confirm.dateField;
      const r = await ask(
        day
          ? { ...p.confirm, object: p.confirm.object + `${body[day]}`.split("-").reverse().join("/") }
          : p.confirm,
      );
      if (!r.confirmed) return;
      if (p.confirm.reasonField) setPath(body, p.confirm.reasonField, r.reason);
    }
    showIssues(form, []);
    clear();
    setBusy(true);
    if (p.reveal) hold();
    // Có ô chọn tệp → gửi nguyên biểu mẫu (multipart); `values` và lý do chỉ đi với JSON.
    const upload = form.querySelector("[type=file]") ? new FormData(form) : body;
    const r = await api<JsonObject>("POST", p.action, { csrf, body: upload });
    setBusy(false);
    if (!r.ok) {
      fail(form, r.fields ?? [], r.error ?? t("common.actionFailed"));
      // Dữ liệu của nút đã cũ. KHÔNG tự tải lại: dòng biến mất cùng lỗi, người dùng tưởng mình vừa làm xong → cho nút Tải lại.
      if (r.status === 409 && p.children === undefined) setMsg({ err: r.error, stale: true });
      return;
    }
    const extra = p.reveal ?? p.note;
    setMsg({ ok: extra ? `${p.success} ${r.data?.[extra] ?? "—"}` : p.success });
    if (p.reset) form.reset();
    if (p.reveal) return;
    refresh(form, () => setSaves((n) => n + 1)); // dựng lại ô nhập từ bản mới, cùng phiên bản mới
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current || refreshing) return;
    sending.current = true;
    await send(e.currentTarget);
    sending.current = false;
  }

  return (
    <>
      <form
        ref={p.submit ? null : target}
        tabIndex={p.submit ? undefined : -1}
        method="post"
        noValidate
        className="api-form"
        aria-labelledby={p.labelledBy}
        onSubmit={onSubmit}
      >
        {p.children !== undefined && (
          <Fields key={`${saves}:${p.version}`} values={p.values} shownRef={shown}>
            {p.children}
          </Fields>
        )}
        {p.submit && (
          <button
            ref={target}
            type="submit"
            className={p.plain ? "btn" : "btn btn-primary"}
            aria-disabled={locked}
            aria-busy={locked}
          >
            {p.submit}
          </button>
        )}
        <p role="status" className="ok">
          {msg.ok}
        </p>
        {msg.err && (
          <p role="alert" className="err">
            {msg.err}
          </p>
        )}
        {msg.stale && (
          <button
            type="button"
            className="btn"
            aria-disabled={refreshing}
            onClick={(e) => refresh(e.currentTarget.form!, () => setMsg({}))}
          >
            {t("common.reloadData")}
          </button>
        )}
      </form>
      {p.confirm && dialog}
    </>
  );
}
