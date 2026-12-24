// Khối giao diện dùng chung của màn hình quản lý — CHỈ server component (0 KB JS). Tệp này nạp mọi chuỗi server nên không
// import từ client component. Cách ghép: docs/design/ADMIN-UI.md.
import { Children, useId, type ComponentPropsWithoutRef, type ReactNode } from "react";
import Link from "next/link";
import { pageHref, type SearchParams } from "@/app/server/page-params";
import { t } from "@/lib/i18n";
import type { EmptyRule, FieldKind } from "./form-json.pure";

export interface Option {
  value: string;
  label: string;
}

interface FieldBase {
  /** Tên trường API; có dấu chấm → đối tượng lồng. */
  name: string;
  label: string;
  hint?: string;
  required?: boolean;
  disabled?: boolean;
  /** Kiểu JSON; không khai thì suy từ `type` (number → int, checkbox → bool, datetime-local → datetime, multiple → list). */
  kind?: FieldKind;
  /** Bỏ trống: "null" (mặc định) · "omit" · "keep". */
  empty?: EmptyRule;
}
/** Thuộc tính HTML riêng của từng thẻ; thứ không hỗ trợ là lỗi lúc biên dịch, không bị bỏ qua âm thầm. */
type Native<T extends "input" | "select" | "textarea"> = Omit<
  ComponentPropsWithoutRef<T>,
  keyof FieldBase | "id" | "className" | "children" | "rows" | "value"
>;
type Never<K extends string> = { [P in K]?: undefined };

/** `rows` → <textarea> · `options` → <select> · `type="checkbox"` + `options` → nhóm ô tích (gửi danh sách) · còn lại → <input>. */
export type FieldProps = FieldBase &
  (
    | (Native<"input"> & { value?: string } & Never<"options" | "selected" | "rows">)
    | (Native<"textarea"> & { rows: number } & Never<"options" | "selected" | "type">)
    | (Native<"select"> & {
        /** Mục rỗng tự khai `{ value: "", … }`. */
        options: readonly Option[];
        /** Giá trị chọn sẵn khi `multiple`. */
        selected?: readonly string[];
      } & Never<"rows" | "type">)
    | ({ type: "checkbox"; options: readonly Option[]; selected?: readonly string[] } & Never<"rows">)
  );

/** Một ô nhập có nhãn, gợi ý và chỗ chứa lỗi (`data-err`) mà ApiForm điền vào. */
export function Field({ label, hint, kind, empty, ...f }: FieldProps) {
  const id = useId();
  const { name, required, disabled } = f;
  const text = required ? t("manage.field.required", { label }) : label;
  const describe = hint ? `${id}-h ${id}-e` : `${id}-e`;
  const missing = t("manage.field.missing", { label });
  const common = {
    "aria-describedby": describe,
    "data-kind": kind,
    "data-empty": empty,
    "data-missing": missing,
    "data-bad": t("manage.field.bad", { label }),
  };
  const tail = (
    <>
      {hint && (
        <span id={`${id}-h`} className="muted">
          {hint}
        </span>
      )}
      <span id={`${id}-e`} className="field-error" data-err={name} />
    </>
  );
  let control: ReactNode;
  if (f.options) {
    if (f.type === "checkbox")
      return (
        <fieldset
          className="field check"
          data-required={required && !disabled ? name : undefined}
          data-missing={missing}
        >
          <legend>{text}</legend>
          {f.options.map((o) => (
            <label key={o.value}>
              <input
                type="checkbox"
                name={name}
                value={o.value}
                defaultChecked={f.selected?.includes(o.value)}
                disabled={disabled}
                aria-describedby={describe}
                data-kind="list"
              />
              {o.label}
            </label>
          ))}
          {tail}
        </fieldset>
      );
    const { options, selected, ...select } = f;
    control = (
      <select {...select} {...common} id={id} defaultValue={select.multiple ? selected : select.defaultValue}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    );
  } else if (f.type === "checkbox")
    return (
      <div className="field check">
        <label>
          <input {...f} {...common} />
          {text}
        </label>
        {tail}
      </div>
    );
  else if (f.rows !== undefined) control = <textarea {...f} {...common} id={id} />;
  else control = <input {...f} {...common} id={id} />;
  return (
    <div className="field">
      <label htmlFor={id}>{text}</label>
      {control}
      {tail}
    </div>
  );
}

/** Trạng thái rỗng: nói rõ chưa có gì (và bước tiếp theo nếu có). */
export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="muted">{children}</p>;
}

/** Bảng dữ liệu: `children` là các <tr>; không có dòng nào → `empty`. Rộng quá thì cuộn trong khung, trang không cuộn ngang. */
export function DataTable({
  caption,
  head,
  empty,
  children,
}: {
  caption: string;
  head: readonly string[];
  empty: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  if (Children.toArray(children).length === 0) return <EmptyState>{empty}</EmptyState>;
  return (
    <div className="table-scroll" role="region" aria-labelledby={id} tabIndex={0}>
      <table className="data-table">
        <caption id={id} className="visually-hidden">
          {caption}
        </caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

/** Trang trước/sau bằng liên kết, giữ bộ lọc; `page` là kết quả `toPage`. Một trang duy nhất → không hiện. */
export function Pager({
  base,
  params = {},
  page,
  name = "offset",
  label = t("manage.pager.label"),
}: {
  base: string;
  params?: SearchParams;
  /** Tham số trên URL và tên vùng phân trang, khi một trang có nhiều danh sách. */
  name?: string;
  label?: string;
  page: { limit: number; offset: number; next_offset: number | null };
}) {
  if (page.offset <= 0 && page.next_offset === null) return null;
  return (
    <nav aria-label={label} className="row row-actions">
      {page.offset > 0 && (
        <Link className="btn" href={pageHref(base, params, page.offset - page.limit, name)}>
          {t("manage.pager.prev")}
        </Link>
      )}
      {page.next_offset !== null && (
        <Link className="btn" href={pageHref(base, params, page.next_offset, name)}>
          {t("manage.pager.next")}
        </Link>
      )}
    </nav>
  );
}

/** Nhãn trạng thái: màu luôn đi kèm chữ. */
export function StatusBadge({ tone, children }: { tone?: "ok" | "warn" | "err"; children: ReactNode }) {
  return <span className={`badge ${tone ?? ""}`}>{children}</span>;
}
