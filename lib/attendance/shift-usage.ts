// Ca định bỏ có thể đang (hoặc sắp) có công không (S-AT-33, S-AT-61). Ngoài sự kiện đã nhận còn xét sự kiện cần xác minh và đơn xin
// thêm hoặc huỷ lần chấm đang chờ: duyệt chúng sau khi đã bỏ ca giữa thì giờ làm của ca đó mất khỏi bảng công mà không ai thấy.
import type { Queryable } from "../db/index.ts";
import {
  addDays,
  byStart,
  shiftAt,
  shiftWindows,
  type ShiftDefinition,
  type ShiftEvent,
  type ShiftWindow,
} from "./compute.ts";

interface AssignmentRow {
  id: string;
  employee_id: string;
  business_date: string;
  start: string;
  end: string;
  break_minutes: number;
  early: number;
  late: number;
  tz: string;
}

/** Một lần chấm có thể có trong bảng công. */
export interface Mark extends ShiftEvent {
  /**
   * Đã nhận (`sure`) · đã nhận nhưng có đơn huỷ đang chờ (`void`) · cần xác minh (`review`) · lần chấm xin thêm đang chờ duyệt
   * (`add`, thiết bị chỉ biết lúc duyệt). Ba loại sau có thể có mặt hoặc không, tuỳ quyết định của người duyệt.
   */
  state: "sure" | "void" | "review" | "add";
}

/**
 * Vị trí (trong `defs`, các ca của MỘT nhóm liền kề) của những ca khác vắng ở ít nhất một cách duyệt các mục đang chờ. Cùng luật ghép
 * cặp với `computeShifts`, nhưng đi một lượt theo thời gian và nhớ mọi ca mà lần vào còn mở có thể thuộc về, thay vì thử từng tổ hợp:
 * số mục chờ do nhân viên tạo ra nên không được phép làm chậm theo luỹ thừa. Mục xin thêm được xét với mọi thiết bị.
 */
export function reachableShifts(
  defs: readonly ShiftDefinition[],
  marks: readonly Mark[],
): ReadonlySet<number> {
  const windows = shiftWindows(defs);
  const order = [...windows].sort(byStart);
  const slotOf = (m: Mark, opened: ShiftWindow | null = null) =>
    order.indexOf(shiftAt(order, m.at, m.kind, opened?.start)!);
  const entry = (m: Mark) => ({ m, slot: slotOf(m), closes: new Map<number, number>() });
  type Entry = ReturnType<typeof entry>;
  const adds: Entry[] = [];
  const byDevice = new Map<string, Entry[]>([["", []]]);
  for (const m of marks) {
    if (m.kind !== "in" && m.kind !== "out") continue;
    const e = entry(m);
    if (e.slot < 0) continue; // ngoài cửa sổ của nhóm
    const key = m.device ?? "";
    if (m.state === "add") adds.push(e);
    else (byDevice.get(key) ?? byDevice.set(key, []).get(key)!).push(e);
  }
  const hit = new Set<number>();
  const NONE = -1; // không có lần vào nào còn mở
  for (const own of byDevice.values()) {
    let open = new Set([NONE]);
    // Trùng giờ thì lần vào đứng trước, như `computeShifts`.
    const rank = (e: Entry) => (e.m.kind === "in" ? 0 : 1);
    const list = [...own, ...adds].sort((x, y) => {
      const d = x.m.at.getTime() - y.m.at.getTime();
      return d !== 0 ? d : rank(x) - rank(y);
    });
    for (const e of list) {
      if (e.m.kind === "in") hit.add(e.slot);
      else
        for (const from of open) {
          if (from === NONE) {
            hit.add(e.slot);
            continue;
          }
          const to = e.closes.get(from) ?? slotOf(e.m, order[from]);
          e.closes.set(from, to);
          for (let i = from; i <= to; i++) hit.add(i);
        }
      const after = e.m.kind === "in" ? e.slot : NONE;
      if (e.m.state === "sure") open = new Set([after]);
      else open.add(after);
    }
  }
  return new Set([...hit].map((i) => windows.indexOf(order[i]!)));
}

/** Ca đầu tiên trong `ids` mà bảng công đang tính, hoặc có thể tính khi mục đang chờ được duyệt, là khác vắng. */
export async function usedShift(
  db: Queryable,
  companyId: string,
  ids: readonly string[],
  employeeIds: readonly string[],
  from: string,
  to: string,
): Promise<{ employeeId: string; businessDate: string } | null> {
  const range = [companyId, employeeIds, addDays(from, -1), addDays(to, 2)];
  const shifts = await db.query<AssignmentRow>(
    `SELECT a.id, a.employee_id, a.business_date, to_char(s.start_time, 'HH24:MI') AS start, to_char(s.end_time, 'HH24:MI') AS end,
            s.break_minutes, s.early_grace_minutes AS early, s.late_grace_minutes AS late, s.tz
     FROM shift_assignment a JOIN shift_template s ON s.id = a.shift_template_id
     WHERE a.company_id = $1 AND a.employee_id = ANY($2::uuid[]) AND a.business_date >= $3::date AND a.business_date < $4::date
     ORDER BY a.employee_id, a.business_date, s.start_time`,
    range,
  );
  const marks = await db.query<Mark & { employee_id: string }>(
    `SELECT id, employee_id, kind, device_time AS at, device,
            CASE WHEN status = 'needs_review' THEN 'review'
                 WHEN EXISTS (SELECT 1 FROM attendance_adjustment j
                              WHERE j.company_id = $1 AND j.target_event_id = v.id AND j.status = 'pending') THEN 'void'
                 ELSE 'sure' END AS state
     FROM attendance_event v
     WHERE company_id = $1 AND employee_id = ANY($2::uuid[]) AND status IN ('accepted', 'needs_review')
       AND voided_by_adjustment_id IS NULL AND device_time >= $3::date AND device_time < $4::date
     UNION ALL
     SELECT id, employee_id, new_kind, new_at, NULL, 'add' FROM attendance_adjustment
     WHERE company_id = $1 AND employee_id = ANY($2::uuid[]) AND status = 'pending' AND action = 'add_event'
       AND new_at >= $3::date AND new_at < $4::date`,
    range,
  );
  const removing = new Set(ids);
  const shiftsOf = new Map<string, AssignmentRow[]>();
  for (const a of shifts.rows)
    (shiftsOf.get(a.employee_id) ?? shiftsOf.set(a.employee_id, []).get(a.employee_id)!).push(a);
  for (const [employeeId, rows] of shiftsOf) {
    const mine = marks.rows.filter((m) => m.employee_id === employeeId);
    const defs = rows.map((a) => ({
      businessDate: a.business_date,
      start: a.start,
      end: a.end,
      breakMinutes: a.break_minutes,
      tz: a.tz,
      earlyGraceMinutes: a.early,
      lateGraceMinutes: a.late,
    }));
    const windows = shiftWindows(defs);
    // Từng nhóm ca liền kề: sự kiện ngoài nhóm không đổi được công của ca trong nhóm.
    for (const group of new Set(windows.filter((_, i) => removing.has(rows[i]!.id)).map((w) => w.group))) {
      const at = windows.flatMap((w, i) => (w.group === group ? [i] : []));
      const lo = Math.min(...at.map((i) => windows[i]!.lo.getTime()));
      const hi = Math.max(...at.map((i) => windows[i]!.hi.getTime()));
      const near = mine.filter((m) => m.at.getTime() >= lo && m.at.getTime() <= hi);
      const used = reachableShifts(
        at.map((i) => defs[i]!),
        near,
      );
      const hit = at.find((i, n) => removing.has(rows[i]!.id) && used.has(n));
      if (hit !== undefined) return { employeeId, businessDate: rows[hit]!.business_date };
    }
  }
  return null;
}
