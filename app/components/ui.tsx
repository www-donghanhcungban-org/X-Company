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

export interface FieldProps extends Omit<ComponentPropsWithoutRef<"input">, "id" | "className" | "children"> {
  /** Tên trường API; có dấu chấm → đối tượng lồng. */
  name: string;
  label: string;
  hint?: string;
  /** Có → <select>; cùng `type="checkbox"` → nhóm ô tích (gửi danh sách). Mục rỗng tự khai `{ value: "", … }`. */
  options?: readonly Option[];
  /** Giá trị chọn sẵn của danh sách nhiều lựa chọn. */
  selected?: readonly string[];
  /** Có → <textarea> với số dòng này. */
  rows?: number;
  /** Kiểu JSON; không khai thì suy từ `type` (number → int, checkbox → bool, datetime-local → datetime, multiple → list). */
  kind?: FieldKind;
  /** Bỏ trống: "null" (mặc định) · "omit" · "keep". */
  empty?: EmptyRule;
}

/** Một ô nhập có nhãn, gợi ý và chỗ chứa lỗi (`data-err`) mà ApiForm điền vào. */
export function Field({ label, hint, options, selected, rows, kind, empty, ...input }: FieldProps) {
  const id = useId();
  const { name, type, required, disabled } = input;
  const text = required ? t("manage.field.required", { label }) : label;
  const describe = hint ? `${id}-h ${id}-e` : `${id}-e`;
  const common = {
    "aria-describedby": describe,
    "data-kind": kind,
    "data-empty": empty,
    "data-missing": t("manage.field.missing", { label }),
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
  if (type === "checkbox" && options)
    return (
      <fieldset className="field check">
        <legend>{text}</legend>
        {options.map((o) => (
          <label key={o.value}>
            <input
              type="checkbox"
              name={name}
              value={o.value}
              defaultChecked={selected?.includes(o.value)}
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
  if (type === "checkbox")
    return (
      <div className="field check">
        <label>
          <input {...input} {...common} />
          {text}
        </label>
        {tail}
      </div>
    );
  return (
    <div className="field">
      <label htmlFor={id}>{text}</label>
      {options ? (
        <select
          {...common}
          id={id}
          name={name}
          required={required}
          disabled={disabled}
          multiple={input.multiple}
          defaultValue={input.multiple ? selected : input.defaultValue}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      ) : rows !== undefined ? (
        <textarea
          {...common}
          id={id}
          name={name}
          rows={rows}
          required={required}
          disabled={disabled}
          maxLength={input.maxLength}
          defaultValue={input.defaultValue}
        />
      ) : (
        <input {...input} {...common} id={id} />
      )}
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
}: {
  base: string;
  params?: SearchParams;
  page: { limit: number; offset: number; next_offset: number | null };
}) {
  if (page.offset <= 0 && page.next_offset === null) return null;
  return (
    <nav aria-label={t("manage.pager.label")} className="row row-actions">
      {page.offset > 0 && (
        <Link className="btn" href={pageHref(base, params, page.offset - page.limit)}>
          {t("manage.pager.prev")}
        </Link>
      )}
      {page.next_offset !== null && (
        <Link className="btn" href={pageHref(base, params, page.next_offset)}>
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
