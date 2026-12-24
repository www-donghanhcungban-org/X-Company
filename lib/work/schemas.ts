// Thân request của dự án, công việc, giờ dự án (SPEC-work). Thông điệp nói cách sửa vì ApiForm hiện nguyên văn dưới ô
// (docs/design/ADMIN-UI.md). Ô bỏ trống gửi null nên trường không bắt buộc là `nullish`.
import { z } from "zod";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { uuidField } from "../nen/uuid.ts";

const need = { error: t("err.work.field.required") };
const tooLong = (max: number) => ({ error: t("err.work.field.tooLong", { max }) });
const text = (max: number) => z.string(need).trim().min(1, need).max(max, tooLong(max));
const longText = (max: number) => z.string(need).max(max, tooLong(max)).nullish();
const pick = uuidField(t("err.work.field.pick"));
const date = dateField(t("err.work.field.date"));
const int = (min: number, max: number) => {
  const range = { error: t("err.work.field.int", { min, max }) };
  return z.number(range).int(range).min(min, range).max(max, range);
};
const bool = z.boolean({ error: t("err.work.field.pick") });
const version = z
  .number({ error: t("err.work.field.version") })
  .int()
  .positive();
const reason = text(1000);

export const PROJECT_STATUSES = ["active", "on_hold", "closed"] as const;
/** Số người phối hợp tối đa của một việc (chặn thân request phình, không phải luật nghiệp vụ). */
const MAX_COLLABORATORS = 50;

export const ProjectCreateBody = z.object({
  code: text(30),
  name: text(200),
  manager_employee_id: pick,
  start_date: date.nullish(),
  due_date: date.nullish(),
});

export const ProjectUpdateBody = z.object({
  version,
  name: text(200),
  manager_employee_id: pick,
  start_date: date.nullish(),
  due_date: date.nullish(),
  status: z.enum(PROJECT_STATUSES, { error: t("err.work.field.pick") }),
  reason,
});

export const ProjectManagerBody = z.strictObject({ manager_employee_id: pick, version, reason });

export const MemberBody = z.object({ employee_id: pick });

export const WorkPackageBody = z.object({ code: text(30), name: text(200), parent_id: pick.nullish() });

export const MilestoneBody = z.object({ name: text(200), due_date: date });

export const MilestoneUpdateBody = z.object({
  version,
  name: text(200),
  due_date: date,
  achieved: bool,
  reason,
});

export const BaselineBody = z.object({
  weights: z.record(uuidField(), int(0, 1_000_000), { error: t("err.work.field.weights") }),
  reason,
});

export const BaselineDecisionBody = z.object({ note: longText(1000) });

const collaborators = z.array(pick).max(MAX_COLLABORATORS, tooLong(MAX_COLLABORATORS));

export const TaskCreateBody = z.object({
  project_id: pick,
  work_package_id: pick.nullish(),
  title: text(300),
  description: longText(5000),
  responsible_employee_id: pick,
  reviewer_employee_id: pick.nullish(),
  collaborator_ids: collaborators.optional(),
  due_date: date.nullish(),
  priority: int(1, 4).optional(),
  estimate_minutes: int(1, 1_000_000).nullish(),
  requires_acceptance: bool.optional(),
  acceptance_criteria: longText(5000),
  evidence_required: bool.optional(),
});

/** Chỉ khoá CÓ trong thân mới bị đổi: khoá vắng = giữ nguyên, `null` = xoá giá trị. */
export const TaskUpdateBody = z.object({
  version,
  title: text(300).optional(),
  description: longText(5000),
  work_package_id: pick.nullish(),
  responsible_employee_id: pick.optional(),
  reviewer_employee_id: pick.nullish(),
  collaborator_ids: collaborators.optional(),
  due_date: date.nullish(),
  priority: int(1, 4).optional(),
  estimate_minutes: int(1, 1_000_000).nullish(),
  acceptance_criteria: longText(5000),
  evidence_required: bool.optional(),
  reported_pct: int(0, 100).optional(),
  reason: longText(1000),
});

/** Bằng chứng: liên kết/ghi chú, hoặc tài liệu đã tải lên chính công việc này (`ref` = document_id). */
export const EvidenceBody = z.object({
  kind: z.enum(["file", "link", "note"], { error: t("err.work.field.pick") }),
  ref: text(2000),
});

export const FEEDBACK_KINDS = ["overload", "missing_condition"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

/** Phản hồi kế hoạch của người làm: đúng `version` đang xem, lý do bắt buộc. */
export const FeedbackBody = z.strictObject({
  version,
  kind: z.enum(FEEDBACK_KINDS, { error: t("err.work.field.pick") }),
  reason,
});

export const CHECKLIST_TEXT_MAX = 300;
export const ChecklistAddBody = z.strictObject({ text: text(CHECKLIST_TEXT_MAX) });
/** `version` là phiên bản của MỤC checklist, không phải của việc. */
export const ChecklistOpBody = z.strictObject({ version });

export const DependencyBody = z.object({ predecessor_id: pick });

export const TimesheetBody = z.object({
  task_id: pick,
  business_date: date,
  minutes: int(1, 1440),
  note: longText(1000),
});

export const ExplainBody = z.object({ employee_id: pick, business_date: date, note: reason });
