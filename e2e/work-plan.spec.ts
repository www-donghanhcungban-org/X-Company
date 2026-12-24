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

// Checklist, tài liệu có phiên bản, bảng/lịch và kế hoạch tuần (F-007, F-010) ở 320 px. Dự án tạo mới mỗi lần chạy, người làm là
// Bùi Thị Tư nên không đụng dữ liệu của tệp khác.
test.use({ viewport: { width: 320, height: 800 } });

const WORKER = "Bùi Thị Tư";
const card = (page: Page, heading: string): Locator =>
  page
    .locator("section")
    .filter({ has: page.getByRole("heading", { level: 2, name: heading, exact: true }) });
const check = async (page: Page) => {
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
};
const pdf = (name: string) => ({
  name,
  mimeType: "application/pdf",
  buffer: Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"),
});

/** Quản lý (exec) tạo dự án có Bùi Thị Tư, giao một việc; trả đường dẫn dự án và việc. Kết thúc khi exec còn đăng nhập. */
async function setUp(page: Page, code: string, task: string, name = `Dự án ${code}`) {
  await login(page, "exec");
  await openPage(page, "/app/du-an");
  const create = card(page, "Tạo dự án");
  await create.getByLabel("Mã dự án").fill(code);
  await create.getByLabel("Tên dự án").fill(name);
  await create.getByLabel("Quản lý dự án").selectOption({ label: "Vũ Giám Đốc (EXEC)" });
  await create.getByRole("button", { name: "Tạo dự án" }).click();
  await page.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  const projectUrl = page.url();
  await openPage(page, `${projectUrl}/thanh-vien`);
  const add = card(page, "Thêm thành viên");
  await add.getByLabel("Nhân viên (bắt buộc)").selectOption({ label: `${WORKER} (NV4)` });
  await add.getByRole("button", { name: "Thêm vào dự án" }).click();
  await expect(page.getByRole("table").getByText(WORKER)).toBeVisible();
  await openPage(page, projectUrl);
  const assign = card(page, "Giao việc mới");
  await assign.getByLabel("Tên việc").fill(task);
  await assign.getByLabel("Người thực hiện").selectOption({ label: `${WORKER} (NV4)` });
  await assign.getByLabel("Người nghiệm thu").selectOption({ label: "Vũ Giám Đốc (EXEC)" });
  await assign.getByLabel("Tiêu chí hoàn thành").fill("Biên bản có chữ ký");
  await assign.getByRole("button", { name: "Giao việc" }).click();
  await expect(assign.getByRole("status")).toHaveText("Đã giao việc.");
  const link = page.getByRole("link", { name: task });
  await expect(link).toBeVisible();
  return { projectUrl, taskPath: (await link.getAttribute("href"))! };
}

test("checklist và tài liệu có phiên bản ở trang việc (S-WK-58, S-WK-61)", async ({ page }) => {
  test.setTimeout(180_000);
  const code = `CL-${Date.now()}`;
  const { taskPath } = await setUp(page, code, `Đấu tủ ${code}`);
  await logout(page);

  await login(page, "nv4");
  await openPage(page, taskPath);
  const list = card(page, "Checklist");
  const items = list.getByRole("listitem");
  for (const [i, text] of ["Mua dây", "Đo điện trở"].entries()) {
    await list.getByLabel("Mục mới (bắt buộc)").fill(text);
    await list.getByRole("button", { name: "Thêm mục" }).press("Enter"); // dùng được bằng bàn phím
    await expect(items).toHaveCount(i + 1);
  }
  await items.filter({ hasText: "Đo điện trở" }).getByRole("button", { name: "Lên" }).press("Enter");
  await expect(items.first()).toContainText("Đo điện trở");
  await items.first().getByRole("button", { name: "Đánh dấu xong" }).press("Enter");
  await expect(list.getByText("Đã xong 1 trên 2 mục.")).toBeVisible();
  await items.last().getByRole("button", { name: "Bỏ mục" }).click();
  await page
    .getByRole("dialog", { name: "Bỏ mục checklist?" })
    .getByRole("button", { name: "Bỏ mục" })
    .click();
  await expect(items).toHaveCount(1);

  const docs = card(page, "Tài liệu");
  const add = docs.getByRole("form", { name: "Thêm tài liệu" });
  await add.getByLabel("Tên tài liệu").fill("Bản vẽ tủ");
  await add.getByLabel("Tệp (bắt buộc)").setInputFiles(pdf("ban-ve-1.pdf"));
  await add.getByRole("button", { name: "Thêm tài liệu" }).click();
  await expect(docs.getByRole("heading", { name: "Bản vẽ tủ" })).toBeVisible();
  const next = docs.getByRole("form", { name: "Bản vẽ tủ" });
  await next.getByLabel("Tệp (bắt buộc)").setInputFiles(pdf("ban-ve-2.pdf"));
  await next.getByRole("button", { name: "Tải phiên bản mới" }).click();
  await expect(next.getByRole("status")).toHaveText("Đã thêm phiên bản mới.");
  for (const v of ["Phiên bản 2: ban-ve-2.pdf", "Phiên bản 1: ban-ve-1.pdf"]) {
    const href = await docs.getByRole("link", { name: v }).getAttribute("href");
    expect((await page.request.get(href!)).status()).toBe(200);
  }
  await check(page);
  await logout(page);
});

test("bảng và lịch công việc: chuyển bằng liên kết, đổi trạng thái bằng nút (S-WK-56, S-WK-57)", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const code = `KB-${Date.now()}`;
  const task = `Kéo cáp ${code}`;
  const { projectUrl } = await setUp(page, code, task);
  const view = page.getByRole("navigation", { name: "Kiểu xem" });
  await view.getByRole("link", { name: "Bảng" }).click();
  await expect(
    page.getByRole("list", { name: "Chưa làm (1)" }).getByRole("link", { name: task }),
  ).toBeVisible();
  await expect(view.getByRole("link", { name: "Bảng" })).toHaveAttribute("aria-current", "page");
  await check(page);
  await view.getByRole("link", { name: "Lịch" }).click();
  await expect(page.getByText("Có 1 việc chưa có hạn nên không nằm trên lịch.")).toBeVisible();
  await check(page);
  await openPage(page, projectUrl);
  await page.getByRole("link", { name: task }).click();
  const edit = card(page, "Sửa và giao lại");
  await edit.getByLabel("Hạn", { exact: true }).fill("2027-12-31");
  await edit.getByLabel("Lý do").fill("Chốt lịch");
  await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
  await expect(edit.getByRole("status")).toHaveText("Đã lưu thay đổi.");
  await openPage(page, `${projectUrl}?xem=lich&kieu=thang&ngay=2027-12-01`);
  const day = page.getByRole("listitem").filter({ hasText: "Thứ Sáu, 31/12/2027" });
  await expect(day.getByRole("link", { name: task })).toBeVisible();
  await check(page);
  await page.setViewportSize({ width: 1280, height: 800 }); // lưới bảy cột
  await check(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole("link", { name: "Sau", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Tháng 1/2028" })).toBeVisible();
  await logout(page);

  await login(page, "nv4");
  await openPage(page, "/app/tasks?xem=bang");
  const mine = page.getByRole("listitem").filter({ hasText: task });
  await mine.getByRole("button", { name: "Bắt đầu" }).press("Enter");
  await expect(
    page.getByRole("region", { name: /^Đang làm/ }).getByRole("link", { name: task }),
  ).toBeVisible();
  await expect(mine.getByRole("button", { name: "Gửi nghiệm thu" })).toBeVisible();
  await expect(mine.getByRole("button", { name: "Nghiệm thu", exact: true })).toHaveCount(0);
  await check(page);
  await openPage(page, "/app/tasks?xem=lich");
  await check(page);
  await logout(page);
});

test("kế hoạch tuần: quản lý đặt hạn việc tồn và giao việc mới, người làm phản hồi quá tải (S-WK-50, S-WK-52, S-WK-53)", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const code = `KH-${Date.now()}`;
  const task = `Lắp máng ${code}`;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  await setUp(page, code, task);
  await openPage(page, "/app/quan-ly");
  await page.getByRole("link", { name: "Kế hoạch tuần của nhóm" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Kế hoạch tuần của nhóm" })).toBeVisible();
  await page
    .getByRole("link", { name: `Dự án ${code}` })
    .last()
    .click();
  await expect(page.getByText(`Đang lọc theo dự án Dự án ${code}.`)).toBeVisible();
  const backlog = card(page, "Việc tồn");
  const row = backlog.getByRole("listitem").filter({ hasText: task });
  await row.getByText("Giao lại hoặc đặt hạn").press("Enter");
  await row.getByLabel("Hạn", { exact: true }).fill(today);
  await row.getByLabel("Lý do").fill("Chốt kế hoạch tuần");
  await check(page);
  await row.getByRole("button", { name: "Lưu kế hoạch" }).press("Enter");
  await expect(row).toHaveCount(0);
  const person = page.getByRole("region", { name: `${WORKER} (NV4)` });
  await expect(person.getByRole("link", { name: task })).toBeVisible();
  await expect(person.getByText(/^Ca: Ca ngày/)).toBeVisible();
  const add = page.getByRole("form", { name: "Giao việc mới" });
  await add.getByLabel("Tên việc").fill(`Việc nặng ${code}`);
  await add.getByLabel("Người thực hiện").selectOption({ label: `${WORKER} (NV4)` });
  await add.getByLabel("Người nghiệm thu").selectOption({ label: "Vũ Giám Đốc (EXEC)" });
  await add.getByLabel("Ước lượng (phút)").fill("2000");
  await add.getByLabel("Tiêu chí hoàn thành").fill("Xong");
  await add.getByRole("button", { name: "Giao việc" }).click();
  await expect(person.getByText("Quá tải: ước lượng nhiều hơn giờ ca")).toBeVisible();
  await check(page);
  await logout(page);

  await login(page, "nv4");
  await openPage(page, "/app/tasks");
  await page.getByRole("link", { name: "Kế hoạch tuần" }).click();
  const mine = card(page, "Việc đến hạn trong tuần").getByRole("listitem").filter({ hasText: task });
  await mine.getByText("Phản hồi kế hoạch").press("Enter");
  await mine.getByLabel("Lý do").fill("Trùng hai công trình");
  await mine.getByRole("button", { name: "Gửi phản hồi" }).press("Enter");
  await expect(mine.getByRole("status")).toHaveText("Đã gửi phản hồi cho quản lý dự án.");
  await expect(mine.getByText("Quá tải, chờ xử lý: Trùng hai công trình")).toBeVisible();
  await check(page);
  await openPage(page, "/app/ke-hoach-tuan/nhom");
  await expect(page.getByRole("heading", { level: 1, name: "Không tìm thấy trang" })).toBeVisible();
  await logout(page);

  await login(page, "exec");
  await openPage(page, "/app/ke-hoach-tuan/nhom");
  const pending = card(page, "Phản hồi chờ xử lý").getByRole("listitem").filter({ hasText: task });
  await expect(pending).toContainText("Trùng hai công trình");
  await check(page);
  await logout(page);
});

test("tên dài không có dấu cách không làm trang cuộn ngang ở 320 px", async ({ page }) => {
  test.setTimeout(180_000);
  const long = `Tuyen${"ốngdẫnnước".repeat(9)}${Date.now()}`;
  const { projectUrl, taskPath } = await setUp(page, long.slice(-20), long, long);
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Ho_Chi_Minh" });
  for (const path of [
    projectUrl,
    `${projectUrl}?xem=bang`,
    "/app/ke-hoach-tuan/nhom",
    taskPath,
    "/app/du-an",
  ]) {
    await openPage(page, path);
    await expect(page.getByText(long).first()).toBeAttached();
    await expectNoHorizontalScroll(page);
  }
  const edit = card(page, "Sửa và giao lại");
  await openPage(page, taskPath);
  await edit.getByLabel("Hạn", { exact: true }).fill(today);
  await edit.getByLabel("Lý do").fill("Chốt lịch");
  await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
  await expect(edit.getByRole("status")).toHaveText("Đã lưu thay đổi.");
  for (const path of [`${projectUrl}?xem=lich`, "/app/ke-hoach-tuan/nhom"]) {
    await openPage(page, path);
    await expect(page.getByRole("link", { name: long }).first()).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
  await logout(page);
  await login(page, "nv4");
  for (const path of ["/app/tasks", "/app/tasks?xem=bang", "/app/tasks?xem=lich", "/app/ke-hoach-tuan"]) {
    await openPage(page, path);
    await expect(page.getByRole("link", { name: long }).first()).toBeVisible();
    await expectNoHorizontalScroll(page);
  }
  await logout(page);
});
