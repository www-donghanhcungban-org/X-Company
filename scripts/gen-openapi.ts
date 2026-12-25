// BASE-DOC-007, BE-API-001, BE-API-008: SINH hợp đồng OpenAPI 3.1 `docs/api/openapi.json` từ registry route↔schema
// (dưới đây) + schema zod thật của các route (z.toJSONSchema). `npm run -s gen:openapi` ghi tệp; `npm run -s check:openapi`
// sinh lại trong bộ nhớ và so với tệp đã commit. Chỉ chạy ở script/docs — KHÔNG import vào app/ (không phình JS client).
//
// Quy tắc registry: mỗi tệp route.ts dưới app/api có đúng một mục, khai từng phương thức đã export. `source` trỏ tới
// hàm xử lý thật (`lib/<miền>/<tệp>.ts#<tên>`) — check-openapi.ts đối chiếu với tệp route.ts và với cờ idempotent trong mã.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import * as prettier from "prettier";
import * as z from "zod";
import { EventBody, ReviewBody } from "../lib/attendance/routes.ts";
import { APPROVAL_TYPES, BLOCKED_REASONS } from "../lib/attendance/approvals.ts";
import { AttendancePolicyBody, OtPolicyBody } from "../lib/attendance/policy-routes.ts";
import {
  AdjustmentBody,
  DecisionBody,
  LeaveRequestBody,
  OtRequestBody,
  TripBody,
} from "../lib/attendance/request-routes.ts";
import { PERIOD_FLOW } from "../lib/attendance/period.ts";
import {
  LocationProofBody,
  PeriodAdvanceBody,
  PeriodCreateBody,
  PeriodExplainBody,
  HolidayBody,
  HolidayRemoveBody,
  PeriodReceiptBody,
  PeriodConfirmBody,
} from "../lib/attendance/period-routes.ts";
import {
  LeaveCancelBody,
  LeaveLedgerBody,
  LeaveTypeBody,
  LeaveTypeUpdateBody,
} from "../lib/attendance/leave-routes.ts";
import { REQUEST_STATUSES, REQUEST_TYPES } from "../lib/attendance/my-requests.ts";
import {
  AssignShiftsBody,
  ShiftRangeBody,
  ShiftTemplateBody,
  ShiftTemplateUpdateBody,
} from "../lib/attendance/shift-routes.ts";
import { FILE_OBJECT_TYPES, OBJECT_TYPES } from "../lib/files/index.ts";
import { ObjectRef } from "../lib/files/routes.ts";
import { LoginBody, MfaBody } from "../lib/identity/routes.ts";
import {
  ChangePasswordBody,
  CreateUserBody,
  GrantBody,
  GrantEndBody,
  ReasonBody,
  ResetPasswordBody,
  TerminateBody,
  TerminateCancelBody,
} from "../lib/identity/user-routes.ts";
import {
  AssignmentBody,
  AssignmentCancelBody,
  BranchBody,
  DepartmentBody,
  DepartmentMoveBody,
  EmployeeBody,
  EmployeeUpdateBody,
  UnitUpdateBody,
  WorksiteBody,
  WorksiteUpdateBody,
} from "../lib/org/routes.ts";
import { ApplicationInput, InquiryInput } from "../lib/inquiry/index.ts";
import { ApplicationStatusBody, InquiryRouteBody, InquiryUpdateBody } from "../lib/inquiry/routes.ts";
import { PAGE_TYPES } from "../lib/cms/index.ts";
import { PAGE_FILTERS } from "../lib/cms/admin.ts";
import { CreatePageBody, PAGE_ACTIONS, REVISION_ACTIONS } from "../lib/cms/routes.ts";
import { Batch } from "../lib/offline/sync-route.ts";
import { CreateRequestInput, KINDS as PRIVACY_KINDS } from "../lib/privacy/index.ts";
import { RumInput } from "../lib/rum/index.ts";
import { ClientErrorInput, ERROR_SOURCES, RELEASE_RE } from "../lib/errors/index.ts";
import {
  ACTIONS as PRIVACY_ACTIONS,
  ActionBody,
  DeleteOwnAccountBody,
  GeoConsentBody,
  RectifyBody,
  STATUSES,
} from "../lib/privacy/routes.ts";
import { ACTIONS as TASK_ACTIONS, Body as TaskActionBody } from "../lib/work/routes.ts";
import { CHECKLIST_OPS } from "../lib/work/checklist.ts";
import * as work from "../lib/work/schemas.ts";
import { REF_TYPES as NOTIFICATION_REF_TYPES } from "../lib/notify/index.ts";
import {
  PushSubscribeBody,
  PushUnsubscribeBody,
  ReadBody as NotificationReadBody,
} from "../lib/notify/routes.ts";
import { TRIP_KINDS } from "../lib/attendance/trips.ts";
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, PAGE_MAX_OFFSET } from "../lib/nen/pagination.ts";

const root = path.resolve(import.meta.dirname, "..");
export const OPENAPI_FILE = "docs/api/openapi.json";

type Json = Record<string, unknown>;
type Auth = "public" | "session" | "metrics";
type Idem = "guard" | "handler" | "none";

interface Param {
  name: string;
  in: "path" | "query" | "header";
  schema: Json;
  required?: boolean;
  description: string;
}

interface Resp {
  description: string;
  /** Tên schema trong components.schemas (JSON). */
  schema?: string;
  /** Thân không phải JSON (kiểu → mô tả). */
  raw?: { type: string; schema: Json };
  headers?: Record<string, { description: string; schema: Json }>;
}

interface Op {
  source: string;
  operationId: string;
  tag: string;
  summary: string;
  description?: string;
  auth?: Auth;
  /** Quyền kiểm ở server (mô tả; nguồn: lib/authz + docs/ROUTES.md). */
  permission?: string;
  idempotency: Idem;
  rateLimited?: boolean;
  params?: Param[];
  paged?: boolean;
  body?: { kind: "json"; schema: string } | { kind: "multipart"; schema: string };
  ok: Record<number, Resp>;
  /** Mã lỗi riêng của route (ngoài tập suy ra từ auth/idempotency/body). */
  errors?: number[];
  /** Lý do duyệt phá vỡ hợp đồng (QA-INT-007): ghi vào operation dưới `x-breaking-approved`. */
  breakingApproved?: string;
}

/** Duyệt xoá operation (QA-INT-007): `"METHOD /path": "lý do"` → `x-breaking-approved-removals` ở gốc tài liệu. Mặc định rỗng. */
export const REMOVAL_APPROVALS: Record<string, string> = {};

type Registry = Record<string, Partial<Record<"GET" | "POST", Op>>>;

const uuid = { type: "string", format: "uuid" };
const dateTime = { type: "string", format: "date-time" };
const nullable = (s: Json): Json => ({ ...s, type: [s.type, "null"] });
const eventStatus = {
  type: "string",
  enum: ["accepted", "needs_review", "rejected"],
  description: "`rejected` chỉ trả khi gửi lặp một lần chấm mà người quản lý đã bác.",
};
const idParam = (what: string): Param => ({
  name: "id",
  in: "path",
  required: true,
  schema: uuid,
  description: what,
});
const pageParams = ["Limit", "Offset"];

// ---- schema phản hồi viết tay (thân JSON do `json(...)` trả về; zod chỉ có cho request) -------------------------------

const obj = (props: Record<string, Json>, required: string[] = Object.keys(props)): Json => ({
  type: "object",
  properties: props,
  required,
});
const pageOf = (item: string): Json =>
  obj({
    items: { type: "array", items: { $ref: `#/components/schemas/${item}` } },
    limit: { type: "integer", minimum: 1, maximum: PAGE_MAX_LIMIT },
    offset: { type: "integer", minimum: 0, maximum: PAGE_MAX_OFFSET },
    next_offset: { type: ["integer", "null"], description: "Offset của trang kế; null khi đã hết." },
  });

/** Một nhóm kết quả tìm kiếm: tối đa 20 mục, `more` = còn nữa. */
const foundOf = (props: Record<string, Json>): Json =>
  obj({ items: { type: "array", items: obj(props) }, more: { type: "boolean" } });

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
/** Một trang phiên bản chính sách, kèm dấu của lịch để gửi lại khi đổi. */
const withTag = (item: string, extra: Record<string, Json>): Json => {
  const page = pageOf(item);
  const props = { tag: { type: "string", description: "Dấu của lịch; gửi lại ở POST." }, ...extra };
  return obj({ ...(page.properties as Record<string, Json>), ...props });
};
const policyState = { type: "string", enum: ["upcoming", "current", "past"] };
const intProps = (names: readonly string[], unit: string): Record<string, Json> =>
  Object.fromEntries(names.map((n) => [n, { type: "integer", minimum: 0, description: unit }]));
const THRESHOLD_PROPS = intProps(
  [
    "clock_skew_max_sec",
    "offline_max_age_sec",
    "future_tolerance_sec",
    "qr_ttl_sec",
    "qr_clock_leeway_sec",
    "duplicate_window_sec",
    "qr_offline_review_sec",
  ],
  "Giây.",
);
const OT_LIMIT_PROPS = intProps(
  ["max_ot_day_minutes", "max_total_day_minutes", "max_month_minutes", "max_year_minutes"],
  "Phút.",
);

const SCHEMAS: Record<string, Json> = {
  Problem: {
    type: "object",
    description:
      "Lỗi theo RFC 9457 (application/problem+json). Giữ thêm `error` và `code`/`message` để client cũ không vỡ.",
    required: ["type", "title", "status", "detail", "instance", "code", "message", "request_id", "error"],
    properties: {
      type: { type: "string", description: "URI loại lỗi, dạng /problems/<code-gạch-nối>." },
      title: { type: "string" },
      status: { type: "integer", minimum: 400, maximum: 599 },
      detail: { type: "string", description: "Thông điệp tiếng Việt cho người dùng." },
      instance: { type: "string", description: "urn:uuid:<request_id>." },
      code: { type: "string", description: "Mã ổn định SNAKE_UPPER (ví dụ VALIDATION, VERSION_CONFLICT)." },
      message: { type: "string" },
      request_id: { type: "string", format: "uuid" },
      trace_id: { type: "string" },
      fields: {
        type: "array",
        description: "Lỗi theo trường (khi 400 VALIDATION).",
        items: obj({ path: { type: "string" }, message: { type: "string" } }),
      },
      error: obj(
        {
          code: { type: "string" },
          message: { type: "string" },
          details: { type: "object", additionalProperties: true },
        },
        ["code", "message"],
      ),
    },
  },
  OkResult: obj({ ok: { type: "boolean", const: true } }),
  IdResult: obj({ id: uuid }),
  UserCreateResult: obj({
    id: uuid,
    temporary_password: {
      type: ["string", "null"],
      description: "Chỉ có ở phản hồi lần đầu; null khi phát lại.",
    },
  }),
  TemporaryPasswordResult: obj({
    temporary_password: {
      type: ["string", "null"],
      description: "Chỉ có ở phản hồi lần đầu; null khi phát lại.",
    },
  }),
  ChangePasswordResult: obj({
    csrf_token: { type: ["string", "null"], description: "Token CSRF của phiên mới; null khi phát lại." },
  }),
  CodeResult: obj({ code: { type: "string", description: "Mã tra cứu (YC-… / UV-…)." } }),
  HealthResult: obj({ status: { type: "string", enum: ["ok", "shutting_down", "db_unavailable"] } }),
  LoginResult: obj({ user_id: uuid, csrf_token: { type: "string" } }),
  MfaChallengeResult: obj(
    {
      mfa: {
        type: "string",
        enum: ["totp", "totp_enroll"],
        description:
          "`totp`: nhập mã từ ứng dụng xác thực; `totp_enroll`: đăng ký lần đầu (tin lần đầu) rồi nhập mã.",
      },
      challenge: {
        type: "string",
        description:
          "Token thử thách 256 bit (hạn 5 phút, tối đa 5 lần sai); gửi lại ở POST /api/app/auth/mfa.",
      },
      secret: {
        type: "string",
        description: "Chỉ khi `totp_enroll`: bí mật base32 (RFC 4648, không padding).",
      },
      otpauth_uri: {
        type: "string",
        description: "Chỉ khi `totp_enroll`: URI otpauth://totp/… cho ứng dụng xác thực.",
      },
    },
    ["mfa", "challenge"],
  ),
  LoginResponse: {
    description:
      "Đã đăng nhập (`LoginResult`, có cookie) hoặc cần bước TOTP (`MfaChallengeResult`, KHÔNG cookie).",
    oneOf: [
      { $ref: "#/components/schemas/LoginResult" },
      { $ref: "#/components/schemas/MfaChallengeResult" },
    ],
  },
  MeResult: obj(
    {
      user_id: uuid,
      company_id: uuid,
      employee_id: nullable(uuid),
      email: { type: "string" },
      display_name: { type: "string" },
      roles: {
        type: "array",
        items: obj({
          role: { type: "string" },
          scope_type: { type: "string" },
          scope_id: nullable(uuid),
        }),
      },
      csrf_token: { type: "string" },
    },
    ["user_id", "company_id", "employee_id", "roles", "csrf_token"],
  ),
  TaskItem: obj({
    id: uuid,
    title: { type: "string" },
    status: { type: "string" },
    due_date: nullable({ type: "string", format: "date" }),
    priority: { type: "integer" },
    version: { type: "integer", minimum: 1 },
    project_name: { type: "string" },
    role: { type: "string", enum: ["responsible", "reviewer"] },
  }),
  TaskPage: pageOf("TaskItem"),
  VersionResult: obj({ id: uuid, version: { type: "integer", minimum: 1 } }),
  AssignWarning: obj({
    code: { type: "string", enum: ["ASSIGNEE_ON_LEAVE"] },
    employee_id: uuid,
    date: { type: "string", format: "date" },
  }),
  TaskCreateResult: obj({
    id: uuid,
    warnings: { type: "array", items: { $ref: "#/components/schemas/AssignWarning" } },
  }),
  TaskUpdateResult: obj({
    id: uuid,
    version: { type: "integer", minimum: 1 },
    warnings: { type: "array", items: { $ref: "#/components/schemas/AssignWarning" } },
  }),
  EvidenceItem: obj({
    id: uuid,
    kind: { type: "string", enum: ["file", "link", "note"] },
    ref: { type: "string", description: "Liên kết, ghi chú, hoặc id tài liệu khi `kind` là `file`." },
    file_id: nullable(uuid),
    file_name: nullable({ type: "string" }),
    added_by: nullable({ type: "string" }),
    added_at: dateTime,
  }),
  EvidencePage: pageOf("EvidenceItem"),
  SearchResult: obj({
    tasks: foundOf({
      id: uuid,
      title: { type: "string" },
      status: { type: "string" },
      project_name: { type: "string" },
    }),
    projects: foundOf({
      id: uuid,
      code: { type: "string" },
      name: { type: "string" },
      status: { type: "string", enum: ["active", "on_hold", "closed"] },
    }),
    documents: foundOf({
      id: uuid,
      title: { type: "string" },
      object_type: { type: "string", enum: ["task", "project"] },
      object_id: uuid,
      object_name: { type: "string" },
    }),
  }),
  ProjectItem: obj({
    id: uuid,
    code: { type: "string" },
    name: { type: "string" },
    status: { type: "string", enum: [...work.PROJECT_STATUSES] },
    manager_name: { type: "string" },
    start_date: nullable({ type: "string", format: "date" }),
    due_date: nullable({ type: "string", format: "date" }),
    open_tasks: { type: "integer", minimum: 0 },
  }),
  ProjectPage: pageOf("ProjectItem"),
  ProjectProgress: obj({
    baseline_version: nullable({ type: "integer" }),
    planned_pct: nullable({ type: "number" }),
    reported_pct: nullable({ type: "number" }),
    accepted_pct: nullable({ type: "number" }),
    tasks_outside_baseline: { type: "integer", minimum: 0 },
    leaves: {
      type: "array",
      items: obj({
        work_package_id: uuid,
        weight: { type: "number" },
        planned_ratio: { type: "number", minimum: 0, maximum: 1 },
        reported_ratio: { type: "number", minimum: 0, maximum: 1 },
        accepted_ratio: { type: "number", minimum: 0, maximum: 1 },
      }),
    },
  }),
  TimesheetItem: obj({
    id: uuid,
    task_id: uuid,
    task_title: { type: "string" },
    project_name: { type: "string" },
    business_date: { type: "string", format: "date" },
    minutes: { type: "integer", minimum: 1, maximum: 1440 },
    note: nullable({ type: "string" }),
    status: { type: "string", enum: ["submitted", "approved", "rejected"] },
    decision_note: nullable({ type: "string" }),
  }),
  TimesheetPage: pageOf("TimesheetItem"),
  ReconciliationResult: obj({
    items: {
      type: "array",
      items: obj({
        business_date: { type: "string", format: "date" },
        present_minutes: nullable({ type: "integer" }),
        ot_approved_minutes: { type: "integer" },
        project_approved_minutes: { type: "integer" },
        project_pending_minutes: { type: "integer" },
        diff_minutes: nullable({ type: "integer" }),
        note: nullable({ type: "string" }),
        warnings: {
          type: "array",
          items: { type: "string", enum: ["PROJECT_GT_PRESENT", "DIFF_NEEDS_REASON"] },
        },
      }),
    },
  }),
  TaskTransitionResult: obj({ id: uuid, version: { type: "integer", minimum: 1 } }),
  NotificationItem: obj({
    id: uuid,
    topic: {
      type: "string",
      description:
        "Chủ đề sự kiện (inquiry.assigned, inquiry.received, application.received, task.<hành động>, request.approved, request.rejected).",
    },
    ref_type: { type: "string", enum: [...NOTIFICATION_REF_TYPES] },
    ref_id: uuid,
    code: nullable({ type: "string", description: "Mã tra cứu của đối tượng (không phải tên/email)." }),
    created_at: dateTime,
    read_at: nullable(dateTime),
  }),
  NotificationPage: {
    ...pageOf("NotificationItem"),
    properties: {
      ...(pageOf("NotificationItem").properties as Json),
      unread: { type: "integer", minimum: 0, description: "Tổng số thông báo chưa đọc của người gọi." },
    },
    required: ["items", "limit", "offset", "next_offset", "unread"],
  },
  ErrorGroup: obj({
    id: { type: "string", pattern: "^[0-9]+$", description: "Id nhóm (bigint dạng chuỗi)." },
    source: { type: "string", enum: [...ERROR_SOURCES] },
    release: { type: "string", pattern: RELEASE_RE.source },
    group_key: {
      type: "string",
      pattern: "^[0-9a-f]{64}$",
      description: "Fingerprint của nhóm: sha256 của nguồn + loại lỗi + khung stack đầu đã chuẩn hoá.",
    },
    error_type: { type: "string" },
    message: { type: "string", description: "Thông điệp đã che bí mật/PII." },
    stack: nullable({
      type: "string",
      description: "Dòng khung đã chuẩn hoá (giữ dòng:cột để giải source map).",
    }),
    page: nullable({ type: "string", description: "Nhãn trang đã chuẩn hoá." }),
    context: nullable({ type: "string" }),
    occurrence_count: { type: "integer", minimum: 1 },
    first_seen_at: dateTime,
    last_seen_at: dateTime,
  }),
  ErrorGroupPage: pageOf("ErrorGroup"),
  CmsPageItem: obj({
    id: uuid,
    type: { type: "string", enum: [...PAGE_TYPES] },
    slug: { type: "string" },
    archived_at: { ...nullable(dateTime), description: "Mốc gỡ gần nhất; không có nghĩa là trang đang ẩn." },
    title: { type: "string" },
    state: { type: "string", enum: PAGE_FILTERS.filter((s) => s !== "in_review") },
    live_version: nullable({ type: "integer", minimum: 1 }),
    next_publish_at: nullable(dateTime),
    last_version: { type: "integer", minimum: 1 },
    last_status: { type: "string", enum: ["draft", "in_review", "approved", "published"] },
    in_review: { type: "boolean" },
    tag: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Dấu phiên bản để gửi kèm thao tác." },
  }),
  CmsPagePage: pageOf("CmsPageItem"),
  CmsPageCreated: obj({ id: uuid, revision_id: uuid }),
  NotificationReadResult: obj({
    updated: { type: "integer", minimum: 0, description: "Số thông báo vừa chuyển sang đã đọc." },
    unread: { type: "integer", minimum: 0 },
  }),
  PushSubscriptionState: obj({
    subscribed: { type: "boolean", description: "Trình duyệt này còn đăng ký ở máy chủ hay không." },
  }),
  ApprovalItem: obj({
    type: { type: "string", enum: [...APPROVAL_TYPES] },
    id: uuid,
    employeeId: uuid,
    employeeName: { type: "string" },
    summary: { type: "string" },
    createdAt: dateTime,
    dueAt: {
      ...nullable(dateTime),
      description:
        "Hạn xử lý; null = chưa tới lượt người duyệt (làm thêm chưa có đồng ý). Quá hạn thì đơn vẫn chờ.",
    },
    overdue: { type: "boolean" },
    dueSoon: { type: "boolean", description: "Còn dưới 12 giờ tới hạn." },
    blockedReason: {
      type: ["string", "null"],
      enum: [...BLOCKED_REASONS, null],
      description:
        "Vì sao người gọi chưa duyệt được đơn này (vẫn từ chối được), xét ở lúc đọc; null = duyệt được.",
    },
  }),
  ApprovalPage: pageOf("ApprovalItem"),
  ShiftItem: obj({
    id: uuid,
    employee_id: uuid,
    employee_code: { type: "string" },
    employee_name: { type: "string" },
    business_date: { type: "string", format: "date", description: "Ngày bắt đầu ca." },
    shift_name: { type: "string" },
    start: { type: "string", description: "HH:MM." },
    end: { type: "string", description: "HH:MM; ≤ `start` là ca qua đêm." },
    worksite: nullable({ type: "string" }),
  }),
  ShiftPage: pageOf("ShiftItem"),
  ShiftAssignResult: obj({
    created: { type: "integer", minimum: 0 },
    skipped: { type: "integer", minimum: 0, description: "Ca y hệt đã có sẵn." },
    rest_note: {
      type: "string",
      description: "Câu tóm tắt cảnh báo nghỉ theo luật, để hiện cho người giao ca.",
    },
    rest_warning_count: { type: "integer", minimum: 0, description: "Tổng số cảnh báo nghỉ." },
    rest_warnings: {
      type: "array",
      maxItems: 50,
      items: ref("RestWarning"),
      description: "Tối đa 50 cảnh báo đầu; chỉ cảnh báo, ca vẫn được giao.",
    },
  }),
  RestWarning: obj({
    shift_assignment_id: uuid,
    employee_id: uuid,
    employee_code: { type: "string" },
    business_date: { type: "string", format: "date" },
    code: { type: "string", enum: ["BREAK_TOO_SHORT", "REST_BETWEEN_SHIFTS", "WEEKLY_REST"] },
    actual_minutes: { type: "integer", description: "Thời gian nghỉ thực tế." },
    required_minutes: { type: "integer", minimum: 0, description: "Mức tối thiểu theo luật." },
  }),
  ShiftRemoveResult: obj({ removed: { type: "integer", minimum: 1 } }),
  LedgerResult: obj({ posted: { type: "integer", minimum: 1, description: "Số bút toán đã ghi." } }),
  MyRequest: obj({
    type: { type: "string", enum: [...REQUEST_TYPES] },
    id: uuid,
    leave_type: nullable({ type: "string", description: "Tên loại nghỉ (đơn nghỉ)." }),
    start_at: nullable({ ...dateTime, description: "Nghỉ: từ lúc; sửa công: giờ sự kiện." }),
    end_at: nullable(dateTime),
    business_date: nullable({
      type: "string",
      format: "date",
      description: "Ngày của đơn làm thêm; ngày đầu của đơn công tác, làm từ xa.",
    }),
    end_date: nullable({ type: "string", format: "date", description: "Ngày cuối (công tác, từ xa)." }),
    trip_kind: { type: ["string", "null"], enum: [...TRIP_KINDS, null], description: "Công tác hay từ xa." },
    event_kind: nullable({ type: "string", description: "Loại sự kiện (sửa công)." }),
    action: nullable({
      type: "string",
      description: "Sửa công: add_event (thêm lần chấm) hoặc void_event (huỷ lần chấm).",
    }),
    minutes: nullable({ type: "integer" }),
    awaiting_consent: { type: "boolean", description: "Đơn làm thêm còn chờ người lao động đồng ý." },
    status: { type: "string", enum: [...REQUEST_STATUSES] },
    decision_note: nullable({ type: "string", description: "Ghi chú của người duyệt." }),
    created_at: dateTime,
  }),
  MyRequestPage: {
    ...pageOf("MyRequest"),
    properties: {
      ...(pageOf("MyRequest").properties as Json),
      balances: {
        type: "array",
        items: obj({
          leave_type_id: uuid,
          name: { type: "string" },
          minutes: { type: "integer", description: "Số dư (tổng sổ, phút)." },
          pending_minutes: { type: "integer", description: "Phút trong đơn còn chờ duyệt." },
        }),
      },
    },
    required: ["items", "limit", "offset", "next_offset", "balances"],
  },
  EventResult: obj({
    event_id: uuid,
    status: eventStatus,
    review_reason: nullable({ type: "string" }),
    review_text: nullable({
      type: "string",
      description: "Câu tiếng Việt cho review_reason; `rejected` thì là câu báo lần chấm không được tính.",
    }),
    server_received_at: dateTime,
    shift_assignment_id: nullable(uuid),
    geo_stored: { type: "boolean" },
  }),
  QrResult: obj({
    token: { type: "string" },
    ttl_sec: { type: "integer" },
    expires_at: dateTime,
    svg: obj({
      size: { type: "integer", description: "Cạnh viewBox." },
      d: { type: "string", description: "Path SVG của mã QR mở trang xác nhận chấm công." },
    }),
  }),
  LocationProofResult: obj({
    valid_from: dateTime,
    carried_note: {
      type: "string",
      description: "Câu nêu các bản đã hẹn bị đổi theo, để hiện cho người lưu.",
    },
  }),
  AttendancePolicyLevels: obj({ ...THRESHOLD_PROPS, require_location_proof: { type: "boolean" } }),
  AttendancePolicyItem: obj({
    id: uuid,
    valid_from: dateTime,
    state: policyState,
    ...THRESHOLD_PROPS,
    require_location_proof: { type: "boolean" },
    source_note: nullable({ type: "string" }),
  }),
  AttendancePolicyPage: withTag("AttendancePolicyItem", { current: ref("AttendancePolicyLevels") }),
  OtLimits: obj(OT_LIMIT_PROPS),
  OtPolicyItem: obj({
    id: uuid,
    valid_from: { type: "string", format: "date" },
    state: policyState,
    ...OT_LIMIT_PROPS,
    source_note: { type: "string" },
  }),
  OtPolicyPage: withTag("OtPolicyItem", {
    current: ref("OtLimits"),
    ceiling: ref("OtLimits"),
    earliest_on: { type: "string", format: "date", description: "Ngày hiệu lực sớm nhất đặt được." },
  }),
  PeriodItem: obj({
    id: uuid,
    code: { type: "string" },
    start_date: { type: "string", format: "date" },
    end_date: { type: "string", format: "date" },
    status: { type: "string", enum: [...PERIOD_FLOW] },
    current_version: { type: "integer", minimum: 0, description: "0 = chưa khoá." },
    locked_at: nullable(dateTime),
    review_deadline: nullable({
      type: "string",
      format: "date",
      description: "Hạn đối chiếu HR công bố; chỉ để thông báo.",
    }),
  }),
  PeriodPage: pageOf("PeriodItem"),
  PeriodExceptionItem: obj({
    ref: { type: "string", description: "Khoá ổn định của ngoại lệ, gửi lại ở POST …/explain." },
    kind: {
      type: "string",
      enum: ["MISSING_CHECKOUT", "MISSING_CHECKIN", "NEEDS_REVIEW", "PENDING_REQUEST"],
    },
    date: { type: "string", format: "date", description: "Ngày nghiệp vụ." },
    employee_code: { type: "string" },
    employee_name: { type: "string" },
    note: nullable({ type: "string", description: "Giải trình; null = chưa có (còn chặn khoá kỳ)." }),
    event: {
      description: "Chỉ có với NEEDS_REVIEW.",
      oneOf: [
        obj({ kind: { type: "string" }, at: dateTime, reason: nullable({ type: "string" }) }),
        { type: "null" },
      ],
    },
  }),
  PeriodExceptionPage: {
    ...pageOf("PeriodExceptionItem"),
    properties: {
      ...(pageOf("PeriodExceptionItem").properties as Json),
      total: { type: "integer", minimum: 0 },
      open: { type: "integer", minimum: 0, description: "Số ngoại lệ chưa giải trình." },
    },
    required: ["items", "limit", "offset", "next_offset", "total", "open"],
  },
  PeriodLockResult: obj({
    version: { type: "integer", minimum: 1 },
    checksum: { type: "string", description: "SHA-256 của nội dung CSV." },
  }),
  FileUploadResult: obj({
    document_id: uuid,
    version: { type: "integer" },
    file_id: uuid,
    mime: { type: "string" },
    sha256: { type: "string" },
  }),
  CommentItem: obj({
    id: uuid,
    author_user_id: uuid,
    display_name: { type: "string" },
    body: { type: "string" },
    created_at: dateTime,
  }),
  CommentPage: pageOf("CommentItem"),
  InquiryItem: obj({
    id: uuid,
    code: { type: "string" },
    name: { type: "string" },
    email: nullable({ type: "string" }),
    phone: nullable({ type: "string" }),
    message: { type: "string" },
    service_slug: nullable({ type: "string" }),
    status: { type: "string" },
    assignee_user_id: nullable(uuid),
    due_at: nullable(dateTime),
    suspected_spam: { type: "boolean" },
    created_at: dateTime,
  }),
  InquiryPage: pageOf("InquiryItem"),
  ApplicationItem: obj({
    id: uuid,
    code: { type: "string" },
    job_page_id: nullable(uuid),
    name: { type: "string" },
    email: { type: "string" },
    phone: nullable({ type: "string" }),
    status: { type: "string" },
    suspected_spam: { type: "boolean" },
    created_at: dateTime,
  }),
  ApplicationPage: pageOf("ApplicationItem"),
  PrivacyRequest: {
    type: "object",
    required: ["id", "kind", "status", "subject_type", "subject_ref", "received_at", "due_at"],
    properties: {
      id: uuid,
      company_id: uuid,
      subject_type: { type: "string", enum: ["inquiry", "job_application", "employee"] },
      subject_ref: { type: "string" },
      subject_id: uuid,
      kind: { type: "string", enum: [...PRIVACY_KINDS] },
      status: { type: "string", enum: [...STATUSES] },
      received_at: dateTime,
      due_at: dateTime,
      respond_due_at: nullable(dateTime),
      responded_at: nullable(dateTime),
      extended_at: nullable(dateTime),
      extension_days: nullable({ type: "integer" }),
      extension_reason: nullable({ type: "string" }),
      overdue: { type: "boolean" },
      respond_overdue: { type: "boolean" },
      closed_at: nullable(dateTime),
      handler: nullable({ type: "string" }),
      note: nullable({ type: "string" }),
      reject_reason: nullable({ type: "string" }),
      result: {},
    },
  },
  PrivacyRequestPage: pageOf("PrivacyRequest"),
  PrivacyRequestResult: obj({ request: { $ref: "#/components/schemas/PrivacyRequest" } }),
  PrivacyExport: obj({
    request: obj({
      id: uuid,
      kind: { type: "string" },
      subject_type: { type: "string" },
      received_at: dateTime,
      due_at: dateTime,
    }),
    generated_at: dateTime,
    data: { type: "object", additionalProperties: true },
  }),
  SyncResult: obj({
    results: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "ok"],
        properties: {
          id: uuid,
          ok: { type: "boolean" },
          status: eventStatus,
          reviewReason: nullable({ type: "string" }),
          reviewText: nullable({ type: "string", description: "Như review_text của EventResult." }),
          eventId: uuid,
          httpStatus: { type: "integer" },
          code: { type: "string" },
          message: { type: "string" },
          retryAfterSec: { type: "integer" },
        },
      },
    },
  }),
};

// ---- schema request: từ zod thật ---------------------------------------------------------------------------------------

/** Bỏ `pattern` của zod khi đã có `format` chuẩn (uuid/email/date-time/date) — format đã nói đủ, regex chỉ gây nhiễu. */
function tidy(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(tidy);
  if (node !== null && typeof node === "object") {
    const o = node as Json;
    const out: Json = {};
    for (const [k, v] of Object.entries(o)) {
      if (k === "$schema") continue;
      if (k === "pattern" && typeof o.format === "string") continue;
      out[k] = tidy(v);
    }
    return out;
  }
  return node;
}

function fromZod(schema: unknown): Json {
  const js = z.toJSONSchema(schema as z.ZodType, {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  });
  return tidy(js) as Json;
}

/** Thân phụ thuộc đoạn `action` của đường dẫn: mỗi hành động một nhánh, tên hành động ở `title`. */
const anyOfActions = (bodies: Record<string, unknown>): Json => ({
  anyOf: Object.entries(bodies).map(([title, body]) => ({ title, ...fromZod(body) })),
});

function requestSchemas(): Record<string, Json> {
  const refProps = (fromZod(ObjectRef).properties ?? {}) as Record<string, Json>;
  return {
    LoginRequest: fromZod(LoginBody),
    MfaRequest: fromZod(MfaBody),
    BranchRequest: fromZod(BranchBody),
    DepartmentRequest: fromZod(DepartmentBody),
    DepartmentMoveRequest: fromZod(DepartmentMoveBody),
    BranchUpdateRequest: fromZod(UnitUpdateBody),
    DepartmentUpdateRequest: fromZod(UnitUpdateBody),
    WorksiteUpdateRequest: fromZod(WorksiteUpdateBody),
    WorksiteRequest: fromZod(WorksiteBody),
    EmployeeRequest: fromZod(EmployeeBody),
    EmployeeUpdateRequest: fromZod(EmployeeUpdateBody),
    EmployeeTerminateRequest: fromZod(TerminateBody),
    EmployeeTerminateCancelRequest: fromZod(TerminateCancelBody),
    PrivacyRectifyRequest: fromZod(RectifyBody),
    PrivacyRectifyResult: obj({ corrected_fields: { type: "array", items: { type: "string" } } }),
    EmployeeTerminateResult: obj({ closed: { type: "boolean" } }),
    AssignmentRequest: fromZod(AssignmentBody),
    AssignmentCancelRequest: fromZod(AssignmentCancelBody),
    UserCreateRequest: fromZod(CreateUserBody),
    ReasonRequest: fromZod(ReasonBody),
    GrantEndRequest: fromZod(GrantEndBody),
    ResetPasswordRequest: fromZod(ResetPasswordBody),
    GrantRequest: fromZod(GrantBody),
    ChangePasswordRequest: fromZod(ChangePasswordBody),
    AttendanceEventRequest: fromZod(EventBody),
    LeaveRequestInput: fromZod(LeaveRequestBody),
    OtRequestInput: fromZod(OtRequestBody),
    GeoConsentInput: fromZod(GeoConsentBody),
    AdjustmentRequestInput: fromZod(AdjustmentBody),
    ApprovalDecisionRequest: fromZod(DecisionBody),
    ShiftAssignRequest: fromZod(AssignShiftsBody),
    ShiftRangeRequest: fromZod(ShiftRangeBody),
    ShiftTemplateRequest: fromZod(ShiftTemplateBody),
    ShiftTemplateUpdateRequest: fromZod(ShiftTemplateUpdateBody),
    LeaveTypeRequest: fromZod(LeaveTypeBody),
    LeaveTypeUpdateRequest: fromZod(LeaveTypeUpdateBody),
    LeaveLedgerRequest: fromZod(LeaveLedgerBody),
    LeaveCancelRequest: fromZod(LeaveCancelBody),
    TripRequestInput: fromZod(TripBody),
    EventReviewRequest: fromZod(ReviewBody),
    LocationProofRequest: fromZod(LocationProofBody),
    AttendancePolicyRequest: fromZod(AttendancePolicyBody),
    OtPolicyRequest: fromZod(OtPolicyBody),
    PeriodCreateRequest: fromZod(PeriodCreateBody),
    PeriodAdvanceRequest: fromZod(PeriodAdvanceBody),
    PeriodExplainRequest: fromZod(PeriodExplainBody),
    PeriodReceiptRequest: fromZod(PeriodReceiptBody),
    PeriodConfirmRequest: fromZod(PeriodConfirmBody),
    HolidayRequest: fromZod(HolidayBody),
    HolidayRemoveRequest: fromZod(HolidayRemoveBody),
    TaskActionRequest: fromZod(TaskActionBody),
    ProjectCreateRequest: fromZod(work.ProjectCreateBody),
    ProjectUpdateRequest: fromZod(work.ProjectUpdateBody),
    ProjectManagerRequest: fromZod(work.ProjectManagerBody),
    ProjectMemberRequest: fromZod(work.MemberBody),
    WorkPackageRequest: fromZod(work.WorkPackageBody),
    MilestoneRequest: fromZod(work.MilestoneBody),
    MilestoneUpdateRequest: fromZod(work.MilestoneUpdateBody),
    BaselineRequest: fromZod(work.BaselineBody),
    BaselineDecisionRequest: fromZod(work.BaselineDecisionBody),
    TaskCreateRequest: fromZod(work.TaskCreateBody),
    TaskUpdateRequest: fromZod(work.TaskUpdateBody),
    TaskDependencyRequest: fromZod(work.DependencyBody),
    TaskFeedbackRequest: fromZod(work.FeedbackBody),
    ChecklistItemCreateRequest: fromZod(work.ChecklistAddBody),
    ChecklistItemChangeRequest: fromZod(work.ChecklistOpBody),
    EvidenceRequest: fromZod(work.EvidenceBody),
    EvidenceFileRequest: {
      type: "object",
      required: ["file"],
      properties: {
        file: { type: "string", contentMediaType: "application/octet-stream", description: "Tối đa 20 MB." },
      },
    },
    TimesheetRequest: fromZod(work.TimesheetBody),
    ReconcileExplainRequest: fromZod(work.ExplainBody),
    NotificationReadRequest: fromZod(NotificationReadBody),
    PushSubscribeRequest: fromZod(PushSubscribeBody),
    PushUnsubscribeRequest: fromZod(PushUnsubscribeBody),
    CommentCreateRequest: {
      type: "object",
      required: ["object_type", "object_id", "body"],
      properties: { ...refProps, body: { type: "string", maxLength: 4000 } },
    },
    FileUploadRequest: {
      type: "object",
      required: ["object_type", "object_id", "file"],
      properties: {
        ...refProps,
        object_type: { type: "string", enum: [...FILE_OBJECT_TYPES] },
        document_id: { ...uuid, description: "Có → thêm phiên bản mới cho tài liệu này." },
        title: { type: "string" },
        file: { type: "string", contentMediaType: "application/octet-stream", description: "Tối đa 20 MB." },
      },
    },
    SyncBatchRequest: fromZod(Batch),
    PrivacyRequestCreate: fromZod(CreateRequestInput),
    PrivacyRequestActionRequest: fromZod(ActionBody),
    DeleteOwnAccountRequest: fromZod(DeleteOwnAccountBody),
    InquiryRequest: fromZod(InquiryInput),
    RumRequest: fromZod(RumInput),
    ClientErrorRequest: fromZod(ClientErrorInput),
    ApplicationRequest: fromZod(ApplicationInput),
    InquiryUpdateRequest: fromZod(InquiryUpdateBody),
    InquiryRouteRequest: fromZod(InquiryRouteBody),
    ApplicationStatusRequest: fromZod(ApplicationStatusBody),
    CmsMediaRequest: {
      type: "object",
      required: ["file", "alt"],
      properties: {
        file: { type: "string", contentMediaType: "image/*", description: "Tối đa 5 MB." },
        alt: { type: "string", maxLength: 300, description: "Mô tả ảnh cho người không nhìn thấy ảnh." },
      },
    },
    CmsPageCreateRequest: fromZod(CreatePageBody),
    CmsPageActionRequest: anyOfActions(PAGE_ACTIONS),
    CmsRevisionActionRequest: anyOfActions(REVISION_ACTIONS),
  };
}

// ---- registry ----------------------------------------------------------------------------------------------------------

const created = (schema: string, what: string): Record<number, Resp> => ({
  201: {
    description: `${what} (lần đầu).`,
    schema,
    headers: { "Idempotent-Replayed": REPLAY_HEADER },
  },
});
const REPLAY_HEADER = {
  description:
    "`true` khi phản hồi là bản phát lại của cùng Idempotency-Key + cùng nội dung (không ghi lần hai).",
  schema: { type: "string", enum: ["true"] },
};
/** Phản hồi 2xx của POST có guard: phát lại trả đúng status đã lưu kèm header Idempotent-Replayed. */
const idemOk = (status: number, schema: string, what: string): Record<number, Resp> => ({
  [status]: {
    description: `${what} (cũng là mã của bản phát lại).`,
    schema,
    headers: { "Idempotent-Replayed": REPLAY_HEADER },
  },
});

const actionParam = (actions: Record<string, unknown>): Param => ({
  name: "action",
  in: "path",
  required: true,
  schema: { type: "string", enum: Object.keys(actions) },
  description: "Hành động.",
});

export const REGISTRY: Registry = {
  "/api/app/adjustments": {
    POST: {
      source: "lib/attendance/request-routes.ts#postAdjustment",
      operationId: "createAdjustment",
      tag: "Chấm công",
      summary: "Gửi yêu cầu sửa công (thêm/huỷ sự kiện)",
      permission:
        "Nhân viên gửi cho chính mình (`self`); `employee_id` của người khác: `attendance.approve` trên người đó.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "AdjustmentRequestInput" },
      ok: created("IdResult", "Đã tạo yêu cầu sửa công"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/applications": {
    GET: {
      source: "lib/inquiry/routes.ts#listApplications",
      operationId: "listApplications",
      tag: "Tuyển dụng",
      summary: "Danh sách hồ sơ ứng tuyển",
      permission: "`application.read` (HR) trong phạm vi công ty.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang hồ sơ, mới nhất trước.", schema: "ApplicationPage" } },
      errors: [403],
    },
  },
  "/api/app/applications/{id}/status": {
    POST: {
      source: "lib/inquiry/routes.ts#postApplicationStatus",
      operationId: "updateApplicationStatus",
      tag: "Tuyển dụng",
      summary: "Chuyển trạng thái hồ sơ ứng tuyển",
      description: "`from` là trạng thái đang thấy; đã bị đổi ở nơi khác → 409 `VERSION_CONFLICT`.",
      permission: "`application.manage` (HR) trong phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id hồ sơ.")],
      body: { kind: "json", schema: "ApplicationStatusRequest" },
      ok: idemOk(200, "OkResult", "Đã chuyển trạng thái"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/applications/{id}/files/{fileId}": {
    GET: {
      source: "lib/inquiry/routes.ts#getApplicationFile",
      operationId: "downloadApplicationFile",
      tag: "Tuyển dụng",
      summary: "Tải tệp của hồ sơ ứng tuyển",
      description: "Mỗi lần tải ghi audit. Luôn `Content-Disposition: attachment`, `nosniff`, không cache.",
      permission: "`application.read` (HR) trong phạm vi công ty.",
      idempotency: "none",
      params: [idParam("Id hồ sơ."), { ...idParam("Id tệp."), name: "fileId" }],
      ok: {
        200: {
          description: "Nội dung tệp.",
          raw: {
            type: "application/octet-stream",
            schema: { type: "string", contentMediaType: "application/octet-stream" },
          },
        },
      },
      errors: [403, 404],
    },
  },
  "/api/app/cms/media": {
    POST: {
      source: "lib/cms/routes.ts#postCmsMedia",
      operationId: "uploadCmsMedia",
      tag: "Nội dung",
      summary: "Tải ảnh lên cho website",
      description:
        "PNG, JPEG, WebP theo nội dung, tối đa 5 MB; SVG và loại khác → 422. EXIF, GPS và metadata khác bị bỏ trước khi lưu.",
      permission: "`cms.edit` (biên tập viên).",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "multipart", schema: "CmsMediaRequest" },
      ok: created("IdResult", "Đã lưu ảnh"),
      errors: [403, 413, 422],
    },
  },
  "/api/app/cms/media/{id}": {
    GET: {
      source: "lib/cms/routes.ts#getCmsMedia",
      operationId: "getCmsMedia",
      tag: "Nội dung",
      summary: "Xem ảnh khi soạn, duyệt",
      permission: "`cms.edit` hoặc `cms.approve`.",
      idempotency: "none",
      params: [idParam("Id ảnh.")],
      ok: {
        200: {
          description: "Nội dung ảnh.",
          raw: { type: "image/*", schema: { type: "string", contentMediaType: "image/*" } },
          headers: { ETag: { description: "sha256 của nội dung.", schema: { type: "string" } } },
        },
      },
      errors: [403, 404],
    },
  },
  "/api/app/cms/pages": {
    GET: {
      source: "lib/cms/routes.ts#getCmsPages",
      operationId: "listCmsPages",
      tag: "Nội dung",
      summary: "Danh sách trang CMS kèm trạng thái công khai",
      permission: "`cms.edit` hoặc `cms.approve` trong phạm vi công ty.",
      idempotency: "none",
      paged: true,
      params: [
        {
          name: "state",
          in: "query",
          schema: { type: "string", enum: [...PAGE_FILTERS] },
          description: "Lọc theo trạng thái công khai, hoặc `in_review` = có bản chờ duyệt.",
        },
      ],
      ok: { 200: { description: "Một trang danh sách, mới sửa trước.", schema: "CmsPagePage" } },
      errors: [400, 403],
    },
    POST: {
      source: "lib/cms/routes.ts#postCmsPage",
      operationId: "createCmsPage",
      tag: "Nội dung",
      summary: "Tạo trang và bản nháp đầu tiên",
      permission: "`cms.edit` (biên tập viên).",
      idempotency: "guard",
      body: { kind: "json", schema: "CmsPageCreateRequest" },
      ok: created("CmsPageCreated", "Đã tạo trang"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/cms/pages/{id}/{action}": {
    POST: {
      source: "lib/cms/routes.ts#postCmsPageAction",
      operationId: "actOnCmsPage",
      tag: "Nội dung",
      summary: "Bản nháp mới, đổi đường dẫn, gỡ hoặc khôi phục phiên bản",
      description: "`tag` của trang đang xem đã cũ → 409 `VERSION_CONFLICT`.",
      permission: "`cms.edit` cho `draft`; `cms.approve` cho các hành động còn lại.",
      idempotency: "guard",
      params: [idParam("Id trang."), actionParam(PAGE_ACTIONS)],
      body: { kind: "json", schema: "CmsPageActionRequest" },
      ok: idemOk(200, "OkResult", "Đã thực hiện"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/cms/revisions/{id}/{action}": {
    POST: {
      source: "lib/cms/routes.ts#postCmsRevisionAction",
      operationId: "actOnCmsRevision",
      tag: "Nội dung",
      summary: "Lưu nháp, gửi duyệt, duyệt, trả lại, xuất bản/hẹn giờ, huỷ lịch",
      description:
        "`tag` của phiên bản đang xem đã cũ → 409 `VERSION_CONFLICT`: chỉ duyệt đúng nội dung đã đọc.",
      permission:
        "`cms.edit` và là tác giả cho `save`, `submit`; `cms.approve` cho phần còn lại (duyệt: khác tác giả).",
      idempotency: "guard",
      params: [idParam("Id phiên bản."), actionParam(REVISION_ACTIONS)],
      body: { kind: "json", schema: "CmsRevisionActionRequest" },
      ok: idemOk(200, "OkResult", "Đã thực hiện"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/approvals": {
    GET: {
      source: "lib/attendance/request-routes.ts#getApprovals",
      operationId: "listApprovals",
      tag: "Phê duyệt",
      summary: "Hàng chờ duyệt trong phạm vi của người gọi",
      permission: "Người duyệt trong phạm vi (quyền lọc trong truy vấn), hạn gần nhất trước.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang đơn chờ duyệt.", schema: "ApprovalPage" } },
    },
  },
  "/api/app/approvals/{type}/{id}/{decision}": {
    POST: {
      source: "lib/attendance/request-routes.ts#postDecision",
      operationId: "decideApproval",
      tag: "Phê duyệt",
      summary: "Duyệt hoặc từ chối một đơn",
      permission: "Người duyệt trong phạm vi và khác người tạo (`SELF_APPROVAL` → 409).",
      idempotency: "guard",
      rateLimited: true,
      params: [
        {
          name: "type",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...APPROVAL_TYPES] },
          description: "Loại đơn (`timesheet` = giờ dự án, do quản lý dự án duyệt).",
        },
        idParam("Id đơn."),
        {
          name: "decision",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["approve", "reject"] },
          description: "Quyết định.",
        },
      ],
      body: { kind: "json", schema: "ApprovalDecisionRequest" },
      ok: idemOk(200, "OkResult", "Đã ghi quyết định"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/branches": {
    POST: {
      source: "lib/org/routes.ts#postBranch",
      operationId: "createBranch",
      tag: "Tổ chức",
      summary: "Tạo chi nhánh",
      permission: "`org.manage` phạm vi toàn công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "BranchRequest" },
      ok: created("IdResult", "Đã tạo chi nhánh"),
      errors: [403, 409],
    },
  },
  "/api/app/org/departments": {
    POST: {
      source: "lib/org/routes.ts#postDepartment",
      operationId: "createDepartment",
      tag: "Tổ chức",
      summary: "Tạo phòng ban",
      permission: "`org.manage` tại phòng ban cha, hoặc tại chi nhánh khi không có cha.",
      idempotency: "guard",
      body: { kind: "json", schema: "DepartmentRequest" },
      ok: created("IdResult", "Đã tạo phòng ban"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/org/departments/{id}/move": {
    POST: {
      source: "lib/org/routes.ts#postDepartmentMove",
      operationId: "moveDepartment",
      tag: "Tổ chức",
      summary: "Chuyển phòng ban trong cây",
      description:
        "Chỉ trong cùng chi nhánh (`BRANCH_MISMATCH`). `expected_parent_id` khác cha hiện tại → 409 `VERSION_CONFLICT`.",
      permission: "`org.manage` tại phòng ban đó và tại nơi đến.",
      idempotency: "guard",
      params: [idParam("Id phòng ban.")],
      body: { kind: "json", schema: "DepartmentMoveRequest" },
      ok: idemOk(200, "OkResult", "Đã chuyển phòng ban"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/worksites": {
    POST: {
      source: "lib/org/routes.ts#postWorksite",
      operationId: "createWorksite",
      tag: "Tổ chức",
      summary: "Tạo địa điểm làm việc",
      permission: "`org.manage` tại chi nhánh; không chi nhánh → phạm vi toàn công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "WorksiteRequest" },
      ok: created("IdResult", "Đã tạo địa điểm"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/org/branches/{id}/update": {
    POST: {
      source: "lib/org/routes.ts#postBranchUpdate",
      operationId: "updateBranch",
      tag: "Tổ chức",
      summary: "Sửa hoặc ngừng dùng chi nhánh",
      description:
        "Mã không đổi được. `version` cũ → 409 `VERSION_CONFLICT`; ngừng dùng khi còn được dùng → 409 `IN_USE`.",
      permission: "`org.manage` phạm vi toàn công ty.",
      idempotency: "guard",
      params: [idParam("Id chi nhánh.")],
      body: { kind: "json", schema: "BranchUpdateRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/departments/{id}/update": {
    POST: {
      source: "lib/org/routes.ts#postDepartmentUpdate",
      operationId: "updateDepartment",
      tag: "Tổ chức",
      summary: "Sửa hoặc ngừng dùng phòng ban",
      description:
        "Mã không đổi được. `version` cũ → 409 `VERSION_CONFLICT`; ngừng dùng khi còn được dùng → 409 `IN_USE`.",
      permission: "`org.manage` tại phòng ban cha, hoặc tại chi nhánh khi không có cha.",
      idempotency: "guard",
      params: [idParam("Id phòng ban.")],
      body: { kind: "json", schema: "DepartmentUpdateRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/worksites/{id}/update": {
    POST: {
      source: "lib/org/routes.ts#postWorksiteUpdate",
      operationId: "updateWorksite",
      tag: "Tổ chức",
      summary: "Sửa hoặc ngừng dùng địa điểm",
      description:
        "Mã không đổi được. `version` cũ → 409 `VERSION_CONFLICT`; ngừng dùng khi còn được dùng → 409 `IN_USE`.",
      permission:
        "`org.manage` tại chi nhánh hiện tại và chi nhánh mới; không chi nhánh → phạm vi toàn công ty.",
      idempotency: "guard",
      params: [idParam("Id địa điểm.")],
      body: { kind: "json", schema: "WorksiteUpdateRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/employees": {
    POST: {
      source: "lib/org/routes.ts#postEmployee",
      operationId: "createEmployee",
      tag: "Tổ chức",
      summary: "Tạo nhân viên kèm phân công đầu tiên",
      permission: "`employee.manage` tại phòng ban nhận.",
      idempotency: "guard",
      body: { kind: "json", schema: "EmployeeRequest" },
      ok: created("IdResult", "Đã tạo nhân viên"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/org/employees/{id}/update": {
    POST: {
      source: "lib/org/routes.ts#postEmployeeUpdate",
      operationId: "updateEmployee",
      tag: "Tổ chức",
      summary: "Sửa hồ sơ nhân viên",
      description:
        "Không đổi email đăng nhập; đổi họ tên thì đổi cả tên hiển thị của tài khoản. `version` cũ → 409 `VERSION_CONFLICT`; tự sửa ngày vào làm của mình → 409 `SELF_APPROVAL`.",
      permission: "`employee.manage` tại nơi hiện tại của nhân viên.",
      idempotency: "guard",
      params: [idParam("Id nhân viên.")],
      body: { kind: "json", schema: "EmployeeUpdateRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu hồ sơ"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/employees/{id}/terminate": {
    POST: {
      source: "lib/identity/user-routes.ts#postEmployeeTerminate",
      operationId: "terminateEmployee",
      tag: "Tổ chức",
      summary: "Đặt ngày nghỉ việc",
      description:
        "`terminated_on` là ngày đầu tiên không còn làm việc (giờ Việt Nam). Ngày đã tới → đóng tài khoản ngay (`closed: true`). Quản trị hệ thống cuối cùng → 409 `LAST_SYSADMIN`; chính mình → 409 `SELF_ACCOUNT`; đã có ngày nghỉ → 409 `INVALID_STATE`; quá 90 ngày trước hôm nay → 422.",
      permission:
        "`employee.manage` tại nơi hiện tại của nhân viên; người có vai trò quản trị hệ thống chỉ người có `access.manage` cho nghỉ được.",
      idempotency: "guard",
      params: [idParam("Id nhân viên.")],
      body: { kind: "json", schema: "EmployeeTerminateRequest" },
      ok: idemOk(200, "EmployeeTerminateResult", "Đã lưu ngày nghỉ việc"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/employees/{id}/cancel-termination": {
    POST: {
      source: "lib/identity/user-routes.ts#postEmployeeTerminateCancel",
      operationId: "cancelEmployeeTermination",
      tag: "Tổ chức",
      summary: "Huỷ ngày nghỉ việc trước khi tới ngày",
      description: "Đã tới ngày hoặc chưa đặt ngày → 409 `INVALID_STATE`.",
      permission:
        "`employee.manage` tại nơi hiện tại của nhân viên; lịch nghỉ của người có vai trò quản trị hệ thống chỉ người có `access.manage` huỷ được.",
      idempotency: "guard",
      params: [idParam("Id nhân viên.")],
      body: { kind: "json", schema: "EmployeeTerminateCancelRequest" },
      ok: idemOk(200, "OkResult", "Đã huỷ ngày nghỉ việc"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/org/employees/{id}/assignments": {
    POST: {
      source: "lib/org/routes.ts#postAssignment",
      operationId: "assignEmployee",
      tag: "Tổ chức",
      summary: "Phân công nhân viên từ một ngày hiệu lực",
      description: "`current_id` khác phân công đang mở → 409 `VERSION_CONFLICT`.",
      permission: "`employee.manage` tại nơi hiện tại của nhân viên và tại phòng ban đến.",
      idempotency: "guard",
      params: [idParam("Id nhân viên.")],
      body: { kind: "json", schema: "AssignmentRequest" },
      ok: created("IdResult", "Đã lưu phân công"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/org/employees/{id}/assignments/cancel": {
    POST: {
      source: "lib/org/routes.ts#postAssignmentCancel",
      operationId: "cancelAssignment",
      tag: "Tổ chức",
      summary: "Huỷ phân công chưa tới ngày hiệu lực, mở lại phân công trước",
      description:
        "Đã có hiệu lực (kể cả từ hôm nay) hoặc là phân công duy nhất → 409 `INVALID_STATE`; `current_id` khác phân công mới nhất → 409 `VERSION_CONFLICT`.",
      permission: "`employee.manage` tại nơi hiện tại, phòng ban sẽ bỏ và phòng ban mở lại.",
      idempotency: "guard",
      params: [idParam("Id nhân viên.")],
      body: { kind: "json", schema: "AssignmentCancelRequest" },
      ok: idemOk(200, "OkResult", "Đã huỷ phân công"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/users": {
    POST: {
      source: "lib/identity/user-routes.ts#postUser",
      operationId: "createUser",
      tag: "Tài khoản",
      summary: "Tạo tài khoản với mật khẩu tạm",
      description:
        "Mật khẩu tạm do máy chủ sinh, chỉ có trong phản hồi lần đầu; bản phát lại cùng Idempotency-Key trả `temporary_password: null` (không lưu bí mật). Tài khoản mới chưa có vai trò và phải đổi mật khẩu ở lần đăng nhập đầu.",
      permission:
        "`account.manage` trong phạm vi của nhân viên; không gắn nhân viên → phạm vi toàn công ty; nhân viên đang quản lý dự án cần `access.manage`.",
      idempotency: "guard",
      body: { kind: "json", schema: "UserCreateRequest" },
      ok: created("UserCreateResult", "Đã tạo tài khoản"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/users/{id}/disable": {
    POST: {
      source: "lib/identity/user-routes.ts#postUserDisable",
      operationId: "disableUser",
      tag: "Tài khoản",
      summary: "Vô hiệu tài khoản",
      description:
        "Hiệu lực ngay ở request kế tiếp. Quản trị hệ thống cuối cùng → 409 `LAST_SYSADMIN`; chính mình → 409 `SELF_ACCOUNT`.",
      permission: "`account.manage` trong phạm vi; tài khoản có vai trò `sysadmin` cần `access.manage`.",
      idempotency: "guard",
      params: [idParam("Id tài khoản.")],
      body: { kind: "json", schema: "ReasonRequest" },
      ok: idemOk(200, "OkResult", "Đã vô hiệu tài khoản"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/users/{id}/reset-password": {
    POST: {
      source: "lib/identity/user-routes.ts#postUserReset",
      operationId: "resetUserPassword",
      tag: "Tài khoản",
      summary: "Đặt lại mật khẩu của người khác",
      description:
        "Người thao tác xác thực lại bằng mật khẩu của CHÍNH MÌNH (+ TOTP khi đã bật): sai → 403 `REAUTH_FAILED`/`MFA_CODE_REQUIRED`/`INVALID_MFA_CODE`. Mật khẩu tạm do máy chủ sinh, chỉ có trong phản hồi lần đầu; bản phát lại cùng Idempotency-Key trả `temporary_password: null` (không lưu bí mật).",
      permission:
        "`account.manage` trong phạm vi; tài khoản có vai trò ngoài `employee`/`team_lead` hoặc của người đang quản lý dự án cần `access.manage`.",
      idempotency: "guard",
      params: [idParam("Id tài khoản.")],
      body: { kind: "json", schema: "ResetPasswordRequest" },
      ok: idemOk(200, "TemporaryPasswordResult", "Đã đặt lại mật khẩu"),
      errors: [403, 404, 409, 422, 429],
    },
  },
  "/api/app/grants": {
    POST: {
      source: "lib/identity/user-routes.ts#postGrant",
      operationId: "createGrant",
      tag: "Tài khoản",
      summary: "Cấp vai trò theo phạm vi",
      description:
        "Huỷ mọi phiên của người nhận. Tài khoản còn mật khẩu tạm chỉ nhận được `employee`/`team_lead` (409 `PASSWORD_CHANGE_PENDING`).",
      permission: "`access.manage` (quản trị hệ thống phạm vi công ty).",
      idempotency: "guard",
      body: { kind: "json", schema: "GrantRequest" },
      ok: created("IdResult", "Đã cấp vai trò"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/grants/{id}/revoke": {
    POST: {
      source: "lib/identity/user-routes.ts#postGrantRevoke",
      operationId: "revokeGrant",
      tag: "Tài khoản",
      summary: "Thu hồi vai trò",
      description: "Quản trị hệ thống cuối cùng → 409 `LAST_SYSADMIN`.",
      permission: "`access.manage`.",
      idempotency: "guard",
      params: [idParam("Id lượt cấp vai trò.")],
      body: { kind: "json", schema: "ReasonRequest" },
      ok: idemOk(200, "OkResult", "Đã thu hồi vai trò"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/grants/{id}/end": {
    POST: {
      source: "lib/identity/user-routes.ts#postGrantEnd",
      operationId: "endGrant",
      tag: "Tài khoản",
      summary: "Hẹn vai trò hết hạn ở một thời điểm",
      description:
        "Chỉ rút ngắn: thời điểm đã qua hoặc muộn hơn hạn đang có → 422. Quản trị hệ thống cuối cùng → 409 `LAST_SYSADMIN`.",
      permission: "`access.manage`.",
      idempotency: "guard",
      params: [idParam("Id lượt cấp vai trò.")],
      body: { kind: "json", schema: "GrantEndRequest" },
      ok: idemOk(200, "OkResult", "Đã hẹn hết hạn"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/me/geo-consent": {
    POST: {
      source: "lib/privacy/routes.ts#postGeoConsent",
      operationId: "setGeoConsent",
      tag: "Chấm công",
      summary: "Cấp hoặc rút đồng ý ghi vị trí khi chấm công",
      permission: "Phiên gắn hồ sơ nhân viên; chủ thể luôn là người gọi.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "GeoConsentInput" },
      ok: idemOk(200, "OkResult", "Đã lưu lựa chọn"),
      errors: [403, 409],
    },
  },
  "/api/app/me/password": {
    POST: {
      source: "lib/identity/user-routes.ts#postOwnPassword",
      operationId: "changeOwnPassword",
      tag: "Tài khoản",
      summary: "Tự đổi mật khẩu (kể cả mật khẩu tạm lần đầu)",
      description:
        "Xác thực lại bằng mật khẩu hiện tại (+ TOTP khi đã bật). Huỷ mọi phiên cũ và cấp phiên mới cho thiết bị này. Route duy nhất (cùng đăng xuất) dùng được khi còn mật khẩu tạm; route khác trả 403 `PASSWORD_CHANGE_REQUIRED`.",
      permission: "Phiên hợp lệ; chủ thể luôn là người gọi.",
      idempotency: "guard",
      body: { kind: "json", schema: "ChangePasswordRequest" },
      ok: {
        200: {
          description:
            "Đã đổi mật khẩu (cookie phiên mới). Bản phát lại có `csrf_token: null` và không có cookie.",
          schema: "ChangePasswordResult",
          headers: {
            "Idempotent-Replayed": REPLAY_HEADER,
            "Set-Cookie": {
              description: "Cookie phiên mới (HttpOnly, SameSite=Lax).",
              schema: { type: "string" },
            },
          },
        },
      },
      errors: [403, 422, 429],
    },
  },
  "/api/app/attendance/events": {
    POST: {
      source: "lib/attendance/routes.ts#postEvent",
      operationId: "recordAttendanceEvent",
      tag: "Chấm công",
      summary: "Ghi một sự kiện chấm công",
      description:
        "Idempotent theo bản ghi: `Idempotency-Key` (8–100 ký tự ASCII in được, không khoảng trắng — cùng luật với guard chung) là khoá UNIQUE trong DB, nên cùng khoá trả 200 với bản ghi cũ thay vì 201 (không có header `Idempotent-Replayed`; khoá khác nội dung → 409 `IDEMPOTENCY_CONFLICT`). Đây không phải lớp guard chung của `/api/app/*`. Toạ độ `geo` chỉ được lưu (mã hoá) khi cờ `GEO_CAPTURE_ENABLED` bật VÀ nhân viên có đồng ý riêng `geo_attendance` còn hiệu lực; ngược lại server bỏ toạ độ, không báo lỗi, và trả `geo_stored: false`.",
      permission: "`attendance.write_own`: chính chủ, còn làm việc.",
      idempotency: "handler",
      rateLimited: true,
      body: { kind: "json", schema: "AttendanceEventRequest" },
      ok: {
        200: { description: "Khoá đã dùng với cùng nội dung: trả bản ghi cũ.", schema: "EventResult" },
        201: { description: "Đã ghi sự kiện mới.", schema: "EventResult" },
      },
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/attendance/location-proof": {
    POST: {
      source: "lib/attendance/period-routes.ts#postLocationProof",
      operationId: "setLocationProof",
      tag: "Chấm công",
      summary: "Bật/tắt yêu cầu bằng chứng vị trí từ một ngày",
      description:
        "Tạo phiên bản chính sách chấm công mới có hiệu lực từ đầu ngày `effective_on` (giờ Việt Nam; hôm nay = ngay lúc này). Khi bật, lần chấm không có mã QR hợp lệ và không có toạ độ được lưu vào `needs_review` với `NO_LOCATION_PROOF`. Mặc định tắt. Bản hẹn muộn hơn chưa tự đổi cờ thì nhận cờ mới. 409 `PERIOD_LOCKED`: ngày chạm kỳ đã khoá.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "LocationProofRequest" },
      ok: idemOk(200, "LocationProofResult", "Đã lưu chính sách"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/attendance/policy": {
    GET: {
      source: "lib/attendance/policy-routes.ts#getAttendancePolicy",
      operationId: "listAttendancePolicies",
      tag: "Chấm công",
      summary: "Lịch ngưỡng chấm công theo ngày hiệu lực",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Mức đang áp dụng và các phiên bản.", schema: "AttendancePolicyPage" } },
      errors: [403],
    },
    POST: {
      source: "lib/attendance/policy-routes.ts#postAttendancePolicy",
      operationId: "setAttendancePolicy",
      tag: "Chấm công",
      summary: "Đặt ngưỡng chấm công từ một ngày",
      description:
        "Thêm phiên bản có hiệu lực từ đầu ngày `effective_on` (giờ Việt Nam; hôm nay = ngay lúc này); đã hẹn đúng ngày đó thì thay bản hẹn. Bản đã có hiệu lực không đổi. Ngưỡng mới cũng áp vào các bản hẹn muộn hơn chưa tự đổi ngưỡng đó. 409: `VERSION_CONFLICT` (`tag` cũ), `PERIOD_LOCKED` (chạm kỳ đã khoá).",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "AttendancePolicyRequest" },
      ok: idemOk(200, "LocationProofResult", "Đã lưu chính sách"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/attendance/ot-policy": {
    GET: {
      source: "lib/attendance/policy-routes.ts#getOtPolicy",
      operationId: "listOtPolicies",
      tag: "Chấm công",
      summary: "Lịch hạn mức làm thêm theo ngày hiệu lực",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "none",
      paged: true,
      ok: {
        200: { description: "Hạn mức đang áp dụng, trần luật và các phiên bản.", schema: "OtPolicyPage" },
      },
      errors: [403],
    },
    POST: {
      source: "lib/attendance/policy-routes.ts#postOtPolicy",
      operationId: "setOtPolicy",
      tag: "Chấm công",
      summary: "Đặt hạn mức làm thêm từ một ngày",
      description:
        "Hiệu lực sớm nhất là ngày mai, nguồn căn cứ bắt buộc. Cao hơn trần luật → 422 `OT_POLICY_OVER_LAW`. 409: `VERSION_CONFLICT` (`tag` cũ), `PERIOD_LOCKED` (chạm kỳ đã khoá).",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "OtPolicyRequest" },
      ok: created("IdResult", "Đã lưu hạn mức"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/attendance/qr/{worksiteId}": {
    GET: {
      source: "lib/attendance/routes.ts#getQr",
      operationId: "getAttendanceQr",
      tag: "Chấm công",
      summary: "Cấp mã QR chấm công ngắn hạn cho địa điểm",
      permission: "`attendance.qr_display` tại chi nhánh của địa điểm.",
      idempotency: "none",
      params: [
        {
          name: "worksiteId",
          in: "path",
          required: true,
          schema: uuid,
          description: "Id địa điểm làm việc.",
        },
      ],
      ok: { 200: { description: "Mã QR và hạn dùng.", schema: "QrResult" } },
      errors: [403, 404],
    },
  },
  "/api/app/attendance/events/{id}/review": {
    POST: {
      source: "lib/attendance/routes.ts#postReview",
      operationId: "reviewAttendanceEvent",
      tag: "Chấm công",
      summary: "Chấp nhận hoặc bác một lần chấm cần xác minh",
      description:
        "Chấp nhận: tính vào công; thuộc hoặc đổi số của kỳ đã khoá thì phát hành phiên bản bảng công mới. Bác: không tính, giữ lý do. Đã xử lý hoặc đã huỷ → 409 `INVALID_STATE`; giờ thiết bị ở tương lai → 422.",
      permission:
        "`attendance.approve` trong phạm vi, không phải lần chấm của mình (`SELF_APPROVAL` → 409); kỳ đã khoá: `period.manage`.",
      idempotency: "guard",
      params: [idParam("Id lần chấm.")],
      body: { kind: "json", schema: "EventReviewRequest" },
      ok: idemOk(200, "OkResult", "Đã xử lý lần chấm"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/attendance/shifts": {
    GET: {
      source: "lib/attendance/shift-routes.ts#getShifts",
      operationId: "listShifts",
      tag: "Chấm công",
      summary: "Lịch ca trong khoảng ngày",
      permission:
        "Ca của chính mình, cùng ca của nhân viên trong phạm vi `shift.manage`; ngoài phạm vi thì không có trong danh sách.",
      idempotency: "none",
      paged: true,
      params: [
        {
          name: "from",
          in: "query",
          required: true,
          schema: { type: "string", format: "date" },
          description: "Ngày đầu.",
        },
        {
          name: "to",
          in: "query",
          required: true,
          schema: { type: "string", format: "date" },
          description: "Ngày cuối; khoảng tối đa 62 ngày.",
        },
        { name: "employee", in: "query", schema: uuid, description: "Chỉ ca của một nhân viên." },
      ],
      ok: { 200: { description: "Một trang ca, ngày sớm trước.", schema: "ShiftPage" } },
      errors: [400, 422],
    },
    POST: {
      source: "lib/attendance/shift-routes.ts#postShifts",
      operationId: "assignShifts",
      tag: "Chấm công",
      summary: "Giao ca hàng loạt (nhân viên × ngày)",
      description:
        "Tất cả hoặc không gì. Ca y hệt đã có thì bỏ qua (`skipped`). Nghỉ giữa ca, giữa hai ca hoặc nghỉ tuần dưới mức luật chỉ được cảnh báo, không chặn. 409: `PERIOD_LOCKED` (kỳ công đã khoá), `SHIFT_OVERLAP` (chồng giờ với ca khác).",
      permission:
        "`shift.manage` (HR, trưởng nhóm) với phòng ban của từng nhân viên ở từng ngày trong khoảng.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "ShiftAssignRequest" },
      ok: created("ShiftAssignResult", "Đã giao ca"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/attendance/shifts/remove": {
    POST: {
      source: "lib/attendance/shift-routes.ts#postShiftsRemove",
      operationId: "removeShifts",
      tag: "Chấm công",
      summary: "Bỏ giao ca hàng loạt",
      description:
        "Tất cả hoặc không gì. 409: `PERIOD_LOCKED`, `SHIFT_HAS_EVENTS` (có ca đã có sự kiện công), `SELF_APPROVAL` (ca của chính mình từ hôm nay về trước).",
      permission:
        "`shift.manage` (HR, trưởng nhóm) với phòng ban của từng nhân viên ở từng ngày trong khoảng.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "ShiftRangeRequest" },
      ok: idemOk(200, "ShiftRemoveResult", "Đã bỏ giao ca"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/attendance/shifts/{id}/remove": {
    POST: {
      source: "lib/attendance/shift-routes.ts#postShiftRemove",
      operationId: "removeShift",
      tag: "Chấm công",
      summary: "Bỏ một ca đã giao",
      description:
        "409: `PERIOD_LOCKED`, `SHIFT_HAS_EVENTS`, `SELF_APPROVAL` (ca của chính mình từ hôm nay về trước).",
      permission:
        "`shift.manage` (HR, trưởng nhóm) với phòng ban của từng nhân viên ở từng ngày trong khoảng.",
      idempotency: "guard",
      params: [idParam("Id ca đã giao.")],
      ok: idemOk(200, "OkResult", "Đã bỏ ca"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/attendance/shift-templates": {
    POST: {
      source: "lib/attendance/shift-routes.ts#postShiftTemplate",
      operationId: "createShiftTemplate",
      tag: "Chấm công",
      summary: "Tạo mẫu ca",
      permission: "`shift.manage` ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "ShiftTemplateRequest" },
      ok: created("IdResult", "Đã tạo mẫu ca"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/attendance/shift-templates/{id}": {
    POST: {
      source: "lib/attendance/shift-routes.ts#postShiftTemplateUpdate",
      operationId: "updateShiftTemplate",
      tag: "Chấm công",
      summary: "Sửa hoặc ngừng dùng mẫu ca",
      description:
        "Khoá lạc quan theo `version` (409 `VERSION_CONFLICT`). Mẫu ca đã giao: đổi giờ → 409 `SHIFT_TEMPLATE_IN_USE`.",
      permission: "`shift.manage` ở phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id mẫu ca.")],
      body: { kind: "json", schema: "ShiftTemplateUpdateRequest" },
      ok: idemOk(200, "VersionResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/trip-requests": {
    POST: {
      source: "lib/attendance/request-routes.ts#postTrip",
      operationId: "requestTrip",
      tag: "Chấm công",
      summary: "Gửi đơn công tác hoặc làm từ xa",
      description:
        "Tối đa 31 ngày; người phụ trách khác nhân viên của đơn. Đơn duyệt trước lúc máy chủ nhận lần chấm thì lần chấm trong các ngày đó không bị nghi sai địa điểm hay thiếu bằng chứng vị trí. 409 `TRIP_OVERLAP` (chồng đơn chờ hoặc đã duyệt); 422 `PERIOD_LOCKED`.",
      permission:
        "Nhân viên gửi cho chính mình (`self`); `employee_id` của người khác: `attendance.approve` trên người đó.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "TripRequestInput" },
      ok: created("IdResult", "Đã gửi đơn"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/leave-ledger": {
    POST: {
      source: "lib/attendance/leave-routes.ts#postLeaveLedger",
      operationId: "postLeaveLedger",
      tag: "Nghỉ phép",
      summary: "Cộng hoặc điều chỉnh phép",
      description:
        "Tất cả hoặc không gì; mỗi nhân viên một bút toán. Điều chỉnh làm số dư âm → 422 `INSUFFICIENT_BALANCE`.",
      permission: "`leave.adjust` (HR) trên từng nhân viên; không tự ghi cho mình (`SELF_APPROVAL` → 409).",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "LeaveLedgerRequest" },
      ok: created("LedgerResult", "Đã ghi sổ phép"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/leave-types": {
    POST: {
      source: "lib/attendance/leave-routes.ts#postLeaveType",
      operationId: "createLeaveType",
      tag: "Nghỉ phép",
      summary: "Tạo loại nghỉ",
      permission: "`leave.type_manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "LeaveTypeRequest" },
      ok: created("IdResult", "Đã tạo loại nghỉ"),
      errors: [403, 409],
    },
  },
  "/api/app/leave-types/{id}": {
    POST: {
      source: "lib/attendance/leave-routes.ts#postLeaveTypeUpdate",
      operationId: "updateLeaveType",
      tag: "Nghỉ phép",
      summary: "Sửa hoặc ngừng dùng loại nghỉ",
      description: "Khoá lạc quan theo `version` (409 `VERSION_CONFLICT`).",
      permission: "`leave.type_manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id loại nghỉ.")],
      body: { kind: "json", schema: "LeaveTypeUpdateRequest" },
      ok: idemOk(200, "VersionResult", "Đã lưu"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/me/requests": {
    GET: {
      source: "lib/attendance/leave-routes.ts#getMyRequests",
      operationId: "listMyRequests",
      tag: "Nghỉ phép",
      summary: "Đơn nghỉ, làm thêm, sửa công, công tác và số dư phép của tôi",
      permission: "Phiên hợp lệ; chỉ đơn của chính người gọi.",
      idempotency: "none",
      paged: true,
      ok: {
        200: {
          description: "Một trang đơn, mới gửi trước, kèm số dư từng loại nghỉ.",
          schema: "MyRequestPage",
        },
      },
      errors: [400],
    },
  },
  "/api/app/me/requests/{type}/{id}/cancel": {
    POST: {
      source: "lib/attendance/leave-routes.ts#postCancelMyRequest",
      operationId: "cancelMyRequest",
      tag: "Nghỉ phép",
      summary: "Huỷ đơn của tôi còn chờ duyệt",
      permission: "Chỉ chủ đơn; đơn của người khác → 404, đơn đã xử lý → 409.",
      idempotency: "guard",
      rateLimited: true,
      params: [
        {
          name: "type",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...REQUEST_TYPES] },
          description: "Loại đơn.",
        },
        idParam("Id đơn."),
      ],
      ok: idemOk(200, "OkResult", "Đã huỷ đơn"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/auth/login": {
    POST: {
      source: "lib/identity/routes.ts#loginHandler",
      operationId: "login",
      tag: "Xác thực",
      summary: "Đăng nhập, đặt cookie phiên (hoặc trả thử thách TOTP)",
      description:
        "Chống login CSRF: `Origin` phải khớp APP_ORIGIN (hoặc `Sec-Fetch-Site: same-origin`). Thành công đặt cookie phiên HttpOnly và trả `csrf_token` cho header `x-csrf-token`. Người có vai trò `sysadmin`/`hr`/`executive` hoặc đã bật TOTP (AUD-SEC-002): KHÔNG cấp phiên, trả `MfaChallengeResult` — đi tiếp POST /api/app/auth/mfa.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "LoginRequest" },
      breakingApproved:
        "D-058 (AUD-SEC-002): TOTP bắt buộc cho sysadmin/hr/executive — với các vai trò này 200 trả thử thách thay cho phiên; người dùng khác giữ nguyên LoginResult. Client duy nhất (app/app/login) cập nhật ở T-087.",
      ok: {
        200: {
          description: "Đã đăng nhập (cookie phiên) hoặc cần bước TOTP (không cookie).",
          schema: "LoginResponse",
          headers: {
            "Set-Cookie": {
              description: "Cookie phiên (HttpOnly, SameSite=Lax).",
              schema: { type: "string" },
            },
          },
        },
      },
      errors: [401, 403, 429],
    },
  },
  "/api/app/auth/mfa": {
    POST: {
      source: "lib/identity/routes.ts#mfaHandler",
      operationId: "verifyMfa",
      tag: "Xác thực",
      summary: "Bước hai đăng nhập: mã TOTP cho thử thách, đặt cookie phiên",
      description:
        "Cùng Origin như login. Mã 6 số, lệch ±1 bước 30 s; mã đã dùng không dùng lại. Sai → 401 `INVALID_MFA_CODE` (lần sai thứ 5 huỷ thử thách); thử thách hết hạn/không tồn tại/đã dùng → 401 `MFA_CHALLENGE_INVALID`; 10 lần sai / 15 phút / người dùng → 429 kèm `Retry-After`.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "MfaRequest" },
      ok: {
        200: {
          description: "Đã đăng nhập (phiên đã xác thực hai bước).",
          schema: "LoginResult",
          headers: {
            "Set-Cookie": {
              description: "Cookie phiên (HttpOnly, SameSite=Lax).",
              schema: { type: "string" },
            },
          },
        },
      },
      errors: [401, 403, 429],
    },
  },
  "/api/app/auth/logout": {
    POST: {
      source: "lib/identity/routes.ts#logoutHandler",
      operationId: "logout",
      tag: "Xác thực",
      summary: "Đăng xuất, huỷ phiên",
      permission: "Phiên hợp lệ.",
      idempotency: "none",
      ok: {
        200: {
          description: "Đã huỷ phiên; xoá cookie và dữ liệu cache của PWA.",
          schema: "OkResult",
          headers: {
            "Set-Cookie": { description: "Cookie phiên hết hạn.", schema: { type: "string" } },
            "Clear-Site-Data": { description: '"cache", "storage".', schema: { type: "string" } },
          },
        },
      },
    },
  },
  "/api/app/baselines/{id}/{decision}": {
    POST: {
      source: "lib/work/project-routes.ts#postBaselineDecision",
      operationId: "decideBaseline",
      tag: "Dự án",
      summary: "Duyệt hoặc từ chối baseline trọng số",
      description:
        "Duyệt bản cũ hơn bản đã duyệt → 409 `BASELINE_SUPERSEDED`; có hạng mục không còn là lá → 409 `BASELINE_NOT_LEAF`.",
      permission:
        "`project.approve_baseline` (lãnh đạo), khác người đề xuất (`SELF_APPROVAL` → 409). Từ chối cần lý do.",
      idempotency: "guard",
      params: [
        idParam("Id baseline."),
        {
          name: "decision",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["approve", "reject"] },
          description: "Quyết định.",
        },
      ],
      body: { kind: "json", schema: "BaselineDecisionRequest" },
      ok: idemOk(200, "OkResult", "Đã ghi quyết định"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/comments": {
    GET: {
      source: "lib/files/routes.ts#getComments",
      operationId: "listComments",
      tag: "Tệp và bình luận",
      summary: "Bình luận của một đối tượng",
      permission:
        "Ai đọc được đối tượng thì đọc được bình luận; trên đơn: chủ đơn hoặc `attendance.approve` trên chủ đơn.",
      idempotency: "none",
      paged: true,
      params: [
        {
          name: "object_type",
          in: "query",
          required: true,
          schema: { type: "string", enum: [...OBJECT_TYPES] },
          description: "Loại đối tượng.",
        },
        { name: "object_id", in: "query", required: true, schema: uuid, description: "Id đối tượng." },
      ],
      ok: { 200: { description: "Một trang bình luận, cũ trước.", schema: "CommentPage" } },
      errors: [400, 403, 404],
    },
    POST: {
      source: "lib/files/routes.ts#postComment",
      operationId: "createComment",
      tag: "Tệp và bình luận",
      summary: "Thêm bình luận",
      permission:
        "Ai đọc được đối tượng thì bình luận được; trên đơn: chủ đơn hoặc `attendance.approve` trên chủ đơn.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "CommentCreateRequest" },
      ok: created("IdResult", "Đã tạo bình luận"),
      errors: [404, 422],
    },
  },
  "/api/app/errors": {
    GET: {
      source: "lib/errors/routes.ts#getErrorGroups",
      operationId: "listErrorGroups",
      tag: "Vận hành",
      summary: "Nhóm lỗi của kho lỗi tự host",
      description:
        "Lỗi client (beacon) và lỗi 500 chưa bắt của server, gom theo (fingerprint, release); gặp gần nhất trước. Thông điệp/stack đã " +
        "che bí mật/PII; giải stack bằng source map riêng tư: `node scripts/sourcemap-resolve.mjs --release <release>`.",
      permission: "`errors.read` (quản trị hệ thống).",
      idempotency: "none",
      paged: true,
      params: [
        {
          name: "source",
          in: "query",
          schema: { type: "string", enum: [...ERROR_SOURCES] },
          description: "Lọc theo nguồn lỗi.",
        },
        {
          name: "release",
          in: "query",
          schema: { type: "string", pattern: RELEASE_RE.source },
          description: "Lọc theo mã phiên bản build.",
        },
      ],
      ok: { 200: { description: "Một trang nhóm lỗi.", schema: "ErrorGroupPage" } },
      errors: [400, 403],
    },
  },
  "/api/app/files": {
    POST: {
      source: "lib/files/routes.ts#postFile",
      operationId: "uploadFile",
      tag: "Tệp và bình luận",
      summary: "Tải tệp lên (multipart)",
      description: "Tối đa 20 MB; kiểm kiểu thật theo nội dung, không tin tên tệp.",
      permission: "Quyền ghi trên đối tượng chứa.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "multipart", schema: "FileUploadRequest" },
      ok: created("FileUploadResult", "Đã lưu tệp"),
      errors: [403, 404, 413, 422],
    },
  },
  "/api/app/files/{id}": {
    GET: {
      source: "lib/files/routes.ts#getFile",
      operationId: "downloadFile",
      tag: "Tệp và bình luận",
      summary: "Tải tệp về",
      description: "Luôn `Content-Disposition: attachment`, `nosniff`, không cache.",
      permission: "Quyền đọc đối tượng chứa tệp.",
      idempotency: "none",
      params: [idParam("Id tệp.")],
      ok: {
        200: {
          description: "Nội dung tệp.",
          raw: {
            type: "application/octet-stream",
            schema: { type: "string", contentMediaType: "application/octet-stream" },
          },
          headers: {
            "Content-Disposition": {
              description: "attachment; filename*=UTF-8''…",
              schema: { type: "string" },
            },
            ETag: { description: "sha256 của nội dung.", schema: { type: "string" } },
          },
        },
      },
      errors: [403, 404],
    },
  },
  "/api/app/inquiries": {
    GET: {
      source: "lib/inquiry/routes.ts#listInquiries",
      operationId: "listInquiries",
      tag: "Liên hệ",
      summary: "Danh sách yêu cầu liên hệ",
      permission: "`inquiry.manage` (kinh doanh) trong phạm vi công ty.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang yêu cầu, mới nhất trước.", schema: "InquiryPage" } },
      errors: [403],
    },
  },
  "/api/app/inquiries/{id}/convert": {
    POST: {
      source: "lib/inquiry/routes.ts#postInquiryConvert",
      operationId: "convertInquiry",
      tag: "Liên hệ",
      summary: "Chuyển yêu cầu liên hệ thành dự án",
      description:
        "Chỉ yêu cầu ở trạng thái `qualified`, mỗi yêu cầu một dự án. Không chép dữ liệu của khách sang dự án.",
      permission: "Cả `inquiry.manage` và `project.create`.",
      idempotency: "guard",
      params: [idParam("Id yêu cầu.")],
      body: { kind: "json", schema: "ProjectCreateRequest" },
      ok: created("IdResult", "Đã tạo dự án"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/inquiries/{id}/update": {
    POST: {
      source: "lib/inquiry/routes.ts#postInquiryUpdate",
      operationId: "updateInquiry",
      tag: "Liên hệ",
      summary: "Đổi trạng thái, người phụ trách, thêm ghi chú",
      description: "`version` = số dòng lịch sử đang thấy; đã cũ → 409 `VERSION_CONFLICT`.",
      permission: "`inquiry.manage` (kinh doanh) trong phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id yêu cầu liên hệ.")],
      body: { kind: "json", schema: "InquiryUpdateRequest" },
      ok: idemOk(200, "OkResult", "Đã cập nhật"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/inquiry-routes": {
    POST: {
      source: "lib/inquiry/routes.ts#postInquiryRoute",
      operationId: "setInquiryRoute",
      tag: "Liên hệ",
      summary: "Tạo hoặc đổi quy tắc phân công",
      permission: "`inquiry.manage` (kinh doanh) trong phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "InquiryRouteRequest" },
      ok: idemOk(200, "IdResult", "Đã lưu quy tắc"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/inquiry-routes/{id}/delete": {
    POST: {
      source: "lib/inquiry/routes.ts#postInquiryRouteDelete",
      operationId: "deleteInquiryRoute",
      tag: "Liên hệ",
      summary: "Xoá quy tắc phân công",
      permission: "`inquiry.manage` (kinh doanh) trong phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id quy tắc.")],
      ok: idemOk(200, "OkResult", "Đã xoá quy tắc"),
      errors: [403, 404],
    },
  },
  "/api/app/leave-requests": {
    POST: {
      source: "lib/attendance/request-routes.ts#postLeave",
      operationId: "createLeaveRequest",
      tag: "Chấm công",
      summary: "Gửi đơn nghỉ",
      permission:
        "Nhân viên gửi cho chính mình (`self`); `employee_id` của người khác: `attendance.approve` trên người đó.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "LeaveRequestInput" },
      ok: created("IdResult", "Đã tạo đơn nghỉ"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/leave-requests/{id}/cancel": {
    POST: {
      source: "lib/attendance/leave-routes.ts#postCancelApprovedLeave",
      operationId: "cancelApprovedLeave",
      tag: "Chấm công",
      summary: "Huỷ đơn nghỉ đã duyệt, hoàn phép",
      description:
        "Lý do bắt buộc. Ghi bút toán hoàn phép và báo nhân viên. 409: `INVALID_STATE` (đơn không ở trạng thái đã duyệt), `SELF_APPROVAL` (đơn của mình hoặc do mình tạo). Đơn thuộc kỳ công đã khoá cần `period.manage` và phát hành phiên bản bảng công mới.",
      permission: "`attendance.approve` với phòng ban của nhân viên.",
      idempotency: "guard",
      params: [idParam("Id đơn nghỉ.")],
      body: { kind: "json", schema: "LeaveCancelRequest" },
      ok: idemOk(200, "OkResult", "Đã huỷ đơn"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/me": {
    GET: {
      source: "lib/identity/routes.ts#meHandler",
      operationId: "getMe",
      tag: "Xác thực",
      summary: "Thông tin phiên hiện tại",
      permission: "Phiên hợp lệ.",
      idempotency: "none",
      ok: { 200: { description: "Người dùng, vai trò, token CSRF.", schema: "MeResult" } },
    },
  },
  "/api/app/me/delete": {
    POST: {
      source: "lib/privacy/routes.ts#postDeleteOwnAccount",
      operationId: "deleteOwnAccount",
      tag: "Quyền riêng tư",
      summary: "Tự xoá tài khoản của chính mình (xác thực lại trong cùng request)",
      description:
        "Chủ thể luôn là nhân viên của phiên (không có tham số chủ thể). Thân: mật khẩu hiện tại, mã TOTP khi đã bật (mã đã dùng không dùng lại), `confirm` đúng chuỗi cố định — thiếu/sai → 400 trước khi kiểm mật khẩu. Sai mật khẩu → 403 `REAUTH_FAILED`, thiếu mã → 403 `MFA_CODE_REQUIRED`, sai/phát lại mã → 403 `INVALID_MFA_CODE` (tính vào bộ đếm sai của đăng nhập/TOTP; vượt → 429). Thành công: tạo + hoàn tất yêu cầu xoá trong một giao dịch — thu hồi mọi phiên, vô hiệu đăng nhập, xoá PII không bắt buộc, giữ hồ sơ lao động/bảng công kèm căn cứ (`result`); xoá cookie như đăng xuất. Sysadmin hiệu lực cuối → 409 `LAST_SYSADMIN`; yêu cầu xoá đang được HR xử lý cùng lúc → 409 `PRIVACY_REQUEST_BUSY` (thử lại).",
      permission:
        "`account.delete_own` — chỉ chính nhân viên gắn với tài khoản (tài khoản không gắn nhân viên: 403).",
      idempotency: "guard",
      body: { kind: "json", schema: "DeleteOwnAccountRequest" },
      ok: {
        200: {
          description: "Đã xoá; phiên đã bị thu hồi (cũng là mã của bản phát lại).",
          schema: "PrivacyRequestResult",
          headers: {
            "Idempotent-Replayed": REPLAY_HEADER,
            "Set-Cookie": { description: "Cookie phiên hết hạn.", schema: { type: "string" } },
            "Clear-Site-Data": { description: '"cache", "storage".', schema: { type: "string" } },
          },
        },
      },
      errors: [403, 409, 429],
    },
  },
  "/api/app/milestones/{id}/update": {
    POST: {
      source: "lib/work/project-routes.ts#postMilestoneUpdate",
      operationId: "updateMilestone",
      tag: "Dự án",
      summary: "Sửa mốc: tên, hạn, đã đạt",
      description: "Khoá lạc quan theo `version`, lệch → 409 `VERSION_CONFLICT`. Hạn gốc giữ nguyên.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id mốc.")],
      body: { kind: "json", schema: "MilestoneUpdateRequest" },
      ok: idemOk(200, "VersionResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/notifications": {
    GET: {
      source: "lib/notify/routes.ts#getNotifications",
      operationId: "listMyNotifications",
      tag: "Thông báo",
      summary: "Thông báo trong ứng dụng của tôi",
      description:
        "Mới nhất trước; kèm `unread` = tổng số chưa đọc. Chỉ chủ đề + đối tượng + mã — mở đối tượng qua API của nó.",
      permission: "Phiên hợp lệ; chỉ thông báo gửi cho chính người gọi.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang thông báo.", schema: "NotificationPage" } },
    },
  },
  "/api/app/notifications/read": {
    POST: {
      source: "lib/notify/routes.ts#postNotificationsRead",
      operationId: "markNotificationsRead",
      tag: "Thông báo",
      summary: "Đánh dấu đã đọc",
      description:
        "`{ ids: uuid[] (1–100) }` hoặc `{ all: true }`. Id không thuộc người gọi bị bỏ qua (không lộ tồn tại). Lũy đẳng tự nhiên: không cần Idempotency-Key.",
      permission: "Phiên hợp lệ; chỉ thông báo của chính người gọi.",
      idempotency: "none",
      body: { kind: "json", schema: "NotificationReadRequest" },
      ok: { 200: { description: "Kết quả đánh dấu.", schema: "NotificationReadResult" } },
    },
  },
  "/api/app/push-subscriptions": {
    POST: {
      source: "lib/notify/routes.ts#postPushSubscription",
      operationId: "subscribePush",
      tag: "Thông báo",
      summary: "Bật Web Push trên trình duyệt đang dùng",
      description:
        "Thân = `PushSubscription.toJSON()`. Đăng ký gắn với phiên: đăng xuất là mất. Endpoint phải là https tới tên miền công khai, không thì 422. `refresh: true` (ứng dụng tự gọi lúc mở) chỉ chuyển đăng ký của mình sang phiên hiện tại; `subscribed: false` → trình duyệt huỷ đăng ký. Chưa cấu hình VAPID → 409 `PUSH_DISABLED`; máy dùng chung → 409 `SHARED_DEVICE`.",
      permission: "Phiên hợp lệ; chỉ đăng ký của chính người gọi.",
      idempotency: "guard",
      body: { kind: "json", schema: "PushSubscribeRequest" },
      ok: idemOk(200, "PushSubscriptionState", "Trạng thái đăng ký"),
      errors: [409, 422, 429],
    },
  },
  "/api/app/push-subscriptions/delete": {
    POST: {
      source: "lib/notify/routes.ts#postPushUnsubscribe",
      operationId: "unsubscribePush",
      tag: "Thông báo",
      summary: "Tắt Web Push trên trình duyệt đang dùng",
      description: "Không có đăng ký hoặc đăng ký của người khác → vẫn 200, không đổi gì (không lộ tồn tại).",
      permission: "Phiên hợp lệ; chỉ đăng ký của chính người gọi.",
      idempotency: "guard",
      body: { kind: "json", schema: "PushUnsubscribeRequest" },
      ok: idemOk(200, "PushSubscriptionState", "Trạng thái đăng ký"),
      errors: [429],
    },
  },
  "/api/app/ot-requests": {
    POST: {
      source: "lib/attendance/request-routes.ts#postOt",
      operationId: "createOtRequest",
      tag: "Chấm công",
      summary: "Gửi đề nghị làm thêm giờ",
      description:
        "Vượt hạn mức mà thiếu `exception_basis` → 422 `OT_LIMIT_*`. Có căn cứ thì nhận đơn, nhưng chỉ người có `attendance.ot_exception` duyệt được.",
      permission:
        "Nhân viên gửi cho chính mình (`self`); `employee_id` của người khác: `attendance.approve` trên người đó.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "OtRequestInput" },
      ok: created("IdResult", "Đã tạo đề nghị làm thêm giờ"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/ot-requests/{id}/consent": {
    POST: {
      source: "lib/attendance/request-routes.ts#postOtConsent",
      operationId: "consentOtRequest",
      tag: "Chấm công",
      summary: "Đồng ý làm thêm sau khi đơn đã tạo",
      permission: "Chỉ người lao động của đơn; đơn người khác, đã đồng ý hoặc đã xử lý → 404.",
      idempotency: "guard",
      rateLimited: true,
      params: [idParam("Id đơn làm thêm.")],
      ok: idemOk(200, "OkResult", "Đã ghi nhận đồng ý"),
      errors: [403, 404],
    },
  },
  "/api/app/holidays": {
    POST: {
      source: "lib/attendance/period-routes.ts#postHoliday",
      operationId: "addHoliday",
      tag: "Kỳ công",
      summary: "Thêm một ngày vào lịch nghỉ lễ",
      description:
        "Ngày thuộc kỳ đã khoá → 409 `PERIOD_LOCKED`; ngày đã có → 409 `DUPLICATE`. Không đổi số phút công và hệ số trả lương.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "HolidayRequest" },
      ok: created("OkResult", "Đã thêm ngày lễ"),
      errors: [403, 409],
    },
  },
  "/api/app/holidays/remove": {
    POST: {
      source: "lib/attendance/period-routes.ts#postHolidayRemove",
      operationId: "removeHoliday",
      tag: "Kỳ công",
      summary: "Bỏ một ngày khỏi lịch nghỉ lễ",
      description: "Ngày thuộc kỳ đã khoá → 409 `PERIOD_LOCKED`.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "HolidayRemoveRequest" },
      ok: idemOk(200, "OkResult", "Đã bỏ ngày lễ"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/periods": {
    GET: {
      source: "lib/attendance/period-routes.ts#getPeriods",
      operationId: "listPeriods",
      tag: "Kỳ công",
      summary: "Danh sách kỳ công",
      permission:
        "`period.manage` thấy mọi kỳ; `attendance.approve` chỉ thấy kỳ đang đối chiếu; `period.read_locked` chỉ thấy kỳ đã khoá.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang kỳ công, mới nhất trước.", schema: "PeriodPage" } },
      errors: [403],
    },
    POST: {
      source: "lib/attendance/period-routes.ts#postPeriod",
      operationId: "createPeriod",
      tag: "Kỳ công",
      summary: "Mở kỳ công",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      body: { kind: "json", schema: "PeriodCreateRequest" },
      ok: created("IdResult", "Đã mở kỳ"),
      errors: [403, 409],
    },
  },
  "/api/app/periods/{id}/advance": {
    POST: {
      source: "lib/attendance/period-routes.ts#postAdvance",
      operationId: "advancePeriod",
      tag: "Kỳ công",
      summary: "Chuyển kỳ sang bước kế tiếp",
      description:
        "Mở bước `employee_review` phải kèm `review_deadline` từ hôm nay (thiếu → 400, đã qua → 422); bước khác không nhận trường này. Sang `manager_confirmed` khi còn người có ngoại lệ hoặc báo sai chưa được quản lý xác nhận → 409 `PERIOD_NOT_CONFIRMED`, mã nhân viên ở `details.employees`.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id kỳ công.")],
      body: { kind: "json", schema: "PeriodAdvanceRequest" },
      ok: idemOk(200, "OkResult", "Đã chuyển bước"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/periods/{id}/exceptions": {
    GET: {
      source: "lib/attendance/period-routes.ts#getExceptions",
      operationId: "listPeriodExceptions",
      tag: "Kỳ công",
      summary: "Ngoại lệ của kỳ, tính lúc đọc (kỳ đã khoá: rỗng)",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "none",
      paged: true,
      params: [idParam("Id kỳ công.")],
      ok: {
        200: {
          description: "Một trang ngoại lệ, theo mã nhân viên rồi ngày.",
          schema: "PeriodExceptionPage",
        },
      },
      errors: [403, 404],
    },
  },
  "/api/app/periods/{id}/explain": {
    POST: {
      source: "lib/attendance/period-routes.ts#postExplain",
      operationId: "explainPeriodException",
      tag: "Kỳ công",
      summary: "Ghi hoặc sửa giải trình của một ngoại lệ",
      description: "`previous_note` khác giải trình hiện tại → 409 `VERSION_CONFLICT`.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      params: [idParam("Id kỳ công.")],
      body: { kind: "json", schema: "PeriodExplainRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu giải trình"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/periods/{id}/export": {
    GET: {
      source: "lib/attendance/period-routes.ts#getPeriodExport",
      operationId: "downloadPeriodExport",
      tag: "Kỳ công",
      summary: "Tải bảng công đã chốt (CSV UTF-8 có BOM)",
      description:
        "Mỗi lần tải ghi audit `period.export`. Ô bắt đầu bằng ký tự công thức được thêm nháy đơn.",
      permission: "Đọc được kỳ (`period.manage` hoặc `period.read_locked`) VÀ `export.sensitive`.",
      idempotency: "none",
      rateLimited: true,
      params: [
        idParam("Id kỳ công."),
        {
          name: "version",
          in: "query",
          schema: { type: "integer", minimum: 1 },
          description: "Phiên bản; bỏ trống = mới nhất.",
        },
      ],
      ok: {
        200: {
          description: "Nội dung CSV.",
          raw: { type: "text/csv", schema: { type: "string" } },
          headers: {
            "Content-Disposition": {
              description: "attachment; filename*=UTF-8''…",
              schema: { type: "string" },
            },
            ETag: { description: "SHA-256 của nội dung.", schema: { type: "string" } },
          },
        },
      },
      errors: [400, 403, 404, 409],
    },
  },
  "/api/app/periods/{id}/confirm": {
    POST: {
      source: "lib/attendance/period-routes.ts#postConfirm",
      operationId: "confirmPeriod",
      tag: "Kỳ công",
      summary: "Xác nhận hoặc báo sai bảng công của một nhân viên",
      description:
        "Không có `employee_id`: nhân viên xác nhận công của mình, chỉ khi kỳ ở `employee_review`. Có `employee_id`: quản lý xác nhận, từ `employee_review` tới trước khi khoá; đang trả lời báo sai thì `dispute_id` và `note` bắt buộc. Báo sai phải có `note`. `line_hash` của quản lý gồm cả ngoại lệ đang hiện; `line_hash` khác số liệu hiện hành, hoặc nhân viên vừa báo lại → 409 `VERSION_CONFLICT`; sai bước → 409 `INVALID_STATE`; tự xác nhận với vai quản lý → 409 `SELF_APPROVAL`.",
      permission: "Chính nhân viên; hoặc `attendance.approve` trên nhân viên đó.",
      idempotency: "guard",
      params: [idParam("Id kỳ công.")],
      body: { kind: "json", schema: "PeriodConfirmRequest" },
      ok: idemOk(200, "OkResult", "Đã ghi nhận"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/periods/{id}/receipt": {
    POST: {
      source: "lib/attendance/period-routes.ts#postReceipt",
      operationId: "receivePeriodExport",
      tag: "Kỳ công",
      summary: "Xác nhận đã nhận đúng phiên bản xuất",
      description:
        "`checksum` khác mã kiểm của phiên bản → 409 `CHECKSUM_MISMATCH`; kỳ chưa khoá → 409 `INVALID_STATE` (404 với người chỉ đọc kỳ đã khoá). Gửi lại không đổi gì.",
      permission: "Đọc được kỳ (`period.manage` hoặc `period.read_locked`) VÀ `export.sensitive`.",
      idempotency: "guard",
      params: [idParam("Id kỳ công.")],
      body: { kind: "json", schema: "PeriodReceiptRequest" },
      ok: idemOk(200, "OkResult", "Đã ghi nhận"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/periods/{id}/lock": {
    POST: {
      source: "lib/attendance/period-routes.ts#postLock",
      operationId: "lockPeriod",
      tag: "Kỳ công",
      summary: "Khoá kỳ, phát hành bảng công phiên bản 1",
      description:
        "Còn ngoại lệ chưa giải trình → 409 `PERIOD_HAS_EXCEPTIONS`; còn người chưa được quản lý xác nhận → 409 `PERIOD_NOT_CONFIRMED`.",
      permission: "`period.manage` (HR) ở phạm vi công ty.",
      idempotency: "guard",
      rateLimited: true,
      params: [idParam("Id kỳ công.")],
      ok: idemOk(200, "PeriodLockResult", "Đã khoá"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/privacy/requests": {
    GET: {
      source: "lib/privacy/routes.ts#getRequests",
      operationId: "listPrivacyRequests",
      tag: "Quyền riêng tư",
      summary: "Danh sách yêu cầu của chủ thể dữ liệu (DSAR)",
      permission: "`privacy.manage` (HR).",
      idempotency: "none",
      paged: true,
      params: [
        {
          name: "status",
          in: "query",
          schema: { type: "string", enum: [...STATUSES] },
          description: "Lọc theo trạng thái.",
        },
        {
          name: "overdue",
          in: "query",
          schema: { type: "string", enum: ["1"] },
          description: "`1` = chỉ yêu cầu quá hạn thực hiện hoặc quá hạn phản hồi.",
        },
      ],
      ok: { 200: { description: "Một trang yêu cầu.", schema: "PrivacyRequestPage" } },
      errors: [400, 403],
    },
    POST: {
      source: "lib/privacy/routes.ts#postRequest",
      operationId: "createPrivacyRequest",
      tag: "Quyền riêng tư",
      summary: "Ghi nhận một yêu cầu của chủ thể dữ liệu",
      permission: "`privacy.manage` (HR).",
      idempotency: "guard",
      body: { kind: "json", schema: "PrivacyRequestCreate" },
      ok: created("PrivacyRequestResult", "Đã ghi nhận yêu cầu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/privacy/requests/{id}/rectify": {
    POST: {
      source: "lib/privacy/routes.ts#postRectify",
      operationId: "rectifyPrivacySubject",
      tag: "Quyền riêng tư",
      summary: "Sửa dữ liệu khách liên hệ hoặc ứng viên theo yêu cầu chỉnh sửa",
      description:
        "Gửi đủ mọi trường. Yêu cầu chuyển sang đang xử lý, chưa đóng. `version` cũ → 409 `VERSION_CONFLICT`; yêu cầu khác loại, đã đóng hoặc hồ sơ đã ẩn danh → 409 `INVALID_STATE`. Phản hồi chỉ có tên trường đã sửa.",
      permission: "`privacy.manage` (HR).",
      idempotency: "guard",
      params: [idParam("Id yêu cầu.")],
      body: { kind: "json", schema: "PrivacyRectifyRequest" },
      ok: idemOk(200, "PrivacyRectifyResult", "Đã sửa"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/privacy/requests/{id}/{action}": {
    GET: {
      source: "lib/privacy/routes.ts#getRequestExport",
      operationId: "exportPrivacyRequest",
      tag: "Quyền riêng tư",
      summary: "Xuất dữ liệu của chủ thể cho yêu cầu truy cập, chỉnh sửa hoặc cung cấp",
      description: "Là GET để không lưu phản hồi chứa PII vào bảng idempotency.",
      permission: "`privacy.manage` (HR).",
      idempotency: "none",
      params: [
        idParam("Id yêu cầu."),
        {
          name: "action",
          in: "path",
          required: true,
          schema: { type: "string", enum: ["export"] },
          description: "Luôn là `export`.",
        },
      ],
      ok: { 200: { description: "Dữ liệu của chủ thể.", schema: "PrivacyExport" } },
      errors: [403, 404, 409],
    },
    POST: {
      source: "lib/privacy/routes.ts#postRequestAction",
      operationId: "actOnPrivacyRequest",
      tag: "Quyền riêng tư",
      summary: "Bắt đầu, ghi nhận phản hồi, gia hạn, hoàn tất hoặc từ chối một yêu cầu",
      permission:
        "`privacy.manage` (HR). Từ chối và gia hạn bắt buộc có lý do (422); gia hạn tối đa một lần và chỉ khi chưa quá hạn (409). Hoàn tất yêu cầu xoá nhân viên: tài khoản có vai trò khác `employee` → 409 `ACCOUNT_HAS_PRIVILEGES` (thu hồi quyền trước), tài khoản của chính người xử lý → 409 `SELF_ERASE_VIA_PROFILE` (dùng tự xoá có xác thực lại).",
      idempotency: "guard",
      params: [
        idParam("Id yêu cầu."),
        {
          name: "action",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...PRIVACY_ACTIONS] },
          description: "Hành động.",
        },
      ],
      body: { kind: "json", schema: "PrivacyRequestActionRequest" },
      ok: idemOk(200, "PrivacyRequestResult", "Đã chuyển trạng thái"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects": {
    GET: {
      source: "lib/work/project-routes.ts#getProjects",
      operationId: "listProjects",
      tag: "Dự án",
      summary: "Dự án người gọi đọc được",
      permission:
        "Phiên hợp lệ; chỉ dự án mình là thành viên, quản lý, hoặc có `project.read`/`project.manage`.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang dự án.", schema: "ProjectPage" } },
      errors: [],
    },
    POST: {
      source: "lib/work/project-routes.ts#postProject",
      operationId: "createProject",
      tag: "Dự án",
      summary: "Tạo dự án",
      permission: "`project.create` (quản lý dự án, lãnh đạo).",
      idempotency: "guard",
      body: { kind: "json", schema: "ProjectCreateRequest" },
      ok: created("IdResult", "Đã tạo dự án"),
      errors: [403, 409, 422],
    },
  },
  "/api/app/projects/{id}/baselines": {
    POST: {
      source: "lib/work/project-routes.ts#postBaseline",
      operationId: "proposeBaseline",
      tag: "Dự án",
      summary: "Đề xuất baseline trọng số hạng mục lá",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "BaselineRequest" },
      ok: created("IdResult", "Đã tạo đề xuất"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/members": {
    POST: {
      source: "lib/work/project-routes.ts#postMember",
      operationId: "addProjectMember",
      tag: "Dự án",
      summary: "Thêm thành viên dự án",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "ProjectMemberRequest" },
      ok: idemOk(200, "OkResult", "Đã là thành viên"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/members/{employeeId}/remove": {
    POST: {
      source: "lib/work/project-routes.ts#postMemberRemove",
      operationId: "removeProjectMember",
      tag: "Dự án",
      summary: "Gỡ thành viên dự án",
      description: "Còn việc mở → 409 `MEMBER_HAS_OPEN_TASKS`; là quản lý dự án → 409 `MEMBER_IS_MANAGER`.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [
        idParam("Id dự án."),
        { name: "employeeId", in: "path", required: true, schema: uuid, description: "Id nhân viên." },
      ],
      ok: idemOk(200, "OkResult", "Đã gỡ"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/milestones": {
    POST: {
      source: "lib/work/project-routes.ts#postMilestone",
      operationId: "createMilestone",
      tag: "Dự án",
      summary: "Thêm mốc bàn giao",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "MilestoneRequest" },
      ok: created("IdResult", "Đã tạo mốc"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/progress": {
    GET: {
      source: "lib/work/project-routes.ts#getProgress",
      operationId: "getProjectProgress",
      tag: "Dự án",
      summary: "Ba con số tiến độ tách bạch",
      permission: "Ai đọc được dự án.",
      idempotency: "none",
      params: [idParam("Id dự án.")],
      ok: {
        200: {
          description: "Kế hoạch, người làm báo, đã nghiệm thu; null khi chưa có baseline được duyệt.",
          schema: "ProjectProgress",
        },
      },
      errors: [404],
    },
  },
  "/api/app/projects/{id}/update": {
    POST: {
      source: "lib/work/project-routes.ts#postProjectUpdate",
      operationId: "updateProject",
      tag: "Dự án",
      summary: "Sửa dự án",
      description:
        "Khoá lạc quan theo `version`, lệch → 409 `VERSION_CONFLICT`. Đóng khi còn việc mở → 409 `PROJECT_HAS_OPEN_TASKS`. Đổi sang người còn mật khẩu tạm → 409 `PASSWORD_CHANGE_PENDING`.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "ProjectUpdateRequest" },
      ok: idemOk(200, "VersionResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/manager": {
    POST: {
      source: "lib/work/project-routes.ts#postProjectManager",
      operationId: "replaceProjectManager",
      tag: "Dự án",
      summary: "Đổi quản lý dự án",
      description:
        "Dành cho dự án có quản lý đã nghỉ việc. Lệch `version` → 409 `VERSION_CONFLICT`; người mới còn mật khẩu tạm → 409 `PASSWORD_CHANGE_PENDING`.",
      permission:
        "Quản lý dự án, `project.manage`, hoặc `project.create` khi quản lý hiện tại đã nghỉ việc; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "ProjectManagerRequest" },
      ok: idemOk(200, "VersionResult", "Đã đổi quản lý"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/projects/{id}/work-packages": {
    POST: {
      source: "lib/work/project-routes.ts#postWorkPackage",
      operationId: "createWorkPackage",
      tag: "Dự án",
      summary: "Thêm hạng mục",
      description: "Hạng mục cha đang có việc chưa huỷ → 409 `WORK_PACKAGE_HAS_TASKS`.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id dự án.")],
      body: { kind: "json", schema: "WorkPackageRequest" },
      ok: created("IdResult", "Đã tạo hạng mục"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/reconcile": {
    GET: {
      source: "lib/work/time-routes.ts#getReconcile",
      operationId: "getReconciliation",
      tag: "Giờ dự án",
      summary: "Đối chiếu giờ dự án với công theo ngày",
      permission: "Chính chủ hoặc `attendance.read` trên nhân viên.",
      idempotency: "none",
      params: [
        { name: "employee_id", in: "query", schema: uuid, description: "Mặc định: chính người gọi." },
        {
          name: "from",
          in: "query",
          required: true,
          schema: { type: "string", format: "date" },
          description: "Từ ngày.",
        },
        {
          name: "to",
          in: "query",
          required: true,
          schema: { type: "string", format: "date" },
          description: "Đến ngày.",
        },
      ],
      ok: {
        200: { description: "Từng ngày trong khoảng (tối đa 31 ngày).", schema: "ReconciliationResult" },
      },
      errors: [400, 403, 404],
    },
    POST: {
      source: "lib/work/time-routes.ts#postExplain",
      operationId: "explainReconciliation",
      tag: "Giờ dự án",
      summary: "Giải trình chênh lệch của một ngày",
      permission: "Chính chủ hoặc `attendance.read` trên nhân viên.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "ReconcileExplainRequest" },
      ok: idemOk(200, "OkResult", "Đã lưu giải trình"),
      errors: [403, 404, 422],
    },
  },
  "/api/app/search": {
    GET: {
      source: "lib/search/routes.ts#getSearch",
      operationId: "search",
      tag: "Công việc",
      summary: "Tìm việc, dự án, tiêu đề tài liệu",
      description:
        "Khớp một phần, không phân biệt hoa thường; `%`, `_` khớp theo nghĩa đen. Tối đa 20 mục mỗi loại.",
      permission: "Chỉ trả mục thuộc dự án người gọi đọc được.",
      idempotency: "none",
      rateLimited: true,
      params: [
        {
          name: "q",
          in: "query",
          required: true,
          schema: { type: "string", minLength: 2, maxLength: 100 },
          description: "Từ khoá.",
        },
      ],
      ok: { 200: { description: "Kết quả theo loại.", schema: "SearchResult" } },
      errors: [400],
    },
  },
  "/api/app/sync": {
    POST: {
      source: "lib/offline/sync-route.ts#postSync",
      operationId: "syncOfflineQueue",
      tag: "Ngoại tuyến",
      summary: "Đồng bộ lô hàng chờ ngoại tuyến",
      description:
        "Không dùng header `Idempotency-Key`: mỗi bản ghi idempotent theo `id` bản ghi hàng chờ (= khoá chấm công, hoặc `Idempotency-Key` của thao tác việc). `kind=task`: `payload` là `{task_id, action: start|submit|block|unblock, version, reason}`, cùng luật với POST /api/app/tasks/{id}/{action} (lệch `version` → 409 trong kết quả của bản ghi). Mỗi bản ghi xử lý độc lập; kết quả từng bản ghi nằm trong `results` (HTTP 200 kể cả khi một bản ghi lỗi).",
      permission:
        "Như thao tác trực tuyến: chấm công `attendance.write_own`; việc theo SPEC-work (người phụ trách / quản lý dự án).",
      idempotency: "none",
      rateLimited: true,
      body: { kind: "json", schema: "SyncBatchRequest" },
      ok: { 200: { description: "Kết quả từng bản ghi.", schema: "SyncResult" } },
    },
  },
  "/api/app/tasks": {
    GET: {
      source: "lib/work/routes.ts#getTasks",
      operationId: "listMyTasks",
      tag: "Công việc",
      summary: "Việc của tôi",
      permission: "Phiên hợp lệ; chỉ việc do người gọi phụ trách hoặc đang chờ họ nghiệm thu.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang việc.", schema: "TaskPage" } },
    },
    POST: {
      source: "lib/work/routes.ts#postTask",
      operationId: "createTask",
      tag: "Công việc",
      summary: "Tạo và giao việc",
      description:
        "Người thực hiện có đơn nghỉ đã duyệt vào ngày hạn → vẫn tạo, kèm cảnh báo `ASSIGNEE_ON_LEAVE` trong `warnings`.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      body: { kind: "json", schema: "TaskCreateRequest" },
      ok: created("TaskCreateResult", "Đã tạo việc"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/dependencies": {
    POST: {
      source: "lib/work/routes.ts#postDependency",
      operationId: "addTaskDependency",
      tag: "Công việc",
      summary: "Thêm việc đi trước (FS)",
      description: "Tạo vòng lặp → 422 `DEPENDENCY_CYCLE`.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "TaskDependencyRequest" },
      ok: idemOk(200, "OkResult", "Đã thêm phụ thuộc"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/dependencies/remove": {
    POST: {
      source: "lib/work/routes.ts#postDependencyRemove",
      operationId: "removeTaskDependency",
      tag: "Công việc",
      summary: "Gỡ việc đi trước",
      description: "Không có phụ thuộc này → 404.",
      permission: "Quản lý dự án hoặc `project.manage`; không đọc được dự án → 404.",
      idempotency: "guard",
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "TaskDependencyRequest" },
      ok: idemOk(200, "OkResult", "Đã gỡ phụ thuộc"),
      errors: [403, 404, 409],
    },
  },
  "/api/app/tasks/{id}/evidence": {
    GET: {
      source: "lib/work/routes.ts#getEvidence",
      operationId: "listTaskEvidence",
      tag: "Công việc",
      summary: "Bằng chứng của việc",
      permission: "Ai đọc được dự án chứa việc.",
      idempotency: "none",
      paged: true,
      params: [idParam("Id công việc.")],
      ok: { 200: { description: "Một trang bằng chứng, cũ trước.", schema: "EvidencePage" } },
      errors: [404],
    },
    POST: {
      source: "lib/work/routes.ts#postEvidence",
      operationId: "addTaskEvidence",
      tag: "Công việc",
      summary: "Thêm bằng chứng: liên kết, ghi chú, tài liệu đã tải lên việc này",
      permission: "Người thực hiện hoặc người phối hợp, khi việc còn mở.",
      idempotency: "guard",
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "EvidenceRequest" },
      ok: created("IdResult", "Đã thêm bằng chứng"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/evidence-file": {
    POST: {
      source: "lib/work/routes.ts#postEvidenceFile",
      operationId: "uploadTaskEvidence",
      tag: "Công việc",
      summary: "Tải tệp lên làm bằng chứng (multipart)",
      description: "Tệp và bằng chứng ghi trong một giao dịch. Tối đa 20 MB; kiểm kiểu thật theo nội dung.",
      permission: "Người thực hiện hoặc người phối hợp, khi việc còn mở.",
      idempotency: "guard",
      rateLimited: true,
      params: [idParam("Id công việc.")],
      body: { kind: "multipart", schema: "EvidenceFileRequest" },
      ok: created("IdResult", "Đã lưu tệp và bằng chứng"),
      errors: [403, 404, 409, 413, 415, 422],
    },
  },
  "/api/app/tasks/{id}/checklist": {
    POST: {
      source: "lib/work/routes.ts#postChecklistItem",
      operationId: "addChecklistItem",
      tag: "Công việc",
      summary: "Thêm mục checklist",
      description:
        "Checklist là ghi nhớ của người làm: không đổi `version`, trạng thái hay tiến độ của việc. Quá 50 mục → 422 `CHECKLIST_FULL`.",
      permission: "Người thực hiện, người phối hợp hoặc quản lý dự án, khi việc còn mở.",
      idempotency: "guard",
      rateLimited: true,
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "ChecklistItemCreateRequest" },
      ok: created("IdResult", "Đã thêm mục"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/checklist/{itemId}/{op}": {
    POST: {
      source: "lib/work/routes.ts#postChecklistOp",
      operationId: "changeChecklistItem",
      tag: "Công việc",
      summary: "Tích, bỏ tích, đổi chỗ, bỏ một mục checklist",
      description: "`version` là phiên bản của MỤC, lệch → 409 `VERSION_CONFLICT`.",
      permission: "Người thực hiện, người phối hợp hoặc quản lý dự án, khi việc còn mở.",
      idempotency: "guard",
      rateLimited: true,
      params: [
        idParam("Id công việc."),
        { name: "itemId", in: "path", required: true, schema: uuid, description: "Id mục checklist." },
        {
          name: "op",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...CHECKLIST_OPS] },
          description: "Thao tác trên mục.",
        },
      ],
      body: { kind: "json", schema: "ChecklistItemChangeRequest" },
      ok: idemOk(200, "TaskTransitionResult", "Đã cập nhật mục"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/feedback": {
    POST: {
      source: "lib/work/routes.ts#postFeedback",
      operationId: "sendTaskFeedback",
      tag: "Công việc",
      summary: "Phản hồi kế hoạch: quá tải hoặc thiếu điều kiện",
      description:
        "Ghi lịch sử việc và báo quản lý dự án; không đổi việc nên không tăng `version`. Lệch `version` → 409 `VERSION_CONFLICT`.",
      permission: "Người thực hiện hoặc người phối hợp, khi việc còn mở.",
      idempotency: "guard",
      rateLimited: true,
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "TaskFeedbackRequest" },
      ok: idemOk(201, "OkResult", "Đã gửi phản hồi"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/update": {
    POST: {
      source: "lib/work/routes.ts#postTaskUpdate",
      operationId: "updateTask",
      tag: "Công việc",
      summary: "Sửa việc, giao lại, đổi hạn, báo phần trăm",
      description:
        "Khoá lạc quan theo `version`, lệch → 409 `VERSION_CONFLICT`. Chỉ khoá có trong thân được đổi; `null` = xoá giá trị. Đổi người thực hiện khi đang chờ nghiệm thu → việc về `in_progress`.",
      permission: "Quản lý dự án (đổi hạn/người/phạm vi cần lý do); người thực hiện chỉ gửi `reported_pct`.",
      idempotency: "guard",
      params: [idParam("Id công việc.")],
      body: { kind: "json", schema: "TaskUpdateRequest" },
      ok: idemOk(200, "TaskUpdateResult", "Đã lưu"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/tasks/{id}/{action}": {
    POST: {
      source: "lib/work/routes.ts#postTaskAction",
      operationId: "transitionTask",
      tag: "Công việc",
      summary: "Chuyển trạng thái công việc",
      description:
        "Khoá lạc quan: `version` phải bằng phiên bản hiện tại, lệch → 409 `VERSION_CONFLICT`. Mở lại khi dự án đã đóng → 409; khi người của việc đã rời dự án → 422 `NOT_MEMBER`.",
      permission: "Theo SPEC-work (người phụ trách / người nghiệm thu / quản lý dự án).",
      idempotency: "guard",
      params: [
        idParam("Id công việc."),
        {
          name: "action",
          in: "path",
          required: true,
          schema: { type: "string", enum: [...TASK_ACTIONS] },
          description: "Hành động chuyển trạng thái.",
        },
      ],
      body: { kind: "json", schema: "TaskActionRequest" },
      ok: idemOk(200, "TaskTransitionResult", "Đã chuyển trạng thái"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/app/timesheets": {
    GET: {
      source: "lib/work/time-routes.ts#getTimesheets",
      operationId: "listMyTimesheets",
      tag: "Giờ dự án",
      summary: "Giờ dự án của tôi",
      permission: "Phiên hợp lệ; chỉ giờ của chính người gọi.",
      idempotency: "none",
      paged: true,
      ok: { 200: { description: "Một trang dòng giờ, ngày mới nhất trước.", schema: "TimesheetPage" } },
      errors: [],
    },
    POST: {
      source: "lib/work/time-routes.ts#postTimesheet",
      operationId: "logProjectTime",
      tag: "Giờ dự án",
      summary: "Khai giờ dự án",
      permission: "Người thực hiện hoặc phối hợp của việc.",
      idempotency: "guard",
      rateLimited: true,
      body: { kind: "json", schema: "TimesheetRequest" },
      ok: created("IdResult", "Đã ghi giờ, chờ duyệt"),
      errors: [403, 404, 409, 422],
    },
  },
  "/api/healthz": {
    GET: {
      source: "lib/nen/health.ts#healthzHandler",
      operationId: "getLiveness",
      tag: "Vận hành",
      summary: "Liveness — không chạm phụ thuộc",
      auth: "public",
      idempotency: "none",
      ok: { 200: { description: "Tiến trình còn sống.", schema: "HealthResult" } },
    },
  },
  "/api/metrics": {
    GET: {
      source: "lib/http/metrics-route.ts#metricsHandler",
      operationId: "getMetrics",
      tag: "Vận hành",
      summary: "Metric Prometheus (nội bộ)",
      description:
        "Chỉ truy cập nội bộ bằng `Authorization: Bearer METRICS_TOKEN`; chưa đặt token → 404 như không tồn tại.",
      auth: "metrics",
      idempotency: "none",
      ok: {
        200: {
          description: "Exposition format Prometheus text 0.0.4.",
          raw: { type: "text/plain", schema: { type: "string" } },
        },
      },
    },
  },
  "/api/public/applications": {
    POST: {
      source: "lib/inquiry/routes.ts#postApplication",
      operationId: "submitApplication",
      tag: "Công khai",
      summary: "Nộp hồ sơ ứng tuyển",
      description: "Idempotent theo `submission_id`: gửi lại trả 200 với cùng mã hồ sơ.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "ApplicationRequest" },
      ok: {
        200: {
          description: "Đã có hồ sơ cùng `submission_id` (hoặc bị bẫy honeypot).",
          schema: "CodeResult",
        },
        201: { description: "Đã tạo hồ sơ.", schema: "CodeResult" },
      },
      errors: [404, 413, 429],
    },
  },
  "/api/public/errors": {
    POST: {
      source: "lib/errors/routes.ts#postClientError",
      operationId: "submitClientError",
      tag: "Công khai",
      summary: "Gửi lỗi phía trình duyệt (kho lỗi tự host)",
      description:
        "Beacon lỗi của trình duyệt (`navigator.sendBeacon`). Phải cùng nguồn (`Origin`). Tối đa 16 KiB; giới hạn tần suất theo IP " +
        "(băm). `release` = mã phiên bản build của trang; `page` được chuẩn hoá thành nhãn có số giá trị bị chặn; thông điệp/stack " +
        "được che bí mật/PII; cùng fingerprint trong cùng release chỉ tăng bộ đếm. Không lưu IP/user agent.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "ClientErrorRequest" },
      ok: { 204: { description: "Đã ghi nhận (không có thân)." } },
      errors: [403, 429],
    },
  },
  "/api/public/inquiries": {
    POST: {
      source: "lib/inquiry/routes.ts#postInquiry",
      operationId: "submitInquiry",
      tag: "Công khai",
      summary: "Gửi yêu cầu liên hệ",
      description: "Idempotent theo `submission_id`: gửi lại trả 200 với cùng mã yêu cầu.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "InquiryRequest" },
      ok: {
        200: {
          description: "Đã có yêu cầu cùng `submission_id` (hoặc bị bẫy honeypot).",
          schema: "CodeResult",
        },
        201: { description: "Đã tạo yêu cầu.", schema: "CodeResult" },
      },
      errors: [413, 429],
    },
  },
  "/api/public/media/{id}": {
    GET: {
      source: "lib/site/routes.ts#getSiteMedia",
      operationId: "getSiteMedia",
      tag: "Công khai",
      summary: "Ảnh của website",
      description:
        "404 khi không có trang đang hiện nào dùng ảnh (bản nháp, hẹn giờ, đã gỡ). Hỗ trợ `If-None-Match`.",
      auth: "public",
      idempotency: "none",
      params: [idParam("Id ảnh.")],
      ok: {
        200: {
          description: "Nội dung ảnh.",
          raw: { type: "image/*", schema: { type: "string", contentMediaType: "image/*" } },
          headers: { ETag: { description: "sha256 của nội dung.", schema: { type: "string" } } },
        },
      },
      errors: [404],
    },
  },
  "/api/public/rum": {
    POST: {
      source: "lib/rum/routes.ts#postRum",
      operationId: "submitRumBeacon",
      tag: "Công khai",
      summary: "Gửi số đo web-vitals (RUM)",
      description:
        "Beacon của trình duyệt (`navigator.sendBeacon`), chỉ khi cờ `RUM_ENABLED` bật — tắt thì 404. Phải cùng nguồn (`Origin`). " +
        "Tối đa 2 KiB; `page` được chuẩn hoá thành nhãn có số giá trị bị chặn trước khi lưu; không lưu IP/user agent.",
      auth: "public",
      idempotency: "none",
      body: { kind: "json", schema: "RumRequest" },
      ok: { 204: { description: "Đã ghi số đo (không có thân)." } },
      errors: [403, 404, 429],
    },
  },
  "/api/readyz": {
    GET: {
      source: "lib/nen/health.ts#readyzHandler",
      operationId: "getReadiness",
      tag: "Vận hành",
      summary: "Readiness — kiểm DB",
      auth: "public",
      idempotency: "none",
      ok: {
        200: { description: "Sẵn sàng nhận request.", schema: "HealthResult" },
        503: { description: "Chưa sẵn sàng (DB không phản hồi hoặc đang tắt).", schema: "HealthResult" },
      },
    },
  },
};

/** Mặc định `auth` của mục registry khi không khai: route nội bộ cần phiên. */
const authOf = (op: Op): Auth => op.auth ?? "session";

// ---- dựng tài liệu -----------------------------------------------------------------------------------------------------

const PROBLEM_RESPONSES: Record<number, string> = {
  400: "Yêu cầu sai: JSON/biểu mẫu hỏng, tham số không hợp lệ (`VALIDATION`, kèm `fields`), thiếu hoặc sai `Idempotency-Key` (`IDEMPOTENCY_KEY_REQUIRED`).",
  401: "Chưa đăng nhập hoặc phiên hết hạn (`UNAUTHENTICATED`); đăng nhập sai (`INVALID_CREDENTIALS`).",
  403: "Không có quyền (`FORBIDDEN`), thiếu/sai token CSRF hoặc sai nguồn (`CSRF`).",
  404: "Không thấy đối tượng (cả khi không có quyền đọc).",
  409: "Xung đột: `VERSION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_IN_PROGRESS` (kèm `Retry-After`), `SELF_APPROVAL`, trạng thái không cho phép.",
  413: "Dữ liệu gửi lên quá lớn (`PAYLOAD_TOO_LARGE`).",
  415: "Loại tệp không được nhận (`UNSUPPORTED_TYPE`).",
  422: "Vi phạm nghiệp vụ, hoặc `Idempotency-Key` đã dùng cho nội dung khác (`IDEMPOTENCY_KEY_REUSED`).",
  429: "Vượt giới hạn tần suất (`RATE_LIMITED`), kèm `Retry-After` (giây).",
  500: "Lỗi hệ thống chưa lường (`INTERNAL`); không lộ chi tiết nội bộ.",
  503: "Backend xác thực/phân quyền tạm thời không dùng được (`AUTH_UNAVAILABLE`, fail-closed).",
};

const errorStatuses = (op: Op): number[] => {
  const s = new Set<number>([500, ...(op.errors ?? [])]);
  const auth = authOf(op);
  const write = op.body !== undefined || op.idempotency !== "none" || !!op.rateLimited;
  if (auth === "session") {
    s.add(401);
    s.add(503);
    if (write || op.source.includes("logout")) s.add(403); // CSRF
  }
  if (op.body?.kind === "json" || op.body?.kind === "multipart") s.add(400);
  if (op.body) s.add(413);
  if (op.paged) s.add(400);
  if (op.idempotency === "guard") [400, 409, 422].forEach((c) => s.add(c));
  if (op.idempotency === "handler") [400, 409].forEach((c) => s.add(c));
  if (op.rateLimited) s.add(429);
  if (auth === "metrics") return [];
  return [...s].sort((a, b) => a - b);
};

function buildOperation(op: Op): Json {
  const auth = authOf(op);
  const parameters: Json[] = [];
  for (const p of op.params ?? []) {
    parameters.push({
      name: p.name,
      in: p.in,
      required: p.in === "path" ? true : (p.required ?? false),
      description: p.description,
      schema: p.schema,
    });
  }
  if (op.paged) for (const n of pageParams) parameters.push({ $ref: `#/components/parameters/${n}` });
  if (op.idempotency === "guard") parameters.push({ $ref: "#/components/parameters/IdempotencyKey" });
  if (op.idempotency === "handler") parameters.push({ $ref: "#/components/parameters/IdempotencyKeyEvent" });

  const responses: Record<string, Json> = {};
  for (const [code, r] of Object.entries(op.ok)) {
    const res: Json = { description: r.description };
    if (r.headers) {
      res.headers = Object.fromEntries(
        Object.entries(r.headers).map(([k, h]) => [k, { description: h.description, schema: h.schema }]),
      );
    }
    if (r.schema)
      res.content = { "application/json": { schema: { $ref: `#/components/schemas/${r.schema}` } } };
    else if (r.raw) res.content = { [r.raw.type]: { schema: r.raw.schema } };
    responses[code] = res;
  }
  for (const code of errorStatuses(op)) {
    if (responses[String(code)]) continue;
    responses[String(code)] = { $ref: `#/components/responses/Problem${code}` };
  }
  if (auth === "metrics") {
    responses["401"] = {
      description: "Thiếu hoặc sai bearer token.",
      headers: { "WWW-Authenticate": { description: "Bearer", schema: { type: "string" } } },
      content: { "text/plain": { schema: { type: "string" } } },
    };
    responses["404"] = {
      description: "Chưa đặt METRICS_TOKEN (hoặc token cấu hình sai): coi như không tồn tại.",
      content: { "text/plain": { schema: { type: "string" } } },
    };
  }

  const out: Json = {
    operationId: op.operationId,
    tags: [op.tag],
    summary: op.summary,
    description: [op.description, op.permission ? `Quyền: ${op.permission}` : undefined]
      .filter(Boolean)
      .join("\n\n"),
  };
  if (out.description === "") delete out.description;
  if (op.permission) out["x-permission"] = op.permission;
  if (parameters.length > 0) out.parameters = parameters;
  if (op.body) {
    out.requestBody = {
      required: true,
      content: {
        [op.body.kind === "json" ? "application/json" : "multipart/form-data"]: {
          schema: { $ref: `#/components/schemas/${op.body.schema}` },
        },
      },
    };
  }
  out.responses = responses;
  if (auth === "public") out.security = [];
  else if (auth === "metrics") out.security = [{ metricsBearer: [] }];
  else
    out.security = [
      op.body || op.idempotency !== "none" || op.source.includes("logout")
        ? { cookieAuth: [], csrfToken: [] }
        : { cookieAuth: [] },
    ];
  if (op.breakingApproved) out["x-breaking-approved"] = op.breakingApproved;
  return out;
}

export function buildOpenApi(): Json {
  const paths: Record<string, Json> = {};
  for (const p of Object.keys(REGISTRY).sort()) {
    const item: Json = {};
    const entry = REGISTRY[p]!;
    for (const m of ["GET", "POST"] as const) {
      const op = entry[m];
      if (op) item[m.toLowerCase()] = buildOperation(op);
    }
    paths[p] = item;
  }
  const problemResponses: Record<string, Json> = {};
  for (const [code, description] of Object.entries(PROBLEM_RESPONSES)) {
    const res: Json = {
      description,
      content: { "application/problem+json": { schema: { $ref: "#/components/schemas/Problem" } } },
    };
    if (code === "429" || code === "409")
      res.headers = {
        "Retry-After": {
          description: "Số giây nên chờ trước khi thử lại.",
          schema: { type: "integer", minimum: 1 },
        },
      };
    problemResponses[`Problem${code}`] = res;
  }
  const tags = [
    ...new Set(Object.values(REGISTRY).flatMap((e) => Object.values(e).map((o) => o!.tag))),
  ].sort();
  return {
    openapi: "3.1.0",
    info: {
      title: "X-Company API",
      version: "1.0.0",
      description:
        "Hợp đồng HTTP của X-Company, SINH từ mã bằng `npm run -s gen:openapi` (không sửa tay). Là nguồn sự thật cho endpoint, kiểu dữ liệu và mã lỗi; docs/design/API-CONTRACT.md chỉ bổ sung văn xuôi. JSON UTF-8, thời điểm ISO 8601 UTC, id UUID.",
    },
    servers: [{ url: "/", description: "Cùng nguồn gốc với ứng dụng web." }],
    tags: tags.map((name) => ({ name })),
    ...(Object.keys(REMOVAL_APPROVALS).length > 0
      ? { "x-breaking-approved-removals": REMOVAL_APPROVALS }
      : {}),
    paths,
    components: {
      securitySchemes: {
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "xc_session",
          description: "Cookie phiên HttpOnly; trên HTTPS tên là `__Host-xc_session`.",
        },
        csrfToken: {
          type: "apiKey",
          in: "header",
          name: "x-csrf-token",
          description:
            "Bắt buộc với request ghi nội bộ; lấy từ `csrf_token` của login hoặc GET /api/app/me. Request ghi còn phải cùng nguồn (Origin).",
        },
        metricsBearer: { type: "http", scheme: "bearer", description: "METRICS_TOKEN." },
      },
      parameters: {
        Limit: {
          name: "limit",
          in: "query",
          required: false,
          description: `Số dòng tối đa mỗi trang (mặc định ${PAGE_DEFAULT_LIMIT}, tối đa ${PAGE_MAX_LIMIT}); ngoài khoảng → 400.`,
          schema: { type: "integer", minimum: 1, maximum: PAGE_MAX_LIMIT, default: PAGE_DEFAULT_LIMIT },
        },
        Offset: {
          name: "offset",
          in: "query",
          required: false,
          description: `Vị trí bắt đầu (mặc định 0, tối đa ${PAGE_MAX_OFFSET}); ngoài khoảng → 400.`,
          schema: { type: "integer", minimum: 0, maximum: PAGE_MAX_OFFSET, default: 0 },
        },
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description:
            "Bắt buộc (BE-API-008). 8–255 ký tự in được, nên là UUID v4 mới cho mỗi thao tác. Thiếu/sai → 400; cùng khoá + cùng nội dung → phát lại phản hồi cũ (header `Idempotent-Replayed: true`); cùng khoá + nội dung khác → 422; đang xử lý → 409 (`Retry-After: 1`). Lưu ≥ 24 giờ, phạm vi (công ty, người dùng, khoá).",
          schema: { type: "string", minLength: 8, maxLength: 255, pattern: "^[\\x21-\\x7e]{8,255}$" },
        },
        IdempotencyKeyEvent: {
          name: "Idempotency-Key",
          in: "header",
          required: true,
          description:
            "Bắt buộc, 8–100 ký tự. Khoá UNIQUE của sự kiện chấm công trong DB: cùng khoá + cùng nội dung → 200 bản ghi cũ; khác nội dung → 409 `IDEMPOTENCY_CONFLICT`.",
          schema: { type: "string", minLength: 8, maxLength: 100 },
        },
      },
      responses: problemResponses,
      schemas: { ...SCHEMAS, ...requestSchemas() },
    },
  };
}

/** Sắp khoá đối tượng đệ quy theo thứ tự chèn của dựng (đã tất định) — không cần; chỉ định dạng bằng prettier như `format:check`. */
export async function renderOpenApi(doc: Json = buildOpenApi()): Promise<string> {
  const file = path.join(root, OPENAPI_FILE);
  const cfg = (await prettier.resolveConfig(file)) ?? {};
  return prettier.format(JSON.stringify(doc), { ...cfg, parser: "json", filepath: file });
}

export function readCommitted(rootDir: string = root): string | null {
  try {
    return readFileSync(path.join(rootDir, OPENAPI_FILE), "utf8");
  } catch {
    return null;
  }
}

if (process.argv[1] === import.meta.filename) {
  const text = await renderOpenApi();
  mkdirSync(path.join(root, "docs/api"), { recursive: true });
  writeFileSync(path.join(root, OPENAPI_FILE), text);
  console.log(`gen-openapi: đã ghi ${OPENAPI_FILE} (${Object.keys(REGISTRY).length} đường dẫn)`);
}
