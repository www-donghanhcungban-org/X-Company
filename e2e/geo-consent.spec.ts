import { expect, test } from "@playwright/test";
import { expectAccessible, expectNoHorizontalScroll, failOnCspViolation, login, openPage } from "./helpers";

failOnCspViolation();

// Khối đồng ý vị trí ở trang Cá nhân (SPEC-attendance S-AT-82). Bộ e2e chạy với cờ thu vị trí TẮT (mặc định): hiện đúng văn
// bản đồng ý, nói rõ chưa ghi vị trí và không mời đồng ý. Luồng cấp/rút khi cờ bật kiểm ở tests/http/geo-consent.test.ts.
test("S-AT-82 cờ tắt: trang Cá nhân hiện văn bản đồng ý, không có ô hay nút đồng ý", async ({ page }) => {
  await login(page, "nv");
  await openPage(page, "/app/me");
  const card = page.getByRole("region", { name: "Vị trí khi chấm công" });
  await expect(card.getByText("Công ty chưa bật ghi vị trí")).toBeVisible();
  await expect(card.getByText("Bạn chưa đồng ý.")).toBeVisible();
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  await expect(card.getByRole("button")).toHaveCount(0);
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
});
