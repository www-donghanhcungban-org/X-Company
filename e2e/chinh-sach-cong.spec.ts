import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { localDate } from "../lib/nen/time.ts";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
} from "./helpers";

failOnCspViolation();

// Chính sách công, hạn mức làm thêm, huỷ nghỉ đã duyệt, làm thêm vượt hạn mức, cảnh báo nghỉ (F-004, F-005) ở 320 px. Dùng nv3
// (hai đơn ở ngày xa) để không đụng đơn của tệp khác. Chính sách lưu đúng mức đang áp dụng nên không đổi luật của ca khác.
test.use({ viewport: { width: 320, height: 800 } });
const NAME = "Đinh Văn Ba";
const inDays = (n: number) => localDate(new Date(Date.now() + n * 86_400_000));
const vn = (iso: string) => iso.split("-").reverse().join("/");

async function check(page: Page) {
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
}

test("nhân sự đặt ngưỡng chấm công và hạn mức làm thêm có ngày hiệu lực; vượt trần luật bị chặn tại ô (S-AT-50, S-AT-52, S-AT-53)", async ({
  page,
}) => {
  await login(page, "hr");
  await openPage(page, "/app/quan-ly/chinh-sach-cong");
  const policy = page.getByRole("form", { name: "Đặt mức mới" });
  await policy.getByLabel("Có hiệu lực từ ngày").fill(inDays(400));
  await policy.getByRole("button", { name: "Lưu chính sách" }).click();
  const confirm = page.getByRole("dialog", { name: "Đặt chính sách mới?" });
  await expectAccessible(page);
  await confirm.getByRole("button", { name: "Lưu chính sách" }).click();
  await expect(policy.getByRole("status")).toContainText("Đã lưu chính sách");
  await expect(page.getByRole("row").filter({ hasText: vn(inDays(400)) })).toContainText("Đã hẹn");
  await check(page);

  await openPage(page, "/app/quan-ly/han-muc-lam-them");
  const day = policy.getByLabel("Làm thêm mỗi ngày");
  await day.fill("241");
  await policy.getByLabel("Có hiệu lực từ ngày").fill(inDays(400));
  await policy.getByLabel("Nguồn căn cứ").fill("Nội quy lao động, điều 5");
  await policy.getByRole("button", { name: "Lưu chính sách" }).click();
  await expect(day).toBeFocused();
  await expect(day).toHaveAttribute("aria-invalid", "true");
  await day.fill("240");
  await policy.getByRole("button", { name: "Lưu chính sách" }).click();
  await confirm.getByRole("button", { name: "Lưu chính sách" }).click();
  await expect(policy.getByRole("status")).toContainText("Đã lưu chính sách");
  await expect(page.getByRole("row").filter({ hasText: vn(inDays(400)) })).toContainText("Nội quy lao động");
  await check(page);
  await logout(page);
});

test("nhân viên gửi làm thêm vượt hạn mức kèm căn cứ → trưởng nhóm thấy căn cứ, không duyệt được; đơn nghỉ đã duyệt bị huỷ thì nhân viên thấy lý do (S-AT-54, S-AT-57)", async ({
  page,
}) => {
  test.slow(); // bốn lượt đăng nhập
  const otDate = inDays(300);
  const leaveDate = inDays(310);
  await login(page, "nv3");
  await openPage(page, "/app/don-cua-toi");
  await page.getByRole("link", { name: "Làm thêm vượt hạn mức" }).click();
  const ot = page.getByRole("form", { name: "Làm thêm vượt hạn mức" });
  await ot.getByLabel("Ngày làm thêm").fill(otDate);
  await ot.getByLabel("Số phút").fill("300");
  await ot.getByLabel("Lý do").fill("Xử lý sự cố");
  await ot.getByRole("checkbox", { name: "Tôi đồng ý làm thêm giờ" }).check();
  await ot.getByRole("button", { name: "Gửi đơn vượt hạn mức" }).click();
  const basis = ot.getByLabel("Căn cứ vượt hạn mức");
  await expect(basis).toBeFocused();
  await check(page);
  await basis.fill("Quyết định huy động số 7");
  await ot.getByRole("button", { name: "Gửi đơn vượt hạn mức" }).click();
  await expect(ot.getByRole("status")).toContainText("Đã gửi đơn");

  await openPage(page, "/app/attendance");
  const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
  await leave.getByLabel("Loại nghỉ").selectOption({ label: "Nghỉ không lương" });
  await leave.getByLabel("Ngày (bắt buộc)").fill(leaveDate);
  await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
  await expect(leave.getByRole("status")).toContainText("Đã gửi đơn");
  await logout(page);

  await login(page, "tl");
  await openPage(page, "/app/approvals");
  const item = page.getByRole("listitem").filter({ hasText: NAME });
  const otItem = item.filter({ hasText: "Quyết định huy động số 7" }).first();
  await expect(otItem).toContainText("chỉ Nhân sự duyệt được");
  await expect(otItem.getByRole("button", { name: "Duyệt" })).toHaveCount(0);
  await expect(otItem.getByRole("button", { name: "Từ chối" })).toBeVisible();
  await item
    .filter({ hasText: vn(leaveDate) })
    .getByRole("button", { name: "Duyệt" })
    .click();
  await expect(item.filter({ hasText: vn(leaveDate) })).toHaveCount(0);

  await openPage(page, "/app/quan-ly/don-nghi");
  const row = page
    .getByRole("listitem")
    .filter({ hasText: NAME })
    .filter({ hasText: vn(leaveDate) });
  await check(page);
  await row.getByRole("button", { name: "Huỷ đơn" }).click();
  const dialog = page.getByRole("dialog", { name: "Huỷ đơn nghỉ đã duyệt?" });
  await expect(dialog).toContainText(NAME);
  await dialog.getByLabel("Lý do huỷ").fill("Dự án dời lịch");
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Huỷ đơn nghỉ" }).click();
  await expect(row).toHaveCount(0);

  // Lịch sử nói rõ ai huỷ, ai duyệt; chữ "Ghi chú" không gắn lý do huỷ cho người duyệt.
  await openPage(page, "/app/approvals/da-xu-ly?loai=leave");
  const past = page
    .getByRole("listitem")
    .filter({ hasText: NAME })
    .filter({ hasText: vn(leaveDate) });
  await expect(past).toContainText("Đã huỷ sau khi duyệt");
  await expect(past).toContainText(/Người huỷ: Trần Trưởng Nhóm · /);
  await expect(past).toContainText(/Người duyệt: Trần Trưởng Nhóm · /);
  await expect(past).toContainText("Lý do huỷ: Dự án dời lịch");
  await check(page);

  // Trang vượt trang cuối: không nói "không có đơn" khi trang đầu còn đơn.
  for (const [url, home] of [
    ["/app/approvals?don=5000&loai=ot", "/app/approvals?loai=ot"],
    ["/app/approvals/da-xu-ly?offset=5000", "/app/approvals/da-xu-ly"],
  ] as const) {
    await openPage(page, url);
    await expect(page.getByText("Trang này không còn đơn nào.")).toBeVisible();
    await expect(page.getByText(/^Không có đơn/)).toHaveCount(0);
    await check(page);
    await page.getByRole("link", { name: "Về trang đầu" }).click();
    await expect(page).toHaveURL(new RegExp(`${home.replace("?", "\\?")}$`));
    await expect(page.getByRole("listitem").filter({ hasText: NAME }).first()).toBeVisible();
  }
  await logout(page);

  await login(page, "nv3");
  await openPage(page, "/app/don-cua-toi");
  const mine = page
    .getByRole("listitem")
    .filter({ hasText: vn(leaveDate) })
    .first();
  await expect(mine).toContainText("Đã huỷ");
  await expect(mine).toContainText("Dự án dời lịch");
  // Dọn: huỷ đơn làm thêm còn chờ để hộp duyệt trở lại như trước.
  const pending = page
    .getByRole("listitem")
    .filter({ hasText: vn(otDate) })
    .filter({ hasText: "Chờ duyệt" });
  await pending.first().getByRole("button", { name: "Huỷ đơn" }).click();
  await page
    .getByRole("dialog", { name: "Huỷ đơn này?" })
    .getByRole("button", { name: "Huỷ đơn đã gửi" })
    .click();
  await expect(pending).toHaveCount(0);
  await logout(page);
});

test("giao ca không đủ thời gian nghỉ: ca vẫn được giao, câu xác nhận và màn Ca làm việc nêu cảnh báo (S-AT-58)", async ({
  page,
}) => {
  const from = inDays(330);
  await login(page, "tl");
  await openPage(page, "/app/quan-ly/ca/giao");
  await page.getByLabel("Mẫu ca").selectOption({ label: "Ca ngày" });
  await page.getByLabel("Từ ngày").fill(from);
  await page.getByLabel("Đến ngày").fill(from);
  for (const d of ["Thứ Bảy", "Chủ nhật"]) await page.getByRole("checkbox", { name: d }).check();
  await page.getByRole("checkbox", { name: NAME }).check();
  const assign = page.getByRole("form", { name: "Giao ca cho nhân viên" });
  await assign.getByRole("button", { name: "Giao ca" }).click();
  await expect(assign.getByRole("status")).toContainText("Có 1 cảnh báo nghỉ");
  await check(page);
  await openPage(page, `/app/quan-ly/ca?tuan=${from}`);
  const warnings = page.getByRole("region", { name: "Cảnh báo thời gian nghỉ" }).first();
  await expect(warnings.getByRole("row").filter({ hasText: NAME })).toContainText("nghỉ giữa ca 0 phút");
  await check(page);
  await page.getByRole("button", { name: "Bỏ ca" }).first().click();
  await page
    .getByRole("dialog", { name: "Bỏ ca đã giao?" })
    .getByRole("button", { name: "Bỏ ca này" })
    .click();
  await expect(page.getByText("Không có cảnh báo nghỉ trong khoảng này.")).toBeVisible();
  await logout(page);
});

test("đơn làm thêm chờ đồng ý: chính chủ đồng ý ở Đơn của tôi (S-AT-56)", async ({ page }) => {
  await login(page, "nv3");
  // Biểu mẫu web luôn gửi kèm đồng ý, nên dựng đơn chưa đồng ý qua API.
  const me = (await (await page.request.get("/api/app/me")).json()) as { csrf_token: string };
  const date = inDays(320);
  const made = await page.request.post("/api/app/ot-requests", {
    headers: {
      "x-csrf-token": me.csrf_token,
      origin: new URL(page.url()).origin,
      "idempotency-key": randomUUID(),
    },
    data: { business_date: date, minutes: 60, reason: "Bàn giao gấp", consent: false },
  });
  expect(made.status()).toBe(201);
  await openPage(page, "/app/don-cua-toi");
  const item = page
    .getByRole("listitem")
    .filter({ hasText: vn(date) })
    .filter({ hasText: "Chờ duyệt" });
  await expect(item).toContainText("chờ bạn đồng ý làm thêm");
  await check(page);
  await item.getByRole("button", { name: "Đồng ý làm thêm" }).click();
  const dialog = page.getByRole("dialog", { name: "Đồng ý làm thêm giờ?" });
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Đồng ý làm thêm" }).click();
  await expect(item).not.toContainText("chờ bạn đồng ý làm thêm");
  await item.getByRole("button", { name: "Huỷ đơn" }).click();
  await page
    .getByRole("dialog", { name: "Huỷ đơn này?" })
    .getByRole("button", { name: "Huỷ đơn đã gửi" })
    .click();
  await expect(item).toHaveCount(0);
  await logout(page);
});
