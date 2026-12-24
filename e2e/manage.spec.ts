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

// Nền màn hình quản lý (docs/design/ADMIN-UI.md): trang /app/quan-ly, mục menu, quyền vào trang, ApiForm trong trình duyệt.
// Đơn OT tạo trong test được duyệt thật ở cuối nên hộp duyệt trở về như cũ (flows.spec.ts, `--repeat-each`).

test.describe("Quản lý ở 320 px", () => {
  test.use({ viewport: { width: 320, height: 800 } });

  test("người duyệt: menu đủ mục, đích chạm ≥ 44 px, vào phân hệ được", async ({ page }) => {
    await login(page, "tl");
    const nav = page.getByRole("navigation", { name: "Điều hướng ứng dụng" });
    const links = nav.getByRole("link");
    await expect(links).toHaveCount(7);
    for (const box of await links.evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return { w: r.width, h: r.height, left: r.left, right: r.right, over: e.scrollWidth - e.clientWidth };
      }),
    )) {
      expect(box.w).toBeGreaterThanOrEqual(44);
      expect(box.h).toBeGreaterThanOrEqual(44);
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(320);
      expect(box.over).toBeLessThanOrEqual(0);
    }
    await nav.getByRole("link", { name: "Quản lý" }).click();
    await expect(page).toHaveURL(/\/app\/quan-ly$/);
    await expect(page.getByRole("heading", { level: 1, name: "Quản lý" })).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
    await page
      .getByRole("list", { name: "Phân hệ quản lý" })
      .getByRole("link", { name: "Phê duyệt" })
      .click();
    await expect(page).toHaveURL(/\/app\/approvals$/);
    await logout(page);
  });

  test("nhân viên thường: không có mục Quản lý; mở thẳng → 404 trong khung, không lộ phân hệ", async ({
    page,
  }) => {
    await login(page, "nv3");
    await expect(page.getByRole("link", { name: "Quản lý" })).toHaveCount(0);
    await openPage(page, "/app/quan-ly");
    await expect(page.getByRole("heading", { level: 1, name: "Không tìm thấy trang" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Điều hướng ứng dụng" })).toBeVisible();
    await expect(page.getByRole("list", { name: "Phân hệ quản lý" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
    await logout(page);
  });
});

/** Nhân viên nv2 gửi một đơn OT để tl duyệt. Mỗi test một ngày: hạn mức làm thêm tính theo ngày. */
async function sendOvertime(page: Page, date: string) {
  await login(page, "nv2");
  await openPage(page, "/app/attendance");
  const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
  await ot.getByLabel("Ngày").fill(date);
  await ot.getByLabel("Lý do").fill(`Thử ApiForm ${Date.now()}`);
  await ot.getByRole("checkbox").check();
  await ot.getByRole("button", { name: "Gửi đơn OT" }).click();
  await expect(ot.getByRole("status")).toContainText("Đã gửi đơn");
  await logout(page);
}

const overtimeItems = (page: Page) =>
  page.getByRole("listitem").filter({ hasText: "Lê Thị Hai" }).filter({ hasText: "Làm thêm" });

test.describe("ApiForm một nút (hộp duyệt)", () => {
  test.use({ serviceWorkers: "block" }); // page.route cần chặn service worker

  test("bấm đúp → 1 request có CSRF + Idempotency-Key; lỗi 500 báo role=alert, giữ focus; duyệt xong focus không rơi về body", async ({
    page,
  }) => {
    await sendOvertime(page, "2026-11-11");
    await login(page, "tl");
    await openPage(page, "/app/approvals");
    const items = overtimeItems(page);
    await expect(items.first()).toBeVisible(); // count() không chờ, mà danh sách được truyền dần
    const before = await items.count();
    expect(before).toBeGreaterThan(0);
    const item = items.first();
    const approve = item.getByRole("button", { name: "Duyệt" });
    const sent: Record<string, string>[] = [];
    await page.route("**/api/app/approvals/**", async (route) => {
      sent.push(route.request().headers());
      await route.fulfill({
        status: 500,
        contentType: "application/problem+json",
        body: JSON.stringify({ code: "INTERNAL", error: { message: "Lỗi thử nghiệm" } }),
      });
    });
    await approve.dblclick();
    await expect(item.getByRole("alert")).toHaveText("Lỗi thử nghiệm");
    expect(sent).toHaveLength(1);
    expect(sent[0]!["x-csrf-token"]).toBeTruthy();
    expect(sent[0]!["idempotency-key"]).toBeTruthy();
    await expect(approve).toBeFocused();
    await expectAccessible(page);
    await page.unroute("**/api/app/approvals/**");

    for (let n = before; n > 0; n--) {
      await items.first().getByRole("button", { name: "Duyệt" }).click();
      await expect(items).toHaveCount(n - 1);
      await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toMatch(/^(LI|H1)$/);
    }
    await logout(page);
  });

  test("đơn đã được xử lý ở nơi khác (409): lỗi còn đọc được, focus ở nút; Tải lại dữ liệu thì đơn biến mất", async ({
    page,
    context,
  }) => {
    await sendOvertime(page, "2026-11-12");
    await login(page, "tl");
    await openPage(page, "/app/approvals");
    const items = overtimeItems(page);
    await expect(items.first()).toBeVisible(); // count() không chờ, mà danh sách được truyền dần
    const before = await items.count();
    expect(before).toBeGreaterThan(0);

    const other = await context.newPage();
    await openPage(other, "/app/approvals");
    await overtimeItems(other).first().getByRole("button", { name: "Duyệt" }).click();
    await expect(overtimeItems(other)).toHaveCount(before - 1);
    await other.close();

    const item = items.first();
    const approve = item.getByRole("button", { name: "Duyệt" });
    await approve.click();
    await expect(item.getByRole("alert")).toHaveText("Đơn đã được xử lý");
    await page.waitForLoadState("networkidle"); // tự tải lại (nếu có) đã xong mà lỗi vẫn phải còn
    await expect(item.getByRole("alert")).toHaveText("Đơn đã được xử lý");
    await expect(approve).toBeFocused();
    await expectAccessible(page);
    await item.getByRole("button", { name: "Tải lại dữ liệu" }).click();
    await expect(items).toHaveCount(before - 1);
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toMatch(/^(LI|H1)$/);
    await logout(page);
  });

  test("duyệt xong mà danh sách tải lại chậm: bấm lần nữa không gửi thêm, thông báo thành công còn nguyên", async ({
    page,
  }) => {
    await sendOvertime(page, "2026-11-13");
    await login(page, "tl");
    await openPage(page, "/app/approvals");
    const items = overtimeItems(page);
    await expect(items.first()).toBeVisible(); // count() không chờ, mà danh sách được truyền dần
    const before = await items.count();
    expect(before).toBeGreaterThan(0);
    let posts = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().includes("/api/app/approvals/")) posts++;
    });
    let release = () => {};
    const held = new Promise<void>((ok) => (release = ok));
    await page.route("**/app/approvals**", async (route) => {
      if (route.request().method() === "GET") await held;
      await route.continue();
    });
    const item = items.first();
    const approve = item.getByRole("button", { name: "Duyệt" });
    await approve.click();
    await expect(item.getByText("Đã duyệt đơn.")).toBeVisible();
    await expect(approve).toHaveAttribute("aria-disabled", "true");
    await approve.press("Enter");
    await expect(item.getByText("Đã duyệt đơn.")).toBeVisible();
    release();
    await expect(items).toHaveCount(before - 1);
    expect(posts).toBe(1);
    await logout(page);
  });
});
