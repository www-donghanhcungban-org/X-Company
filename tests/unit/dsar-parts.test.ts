// Hộp thoại "Hoàn tất" yêu cầu quyền dữ liệu phải nói đúng tác dụng thật theo loại yêu cầu VÀ chủ thể.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { completeConsequence, correctedLabel } from "../../app/components/dsar-parts.ts";
import { KINDS } from "../../lib/privacy/index.ts";

describe("hậu quả khi hoàn tất yêu cầu quyền dữ liệu", () => {
  test("hạn chế/phản đối của nhân viên chỉ dừng thu vị trí; của liên hệ và ứng viên thì khoá hồ sơ", () => {
    for (const kind of ["restrict", "object"] as const) {
      assert.match(completeConsequence(kind, "employee"), /dừng thu vị trí.*vẫn tiếp tục/);
      for (const s of ["inquiry", "job_application"] as const)
        assert.match(completeConsequence(kind, s), /khoá xử lý/);
    }
  });

  test("chỉnh sửa: chỉ đúng chỗ sửa của từng loại chủ thể, không còn nói hệ thống chưa có chỗ sửa", () => {
    for (const s of ["inquiry", "job_application"] as const)
      assert.match(completeConsequence("rectify", s), /sau khi đã bấm “Sửa dữ liệu”/);
    assert.match(completeConsequence("rectify", "employee"), /sau khi đã sửa ở hồ sơ nhân viên/);
    for (const s of ["inquiry", "job_application", "employee"] as const)
      assert.doesNotMatch(completeConsequence("rectify", s), /chưa có chỗ sửa/);
  });

  test("kết quả chỉnh sửa hiện tên trường tiếng Việt; chưa sửa gì thì nói rõ", () => {
    assert.equal(
      correctedLabel({ corrected_fields: ["name", "cover_letter"] }),
      "Đã sửa: Họ tên, Thư ứng tuyển",
    );
    for (const none of [null, { handled_by: "manual" }, { corrected_fields: [] }])
      assert.match(correctedLabel(none), /Chưa ghi nhận trường nào/);
  });

  test("mọi loại yêu cầu và chủ thể đều có câu", () => {
    for (const kind of KINDS)
      for (const s of ["inquiry", "job_application", "employee"] as const)
        assert.ok(completeConsequence(kind, s).length > 0, `${kind}/${s}`);
  });
});
