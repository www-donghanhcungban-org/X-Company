// Ca định bỏ có thể đang (hoặc sắp) có công không (S-AT-33, S-AT-61). Ngoài sự kiện đã nhận còn xét sự kiện cần xác minh và đơn xin
// thêm lần chấm đang chờ: duyệt chúng sau khi đã bỏ ca giữa thì giờ làm của ca đó mất khỏi bảng công mà không ai thấy.
import type { Queryable } from "../db/index.ts";
import { addDays, computeShifts, counterpartDevice, shiftWindows, type ShiftEvent } from "./compute.ts";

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

/** Sự kiện đã nhận (`sure`), cần xác minh (`review`) hoặc lần chấm xin thêm đang chờ duyệt (`add`). */
interface Mark extends ShiftEvent {
  employee_id: string;
  state: "sure" | "review" | "add";
}

/**
 * Các cách những mục đang chờ có thể thành công: không mục nào, từng mục, từng cặp vào–ra. Một ca khác vắng nhờ một sự kiện chạm
 * vào nó hoặc nhờ MỘT cặp vào–ra vắt qua, nên hai mục là đủ; mục thứ ba chỉ có thể chia nhỏ cặp đó.
 */
function* outcomes(open: readonly Mark[]): Generator<readonly Mark[]> {
  yield [];
  for (const m of open) yield [m];
  for (const i of open)
    if (i.kind === "in") for (const o of open) if (o.kind === "out" && o.at >= i.at) yield [i, o];
}

/** Ghép mục đang chờ vào sự kiện đã nhận; lần chấm xin thêm mang thiết bị của lần nó khép lại, đúng như lúc duyệt đơn. */
function applied(sure: readonly Mark[], pending: readonly Mark[]): ShiftEvent[] {
  const out: ShiftEvent[] = [...sure, ...pending.filter((m) => m.state === "review")];
  for (const m of pending)
    if (m.state === "add") out.push({ ...m, device: counterpartDevice(out, m.kind, m.at) });
  return out;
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
  const marks = await db.query<Mark>(
    `SELECT id, employee_id, kind, device_time AS at, device,
            CASE status WHEN 'accepted' THEN 'sure' ELSE 'review' END AS state
     FROM attendance_event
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
      const sure = near.filter((m) => m.state === "sure");
      const groupDefs = at.map((i) => defs[i]!);
      for (const pending of outcomes(near.filter((m) => m.state !== "sure"))) {
        const results = computeShifts(groupDefs, applied(sure, pending));
        const hit = at.find((i, n) => removing.has(rows[i]!.id) && results[n]!.status !== "absent");
        if (hit !== undefined) return { employeeId, businessDate: rows[hit]!.business_date };
      }
    }
  }
  return null;
}
