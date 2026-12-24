// Màn hình hiển thị QR chấm công ở địa điểm (R-002, SPEC-attendance §QR động): danh sách địa điểm được hiển thị, cấp token, và
// hình SVG của URL mở thẳng ứng dụng. Token nằm ở FRAGMENT (#qr=…) nên trình duyệt không gửi nó lên máy chủ khi mở trang —
// không vào log truy cập/proxy; trang xác nhận đọc fragment rồi gửi token trong thân POST.
import { can, canSomewhere, type ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { appOrigin } from "../nen/config.ts";
import { fetchLimit, toPage, type Page, type PageRequest } from "../nen/pagination.ts";
import { secondsToMs } from "../nen/units.ts";
import { policyAt } from "./policy.ts";
import { issueQr } from "./qr.ts";
import { qrSvgPath } from "./qr-code.pure.ts";
import { requireOn } from "./scope.ts";

/** Trang nhân viên tới sau khi quét: app/app/(secure)/cham-qr/page.tsx. */
export const QR_SCAN_PATH = "/app/cham-qr";

/** Mở trang QR: có quyền ở phạm vi công ty hoặc chi nhánh (địa điểm không thuộc phòng ban nên phạm vi phòng ban không khớp). */
export const canShowQr = (actor: ActorContext): boolean =>
  actor.grants.some(
    (g) =>
      (g.scopeType === "company" || g.scopeType === "branch") &&
      canSomewhere({ ...actor, grants: [g] }, "attendance.qr_display"),
  );

export interface DisplayWorksite {
  id: string;
  code: string;
  name: string;
  branch_name: string | null;
}

/** Địa điểm đang dùng mà actor được hiển thị QR (lọc phạm vi ngay trong SQL để phân trang đúng). */
export async function displayWorksites(
  db: Queryable,
  actor: ActorContext,
  page: PageRequest,
): Promise<Page<DisplayWorksite>> {
  const companyId = actor.companyId;
  const all = can(actor, "attendance.qr_display", { companyId });
  const branches = actor.grants
    .map((g) => g.scopeId)
    .filter((branchId) => branchId !== null && can(actor, "attendance.qr_display", { companyId, branchId }));
  const { rows } = await db.query<DisplayWorksite>(
    `SELECT w.id, w.code, w.name, b.name AS branch_name
     FROM worksite w LEFT JOIN branch b ON b.id = w.branch_id AND b.company_id = w.company_id
     WHERE w.company_id = $1 AND w.active AND ($2 OR w.branch_id = ANY($3::uuid[]))
     ORDER BY w.name, w.id LIMIT $4 OFFSET $5`,
    [companyId, all, branches, fetchLimit(page), page.offset],
  );
  return toPage(rows, page);
}

export interface WorksiteQr {
  worksite: string;
  token: string;
  ttlSec: number;
  issuedAt: Date;
  expiresAt: Date;
}

/** Cấp token QR cho địa điểm: không có/ngừng dùng → 404; ngoài phạm vi → 403 (withActor ghi audit `denied`). */
export async function issueWorksiteQr(
  db: Queryable,
  actor: ActorContext,
  worksiteId: string,
  now: Date = new Date(),
): Promise<WorksiteQr> {
  const { rows } = await db.query<{ id: string; branch_id: string | null; name: string }>(
    "SELECT id, branch_id, name FROM worksite WHERE company_id = $1 AND id = $2 AND active",
    [actor.companyId, worksiteId],
  );
  const w = rows[0];
  if (!w) throw new AppError("NOT_FOUND", 404, t("err.attendance.khongTimThayDiaDiem"));
  await requireOn(
    db,
    actor,
    "attendance.qr_display",
    { companyId: actor.companyId, branchId: w.branch_id },
    { type: "worksite", id: w.id },
  );
  const { qrTtlSec } = await policyAt(db, actor.companyId, now);
  return {
    worksite: w.name,
    // Id theo DB (chữ thường): lúc chấm công, mã so chuỗi với id địa điểm của ca.
    token: issueQr(actor.companyId, w.id, qrTtlSec, now),
    ttlSec: qrTtlSec,
    issuedAt: now,
    expiresAt: new Date(now.getTime() + secondsToMs(qrTtlSec)),
  };
}

/** URL trong mã QR — camera điện thoại mở thẳng trang xác nhận. */
export const qrScanUrl = (token: string): string => `${appOrigin()}${QR_SCAN_PATH}#qr=${token}`;

/** Hình QR của token (SVG path dựng ở server). */
export const qrScanSvg = (token: string) => qrSvgPath(qrScanUrl(token));
