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
import { readDrafts, saveDraft } from "./offline/idb-store";
import { useSession } from "./session-context";

const vnIso = (d: string, t: string) => `${d}T${t}:00+07:00`;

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
  heading,
  submit,
  fields,
}: {
  /** Tên nháp của đơn trên thiết bị. */
  id: "leave" | "ot" | "adj";
  path: string;
  schema: SchemaName;
  build: (f: FormData) => unknown;
  mapFor: (f: FormData) => FieldMap;
  heading: string;
  submit: string;
  fields: (field: Field) => ReactNode;
}) {
  const { csrf, userId, shared } = useSession();
  const base = useId();
  const focusFirstInvalid = useFocusFirstInvalid();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false); // chặn bấm đúp trước khi React kịp vô hiệu nút (UX-STATE-006)
  const [msg, setMsg] = useState<{ text: string; cls: string } | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});

  const formRef = useRef<HTMLFormElement>(null);
  // Điền lại nháp sau khi gắn (máy chủ không biết nháp). Ô người dùng đã kịp sửa lúc trang chưa tải xong mã thì giữ nguyên.
  useEffect(() => {
    if (shared) return; // nháp của lần đăng nhập thường trước: startDevice sắp xoá
    for (const [name, v] of Object.entries(readDrafts(userId)[id]?.v ?? {})) {
      const el = formRef.current?.elements.namedItem(name) as HTMLInputElement | null;
      if (el && el.value === (el.defaultValue ?? el.value)) el.value = v;
    }
  }, [id, shared, userId]);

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
    const r = await api("POST", path, { csrf, body });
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
        ? { text: t("requests.sent"), cls: "ok" }
        : { text: r.error ?? t("common.sendFailed"), cls: "err" },
    );
    if (!r.ok) return;
    saveDraft(userId, id);
    form.reset();
  }

  const field: Field = (label, name, props, tag) => {
    const Tag = (tag ?? "input") as "input";
    const text = props.required ? t("requests.required", { label }) : label;
    const input = <Tag name={name} {...props} {...fieldA11y(base, name, errors)} />;
    return (
      <>
        {props.type === "checkbox" ? (
          <label>
            {input} {text}
          </label>
        ) : (
          <label className="field">
            {text}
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
      onChange={(e) => saveDraft(userId, id, draftValues(id, new FormData(e.currentTarget)))}
    >
      <h2 id={`${base}-h`}>{heading}</h2>
      {fields(field)}
      <p>
        <SubmitButton className="btn btn-primary" busy={busy}>
          {submit}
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
export function RequestForms({ leaveTypes }: { leaveTypes: { id: string; name: string }[] }) {
  return (
    <>
      <RequestForm
        id="leave"
        path="/api/app/leave-requests"
        schema="LeaveFormInput"
        build={(f) => ({
          leave_type_id: f.get("type"),
          start_at: vnIso(String(f.get("date")), String(f.get("from"))),
          end_at: vnIso(textOrNull(f.get("until")) ?? String(f.get("date")), String(f.get("to"))),
          minutes: Number(f.get("minutes")),
          reason: textOrNull(f.get("reason")),
        })}
        mapFor={leaveMap}
        heading={t("requests.leave.heading")}
        submit={t("requests.leave.submit")}
        fields={(field) => (
          <>
            {field(
              t("requests.leave.type"),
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
            {field(t("requests.date"), "date", DATE)}
            {field(t("requests.leave.endDate"), "until", { type: "date" })}
            <div className="row">
              <div>{field(t("requests.leave.from"), "from", { ...TIME, defaultValue: "08:00" })}</div>
              <div>{field(t("requests.leave.to"), "to", { ...TIME, defaultValue: "17:00" })}</div>
              <div>
                {field(t("requests.leave.minutes"), "minutes", {
                  type: "number",
                  min: 1,
                  defaultValue: 480,
                  required: true,
                })}
              </div>
            </div>
            {field(t("requests.reason"), "reason", { maxLength: 1000 }, "textarea")}
          </>
        )}
      />
      <RequestForm
        id="ot"
        path="/api/app/ot-requests"
        schema="OtFormInput"
        build={(f) => ({
          business_date: f.get("date"),
          minutes: Number(f.get("minutes")),
          reason: f.get("reason"),
          consent: f.get("consent") === "on",
        })}
        mapFor={() => otMap}
        heading={t("requests.ot.heading")}
        submit={t("requests.ot.submit")}
        fields={(field) => (
          <>
            {field(t("requests.date"), "date", DATE)}
            {field(t("requests.ot.minutes"), "minutes", {
              type: "number",
              min: 1,
              max: 720,
              defaultValue: 120,
              required: true,
            })}
            {field(t("requests.reason"), "reason", REASON, "textarea")}
            {field(t("requests.ot.consent"), "consent", { type: "checkbox", required: true })}
          </>
        )}
      />
      <RequestForm
        id="adj"
        path="/api/app/adjustments"
        schema="AdjustmentInput"
        build={(f) => ({
          action: "add_event",
          new_kind: f.get("kind"),
          new_at: vnIso(String(f.get("date")), String(f.get("time"))),
          reason: f.get("reason"),
        })}
        mapFor={adjMap}
        heading={t("requests.adjustment.heading")}
        submit={t("requests.adjustment.submit")}
        fields={(field) => (
          <>
            {field(
              t("requests.adjustment.kind"),
              "kind",
              {
                children: (["in", "out"] as const).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                )),
              },
              "select",
            )}
            <div className="row">
              <div>{field(t("requests.date"), "date", DATE)}</div>
              <div>{field(t("requests.adjustment.time"), "time", TIME)}</div>
            </div>
            {field(t("requests.reason"), "reason", REASON, "textarea")}
          </>
        )}
      />
    </>
  );
}
