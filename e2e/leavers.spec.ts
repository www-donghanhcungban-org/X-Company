import { expect, test, type Page } from "@playwright/test";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
} from "./helpers";

failOnCspViolation();

// Điều chuyển nhập nhầm (S-ID-69) và dự án của người đã nghỉ việc (S-WK-86), ở 320 px. Nhân viên và dự án tạo mới mỗi lần chạy.
test.use({ viewport: { width: 320, height: 800 } });

async function scan(page: Page) {
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
}

test("HR huỷ phân công nhập nhầm ngày; quản lý dự án nghỉ việc → lãnh đạo giao dự án cho người khác", async ({
  page,
}) => {
  test.setTimeout(240_000); // bốn lần đăng nhập, hai lần có TOTP
  const stamp = `${Date.now()}`;
  const name = `Quản Lý ${stamp}`;

  await login(page, "hr");
  await openPage(page, "/app/quan-ly/nhan-vien");
  const emp = page.getByRole("form", { name: "Tạo nhân viên" });
  await emp.getByLabel("Mã nhân viên (bắt buộc)", { exact: true }).fill(`Q${stamp}`);
  await emp.getByLabel("Họ tên").fill(name);
  await emp.getByLabel("Ngày vào làm").fill("2026-03-01");
  await emp.getByLabel("Phòng ban").selectOption({ label: "KT · Kỹ thuật" });
  await emp.getByRole("button", { name: "Tạo nhân viên" }).click();
  await expect(emp.getByRole("status")).toContainText("Đã tạo nhân viên");
  await page.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  const profile = page.url();

  const assign = page.getByRole("form", { name: "Phân công mới" });
  await assign.getByLabel("Hiệu lực từ ngày").fill("2098-01-01");
  await assign.getByLabel("Phòng ban").selectOption({ label: "KT · Kỹ thuật" });
  await assign.getByRole("button", { name: "Phân công mới" }).click();
  await expect(page.getByText("Phân công từ 01/01/2098 chưa có hiệu lực.")).toBeVisible();
  await scan(page);
  await page.getByRole("button", { name: "Huỷ phân công chưa tới ngày" }).click();
  const undo = page.getByRole("dialog", { name: "Huỷ phân công chưa tới ngày" });
  await expect(undo).toContainText("Kỹ thuật, từ 01/01/2098");
  await undo.getByLabel("Lý do").fill("Gõ nhầm năm");
  await undo.getByRole("button", { name: "Huỷ phân công chưa tới ngày" }).click();
  await expect(page.getByText("Phân công từ 01/01/2098 chưa có hiệu lực.")).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "01/01/2098" })).toHaveCount(0);
  await logout(page);

  await login(page, "exec");
  await openPage(page, "/app/du-an");
  const create = page.locator("section").filter({ has: page.getByRole("heading", { name: "Tạo dự án" }) });
  await create.getByLabel("Mã dự án").fill(`N-${stamp}`);
  await create.getByLabel("Tên dự án").fill(`Dự án ${stamp}`);
  await create.getByLabel("Quản lý dự án").selectOption({ label: `${name} (Q${stamp})` });
  await create.getByRole("button", { name: "Tạo dự án" }).click();
  await page.getByRole("link", { name: `Dự án ${stamp}` }).click();
  await expect(page.getByRole("heading", { level: 1, name: `Dự án ${stamp}` })).toBeVisible();
  const projectUrl = page.url();
  await expect(page.getByRole("heading", { name: "Đổi quản lý dự án" })).toHaveCount(0);
  await logout(page);

  await login(page, "hr");
  await openPage(page, profile);
  await expect(page.getByText("Dự án đang quản lý: 1")).toBeVisible();
  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()),
  );
  const leave = page.getByRole("form", { name: "Cho nghỉ việc" });
  await leave.getByLabel("Ngày đầu tiên không còn làm việc").fill(today);
  await leave.getByLabel("Lý do").fill("Hết hợp đồng");
  await leave.getByRole("button", { name: "Cho nghỉ việc" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Cho nghỉ việc" }).click();
  await expect(page.getByText(/^Nghỉ việc từ/)).toBeVisible();
  await logout(page);

  await login(page, "exec");
  await openPage(page, projectUrl);
  const replace = page.getByRole("form", { name: "Đổi quản lý dự án" });
  await scan(page);
  await replace.getByLabel("Quản lý mới").selectOption({ label: "Vũ Giám Đốc (EXEC)" });
  await replace.getByLabel("Lý do").fill("Quản lý cũ nghỉ việc");
  await replace.getByRole("button", { name: "Giao dự án" }).click();
  await expect(page.getByRole("heading", { name: "Sửa dự án" })).toBeVisible();
  await expect(replace).toHaveCount(0);
  await logout(page);
});
