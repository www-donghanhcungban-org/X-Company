import { expect, test } from "@playwright/test";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
} from "./helpers";

failOnCspViolation();

// Ca làm việc, sổ phép và đơn của tôi (F-004, F-005) qua giao diện ở 320 px. Mỗi test dọn lại trạng thái mình tạo (bỏ ca, huỷ
// đơn) nên chạy lặp được; chỉ dùng nv4 để không đụng đơn của flows.spec.ts.
test.use({ viewport: { width: 320, height: 800 } });

const NAME = "Bùi Thị Tư";

test("trưởng nhóm giao ca cả tuần → nhân viên thấy ở Ca của tôi → bỏ một ca, bỏ hàng loạt (S-AT-31)", async ({
  page,
}) => {
  await login(page, "tl");
  await openPage(page, "/app/quan-ly/ca/giao");
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  // Mặc định: tuần sau, Thứ Hai đến Thứ Sáu.
  await page.getByLabel("Mẫu ca").selectOption({ label: "Ca ngày" });
  await page.getByRole("checkbox", { name: NAME }).check();
  const assign = page.getByRole("form", { name: "Giao ca cho nhân viên" });
  await assign.getByRole("button", { name: "Giao ca" }).click();
  await expect(assign.getByRole("status")).toContainText("Đã giao ca");
  await logout(page);

  await login(page, "nv4");
  await openPage(page, "/app/ca-cua-toi");
  await page.getByRole("link", { name: "Tuần sau" }).click();
  await expect(page.getByRole("cell", { name: "Ca ngày" })).toHaveCount(5);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await logout(page);

  await login(page, "tl");
  await openPage(page, "/app/quan-ly/ca");
  await page.getByRole("link", { name: "Tuần sau" }).click();
  // Bảng ca, không tính bảng cảnh báo nghỉ bên dưới (Ca ngày của dữ liệu mẫu không có nghỉ giữa ca).
  const shifts = page.getByRole("region", { name: "Ca làm việc" });
  const rows = shifts.getByRole("row").filter({ hasText: NAME });
  await expect(rows).toHaveCount(5);
  await expectNoHorizontalScroll(page);
  await rows.first().getByRole("button", { name: "Bỏ ca" }).click();
  const dialog = page.getByRole("dialog", { name: "Bỏ ca đã giao?" });
  await expect(dialog).toContainText(NAME);
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Bỏ ca này" }).click();
  await expect(rows).toHaveCount(4);

  await openPage(page, "/app/quan-ly/ca/bo");
  await page.getByLabel("Mẫu ca").selectOption({ label: "Ca ngày" });
  await page.getByRole("checkbox", { name: NAME }).check();
  const remove = page.getByRole("form", { name: "Bỏ giao ca hàng loạt" });
  await remove.getByRole("button", { name: "Bỏ giao ca" }).click();
  await page
    .getByRole("dialog", { name: "Bỏ các ca đã chọn?" })
    .getByRole("button", { name: "Bỏ giao ca" })
    .click();
  await expect(remove.getByRole("status")).toContainText("Đã bỏ giao ca");
  await logout(page);
});

test("nhân sự cộng phép → nhân viên thấy số dư, gửi đơn nghỉ hai ngày rồi huỷ (S-AT-34, S-AT-35)", async ({
  page,
}) => {
  await login(page, "hr");
  await openPage(page, "/app/quan-ly/so-phep");
  const form = page.getByRole("form", { name: "Cộng hoặc điều chỉnh phép" });
  await form.getByLabel("Loại bút toán").selectOption({ label: "Cộng phép" });
  await form.getByLabel("Số phút").fill("960");
  await form.getByLabel("Lý do").fill("Phép năm");
  await form.getByRole("checkbox", { name: NAME }).check();
  await form.getByRole("button", { name: "Ghi sổ phép" }).click();
  await page
    .getByRole("dialog", { name: "Ghi vào sổ phép?" })
    .getByRole("button", { name: "Ghi sổ phép" })
    .click();
  await expect(form.getByRole("status")).toContainText("Đã ghi sổ phép");
  await page.getByRole("link", { name: `Xem biến động phép của ${NAME}` }).click();
  await expect(page.getByRole("cell", { name: "Cộng phép" }).first()).toBeVisible();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await logout(page);

  await login(page, "nv4");
  await openPage(page, "/app/attendance");
  const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
  await leave.getByLabel("Loại nghỉ").selectOption({ label: "Phép năm" });
  await leave.getByLabel("Ngày (bắt buộc)").fill("2026-12-10");
  const until = leave.getByLabel("Đến hết ngày");
  await leave.getByLabel("Tổng số phút làm việc nghỉ").fill("960");
  // Ngày cuối sớm hơn ngày đầu: lỗi và focus ở đúng ô ngày cuối, không phải ô giờ.
  await until.fill("2026-12-09");
  await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
  await expect(until).toBeFocused();
  await expect(until).toHaveAttribute("aria-invalid", "true");
  await expect(until).toHaveAccessibleDescription(/phải sau/);
  await until.fill("2026-12-11");
  await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
  await expect(leave.getByRole("status")).toContainText("Đã gửi đơn");
  await openPage(page, "/app/don-cua-toi");
  // Theo vai trò: lúc trang đang truyền dần, bản HTML ẩn của cùng nội dung còn trong DOM và getByText trần khớp cả hai.
  const balances = page.getByRole("region", { name: "Phép còn lại" });
  await expect(balances.getByText(/^Phép năm: còn .+ giờ, đang chờ duyệt 16 giờ$/)).toBeVisible();
  const item = page.getByRole("listitem").filter({ hasText: "10/12/2026" }).filter({ hasText: "11/12/2026" });
  const pending = item.filter({ hasText: "Chờ duyệt" });
  await expect(pending).toHaveCount(1);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await pending.getByRole("button", { name: "Huỷ đơn" }).click();
  await page
    .getByRole("dialog", { name: "Huỷ đơn này?" })
    .getByRole("button", { name: "Huỷ đơn đã gửi" })
    .click();
  await expect(pending).toHaveCount(0);
  await expect(item.filter({ hasText: "Đã huỷ" }).first()).toBeVisible();
  await logout(page);
});
