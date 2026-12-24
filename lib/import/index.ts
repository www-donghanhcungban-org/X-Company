// Nhập dữ liệu ban đầu từ CSV (Q03): nhân viên, phân công, số dư phép, dự án, việc. Chạy bằng scripts/import-initial.ts.
// Ghi qua đúng các hàm nghiệp vụ của màn hình (cùng luật, cùng audit) với quyền của người chạy. Cả lô một giao dịch: một dòng lỗi thì không
// ghi gì. Chạy thử = làm thật rồi huỷ giao dịch, nên báo đúng lỗi mà lần ghi sẽ gặp. Chạy lại không nhân đôi: theo mã lô (cùng nội dung → bỏ
// qua cả lô, khác nội dung → từ chối) và theo khoá tự nhiên của từng dòng. KHÔNG tạo tài khoản đăng nhập hay mật khẩu.
// Báo cáo lỗi chỉ có số dòng, tên cột và lý do — không có giá trị trong ô (họ tên, email, số điện thoại).
import { createHash } from "node:crypto";
import { LeaveLedgerBody } from "../attendance/leave-routes.ts";
import { postLedgerBatch } from "../attendance/leave-admin.ts";
import { requireOn } from "../attendance/scope.ts";
import { appendAudit } from "../audit/index.ts";
import { lockSysadminChanges } from "../authz/grants.ts";
import type { ActorContext } from "../authz/index.ts";
import { loadActor } from "../authz/load.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { t } from "../i18n/index.ts";
import { AppError } from "../nen/app-error.ts";
import { comparisonKey, containsNul } from "../nen/text.ts";
import { mb } from "../nen/units.ts";
import { departmentResource, employeeScope } from "../org/directory.ts";
import { assignEmployment, createEmployee } from "../org/index.ts";
import { AssignmentBody, EmployeeBody } from "../org/routes.ts";
import { ProjectCreateBody, TaskCreateBody } from "../work/schemas.ts";
import { addMember, createProject, createTask, requireProjectManage } from "../work/tasks.ts";
import { parseCsv } from "./csv.pure.ts";

export const IMPORT_KINDS = ["employee", "assignment", "leave_balance", "project", "task"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];

/** Cả lô (kể cả chạy thử) giữ khoá chuỗi audit của công ty tới khi xong: lô lớn làm mọi thao tác ghi khác phải chờ lâu. */
export const MAX_ROWS = 2000;
export const MAX_IMPORT_BYTES = mb(5);

/** Cột của từng loại; dòng tiêu đề phải có đúng các cột này (thứ tự tuỳ ý). Mã nhân viên, phòng ban… tra theo mã đã có. */
export const COLUMNS: Record<ImportKind, readonly string[]> = {
  employee: [
    "code",
    "full_name",
    "work_email",
    "phone",
    "hired_on",
    "department_code",
    "title",
    "manager_code",
  ],
  assignment: ["employee_code", "department_code", "title", "manager_code", "valid_from"],
  leave_balance: ["employee_code", "leave_type_code", "minutes"],
  project: ["code", "name", "manager_code", "start_date", "due_date"],
  task: [
    "project_code",
    "title",
    "description",
    "responsible_code",
    "reviewer_code",
    "due_date",
    "priority",
    "estimate_minutes",
    "requires_acceptance",
    "acceptance_criteria",
    "evidence_required",
  ],
};

export interface LineError {
  line: number;
  message: string;
}
export interface ImportResult {
  /** checked: chạy thử · applied: đã ghi · already_applied: lô này đã ghi trước đó · rejected: có lỗi, không ghi gì. */
  status: "checked" | "applied" | "already_applied" | "rejected";
  created: number;
  /** Dòng đã có trong hệ thống (theo khoá tự nhiên) nên bỏ qua. */
  skipped: number;
  errors: LineError[];
}

type Cells = Record<string, string | null>;
type Codes = Map<string, string>;
interface Refs {
  employee: Codes;
  department: Codes;
  leaveType: Codes;
  project: Codes;
}
interface Ctx {
  tx: Queryable;
  actor: ActorContext;
  refs: Refs;
  batch: string;
}
/** Một dòng đã tra mã: khoá tự nhiên, câu hỏi "đã có chưa", và cách ghi. */
interface Plan {
  key: string[];
  exists: () => Promise<boolean>;
  write: () => Promise<unknown>;
}

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const invalid = (message: string) => new AppError("VALIDATION", 422, message);
/** Bỏ giao dịch mà vẫn trả kết quả (chạy thử, hoặc lô có lỗi). */
class Rollback extends Error {
  constructor(readonly result: ImportResult) {
    super("rollback");
  }
}

const found = async (tx: Queryable, sql: string, params: unknown[]) =>
  (await tx.query(sql, params)).rows.length > 0;

/** Id của mã ở cột `column`; ô trống → null; mã không có → lỗi nêu tên cột, không nêu mã. */
function idOf(codes: Codes, cells: Cells, column: string): string | null {
  const code = cells[column] ?? null;
  if (code === null) return null;
  const id = codes.get(code);
  if (id === undefined) throw invalid(t("err.import.khongCoMa", { column }));
  return id;
}
const int = (v: string | null | undefined) => (v && /^-?\d{1,9}$/.test(v) ? Number(v) : v);
const bool = (v: string | null | undefined) =>
  v === null || v === undefined ? undefined : v === "true" ? true : v === "false" ? false : v;

const PLANS: Record<ImportKind, (c: Ctx, r: Cells) => Promise<Plan> | Plan> = {
  employee: ({ tx, actor, refs }, r) => {
    const departmentId = idOf(refs.department, r, "department_code");
    const managerId = idOf(refs.employee, r, "manager_code");
    const b = EmployeeBody.parse({ ...r, department_id: departmentId });
    return {
      key: [b.code],
      exists: () => Promise.resolve(refs.employee.has(b.code)),
      write: async () => {
        const to = await departmentResource(tx, actor.companyId, b.department_id);
        await requireOn(tx, actor, "employee.manage", to, { type: "department", id: b.department_id });
        const id = await createEmployee(tx, actor, actor.companyId, {
          code: b.code,
          fullName: b.full_name,
          workEmail: b.work_email ?? null,
          phone: b.phone,
          hiredOn: b.hired_on,
        });
        await assignEmployment(tx, actor, actor.companyId, id, {
          departmentId: b.department_id,
          title: b.title,
          managerEmployeeId: managerId,
          validFrom: b.hired_on,
        });
        refs.employee.set(b.code, id); // dòng sau chọn được người này làm quản lý
      },
    };
  },
  assignment: ({ tx, actor, refs }, r) => {
    const employeeId = required(idOf(refs.employee, r, "employee_code"), "employee_code");
    const managerId = idOf(refs.employee, r, "manager_code");
    const b = AssignmentBody.parse({
      ...r,
      department_id: idOf(refs.department, r, "department_code"),
      current_id: null,
    });
    if (managerId === employeeId) throw invalid(t("err.org.tuQuanLyMinh"));
    return {
      key: [r.employee_code!, b.valid_from],
      exists: () =>
        found(
          tx,
          "SELECT 1 FROM employment_history WHERE company_id = $1 AND employee_id = $2 AND valid_from = $3",
          [actor.companyId, employeeId, b.valid_from],
        ),
      write: async () => {
        // Như màn hình phân công: quyền ở nơi đang thuộc, nơi đến, và nơi của phân công đang mở sẽ bị đóng.
        const { rows } = await tx.query<{ department_id: string }>(
          "SELECT department_id FROM employment_history WHERE company_id = $1 AND employee_id = $2 AND valid_to IS NULL",
          [actor.companyId, employeeId],
        );
        const object = { type: "employee", id: employeeId };
        await requireOn(
          tx,
          actor,
          "employee.manage",
          await employeeScope(tx, actor.companyId, employeeId),
          object,
        );
        for (const d of [b.department_id, ...rows.map((x) => x.department_id)])
          await requireOn(
            tx,
            actor,
            "employee.manage",
            await departmentResource(tx, actor.companyId, d),
            object,
          );
        await assignEmployment(tx, actor, actor.companyId, employeeId, {
          departmentId: b.department_id,
          title: b.title,
          managerEmployeeId: managerId,
          validFrom: b.valid_from,
        });
      },
    };
  },
  leave_balance: ({ tx, actor, refs, batch }, r) => {
    const employeeId = required(idOf(refs.employee, r, "employee_code"), "employee_code");
    const leaveTypeId = required(idOf(refs.leaveType, r, "leave_type_code"), "leave_type_code");
    const b = LeaveLedgerBody.parse({
      employee_ids: [employeeId],
      leave_type_id: leaveTypeId,
      entry_type: "adjustment",
      minutes: int(r.minutes),
      reason: t("msg.import.leaveReason", { batch }),
    });
    if (b.minutes < 0) throw invalid(t("err.import.soDuAm"));
    return {
      key: [r.employee_code!, r.leave_type_code!],
      // Sổ phép không có khoá tự nhiên: số dư ban đầu của một người chỉ nhập một lần cho mỗi loại, nhớ ở import_row.
      exists: () => Promise.resolve(false),
      write: () =>
        postLedgerBatch(tx, actor, {
          employeeIds: b.employee_ids,
          leaveTypeId: b.leave_type_id,
          entryType: b.entry_type,
          minutes: b.minutes,
          reason: b.reason,
        }),
    };
  },
  project: ({ tx, actor, refs }, r) => {
    const b = ProjectCreateBody.parse({ ...r, manager_employee_id: idOf(refs.employee, r, "manager_code") });
    return {
      key: [b.code],
      exists: () => Promise.resolve(refs.project.has(b.code)),
      write: () =>
        createProject(tx, actor, {
          code: b.code,
          name: b.name,
          managerEmployeeId: b.manager_employee_id,
          startDate: b.start_date,
          dueDate: b.due_date,
        }),
    };
  },
  task: ({ tx, actor, refs }, r) => {
    const b = TaskCreateBody.parse({
      ...r,
      project_id: idOf(refs.project, r, "project_code"),
      responsible_employee_id: idOf(refs.employee, r, "responsible_code"),
      reviewer_employee_id: idOf(refs.employee, r, "reviewer_code"),
      priority: r.priority === null ? undefined : int(r.priority),
      estimate_minutes: int(r.estimate_minutes),
      requires_acceptance: bool(r.requires_acceptance),
      evidence_required: bool(r.evidence_required),
    });
    return {
      key: [r.project_code!, b.title],
      exists: () =>
        found(tx, "SELECT 1 FROM task WHERE company_id = $1 AND project_id = $2 AND title = $3 LIMIT 1", [
          actor.companyId,
          b.project_id,
          b.title,
        ]),
      write: async () => {
        await requireProjectManage(tx, actor, b.project_id);
        // Được giao việc thì phải là thành viên: thêm người còn thiếu, không bắt nhập thêm một tệp thành viên.
        for (const id of [b.responsible_employee_id, b.reviewer_employee_id ?? null])
          if (
            id !== null &&
            !(await found(tx, "SELECT 1 FROM project_member WHERE project_id = $1 AND employee_id = $2", [
              b.project_id,
              id,
            ]))
          )
            await addMember(tx, actor, b.project_id, id);
        await createTask(tx, actor, {
          projectId: b.project_id,
          title: b.title,
          description: b.description,
          responsibleEmployeeId: b.responsible_employee_id,
          reviewerEmployeeId: b.reviewer_employee_id,
          dueDate: b.due_date,
          priority: b.priority,
          estimateMinutes: b.estimate_minutes,
          requiresAcceptance: b.requires_acceptance,
          acceptanceCriteria: b.acceptance_criteria,
          evidenceRequired: b.evidence_required,
        });
      },
    };
  },
};

function required(id: string | null, column: string): string {
  if (id === null) throw invalid(t("err.import.thieuCot", { column }));
  return id;
}

/** Tên trường trong schema → tên cột người dùng thấy. */
const COLUMN_OF: Record<string, string> = {
  department_id: "department_code",
  manager_employee_id: "manager_code",
  project_id: "project_code",
  responsible_employee_id: "responsible_code",
  reviewer_employee_id: "reviewer_code",
};

/** Lỗi nghiệp vụ hoặc sai định dạng của một dòng → câu báo không có giá trị ô; lỗi khác (mất kết nối, lỗi mã) → null, dừng cả lô. */
function rowMessage(err: unknown): string | null {
  if (err instanceof AppError) return err.message;
  const issues = (err as { issues?: { path: PropertyKey[]; message: string }[] }).issues;
  if (!Array.isArray(issues)) return null;
  return issues
    .map((i) => {
      const field = String(i.path[0] ?? "");
      return `${COLUMN_OF[field] ?? field}: ${i.message}`;
    })
    .join("; ");
}

/** Đọc tệp thành các dòng đã gắn tên cột. Tệp sai dạng → AppError, không báo theo dòng. */
function readRows(kind: ImportKind, data: Buffer): { line: number; cells: Cells }[] {
  if (data.length > MAX_IMPORT_BYTES) throw invalid(t("err.import.tepQuaLon"));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data).normalize("NFC");
  } catch {
    throw invalid(t("err.import.khongPhaiUtf8"));
  }
  if (containsNul(text)) throw invalid(t("err.shared.kyTuNul"));
  const rows = parseCsv(text);
  if (rows === null) throw invalid(t("err.import.csvHong"));
  const [header, ...body] = rows;
  const want = COLUMNS[kind];
  const names = header?.cells ?? [];
  if (names.length !== want.length || !want.every((c) => names.includes(c)))
    throw invalid(t("err.import.saiTieuDe", { columns: want.join(", ") }));
  if (body.length === 0) throw invalid(t("err.import.khongCoDong"));
  if (body.length > MAX_ROWS) throw invalid(t("err.import.quaNhieuDong", { max: MAX_ROWS }));
  return body.map((r) => {
    if (r.cells.length !== names.length) throw invalid(t("err.import.saiSoO", { line: r.line }));
    return {
      line: r.line,
      cells: Object.fromEntries(names.map((n, i) => [n, r.cells[i] === "" ? null : r.cells[i]!])),
    };
  });
}

/**
 * Tra mã → id và giữ MỌI dòng mà các dòng CSV sẽ khoá hoặc trỏ tới, tới hết lô, TRƯỚC dòng audit đầu tiên: audit khoá cả công ty tới khi
 * xong, xin thêm khoá dòng sau đó là khoá chéo với người đang sửa chính dòng ấy trên màn hình. Thứ tự: khoá sysadmin (như mọi thao tác
 * khoá nhiều tài khoản) → nhân viên → tài khoản → phòng ban, loại nghỉ, dự án → thành viên dự án.
 */
async function loadRefs(
  tx: Queryable,
  { companyId, userId }: ActorContext,
  kind: ImportKind,
  rows: { cells: Cells }[],
): Promise<Refs> {
  const codes = (...columns: string[]) => [
    ...new Set(rows.flatMap((r) => columns.map((c) => r.cells[c] ?? null)).filter((c) => c !== null)),
  ];
  const people = codes(
    "employee_code",
    "manager_code",
    "responsible_code",
    "reviewer_code",
    ...(kind === "employee" ? ["code"] : []),
  );
  const map = async (sql: string, list: string[]): Promise<Codes> =>
    new Map(
      (await tx.query<{ code: string; id: string }>(sql, [companyId, list])).rows.map((r) => [r.code, r.id]),
    );
  await lockSysadminChanges(tx, companyId);
  // Phân công ghi đè dòng nhân viên (cùng khoá với màn hình phân công); loại khác chỉ trỏ tới.
  const employee = await map(
    kind === "assignment"
      ? "SELECT code, id FROM employee WHERE company_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE"
      : "SELECT code, id FROM employee WHERE company_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR KEY SHARE",
    people,
  );
  // Người chạy: khoá ngoại "người tạo" của việc, bút toán phép và lô nhập.
  await tx.query("SELECT 1 FROM app_user WHERE company_id = $1 AND id = $2 FOR KEY SHARE", [
    companyId,
    userId,
  ]);
  if (kind === "project")
    // `requireAssignableManager` khoá tài khoản của từng người quản lý.
    await tx.query(
      "SELECT 1 FROM app_user WHERE company_id = $1 AND employee_id = ANY($2::uuid[]) ORDER BY id FOR SHARE",
      [companyId, [...employee.values()]],
    );
  const refs: Refs = {
    employee,
    department: await map(
      "SELECT code, id FROM department WHERE company_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR KEY SHARE",
      codes("department_code"),
    ),
    leaveType: await map(
      "SELECT code, id FROM leave_type WHERE company_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR KEY SHARE",
      codes("leave_type_code"),
    ),
    project: await map(
      "SELECT code, id FROM project WHERE company_id = $1 AND code = ANY($2::text[]) ORDER BY id FOR SHARE",
      codes("project_code", ...(kind === "project" ? ["code"] : [])),
    ),
  };
  if (kind === "task")
    // `requireMembers` khoá dòng thành viên của người được giao.
    await tx.query(
      `SELECT 1 FROM project_member WHERE company_id = $1 AND project_id = ANY($2::uuid[]) AND employee_id = ANY($3::uuid[])
       ORDER BY project_id, employee_id FOR SHARE`,
      [companyId, [...refs.project.values()], [...employee.values()]],
    );
  return refs;
}

/** Người chịu trách nhiệm cho lô: tài khoản còn hiệu lực, dùng đúng quyền đang có. */
export async function importActor(db: Queryable, email: string): Promise<ActorContext> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM app_user WHERE email = $1", [
    comparisonKey(email),
  ]);
  const actor = rows[0] ? await loadActor(db, rows[0].id) : null;
  if (actor === null) throw new AppError("NOT_FOUND", 404, t("err.import.khongCoNguoiChay"));
  return actor;
}

export async function importInitial(
  actor: ActorContext,
  input: { kind: ImportKind; batch: string; data: Buffer; apply: boolean },
): Promise<ImportResult> {
  const { kind, batch } = input;
  const { companyId } = actor;
  if (!/^[A-Za-z0-9._-]{1,50}$/.test(batch)) throw invalid(t("err.import.maLo"));
  const rows = readRows(kind, input.data);
  const digest = sha256(input.data);
  try {
    return await withTx(async (tx) => {
      // Mỗi công ty một lô một lúc: hai lần chạy cùng mã không cùng thấy "chưa có".
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('import:' || $1, 0))", [companyId]);
      const done = await tx.query<{ kind: string; content_sha256: string }>(
        "SELECT kind, content_sha256 FROM import_batch WHERE company_id = $1 AND code = $2",
        [companyId, batch],
      );
      if (done.rows[0]) {
        if (done.rows[0].kind !== kind || done.rows[0].content_sha256 !== digest)
          throw new AppError("DUPLICATE", 409, t("err.import.maLoDaDung"));
        return { status: "already_applied", created: 0, skipped: rows.length, errors: [] };
      }
      const refs = await loadRefs(tx, actor, kind, rows);
      const ctx: Ctx = { tx, actor, refs, batch };
      const errors: LineError[] = [];
      const seen = new Set<string>();
      const created: string[] = [];
      let skipped = 0;
      for (const { line, cells } of rows) {
        // Lỗi ở CSDL làm hỏng giao dịch: lùi về đầu dòng để các dòng sau vẫn được kiểm và báo trong cùng một lần chạy.
        await tx.query("SAVEPOINT import_row");
        try {
          const plan = await PLANS[kind](ctx, cells);
          const key = sha256(JSON.stringify([companyId, ...plan.key]));
          if (seen.has(key)) throw invalid(t("err.import.trungDong"));
          seen.add(key);
          const imported = await found(
            tx,
            "SELECT 1 FROM import_row WHERE company_id = $1 AND kind = $2 AND key_sha256 = $3",
            [companyId, kind, key],
          );
          if (imported || (await plan.exists())) skipped++;
          else {
            await plan.write();
            created.push(key);
          }
        } catch (err) {
          const message = rowMessage(err);
          if (message === null) throw err;
          await tx.query("ROLLBACK TO SAVEPOINT import_row");
          errors.push({ line, message });
        }
        await tx.query("RELEASE SAVEPOINT import_row");
      }
      const result = { created: created.length, skipped, errors };
      if (errors.length > 0) throw new Rollback({ ...result, status: "rejected", created: 0 });
      if (!input.apply) throw new Rollback({ ...result, status: "checked" });
      const { rows: saved } = await tx.query<{ id: string }>(
        `INSERT INTO import_batch (company_id, code, kind, content_sha256, created_count, skipped_count, created_by_user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [companyId, batch, kind, digest, created.length, skipped, actor.userId],
      );
      const batchId = saved[0]!.id;
      await tx.query(
        "INSERT INTO import_row (company_id, kind, key_sha256, batch_id) SELECT $1, $2, k, $4 FROM unnest($3::text[]) AS k",
        [companyId, kind, created, batchId],
      );
      await appendAudit(tx, {
        actorUserId: actor.userId,
        companyId,
        action: "import.apply",
        objectType: "import_batch",
        objectId: batchId,
        after: { batch, kind, created: created.length, skipped, sha256: digest },
      });
      return { ...result, status: "applied" };
    });
  } catch (err) {
    if (err instanceof Rollback) return err.result;
    throw err;
  }
}
