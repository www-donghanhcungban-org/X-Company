import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
  ownClientIp,
} from "./helpers";

failOnCspViolation();

// Sửa và ngừng dùng đơn vị tổ chức, chuyển yêu cầu liên hệ thành dự án, tìm kiếm, dịch vụ quan tâm ở biểu mẫu liên hệ. Ở 320 px.
test.describe("tổ chức, chuyển dự án, tìm kiếm @desktop", () => {
  test.use({ viewport: { width: 320, height: 800 } });

  test("HR: sửa tên rồi ngừng dùng chi nhánh → ẩn khỏi ô chọn; chi nhánh còn phòng ban thì báo lý do", async ({
    page,
  }) => {
    const code = `CN-${randomUUID().slice(0, 6)}`;
    await login(page, "hr");
    await openPage(page, "/app/quan-ly/chi-nhanh");
    const create = page.getByRole("form", { name: "Tạo chi nhánh" });
    await create.getByLabel("Mã").fill(code);
    await create.getByLabel("Tên").fill(`Chi nhánh ${code}`);
    await create.getByRole("button", { name: "Tạo chi nhánh" }).click();
    await page.getByRole("link", { name: `Sửa Chi nhánh ${code}` }).click();
    const edit = page.getByRole("form", { name: /^Sửa: / });
    await edit.getByLabel("Tên").fill(`Đổi tên ${code}`);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
    const row = page.getByRole("row").filter({ hasText: code });
    await expect(row).toContainText(`Đổi tên ${code}`);
    await edit.getByLabel("Đang dùng").uncheck();
    await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
    await expect(row).toContainText("Ngừng dùng");

    await openPage(page, "/app/quan-ly/phong-ban");
    await expect(page.getByLabel("Thuộc chi nhánh")).toBeVisible();
    await expect(page.getByLabel("Thuộc chi nhánh").locator("option", { hasText: code })).toHaveCount(0);

    await openPage(page, "/app/quan-ly/chi-nhanh");
    await page.getByRole("link", { name: "Sửa Hà Nội" }).click();
    await edit.getByLabel("Đang dùng").uncheck();
    await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
    await expect(edit.getByRole("alert")).toContainText("Chưa ngừng được: chi nhánh còn phòng ban");
    await logout(page);
  });

  test("HR: sửa bán kính địa điểm; trang phòng ban có biểu mẫu sửa", async ({ page }) => {
    const code = `DD-${randomUUID().slice(0, 6)}`;
    await login(page, "hr");
    await openPage(page, "/app/quan-ly/dia-diem");
    const create = page.getByRole("form", { name: "Tạo địa điểm" });
    await create.getByLabel("Mã").fill(code);
    await create.getByLabel("Tên").fill(`Kho ${code}`);
    await create.getByRole("button", { name: "Tạo địa điểm" }).click();
    await page.getByRole("link", { name: `Sửa Kho ${code}` }).click();
    const edit = page.getByRole("form", { name: /^Sửa: / });
    await edit.getByLabel("Vĩ độ").fill("21,0285");
    await edit.getByLabel("Kinh độ").fill("105.8542");
    await edit.getByLabel("Bán kính chấm công (mét)").fill("150");
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await edit.getByRole("button", { name: "Lưu thay đổi" }).click();
    await expect(page.getByRole("row").filter({ hasText: code })).toContainText("150");
    await openPage(page, "/app/quan-ly/phong-ban");
    await page.getByRole("link", { name: "Kỹ thuật" }).click();
    await expect(page.getByRole("form", { name: "Sửa: Kỹ thuật" })).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await logout(page);
  });

  test("khách hỏi về một dịch vụ → kinh doanh chuyển thành dự án → tìm thấy dự án, hai bên nối nhau", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await openPage(page, "/dich-vu/tu-van-thiet-ke");
    await page.getByRole("link", { name: "Gửi yêu cầu về dịch vụ này" }).click();
    const service = page.getByLabel("Dịch vụ quan tâm (không bắt buộc)");
    await expect(service).toHaveValue("tu-van-thiet-ke");
    // Cùng kiểu với ô nhập: đủ cao để chạm, không theo bề rộng của tên dịch vụ dài nhất.
    const [select, input] = [await service.boundingBox(), await page.getByLabel("Họ tên").boundingBox()];
    expect(select!.height).toBeGreaterThanOrEqual(input!.height - 2);
    expect(select!.width).toBe(input!.width);
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    const res = await page.request.post("/api/public/inquiries", {
      headers: ownClientIp(),
      data: {
        submission_id: randomUUID(),
        name: "Khách Chuyển Đổi",
        phone: "0123456784",
        message: "Cần thiết kế trạm",
        service: "tu-van-thiet-ke",
        consent: true,
        elapsed_ms: 9000,
      },
    });
    expect(res.status()).toBe(201);
    const { code } = (await res.json()) as { code: string };

    await login(page, "kdda");
    await openPage(page, "/app/quan-ly/lien-he");
    await page.getByRole("link", { name: code }).click();
    await expect(page.getByRole("heading", { level: 1, name: code })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Tạo dự án" })).toHaveCount(0);
    const update = page.getByRole("form", { name: "Cập nhật xử lý" });
    for (const status of ["in_progress", "qualified"]) {
      await update.getByLabel("Trạng thái").selectOption(status);
      await update.getByRole("button", { name: "Lưu cập nhật" }).click();
      await expect(update.getByLabel("Trạng thái")).toHaveValue(status);
      await expect(page.getByRole("main").getByRole("listitem").first()).toContainText(
        status === "qualified" ? "Có tiềm năng" : "Đang xử lý",
      );
    }
    const project = `DA-${randomUUID().slice(0, 6)}`;
    const convert = page.getByRole("form", { name: "Tạo dự án" });
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await convert.getByLabel("Mã dự án").fill(project);
    await convert.getByLabel("Tên dự án").fill(`Trạm ${project}`);
    await convert.getByLabel("Quản lý dự án").selectOption({ label: "Lương Dự Án (KDDA)" });
    await convert.getByRole("button", { name: "Tạo dự án" }).click();
    await page.getByRole("main").getByRole("link", { name: project }).click();
    await expect(page.getByRole("heading", { level: 1, name: `Trạm ${project}` })).toBeVisible();
    await expect(page.getByRole("link", { name: code })).toBeVisible();
    await expect(page.getByText("Khách Chuyển Đổi")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Bình luận" })).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);

    await page.getByRole("link", { name: "Tìm kiếm" }).click();
    await page.getByLabel("Từ khoá").fill(project.toLowerCase());
    await page.getByRole("button", { name: "Tìm", exact: true }).click();
    await expect(page.getByRole("link", { name: `Trạm ${project}` })).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalScroll(page);
    await logout(page);
  });
});
