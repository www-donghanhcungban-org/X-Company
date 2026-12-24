// Sửa dữ liệu khách liên hệ và ứng viên theo yêu cầu chỉnh sửa của chủ thể (F-003, S-WEB-30..33). Chỉ đi qua một yêu cầu `rectify` đang
// mở: mỗi lần sửa có người yêu cầu, có hạn và có dấu vết. Nhân viên sửa ở hồ sơ nhân viên (lib/org `updateEmployee`); lúc hoàn tất,
// `correctedFields` ghép những lần sửa đó vào kết quả. Quyền `privacy.manage` kiểm ở route; audit và kết quả chỉ có TÊN trường.
import { appendAudit, maskedDiff } from "../audit/index.ts";
import { openTextAsync, sealTextAsync, textColumn } from "../crypto/columns.ts";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { t } from "../i18n/index.ts";
import type { PrivacyActor } from "./index.ts";

/** Bảng của chủ thể công khai → cột văn bản tự do và trần độ dài (khớp biểu mẫu công khai, lib/inquiry/schema.pure.ts). */
const PUBLIC_SUBJECT = {
  inquiry: { table: "inquiry", text: "message" },
  job_application: { table: "job_application", text: "cover_letter" },
} as const;
type PublicSubject = keyof typeof PUBLIC_SUBJECT;
const TEXT_MAX: Record<PublicSubject, number> = { inquiry: 4000, job_application: 8000 };

export interface SubjectFields {
  name: string;
  email: string | null;
  phone: string | null;
  /** Nhu cầu (liên hệ) hoặc thư ứng tuyển (ứng viên). */
  text: string | null;
}

export interface RectifyView extends SubjectFields {
  requestId: string;
  subjectType: PublicSubject;
  subjectRef: string;
  note: string | null;
  version: number;
  anonymized: boolean;
  textMax: number;
}

type SubjectRow = {
  id: string;
  version: number;
  name: string;
  email: string | null;
  phone: string | null;
  phone_enc: string | null;
  text: string | null;
  anonymized: boolean;
  /** Trạng thái nghiệp vụ, chỉ dùng để ghi lịch sử liên hệ. */
  status: string;
};

async function readSubject(
  db: Queryable,
  companyId: string,
  type: PublicSubject,
  id: string,
  lock: boolean,
): Promise<SubjectRow | null> {
  const { table, text } = PUBLIC_SUBJECT[type];
  const { rows } = await db.query<SubjectRow>(
    // sql-interp-allow: `table`/`text` là hằng PUBLIC_SUBJECT; `lock` chỉ chọn giữa "FOR UPDATE" và rỗng.
    `SELECT id, version, name, email, phone, phone_enc, ${text} AS text, status, anonymized_at IS NOT NULL AS anonymized
       FROM ${table} WHERE company_id = $1 AND id = $2 ${lock ? "FOR UPDATE" : ""}`,
    [companyId, id],
  );
  const row = rows[0];
  return row ? { ...row, phone: await openTextAsync(textColumn(table, "phone"), row.id, row) } : null;
}

/** Dữ liệu hiện tại cho biểu mẫu sửa; null khi không phải yêu cầu chỉnh sửa đang mở của khách liên hệ/ứng viên. */
export async function getRectify(
  db: Queryable,
  companyId: string,
  requestId: string,
): Promise<RectifyView | null> {
  const { rows } = await db.query<{
    subject_type: PublicSubject;
    subject_id: string;
    subject_ref: string;
    note: string | null;
  }>(
    `SELECT subject_type, subject_id, subject_ref, note FROM data_subject_request
      WHERE company_id = $1 AND id = $2 AND kind = 'rectify' AND status IN ('received', 'in_progress')
        AND subject_type IN ('inquiry', 'job_application')`,
    [companyId, requestId],
  );
  const r = rows[0];
  const s = r && (await readSubject(db, companyId, r.subject_type, r.subject_id, false));
  if (!r || !s) return null;
  return {
    requestId,
    subjectType: r.subject_type,
    subjectRef: r.subject_ref,
    note: r.note,
    version: s.version,
    anonymized: s.anonymized,
    textMax: TEXT_MAX[r.subject_type],
    name: s.name,
    email: s.email,
    phone: s.phone,
    text: s.text,
  };
}

/** Luật theo loại chủ thể mà schema chung không biết; cùng luật với biểu mẫu công khai. */
function requireValid(type: PublicSubject, f: SubjectFields): void {
  const bad = (message: string) => new AppError("VALIDATION", 422, message);
  if (type === "job_application" && f.email === null) throw bad(t("validation.application.email"));
  if (f.email === null && f.phone === null) throw bad(t("validation.inquiry.contactRequired"));
  if (type === "inquiry" && f.text === null) throw bad(t("validation.inquiry.message"));
  if ((f.text ?? "").length > TEXT_MAX[type]) throw bad(t("err.shared.quaDai", { max: TEXT_MAX[type] }));
}

/** Khoảng trắng hai đầu và kiểu xuống dòng (trình duyệt đổi CRLF thành LF) không phải chỗ sửa: so hai phía cùng một dạng. */
const normalized = (f: Record<string, string | null>) =>
  Object.fromEntries(
    Object.entries(f).map(([k, v]) => {
      const text = (v ?? "").replace(/\r\n?/g, "\n").trim();
      return [k, text === "" ? null : text];
    }),
  );

/**
 * Sửa trường sai và chuyển yêu cầu sang "đang xử lý" (chưa đóng: người xử lý kiểm lại rồi mới hoàn tất). Hồ sơ đang bị hạn chế xử lý
 * vẫn sửa được — sửa cho đúng là quyền của chủ thể, không phải xử lý tiếp. Trả tên các trường đã đổi (rỗng = không có gì đổi).
 */
export async function rectifySubject(
  tx: Queryable,
  actor: PrivacyActor,
  requestId: string,
  version: number,
  f: SubjectFields,
): Promise<string[]> {
  const { rows } = await tx.query<{
    kind: string;
    status: string;
    subject_type: string;
    subject_id: string;
    result: { corrected_fields?: string[] } | null;
  }>(
    "SELECT kind, status, subject_type, subject_id, result FROM data_subject_request WHERE company_id = $1 AND id = $2 FOR UPDATE",
    [actor.companyId, requestId],
  );
  const req = rows[0];
  if (!req) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThayYeuCau"));
  if (req.kind !== "rectify" || req.subject_type === "employee")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.khongPhaiYeuCauSua"));
  if (req.status !== "received" && req.status !== "in_progress")
    throw new AppError("INVALID_STATE", 409, t("err.privacy.yeuCauDaDong"));
  const type = req.subject_type as PublicSubject;
  requireValid(type, f);
  const cur = await readSubject(tx, actor.companyId, type, req.subject_id, true);
  if (!cur) throw new AppError("NOT_FOUND", 404, t("err.privacy.khongTimThayChuTheTheo"));
  if (cur.anonymized) throw new AppError("INVALID_STATE", 409, t("err.inquiry.daAnDanh"));
  if (cur.version !== version) throw new AppError("VERSION_CONFLICT", 409, t("err.shared.duLieuDaDoi"));
  const { table, text } = PUBLIC_SUBJECT[type];
  const next = { name: f.name, email: f.email?.toLowerCase() ?? null, phone: f.phone, [text]: f.text };
  const diff = maskedDiff(
    normalized({ name: cur.name, email: cur.email, phone: cur.phone, [text]: cur.text }),
    normalized(next),
  );
  if (diff.changed.length === 0) return [];
  const phone = await sealTextAsync(textColumn(table, "phone"), cur.id, f.phone);
  await tx.query(
    // sql-interp-allow: `table`/`text` là hằng PUBLIC_SUBJECT; mọi giá trị qua $n.
    `UPDATE ${table} SET name = $3, email = $4, phone = NULL, phone_enc = $5, phone_bidx = $6, ${text} = $7
      WHERE company_id = $1 AND id = $2`,
    [actor.companyId, cur.id, next.name, next.email, phone.enc, phone.bidx, f.text],
  );
  // Người đang xử lý liên hệ thấy ngay thông tin vừa đổi (có thể đang cầm số điện thoại cũ).
  if (type === "inquiry")
    await tx.query(
      `INSERT INTO inquiry_history (company_id, inquiry_id, from_status, to_status, actor_user_id, note)
       VALUES ($1, $2, $3, $3, $4, $5)`,
      [actor.companyId, cur.id, cur.status, actor.userId, t("msg.privacy.rectified")],
    );
  const corrected = [...new Set([...(req.result?.corrected_fields ?? []), ...diff.changed])];
  await tx.query(
    `UPDATE data_subject_request SET status = 'in_progress', handler = $3, result = $4 WHERE company_id = $1 AND id = $2`,
    [actor.companyId, requestId, actor.userId, JSON.stringify({ corrected_fields: corrected })],
  );
  await appendAudit(tx, {
    actorUserId: actor.userId,
    companyId: actor.companyId,
    action: "privacy.rectify",
    objectType: type,
    objectId: cur.id,
    before: diff.before,
    after: { ...diff.after, request_id: requestId },
    requestId: actor.requestId ?? null,
  });
  return diff.changed;
}

/** Trường đã sửa cho yêu cầu này: liên hệ/ứng viên lấy từ các lần `rectifySubject`; nhân viên lấy từ audit sửa hồ sơ kể từ lúc nhận. */
export async function correctedFields(
  tx: Queryable,
  companyId: string,
  r: { subject_type: string; subject_id: string; received_at: Date; result: unknown },
): Promise<string[]> {
  if (r.subject_type !== "employee")
    return (r.result as { corrected_fields?: string[] } | null)?.corrected_fields ?? [];
  const { rows } = await tx.query<{ field: string }>(
    `SELECT DISTINCT k.field FROM audit_event a CROSS JOIN LATERAL jsonb_object_keys(a.after) AS k(field)
      WHERE a.object_type = 'employee' AND a.object_id = $2 AND a.company_id = $1 AND a.action = 'employee.update'
        AND a.result = 'ok' AND a.occurred_at >= $3 ORDER BY k.field`,
    [companyId, r.subject_id, r.received_at],
  );
  return rows.map((x) => x.field);
}
