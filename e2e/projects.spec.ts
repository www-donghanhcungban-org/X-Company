import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
} from "./helpers";

failOnCspViolation();

// Luồng dự án trọn vòng (day-du-4, day-du-5, day-du-10) trong trình duyệt: tạo dự án → thành viên → hạng mục, baseline → giao việc →
// bằng chứng → nghiệm thu → mở lại → khai giờ → duyệt giờ. Dự án tạo mới mỗi lần chạy nên không đụng dữ liệu của tệp khác.

const card = (page: Page, heading: string): Locator =>
  page
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 2, name: heading, exact: true }) });

/** Trang chi tiết quét được ở cả bề rộng điện thoại lẫn máy tính. */
async function scan(page: Page) {
  const size = page.viewportSize()!;
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
  }
  await page.setViewportSize(size);
}

test("dự án: tạo, giao việc, bằng chứng, nghiệm thu, mở lại, khai và duyệt giờ", async ({ page }) => {
  test.setTimeout(240_000); // sáu lần đăng nhập, trong đó ba lần có TOTP (có thể chờ bước mã kế)
  const code = `E2E-${Date.now()}`;
  const task = `Khảo sát hiện trường ${code}`;

  await login(page, "exec");
  await openPage(page, "/app/du-an");
  const create = card(page, "Tạo dự án");
  await create.getByLabel("Mã dự án").fill(code);
  await create.getByLabel("Tên dự án").fill(`Dự án ${code}`);
  await create.getByLabel("Quản lý dự án").selectOption({ label: "Vũ Giám Đốc (EXEC)" });
  await create.getByRole("button", { name: "Tạo dự án" }).click();
  await expect(create.getByRole("status")).toHaveText("Đã tạo dự án.");
  await page.getByRole("link", { name: `Dự án ${code}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: `Dự án ${code}` })).toBeVisible();
  const projectUrl = page.url();

  const tabs = page.getByRole("navigation", { name: "Các trang của dự án" });
  await tabs.getByRole("link", { name: "Thành viên" }).click();
  for (const option of ["Hoàng Duyệt Bài (ED2)", "Phạm Biên Tập (ED)"]) {
    const add = card(page, "Thêm thành viên");
    await add.getByLabel("Nhân viên (bắt buộc)").selectOption({ label: option });
    await add.getByRole("button", { name: "Thêm vào dự án" }).click();
    await expect(page.getByRole("table").getByText(option.replace(/ \(.*/, ""))).toBeVisible();
  }
  await scan(page);

  await tabs.getByRole("link", { name: "Kế hoạch" }).click();
  const packages = card(page, "Hạng mục");
  await packages.getByLabel("Mã hạng mục").fill("KS");
  await packages.getByLabel("Hạng mục (bắt buộc)", { exact: true }).fill("Khảo sát");
  await packages.getByRole("button", { name: "Thêm hạng mục" }).click();
  await expect(packages.getByRole("cell", { name: "Khảo sát" })).toBeVisible();
  const baseline = card(page, "Baseline trọng số");
  await baseline.getByLabel("Trọng số: Khảo sát").fill("100");
  await baseline.getByLabel("Lý do").fill("Theo dự toán");
  await baseline.getByRole("button", { name: "Gửi đề xuất" }).click();
  await expect(baseline.getByText("Phiên bản 1")).toBeVisible();
  // Người đề xuất không tự duyệt: không có nút duyệt.
  await expect(baseline.getByRole("button", { name: "Duyệt baseline" })).toHaveCount(0);
  await scan(page);

  await openPage(page, projectUrl);
  const assign = card(page, "Giao việc mới");
  await assign.getByLabel("Tên việc").fill(task);
  await assign.getByLabel("Hạng mục").selectOption({ label: "Khảo sát" });
  await assign.getByLabel("Người thực hiện").selectOption({ label: "Phạm Biên Tập (ED)" });
  await assign.getByLabel("Người nghiệm thu").selectOption({ label: "Hoàng Duyệt Bài (ED2)" });
  await assign.getByLabel("Tiêu chí hoàn thành").fill("Biên bản khảo sát có chữ ký");
  await assign.getByLabel("Cần bằng chứng khi gửi nghiệm thu").check();
  await assign.getByRole("button", { name: "Giao việc" }).click();
  await expect(assign.getByRole("status")).toHaveText("Đã giao việc.");
  await expect(page.getByRole("link", { name: task })).toBeVisible();
  await scan(page);
  await page.getByRole("link", { name: task }).click();
  await expect(page.getByRole("heading", { level: 1, name: task })).toBeVisible();
  const taskUrl = page.url();
  const edit = card(page, "Sửa và giao lại");
  await edit.getByLabel("Hạn", { exact: true }).fill("2027-12-31");
  await edit.getByLabel("Lý do").fill("Khách chốt lịch");
  await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
  await expect(page.getByText("Hạn: — → 31/12/2027")).toBeVisible();
  await expect(edit.getByRole("status")).toHaveText("Đã lưu thay đổi."); // còn đó sau khi trang có dữ liệu mới
  await logout(page);

  // Người thực hiện: gửi khi chưa có bằng chứng → bị chặn; tải tệp thật rồi gửi được.
  await login(page, "ed");
  await openPage(page, taskUrl);
  await expect(page.getByRole("button", { name: "Huỷ việc" })).toHaveCount(0);
  await page.getByRole("button", { name: "Bắt đầu" }).click();
  const submit = page.getByRole("button", { name: "Gửi nghiệm thu" });
  await submit.click();
  await expect(card(page, "Thao tác").getByRole("alert")).toContainText("bằng chứng");
  const evidence = card(page, "Bằng chứng");
  await evidence.getByRole("button", { name: "Tải lên" }).click(); // chưa chọn tệp → báo tại ô, không gửi
  await expect(evidence.locator('[data-err="file"]')).not.toBeEmpty();
  await evidence.getByLabel("Tệp (bắt buộc)").setInputFiles({
    name: "bien-ban.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"),
  });
  await evidence.getByRole("button", { name: "Tải lên" }).click();
  const file = evidence.getByRole("link", { name: "bien-ban.pdf" });
  await expect(file).toBeVisible();
  const res = await page.request.get((await file.getAttribute("href"))!);
  expect(res.status()).toBe(200);
  expect(res.headers()["content-disposition"]).toContain("attachment");
  await card(page, "Bình luận").getByLabel("Nội dung bình luận").fill("Đã gửi biên bản");
  await page.getByRole("button", { name: "Gửi bình luận" }).click();
  await expect(card(page, "Bình luận").getByRole("listitem").getByText("Đã gửi biên bản")).toBeVisible();
  await scan(page);
  await submit.click();
  await expect(page.getByText("Chờ nghiệm thu").first()).toBeVisible();
  // Ngày không có thật trên URL → lùi về hôm nay, trang không hỏng.
  await openPage(page, "/app/gio-du-an?to=2026-02-31");
  const log = card(page, "Khai giờ");
  await log.getByLabel("Công việc").selectOption({ label: `${task} (Dự án ${code})` });
  await log.getByLabel("Số phút").fill("90");
  await log.getByRole("button", { name: "Gửi giờ" }).click();
  await expect(card(page, "Giờ đã khai").getByRole("row").filter({ hasText: task })).toContainText(
    "Chờ duyệt",
  );
  await scan(page);
  await logout(page);

  await login(page, "ed2");
  await openPage(page, taskUrl);
  await page.getByRole("button", { name: "Nghiệm thu", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Nghiệm thu việc" }).click();
  await expect(page.getByText("Hoàn tất").first()).toBeVisible();
  await logout(page);

  // Quản lý dự án: mở lại kèm lý do, rồi duyệt giờ trong hộp Phê duyệt chung.
  await login(page, "exec");
  await openPage(page, taskUrl);
  await page.getByRole("button", { name: "Mở lại" }).click();
  await dialog.getByLabel(/Lý do/).fill("Thiếu ảnh hiện trường");
  await dialog.getByRole("button", { name: "Mở lại việc" }).click();
  await expect(page.getByText("Lý do: Thiếu ảnh hiện trường")).toBeVisible();
  await openPage(page, "/app/approvals");
  const entry = page.getByRole("listitem").filter({ hasText: task });
  await expect(entry).toContainText("90 phút");
  await entry.getByRole("button", { name: "Duyệt" }).click();
  await expect(entry).toHaveCount(0);
  await logout(page);
});

test("người ngoài dự án: danh sách không có, mở thẳng trang dự án → không tìm thấy", async ({ page }) => {
  await login(page, "nv5");
  await openPage(page, "/app/du-an");
  const own = page.getByRole("link", { name: "Dự án E2E", exact: true });
  await expect(own).toBeVisible();
  await expect(card(page, "Tạo dự án")).toHaveCount(0);
  const href = (await own.getAttribute("href"))!;
  await openPage(page, `${href}/ke-hoach`);
  await expect(page.getByRole("button", { name: "Thêm mốc" })).toHaveCount(0); // thành viên chỉ xem
  await logout(page);
  await login(page, "nv3");
  await openPage(page, "/app/du-an");
  // Theo vai trò: lúc React còn truyền trang, bản sao nằm trong khối ẩn làm getByText thấy hai phần tử.
  const empty = page.getByRole("paragraph").filter({ hasText: "Bạn chưa tham gia dự án nào." });
  await expect(empty).toBeVisible();
  for (const path of [href, `${href}/thanh-vien`, "/app/tasks/khong-phai-uuid"]) {
    await openPage(page, path);
    await expect(page.getByRole("heading", { level: 1, name: "Không tìm thấy trang" })).toBeVisible();
  }
  await logout(page);
});
