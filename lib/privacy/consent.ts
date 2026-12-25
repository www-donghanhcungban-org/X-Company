// Bản ghi đồng ý (CMP-RIGHTS-001, CMP-VN-001): CHỈ THÊM — cấp = dòng 'grant', rút = dòng 'withdraw' mới (không UPDATE).
// Trạng thái hiện hành của (chủ thể, mục đích) = event của dòng mới nhất. File công khai của miền privacy: form công khai
// (lib/inquiry) ghi đồng ý qua đây; worker hỏi `isProcessingBlocked` trước khi gửi sự kiện của chủ thể.
import { createHash } from "node:crypto";
import { appendAudit } from "../audit/index.ts";
import type { Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { env } from "../nen/env.ts";

export type SubjectType = "inquiry" | "job_application" | "employee";
export const CHANNEL_WEB_FORM = "web_form";
/** Đồng ý RIÊNG (tách khỏi đồng ý xử lý hồ sơ) để giữ hồ sơ ứng viên không trúng tuyển trong "kho nhân tài" (D-030). */
export const PURPOSE_TALENT_POOL = "talent_pool";
/**
 * Đồng ý RIÊNG của nhân viên cho việc thu vị trí GPS khi chấm công (T-051, D-032; Luật 91/2025 Điều 25.3, 31.3a). Chấm công
 * không phụ thuộc vào đồng ý này (QR vẫn dùng được). Rút đồng ý → dòng 'withdraw' mới → dừng thu ngay ở lần gửi kế tiếp.
 */
export const PURPOSE_GEO_ATTENDANCE = "geo_attendance";

/** Mục đích dựa trên đồng ý của từng loại chủ thể (employee: hồ sơ lao động xử lý theo hợp đồng, KHÔNG dựa trên đồng ý — chỉ GPS chấm công cần đồng ý riêng). */
export const CONSENT_PURPOSES = {
  inquiry: ["inquiry_contact"],
  job_application: ["job_application", PURPOSE_TALENT_POOL],
  employee: [PURPOSE_GEO_ATTENDANCE],
} as const satisfies Record<SubjectType, readonly string[]>;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[SubjectType][number];

/** Văn bản đồng ý hiển thị (tóm tắt) — băm cùng mục đích + phiên bản làm `ui_snapshot_hash`. Đổi chữ → đổi phiên bản. */
const CONSENT_TEXT: Record<string, string> = {
  inquiry_contact: t("msg.privacy.consent.inquiryContact"),
  job_application: t("msg.privacy.consent.jobApplication"),
  [PURPOSE_TALENT_POOL]: t("msg.privacy.consent.talentPool"),
  [PURPOSE_GEO_ATTENDANCE]: t("msg.privacy.consent.geoAttendance"),
};

/** Đúng văn bản được băm vào bản ghi đồng ý — màn hình phải hiện nguyên văn này. */
export const consentText = (purposeId: ConsentPurpose): string => CONSENT_TEXT[purposeId] ?? "";

export function consentSnapshotHash(purposeId: string, policyVersion: string): string {
  return createHash("sha256")
    .update(`${purposeId}\n${policyVersion}\n${CONSENT_TEXT[purposeId] ?? ""}`)
    .digest("hex");
}

export interface ConsentInput {
  companyId: string;
  subjectType: SubjectType;
  subjectId: string;
  purposeId: string;
  policyVersion: string;
  channel: string;
  at: Date;
}

/** Ghi sự kiện cấp đồng ý (trong giao dịch của người gọi — cùng commit với bản ghi chủ thể). */
export async function recordConsent(tx: Queryable, c: ConsentInput): Promise<void> {
  await tx.query(
    `INSERT INTO consent_record (company_id, subject_type, subject_id, purpose_id, policy_version, event, granted_at,
       channel, ui_snapshot_hash)
     VALUES ($1, $2, $3, $4, $5, 'grant', $6, $7, $8)`,
    [
      c.companyId,
      c.subjectType,
      c.subjectId,
      c.purposeId,
      c.policyVersion,
      c.at,
      c.channel,
      consentSnapshotHash(c.purposeId, c.policyVersion),
    ],
  );
}

export interface ConsentRow {
  purpose_id: string;
  policy_version: string;
  event: "grant" | "withdraw";
  granted_at: Date;
  channel: string;
  ui_snapshot_hash: string;
  withdrawn_at: Date | null;
}

/** Toàn bộ sự kiện đồng ý của chủ thể theo thứ tự ghi (truy vấn theo người dùng, CMP-RIGHTS-001). */
export async function listConsents(
  db: Queryable,
  subjectType: SubjectType,
  subjectId: string,
): Promise<ConsentRow[]> {
  const { rows } = await db.query<ConsentRow>(
    `SELECT purpose_id, policy_version, event, granted_at, channel, ui_snapshot_hash, withdrawn_at
       FROM consent_record WHERE subject_type = $1 AND subject_id = $2 ORDER BY id`,
    [subjectType, subjectId],
  );
  return rows;
}

interface ActivePurpose {
  purpose_id: string;
  policy_version: string;
  granted_at: Date;
  channel: string;
}

/** Mục đích đang có hiệu lực (sự kiện mới nhất là 'grant'). */
export async function activePurposes(
  db: Queryable,
  subjectType: SubjectType,
  subjectId: string,
): Promise<ActivePurpose[]> {
  const { rows } = await db.query<ActivePurpose & { event: string }>(
    `SELECT DISTINCT ON (purpose_id) purpose_id, policy_version, granted_at, channel, event
       FROM consent_record WHERE subject_type = $1 AND subject_id = $2 ORDER BY purpose_id, id DESC`,
    [subjectType, subjectId],
  );
  return rows.filter((r) => r.event === "grant");
}

/**
 * Rút đồng ý: thêm dòng 'withdraw' MỚI (cùng phiên bản của lần cấp mới nhất). Trả danh sách mục đích đã rút.
 * `only` giới hạn các mục đích cần rút (vd chỉ "kho nhân tài"); bỏ trống = rút mọi đồng ý đang hiệu lực.
 */
export async function withdrawConsent(
  tx: Queryable,
  companyId: string,
  subjectType: SubjectType,
  subjectId: string,
  now: Date,
  channel = "dsar",
  only?: readonly string[],
): Promise<string[]> {
  const active = (await activePurposes(tx, subjectType, subjectId)).filter(
    (a) => only === undefined || only.includes(a.purpose_id),
  );
  for (const a of active)
    await tx.query(
      `INSERT INTO consent_record (company_id, subject_type, subject_id, purpose_id, policy_version, event, granted_at,
         channel, ui_snapshot_hash, withdrawn_at)
       VALUES ($1, $2, $3, $4, $5, 'withdraw', $6, $7, $8, $9)`,
      [
        companyId,
        subjectType,
        subjectId,
        a.purpose_id,
        a.policy_version,
        a.granted_at,
        channel,
        consentSnapshotHash(a.purpose_id, a.policy_version),
        now,
      ],
    );
  return active.map((a) => a.purpose_id);
}

/**
 * Chủ thể đã rút đồng ý (cho mục đích này) hoặc đang bị hạn chế xử lý → không được xử lý tiếp. Hàng chưa có bản ghi
 * đồng ý nào KHÔNG bị coi là chặn (dữ liệu dựng ngoài luồng form); form công khai luôn ghi đồng ý cùng giao dịch.
 */
export async function isProcessingBlocked(
  db: Queryable,
  subjectType: SubjectType,
  subjectId: string,
  purposeId: string,
): Promise<boolean> {
  const { rows } = await db.query<{ last_event: string | null; restricted: boolean }>(
    `SELECT (SELECT event FROM consent_record
              WHERE subject_type = $1 AND subject_id = $2 AND purpose_id = $3 ORDER BY id DESC LIMIT 1) AS last_event,
            EXISTS (SELECT 1 FROM processing_restriction
                     WHERE subject_type = $1 AND subject_id = $2 AND kind = 'restrict' AND released_at IS NULL) AS restricted`,
    [subjectType, subjectId, purposeId],
  );
  return rows[0]!.last_event === "withdraw" || rows[0]!.restricted;
}

/**
 * Đồng ý `purposeId` đang CÓ HIỆU LỰC và chủ thể không bị hạn chế xử lý: sự kiện mới nhất của (chủ thể, mục đích) là 'grant'.
 * Ngược với `isProcessingBlocked`: không có bản ghi nào = KHÔNG có đồng ý (dùng cho mục đích bắt buộc có đồng ý, như GPS).
 */
export async function hasActiveConsent(
  db: Queryable,
  subjectType: SubjectType,
  subjectId: string,
  purposeId: string,
): Promise<boolean> {
  const { rows } = await db.query<{ last_event: string | null; restricted: boolean }>(
    `SELECT (SELECT event FROM consent_record
              WHERE subject_type = $1 AND subject_id = $2 AND purpose_id = $3 ORDER BY id DESC LIMIT 1) AS last_event,
            EXISTS (SELECT 1 FROM processing_restriction
                     WHERE subject_type = $1 AND subject_id = $2 AND kind = 'restrict' AND released_at IS NULL) AS restricted`,
    [subjectType, subjectId, purposeId],
  );
  return rows[0]!.last_event === "grant" && !rows[0]!.restricted;
}

/** Phiên bản văn bản đồng ý `msg.privacy.consent.geoAttendance`: đổi chữ thì đổi số này. */
export const GEO_NOTICE_VERSION = "2026-10-19";
const CHANNEL_APP = "app";

export interface GeoConsentState {
  /** Công ty đã bật thu vị trí. Tắt thì không ghi vị trí của ai, kể cả người đã đồng ý. */
  enabled: boolean;
  granted: boolean;
  /** Đồng ý đang có là cho văn bản cũ: mời đồng ý lại (vẫn rút được). */
  outdated: boolean;
  since: Date | null;
  /** Đổi sau mỗi lần cấp/rút. Màn hình gửi kèm để hai lần bấm ở hai trạng thái không dùng chung khoá Idempotency. */
  revision: string;
  /** Đang hạn chế xử lý → không ghi vị trí dù đã đồng ý. */
  restricted: boolean;
}

const activeGeo = async (db: Queryable, employeeId: string) =>
  (await activePurposes(db, "employee", employeeId)).find((a) => a.purpose_id === PURPOSE_GEO_ATTENDANCE);

export async function getGeoConsent(db: Queryable, employeeId: string): Promise<GeoConsentState> {
  const active = await activeGeo(db, employeeId);
  const { rows } = await db.query<{ restricted: boolean; revision: string }>(
    `SELECT EXISTS (SELECT 1 FROM processing_restriction
                     WHERE subject_type = 'employee' AND subject_id = $1 AND kind = 'restrict' AND released_at IS NULL) AS restricted,
            COALESCE((SELECT max(id) FROM consent_record
                       WHERE subject_type = 'employee' AND subject_id = $1 AND purpose_id = $2), 0)::text AS revision`,
    [employeeId, PURPOSE_GEO_ATTENDANCE],
  );
  return {
    enabled: env("GEO_CAPTURE_ENABLED"),
    granted: active !== undefined,
    outdated: active !== undefined && active.policy_version !== GEO_NOTICE_VERSION,
    since: active?.granted_at ?? null,
    revision: rows[0]!.revision,
    restricted: rows[0]!.restricted,
  };
}

/**
 * Cấp (`consent`) hoặc rút đồng ý của chính mình; đã đúng trạng thái (và đúng phiên bản văn bản) thì không ghi thêm. Gọi
 * trong giao dịch.
 */
export async function setGeoConsent(
  tx: Queryable,
  actor: { userId: string; companyId: string; employeeId: string | null; requestId?: string | null },
  consent: boolean,
  now: Date = new Date(),
): Promise<void> {
  const id = actor.employeeId;
  if (id === null) throw new AppError("NO_EMPLOYEE", 403, t("err.shared.taiKhoanKhongGanHoSo"));
  if (consent && !env("GEO_CAPTURE_ENABLED"))
    throw new AppError("GEO_DISABLED", 409, t("err.privacy.geoDisabled"));
  // Chờ đường xoá/nghỉ việc đang giữ hồ sơ rồi mới xét tài khoản: không ghi đồng ý cho người vừa bị xoá. Khoá hàng trước,
  // khoá audit sau — cùng thứ tự với đường xoá.
  await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR SHARE", [actor.companyId, id]);
  const live = await tx.query(
    "SELECT 1 FROM app_user WHERE id = $1 AND disabled_at IS NULL AND NOT employment_ended(employee_id, $2)",
    [actor.userId, now],
  );
  if (live.rowCount === 0) throw new AppError("FORBIDDEN", 403, t("err.shared.banKhongCoQuyenThucHien"));
  // Hai thiết bị bấm cùng lúc: chỉ một bên thấy trạng thái cũ.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('consent:' || $1, 0))", [id]);
  const active = await activeGeo(tx, id);
  if (consent ? active?.policy_version === GEO_NOTICE_VERSION : active === undefined) return;
  if (consent)
    await recordConsent(tx, {
      companyId: actor.companyId,
      subjectType: "employee",
      subjectId: id,
      purposeId: PURPOSE_GEO_ATTENDANCE,
      policyVersion: GEO_NOTICE_VERSION,
      channel: CHANNEL_APP,
      at: now,
    });
  else await withdrawConsent(tx, actor.companyId, "employee", id, now, CHANNEL_APP, [PURPOSE_GEO_ATTENDANCE]);
  await appendAudit(tx, {
    companyId: actor.companyId,
    actorUserId: actor.userId,
    action: consent ? "consent.grant" : "consent.withdraw",
    objectType: "consent",
    objectId: id,
    requestId: actor.requestId ?? null,
    // Rút: ghi phiên bản của đúng lần đồng ý bị rút.
    after: {
      purpose: PURPOSE_GEO_ATTENDANCE,
      policy_version: consent ? GEO_NOTICE_VERSION : active!.policy_version,
    },
  });
}
