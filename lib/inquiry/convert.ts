// Chuyển một yêu cầu liên hệ thành dự án. Tên, mã, người quản lý do người dùng nhập: họ tên, liên hệ và nội dung khách gửi KHÔNG chép sang
// dự án — nhiều người đọc được dự án hơn hộp tiếp nhận, và bản sao sẽ sót lại khi khách yêu cầu xoá. Hai bên chỉ nối nhau bằng id.
import { appendAudit } from "../audit/index.ts";
import { requireOn } from "../attendance/scope.ts";
import type { ActorContext } from "../authz/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { isProcessingBlocked } from "../privacy/consent.ts";
import { createProject } from "../work/tasks.ts";

export interface LinkedRow {
  id: string;
  code: string;
}

/** Dự án đã tạo từ yêu cầu này; chưa có → null. */
export async function projectOfInquiry(
  db: Queryable,
  companyId: string,
  inquiryId: string,
): Promise<LinkedRow | null> {
  const { rows } = await db.query<LinkedRow>(
    "SELECT id, code FROM project WHERE company_id = $1 AND source_inquiry_id = $2",
    [companyId, inquiryId],
  );
  return rows[0] ?? null;
}

/** Yêu cầu liên hệ mà dự án bắt nguồn (id, mã — không có dữ liệu của khách); không có → null. */
export async function inquiryOfProject(
  db: Queryable,
  companyId: string,
  projectId: string,
): Promise<LinkedRow | null> {
  const { rows } = await db.query<LinkedRow>(
    `SELECT i.id, i.code FROM project p JOIN inquiry i ON i.id = p.source_inquiry_id AND i.company_id = p.company_id
      WHERE p.company_id = $1 AND p.id = $2`,
    [companyId, projectId],
  );
  return rows[0] ?? null;
}

/** Cần CẢ `inquiry.manage` và `project.create` (quyền sau kiểm ở `createProject`). */
export async function convertInquiry(
  tx: Queryable,
  actor: ActorContext,
  inquiryId: string,
  project: {
    code: string;
    name: string;
    managerEmployeeId: string;
    startDate?: string | null;
    dueDate?: string | null;
  },
  requestId?: string,
): Promise<string> {
  await requireOn(
    tx,
    actor,
    "inquiry.manage",
    { companyId: actor.companyId },
    { type: "inquiry", id: inquiryId },
  );
  // Khoá yêu cầu trước: rút đồng ý, đổi trạng thái và lần chuyển thứ hai đều chờ nhau ở dòng này.
  const { rows } = await tx.query<{ status: string; anonymized: boolean }>(
    `SELECT status, anonymized_at IS NOT NULL AS anonymized
       FROM inquiry WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [actor.companyId, inquiryId],
  );
  const q = rows[0];
  if (!q) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayYeuCau"));
  if (q.anonymized) throw new AppError("INVALID_STATE", 409, t("err.inquiry.daAnDanh"));
  if (await isProcessingBlocked(tx, "inquiry", inquiryId, "inquiry_contact"))
    throw new AppError("PROCESSING_RESTRICTED", 409, t("err.inquiry.chuTheDaRutDongY"));
  if (await projectOfInquiry(tx, actor.companyId, inquiryId))
    throw new AppError("DUPLICATE", 409, t("err.inquiry.daCoDuAn"));
  if (q.status !== "qualified")
    throw new AppError("INVALID_STATE", 409, t("err.inquiry.chiChuyenYeuCauDuDieuKien"));
  const projectId = await createProject(tx, actor, { ...project, sourceInquiryId: inquiryId });
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "inquiry.convert",
    objectType: "inquiry",
    objectId: inquiryId,
    after: { projectId },
    requestId: requestId ?? null,
  });
  return projectId;
}
