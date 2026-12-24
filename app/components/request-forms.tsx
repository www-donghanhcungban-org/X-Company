"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from "react";
import { t } from "@/lib/i18n/client-app";
import type * as RequestSchemas from "@/lib/attendance/request-schema.pure";
import { api } from "./api";
import {
  FieldError,
  fieldA11y,
  useFocusFirstInvalid,
  SubmitButton,
  textOrNull,
  toFieldErrors,
  type FieldErrors,
  type FieldMap,
} from "./form-parts";
import { KIND_LABEL } from "./labels";
import { draftKey, readDrafts, saveDraft, settleDraft } from "./offline/idb-store";
import { useSession } from "./session-context";

type Value = FormDataEntryValue | null;
/** Ô trống cho ra mốc sai định dạng: schema báo lỗi ở đúng ô. */
const vnIso = (d: Value, t: Value) => `${d as string}T${t as string}:00+07:00`;

type SchemaName = "LeaveFormInput" | "OtFormInput" | "AdjustmentInput";
/** Schema dùng chung với server, nạp động lúc gửi để zod không vào JS tải đầu (FE-PERF-004); nạp lỗi (mất mạng)
 *  → null: bỏ kiểm phía client, server vẫn kiểm và trả `fields`. */
const loadSchema = (name: SchemaName): Promise<(typeof RequestSchemas)[SchemaName] | null> =>
  import("@/lib/attendance/request-schema.pure").then((m) => m[name]).catch(() => null);

/** Tên trường API → tên ô nhập của từng form (lỗi giờ gắn vào ô ngày khi ngày trống, vào ô giờ khi đã có ngày). */
export function leaveMap(f: FormData): FieldMap {
  return (p) => {
    if (p === "leave_type_id") return "type";
    if (p === "start_at") return textOrNull(f.get("date")) !== null ? "from" : "date";
    if (p === "end_at") {
      const date = textOrNull(f.get("date"));
      const until = textOrNull(f.get("until"));
      // Đã có giờ mà vẫn sai: ngày cuối riêng (nếu có) mới là ô cần sửa.
      if (until !== null && until !== date && textOrNull(f.get("to")) !== null) return "until";
      return date !== null ? "to" : "date";
    }
    if (p === "minutes" || p === "reason") return p;
    return null;
  };
}
export const otMap: FieldMap = (p) =>
  ({ business_date: "date", minutes: "minutes", reason: "reason", consent: "consent" })[p] ?? null;
export function adjMap(f: FormData): FieldMap {
  return (p) => {
    if (p === "new_at") return textOrNull(f.get("date")) !== null ? "time" : "date";
    if (p === "reason") return "reason";
    if (p === "new_kind") return "kind";
    return null;
  };
}

/** Ô được lưu nháp — danh sách cho phép: ô thêm sau này không tự rơi xuống đĩa. */
const DRAFT_FIELDS = ["type", "date", "until", "from", "to", "minutes", "kind", "time"];

/** Giá trị cần lưu của một đơn. Lý do nghỉ là dữ liệu nhạy cảm (máy chủ lưu mã hoá) nên không nằm trên máy. */
export function draftValues(form: string, data: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of form === "leave" ? DRAFT_FIELDS : [...DRAFT_FIELDS, "reason"]) {
    const v = data.get(name);
    if (typeof v === "string") out[name] = v;
  }
  return out;
}

/** Ô còn nguyên giá trị ban đầu. `<select>` không có `defaultValue`: ban đầu là lựa chọn đầu tiên. */
export const untouched = (el: {
  value: string;
  defaultValue?: string;
  options?: ArrayLike<{ value: string }>;
}) => el.value === (el.defaultValue ?? el.options?.[0]?.value);

/** Chưa biết máy chủ đã ghi đơn chưa (mất mạng, lỗi máy chủ, phiên hết hạn, đang xử lý): giữ khoá để gửi lại không thành hai đơn. */
export const unsettled = (r: { status: number; code?: string }) =>
  /^(0|40[138]|429|5..)$/.test(`${r.status}`) || r.code === "IDEMPOTENCY_IN_PROGRESS";

/** Chữ do trang (server) dịch sẵn, xem app/server/request-text.ts: không nằm trong JS tải về của mọi trang nội bộ. */
export interface RequestText {
  /** Mẫu còn chỗ `{label}`. */
  required: string;
  sent: string;
  /** Câu nhắc khi đơn có thể đã tới máy chủ ở lần gửi trước. */
  maybeSent: string;
  date: string;
  reason: string;
  leave: Record<"heading" | "submit" | "type" | "endDate" | "from" | "to" | "minutes", string>;
  ot: Record<"heading" | "submit" | "minutes" | "consent", string>;
  adj: Record<"heading" | "submit" | "kind" | "time", string>;
}

/** Một ô nhập kèm nhãn và chỗ báo lỗi; ô bắt buộc tự thêm "(bắt buộc)" vào nhãn. */
type Field = (
  label: string,
  name: string,
  props: ComponentProps<"input">,
  tag?: "select" | "textarea",
) => ReactNode;

/** Một đơn: trạng thái gửi và vùng thông báo riêng (AUD-A11Y-004) — gửi đơn này không khoá đơn kia, thông báo nằm cạnh form. */
function RequestForm({
  id,
  path,
  schema,
  build,
  mapFor,
  fields,
  text,
}: {
  /** Tên nháp của đơn trên thiết bị, cũng là nhóm chữ của đơn trong `text`. */
  id: "leave" | "ot" | "adj";
  path: string;
  schema: SchemaName;
  build: (f: FormData) => unknown;
  mapFor: (f: FormData) => FieldMap;
  fields: (field: Field) => ReactNode;
  text: RequestText;
}) {
  const { csrf, userId, shared } = useSession();
  const base = useId();
  const focusFirstInvalid = useFocusFirstInvalid();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false); // chặn bấm đúp trước khi React kịp vô hiệu nút (UX-STATE-006)
  const [msg, setMsg] = useState<{ text: string; cls: string } | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});

  const formRef = useRef<HTMLFormElement>(null);
  const control = (name: string) => formRef.current!.elements.namedItem(name) as HTMLInputElement | null;
  const values = () => draftValues(id, new FormData(formRef.current!));
  const channel = `xc-sent-${userId}-${id}`;
  useEffect(() => {
    // Đơn vừa gửi xong ở nơi khác (tab khác, hoặc form này trước khi rời trang rồi quay lại) mà ở đây vẫn y nội dung ấy.
    const ch = new BroadcastChannel(channel);
    ch.onmessage = (e) => {
      if (JSON.stringify(values()) !== e.data) return;
      formRef.current!.reset();
      setMsg({ text: text.sent, cls: "ok" });
    };
    // Điền lại nháp sau khi gắn (máy chủ không biết nháp). Ô người dùng đã kịp sửa lúc trang chưa tải xong mã thì giữ nguyên.
    // Thiết bị dùng chung: nháp của lần đăng nhập thường trước, startDevice sắp xoá.
    const d = shared ? undefined : readDrafts(userId)[id];
    for (const name in d?.v) {
      const el = control(name);
      if (el && untouched(el)) el.value = d.v[name]!;
    }
    if (d?.sent?.v === JSON.stringify(d?.v ?? 0))
      queueMicrotask(() => setMsg({ text: text.maybeSent, cls: "warn" }));
    return () => ch.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- chỉ một lần khi gắn; phần còn lại đọc thẳng từ DOM
  }, []);

  /** Kiểm bằng cùng schema với server → gửi → lỗi server (`fields`) map về đúng ô. */
  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (sending.current) return;
    sending.current = true;
    const form = e.currentTarget;
    const data = new FormData(form);
    const body = build(data);
    const map = mapFor(data);
    const parsed = (await loadSchema(schema))?.safeParse(body);
    if (parsed && !parsed.success) {
      sending.current = false;
      const { fields, general } = toFieldErrors(parsed.error.issues, map);
      setErrors(fields);
      setMsg({ text: general[0] ?? t("common.checkMarkedFields"), cls: "err" });
      focusFirstInvalid(form);
      return;
    }
    setErrors({});
    setBusy(true);
    const v = draftValues(id, data);
    const sig = JSON.stringify(v);
    const r = await api("POST", path, { csrf, body, idempotencyKey: draftKey(userId, id, v) });
    if (!unsettled(r)) settleDraft(userId, id, sig, r.ok);
    sending.current = false;
    setBusy(false);
    if (!r.ok && r.fields !== undefined && r.fields.length > 0) {
      setErrors(toFieldErrors(r.fields, map).fields);
      focusFirstInvalid(form);
    } else {
      // Nút gửi vừa bị vô hiệu → focus đang ở <body> (AUD-A11Y-009): đưa về khối thông báo của form (trừ khi người dùng đã sang chỗ khác).
      const a = document.activeElement;
      if (a === null || a === document.body || form.contains(a))
        form.querySelector<HTMLElement>("[role=status]")?.focus();
    }
    setMsg(
      r.ok
        ? { text: text.sent, cls: "ok" }
        : r.code === "IDEMPOTENCY_KEY_REUSED" // cùng nháp nhưng lý do nghỉ gõ lại khác: lần trước đã được ghi
          ? { text: text.maybeSent, cls: "warn" }
          : { text: r.error ?? t("common.sendFailed"), cls: "err" },
    );
    if (!r.ok) return;
    // Mọi form đang mở của đơn này, kể cả chính nó, tự trống nếu nội dung vẫn là bản vừa gửi.
    const ch = new BroadcastChannel(channel);
    ch.postMessage(sig);
    ch.close();
  }

  const field: Field = (label, name, props, tag) => {
    const Tag = (tag ?? "input") as "input";
    const caption = props.required ? text.required.replace("{label}", label) : label;
    const input = <Tag name={name} {...props} {...fieldA11y(base, name, errors)} />;
    return (
      <>
        {props.type === "checkbox" ? (
          <label>
            {input} {caption}
          </label>
        ) : (
          <label className="field">
            {caption}
            {input}
          </label>
        )}
        <FieldError base={base} name={name} errors={errors} />
      </>
    );
  };

  return (
    <form
      method="post"
      className="card"
      noValidate
      aria-labelledby={`${base}-h`}
      onSubmit={send}
      ref={formRef}
      onChange={() => {
        const v = values();
        saveDraft(userId, id, Object.keys(v).every((n) => untouched(control(n)!)) ? undefined : v);
      }}
    >
      <h2 id={`${base}-h`}>{text[id].heading}</h2>
      {fields(field)}
      <p>
        <SubmitButton className="btn btn-primary" busy={busy}>
          {text[id].submit}
        </SubmitButton>
      </p>
      <p role="status" tabIndex={-1} className={msg?.cls}>
        {msg?.text}
      </p>
    </form>
  );
}

const DATE = { type: "date", required: true };
const TIME = { type: "time", required: true };
const REASON = { maxLength: 1000, required: true };

/** Đơn nghỉ, OT (đồng ý làm thêm ghi riêng), đề nghị sửa công — luôn có lý do. */
export function RequestForms({
  leaveTypes,
  text,
}: {
  leaveTypes: { id: string; name: string }[];
  text: RequestText;
}) {
  return (
    <>
      <RequestForm
        id="leave"
        text={text}
        path="/api/app/leave-requests"
        schema="LeaveFormInput"
        build={(f) => ({
          leave_type_id: f.get("type"),
          start_at: vnIso(f.get("date"), f.get("from")),
          end_at: vnIso(textOrNull(f.get("until")) ?? f.get("date"), f.get("to")),
          minutes: Number(f.get("minutes")),
          reason: textOrNull(f.get("reason")),
        })}
        mapFor={leaveMap}
        fields={(field) => (
          <>
            {field(
              text.leave.type,
              "type",
              {
                required: true,
                children: leaveTypes.map((lt) => (
                  <option key={lt.id} value={lt.id}>
                    {lt.name}
                  </option>
                )),
              },
              "select",
            )}
            {field(text.date, "date", DATE)}
            {field(text.leave.endDate, "until", { type: "date" })}
            <div className="row">
              <div>{field(text.leave.from, "from", { ...TIME, defaultValue: "08:00" })}</div>
              <div>{field(text.leave.to, "to", { ...TIME, defaultValue: "17:00" })}</div>
              <div>
                {field(text.leave.minutes, "minutes", {
                  type: "number",
                  min: 1,
                  defaultValue: 480,
                  required: true,
                })}
              </div>
            </div>
            {field(text.reason, "reason", { maxLength: 1000 }, "textarea")}
          </>
        )}
      />
      <RequestForm
        id="ot"
        text={text}
        path="/api/app/ot-requests"
        schema="OtFormInput"
        build={(f) => ({
          business_date: f.get("date"),
          minutes: Number(f.get("minutes")),
          reason: f.get("reason"),
          consent: f.get("consent") === "on",
        })}
        mapFor={() => otMap}
        fields={(field) => (
          <>
            {field(text.date, "date", DATE)}
            {field(text.ot.minutes, "minutes", {
              type: "number",
              min: 1,
              max: 720,
              defaultValue: 120,
              required: true,
            })}
            {field(text.reason, "reason", REASON, "textarea")}
            {field(text.ot.consent, "consent", { type: "checkbox", required: true })}
          </>
        )}
      />
      <RequestForm
        id="adj"
        text={text}
        path="/api/app/adjustments"
        schema="AdjustmentInput"
        build={(f) => ({
          action: "add_event",
          new_kind: f.get("kind"),
          new_at: vnIso(f.get("date"), f.get("time")),
          reason: f.get("reason"),
        })}
        mapFor={adjMap}
        fields={(field) => (
          <>
            {field(
              text.adj.kind,
              "kind",
              {
                children: Object.entries(KIND_LABEL).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                )),
              },
              "select",
            )}
            <div className="row">
              <div>{field(text.date, "date", DATE)}</div>
              <div>{field(text.adj.time, "time", TIME)}</div>
            </div>
            {field(text.reason, "reason", REASON, "textarea")}
          </>
        )}
      />
    </>
  );
}
