// Luật xác nhận bảng công (F-006, S-AT-69, S-AT-70), không ghi gì: tình trạng đối chiếu của từng người suy từ số liệu hiện hành và dòng
// xác nhận mới nhất, và cổng chuyển bước/khoá. Ghi xác nhận và phần đọc cho màn hình nằm ở period-confirm.ts.
import { createHash } from "node:crypto";
import type { Queryable } from "../db/index.ts";
import { AppError } from "../nen/app-error.ts";
import { t } from "../i18n/index.ts";
import type { Line, Period, PeriodException, PeriodFacts } from "./period.ts";

export type Decision = "confirmed" | "disputed";
export type Stage = "employee" | "manager";

/**
 * Dấu số liệu của MỘT nhân viên trong kỳ: SHA-256 các dòng công theo thứ tự cố định. Người xác nhận gửi lại dấu đang thấy; số liệu đổi
 * thì dấu đổi và xác nhận cũ hết giá trị. Thêm trường vào đây làm mọi xác nhận đang có thành cũ.
 */
export function lineHash(lines: readonly Line[]): string {
  const rows = lines
    .map((l) =>
      JSON.stringify([
        l.businessDate,
        l.shiftAssignmentId,
        l.presentMinutes,
        l.breakMinutes,
        l.lateMinutes,
        l.earlyMinutes,
        l.otApprovedMinutes,
        l.leaveMinutes,
        l.status,
      ]),
    )
    .sort();
  return createHash("sha256").update(rows.join("\n"), "utf8").digest("hex");
}

/** Dấu những gì quản lý đang thấy khi xác nhận: dòng công VÀ tập ngoại lệ (lần chấm cần xác minh, đơn chờ không làm đổi dòng công). */
const managerStamp = (hash: string, exceptions: readonly PeriodException[]): string =>
  createHash("sha256")
    .update([hash, ...exceptions.map((e) => e.ref).sort()].join("\n"), "utf8")
    .digest("hex");

export interface Mark {
  /** Số thứ tự ghi: lớn hơn = sau. */
  id: number;
  decision: Decision;
  note: string | null;
  lineHash: string;
  /** Ngoại lệ quản lý đã thấy lúc ghi; rỗng với dòng của nhân viên. */
  exceptionRefs: readonly string[];
  at: Date;
}

/** Tình trạng của lần xác nhận gần nhất; `stale` = số liệu đã đổi từ lúc xác nhận, phải làm lại. */
export type MarkState = "none" | "confirmed" | "disputed" | "stale";

export interface PersonReview {
  employeeId: string;
  hash: string;
  /** Dấu quản lý gửi lại khi xác nhận (dòng công và ngoại lệ). */
  managerSeen: string;
  exceptions: PeriodException[];
  employee: Mark | null;
  manager: Mark | null;
  state: MarkState;
  managerState: MarkState;
  /** Đang có người báo sai: lần gần nhất của nhân viên hoặc của quản lý là "báo sai". */
  disputed: boolean;
  /** Đã có quản lý xác nhận đúng số liệu và mọi ngoại lệ hiện hành; nếu nhân viên đang báo sai thì xác nhận đó phải đến sau và có ghi chú trả lời. */
  settled: boolean;
}

/** Dòng mới nhất của mỗi người, mỗi vai. `employeeIds` bỏ trống = cả kỳ. */
async function latestMarks(
  db: Queryable,
  companyId: string,
  periodId: string,
  employeeIds?: readonly string[],
): Promise<Map<string, Partial<Record<Stage, Mark>>>> {
  const { rows } = await db.query<{
    id: string;
    employee_id: string;
    stage: Stage;
    decision: Decision;
    note: string | null;
    line_hash: string;
    exception_refs: string[] | null;
    created_at: Date;
  }>(
    `SELECT DISTINCT ON (employee_id, stage) id, employee_id, stage, decision, note, line_hash, exception_refs, created_at
     FROM period_confirmation WHERE company_id = $1 AND period_id = $2 AND ($3::uuid[] IS NULL OR employee_id = ANY($3::uuid[]))
     ORDER BY employee_id, stage, id DESC`,
    [companyId, periodId, employeeIds ?? null],
  );
  const out = new Map<string, Partial<Record<Stage, Mark>>>();
  for (const r of rows) {
    const m = out.get(r.employee_id) ?? {};
    out.set(r.employee_id, m);
    m[r.stage] = {
      id: Number(r.id),
      decision: r.decision,
      note: r.note,
      lineHash: r.line_hash,
      exceptionRefs: r.exception_refs ?? [],
      at: r.created_at,
    };
  }
  return out;
}

const stateOf = (m: Mark | null, hash: string): MarkState => {
  if (m === null) return "none";
  if (m.decision === "disputed") return "disputed";
  return m.lineHash === hash ? "confirmed" : "stale";
};

/** Như `stateOf`, thêm: có ngoại lệ quản lý chưa thấy lúc xác nhận → `stale`. Bớt ngoại lệ thì xác nhận vẫn còn giá trị. */
const managerStateOf = (m: Mark | null, hash: string, exceptions: readonly PeriodException[]): MarkState => {
  const s = stateOf(m, hash);
  const seen = new Set(m?.exceptionRefs);
  return s === "confirmed" && exceptions.some((e) => !seen.has(e.ref)) ? "stale" : s;
};

/**
 * Tình trạng của mọi người có dòng công, ngoại lệ hoặc xác nhận trong `facts`. `employeeIds` = đúng những người `facts` đã tính (bỏ trống
 * = cả kỳ); mỗi người trong đó luôn có mặt ở kết quả, kể cả khi không có dòng nào.
 */
export async function reviewPeople(
  db: Queryable,
  companyId: string,
  periodId: string,
  facts: PeriodFacts,
  employeeIds?: readonly string[],
): Promise<Map<string, PersonReview>> {
  const marks = await latestMarks(db, companyId, periodId, employeeIds);
  const lines = Map.groupBy(facts.lines, (l) => l.employeeId);
  const exceptions = Map.groupBy(facts.exceptions, (e) => e.employeeId);
  const out = new Map<string, PersonReview>();
  for (const id of new Set([
    ...(employeeIds ?? []),
    ...lines.keys(),
    ...exceptions.keys(),
    ...marks.keys(),
  ])) {
    const hash = lineHash(lines.get(id) ?? []);
    const open = exceptions.get(id) ?? [];
    const employee = marks.get(id)?.employee ?? null;
    const manager = marks.get(id)?.manager ?? null;
    const managerState = managerStateOf(manager, hash, open);
    const answered =
      employee?.decision !== "disputed" ||
      (manager !== null && manager.id > employee.id && (manager.note ?? "") !== "");
    out.set(id, {
      employeeId: id,
      hash,
      managerSeen: managerStamp(hash, open),
      exceptions: open,
      employee,
      manager,
      state: stateOf(employee, hash),
      managerState,
      disputed: employee?.decision === "disputed" || manager?.decision === "disputed",
      settled: managerState === "confirmed" && answered,
    });
  }
  return out;
}

/**
 * Những người còn phải được quản lý xác nhận: có ngoại lệ (kể cả đã giải trình) hoặc đang báo sai. Kỳ đã qua bước đối chiếu trước khi có
 * xác nhận (không có hạn) thì không đòi hồi tố, chỉ xét báo sai.
 */
export function unsettled(p: Period, people: Iterable<PersonReview>): PersonReview[] {
  const legacy = p.reviewDeadline === null && p.status !== "open" && p.status !== "employee_review";
  return [...people].filter((x) => !x.settled && (x.disputed || (!legacy && x.exceptions.length > 0)));
}

/** Số mã nhân viên nêu trong câu lỗi; đủ danh sách ở `details.employees`. */
const CODES_IN_MESSAGE = 10;

/** Cổng của bước quản lý xác nhận và của khoá kỳ. Gọi dưới khoá dòng kỳ: xác nhận mới không chen vào giữa. */
export async function requireSettled(
  tx: Queryable,
  companyId: string,
  p: Period,
  facts: PeriodFacts,
): Promise<void> {
  const left = unsettled(p, (await reviewPeople(tx, companyId, p.id, facts)).values());
  if (left.length === 0) return;
  const { rows } = await tx.query<{ code: string }>(
    "SELECT code FROM employee WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY code",
    [companyId, left.map((x) => x.employeeId)],
  );
  const codes = rows.map((r) => r.code);
  const shown = codes.slice(0, CODES_IN_MESSAGE).join(", ");
  const rest = codes.length - CODES_IN_MESSAGE;
  throw new AppError(
    "PERIOD_NOT_CONFIRMED",
    409,
    rest > 0
      ? t("err.attendance.canQuanLyXacNhanNhieu", { codes: shown, count: rest })
      : t("err.attendance.canQuanLyXacNhan", { codes: shown }),
    { employees: codes },
  );
}
