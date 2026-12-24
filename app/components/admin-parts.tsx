// Khối nhỏ của các trang chi tiết/danh sách quản lý (server component, 0 KB JS) — bổ sung cho ui.tsx.
import type { ReactNode } from "react";
import Link from "next/link";
import type { ErrorSource } from "@/lib/errors";
import { t } from "@/lib/i18n";
import { StatusBadge } from "./ui";
import type { ApplicationStatus } from "@/lib/inquiry/inbox";

export interface FilterLink {
  href: string;
  label: string;
  current: boolean;
}

/** Bộ lọc bằng liên kết: đổi lọc = trang mới từ đầu, dùng được khi không có JS. */
export function Filters({ items }: { items: readonly FilterLink[] }) {
  return (
    <nav aria-label={t("manage.filter.label")} className="row row-actions">
      {items.map((i) => (
        <Link
          key={i.href}
          className={i.current ? "btn btn-primary" : "btn"}
          href={i.href}
          aria-current={i.current ? "true" : undefined}
        >
          {i.label}
        </Link>
      ))}
    </nav>
  );
}

/** Đơn vị tổ chức đang dùng hay đã ngừng. */
export const ActiveBadge = ({ active }: { active: boolean }) => (
  <StatusBadge tone={active ? "ok" : "warn"}>{active ? t("org.active") : t("org.inactive")}</StatusBadge>
);

/** Liên kết mở biểu mẫu sửa của một dòng (`?sua=<id>`), giữ trang đang xem. */
export const EditLink = ({ href, name }: { href: string; name: string }) => (
  <Link className="btn" href={`${href}#sua`} aria-label={t("org.editLinkFor", { name })}>
    {t("org.editLink")}
  </Link>
);

/** Cặp nhãn–giá trị; giá trị rỗng hiện "Không có". */
export function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value ?? t("inbox.none")}</dd>
        </div>
      ))}
    </dl>
  );
}

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
/** Tham số lọc trên URL: chỉ nhận giá trị trong danh sách; lạ/thiếu → null. */
export function pick<T extends string>(raw: string | string[] | undefined, allowed: readonly T[]): T | null {
  return allowed.find((a) => a === first(raw)) ?? null;
}

/** uuid ở đường dẫn trang; sai dạng → PostgreSQL ném lỗi nên phải chặn trước khi truy vấn. */
export const isUuid = (s: string): boolean => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s);

export const APPLICATION_LABEL: Record<ApplicationStatus, string> = {
  new: t("candidates.status.new"),
  screening: t("candidates.status.screening"),
  interview: t("candidates.status.interview"),
  offer: t("candidates.status.offer"),
  rejected: t("candidates.status.rejected"),
  hired: t("candidates.status.hired"),
  withdrawn: t("candidates.status.withdrawn"),
};
export const ERROR_SOURCE_LABEL: Record<ErrorSource, string> = {
  client: t("errorsAdmin.source.client"),
  server: t("errorsAdmin.source.server"),
};
