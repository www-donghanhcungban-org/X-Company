// Hộp thoại "Hoàn tất" yêu cầu quyền dữ liệu phải nói đúng tác dụng thật theo loại yêu cầu VÀ chủ thể.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { completeConsequence } from "../../app/components/dsar-parts.ts";
import { KINDS } from "../../lib/privacy/index.ts";

describe("hậu quả khi hoàn tất yêu cầu quyền dữ liệu", () => {
  test("hạn chế/phản đối của nhân viên chỉ dừng thu vị trí; của liên hệ và ứng viên thì khoá hồ sơ", () => {
    for (const kind of ["restrict", "object"] as const) {
      assert.match(completeConsequence(kind, "employee"), /dừng thu vị trí.*vẫn tiếp tục/);
      for (const s of ["inquiry", "job_application"] as const)
        assert.match(completeConsequence(kind, s), /khoá xử lý/);
    }
  });

  test("chỉnh sửa của liên hệ và ứng viên: nói rõ chưa có chỗ sửa và cách thay thế", () => {
    for (const s of ["inquiry", "job_application"] as const)
      assert.match(completeConsequence("rectify", s), /chưa có chỗ sửa.*gửi lại biểu mẫu/);
    assert.match(
      completeConsequence("rectify", "employee"),
      /chưa có chỗ sửa hồ sơ nhân viên.*quản trị hệ thống/,
    );
    assert.doesNotMatch(completeConsequence("rectify", "employee"), /Xoá dữ liệu/);
  });

  test("mọi loại yêu cầu và chủ thể đều có câu", () => {
    for (const kind of KINDS)
      for (const s of ["inquiry", "job_application", "employee"] as const)
        assert.ok(completeConsequence(kind, s).length > 0, `${kind}/${s}`);
  });
});
