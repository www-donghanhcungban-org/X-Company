// Nháp biểu mẫu đơn (SPEC-pwa S-PWA-10): điền lại sau khi tải lại, không lưu lý do nghỉ và ô đồng ý, xoá khi gửi xong,
// đăng xuất hoặc đổi người, không lưu trên thiết bị dùng chung.
import { expect, test, type Page } from "@playwright/test";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
  seed,
  settled,
} from "./helpers";

failOnCspViolation();

const form = (page: Page, name: string) =>
  page.locator("form").filter({ has: page.getByRole("heading", { name }) });
const leave = (page: Page) => form(page, "Xin nghỉ");
const ot = (page: Page) => form(page, "Làm thêm giờ");
const onDisk = (page: Page) => page.evaluate(() => JSON.stringify({ ...localStorage }));

test("S-PWA-10: nháp còn sau khi tải lại, gửi xong thì xoá, đăng xuất phải hỏi rồi xoá hết", async ({
  page,
}) => {
  await login(page, "nv2");
  await openPage(page, "/app/attendance");
  await expect(page.getByText(/được giữ làm nháp trên máy này.*Nháp quá 72 giờ bị xoá/)).toBeVisible();
  await leave(page).getByLabel("Ngày (bắt buộc)").fill("2027-03-01");
  await leave(page).getByLabel("Tổng số phút làm việc nghỉ").fill("240");
  await leave(page).getByLabel("Lý do").fill("khám bệnh riêng tư");
  await ot(page).getByLabel("Ngày").fill("2027-03-02");
  await ot(page).getByLabel("Lý do").fill("Đổ bê tông ban đêm");
  await ot(page).getByRole("checkbox").check();
  expect(await onDisk(page)).not.toContain("khám bệnh riêng tư");

  await page.reload();

  await settled(page);
  await expect(leave(page).getByLabel("Ngày (bắt buộc)")).toHaveValue("2027-03-01");
  await expect(leave(page).getByLabel("Tổng số phút làm việc nghỉ")).toHaveValue("240");
  await expect(leave(page).getByLabel("Lý do")).toHaveValue("");
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("Đổ bê tông ban đêm");
  await expect(ot(page).getByRole("checkbox")).not.toBeChecked(); // đồng ý phải bấm lại mỗi lần gửi
  await expectAccessible(page);
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 800 });
  await expectNoHorizontalScroll(page);
  await page.setViewportSize(viewport);

  await ot(page).getByRole("checkbox").check();
  await ot(page).getByRole("button", { name: "Gửi đơn OT" }).click();
  await expect(ot(page).getByRole("status")).toContainText("Đã gửi đơn");
  await page.reload();
  await settled(page);
  await expect(leave(page).getByLabel("Ngày (bắt buộc)")).toHaveValue("2027-03-01");
  await expect(ot(page).getByLabel("Ngày")).toHaveValue("");
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("");

  await openPage(page, "/app/me");
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Nháp đơn chưa gửi");
  await dialog.getByRole("button", { name: "Giữ lại" }).click();
  await logout(page);
  expect(await onDisk(page)).toBe("{}");
  await login(page, "nv2");
  await openPage(page, "/app/attendance");
  await expect(leave(page).getByLabel("Ngày (bắt buộc)")).toHaveValue("");
  await logout(page);
});

test("S-PWA-10: phiên mất mà chưa đăng xuất, người khác đăng nhập → nháp của người trước bị xoá", async ({
  page,
  context,
}) => {
  await login(page, "nv2");
  await openPage(page, "/app/attendance");
  await ot(page).getByLabel("Lý do").fill("riêng của người trước");
  await expect.poll(() => onDisk(page)).toContain("riêng của người trước");
  await context.clearCookies();
  await login(page, "nv3");
  await openPage(page, "/app/attendance");
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("");
  await expect.poll(() => onDisk(page)).not.toContain("riêng của người trước");
  await logout(page);
});

test("S-PWA-10: thiết bị dùng chung → không ghi nháp, không hiện câu nói có lưu", async ({ page }) => {
  await openPage(page, "/app/login");
  await page.getByLabel("Email").fill(seed().users.nv3!.email);
  await page.getByLabel("Mật khẩu").fill(seed().password);
  await page.getByRole("checkbox", { name: /thiết bị dùng chung/ }).check();
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page).toHaveURL(/\/app\/today$/);
  await openPage(page, "/app/attendance");
  await expect(page.getByText(/được giữ làm nháp trên máy này/)).toHaveCount(0);
  await ot(page).getByLabel("Lý do").fill("không được lưu");
  expect(await onDisk(page)).toBe("{}");
  await page.reload();
  await settled(page);
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("");
  await logout(page);
});

test("sửa công: chọn được giờ nghỉ giữa ca, nháp giữ đúng loại, đơn gửi đi ghi đúng loại", async ({
  page,
}) => {
  await login(page, "nv3");
  await openPage(page, "/app/attendance");
  const adj = form(page, "Đề nghị sửa công");
  const kind = adj.getByLabel("Loại");
  await expect(kind.getByRole("option")).toHaveText(["Vào ca", "Ra ca", "Bắt đầu nghỉ", "Hết nghỉ"]);
  await kind.selectOption({ label: "Hết nghỉ" });
  await adj.getByLabel("Ngày").fill("2026-02-02");
  await adj.getByLabel("Giờ").fill("13:00");
  await adj.getByLabel("Lý do").fill("Quên bấm hết nghỉ trưa");
  await page.reload();
  await settled(page);
  await expect(kind).toHaveValue("break_end");
  await adj.getByRole("button", { name: "Gửi đề nghị" }).click();
  await expect(adj.getByRole("status")).toContainText("Đã gửi đơn");
  await openPage(page, "/app/don-cua-toi");
  await expect(page.getByText(/Hết nghỉ/).first()).toBeVisible();
  await logout(page);
});
