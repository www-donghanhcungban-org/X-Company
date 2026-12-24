// Kiểu uuid dùng chung ở biên HTTP (lib/nen/uuid.ts): id luôn về chữ thường, để so với id của phiên và làm khoá đều đúng một người.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  AdjustmentBody,
  LeaveRequestBody,
  OtRequestBody,
  TripBody,
} from "../../lib/attendance/request-routes.ts";
import { parseUuid, uuidField } from "../../lib/nen/uuid.ts";

const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const UP = ID.toUpperCase();
const ROOT = path.resolve(import.meta.dirname, "../..");

describe("uuid ở biên HTTP", () => {
  test("viết HOA → chữ thường; sai dạng, rỗng, thiếu → lỗi kèm đúng câu", () => {
    assert.equal(uuidField("Chọn nhân viên").parse(UP), ID);
    for (const v of ["", "abc", null, undefined, 1, `${ID} `]) {
      const r = uuidField("Chọn nhân viên").safeParse(v);
      assert.equal(r.success, false);
      assert.equal(r.error?.issues[0]?.message, "Chọn nhân viên");
    }
    assert.equal(parseUuid(UP), ID);
    for (const v of ["", "abc", undefined, `${ID}/`]) assert.equal(parseUuid(v), null);
  });

  test("đơn tạo hộ (schema dùng chung với client) cũng hạ chữ thường mã nhân viên", () => {
    const at = { start_at: "2026-10-05T08:00:00+07:00", end_at: "2026-10-05T17:00:00+07:00" };
    const leave = { ...at, leave_type_id: ID, minutes: 60, employee_id: UP };
    assert.equal(LeaveRequestBody.parse(leave).employee_id, ID);
    const ot = { business_date: "2026-10-05", minutes: 60, reason: "a", consent: false, employee_id: UP };
    assert.equal(OtRequestBody.parse(ot).employee_id, ID);
    const adj = { action: "add_event", new_kind: "in", new_at: at.start_at, reason: "a", employee_id: UP };
    assert.equal(AdjustmentBody.parse(adj).employee_id, ID);
    const trip = { kind: "remote", start_date: "2026-10-05", end_date: "2026-10-05", reason: "a" };
    const parsed = TripBody.parse({ ...trip, employee_id: UP, responsible_employee_id: UP });
    assert.deepEqual([parsed.employee_id, parsed.responsible_employee_id], [ID, ID]);
  });

  test("route và schema phía máy chủ không gọi thẳng z.uuid(): quên hạ chữ thường là né được kiểm tự duyệt", () => {
    const files = globSync(
      ["lib/**/*routes.ts", "lib/work/{schemas,path}.ts", "app/server/*.ts", "app/app/**/page.tsx"],
      {
        cwd: ROOT,
      },
    );
    assert.ok(files.length > 15, `${files.length} tệp`);
    const raw = files.filter((f) => /\buuid\(/.test(readFileSync(path.join(ROOT, f), "utf8")));
    assert.deepEqual(raw, []);
  });
});
