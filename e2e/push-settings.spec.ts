import { expect, test, type Page } from "@playwright/test";
import { expectAccessible, expectNoHorizontalScroll, failOnCspViolation, login } from "./helpers";

failOnCspViolation();

/**
 * Trình duyệt e2e không nối được dịch vụ push thật: thay PushManager và quyền thông báo bằng bản giả giữ trạng thái qua lần tải lại; phần
 * API và CSDL là thật. `asked` đếm số lần trang xin quyền.
 */
async function fakePush(
  page: Page,
  permission: NotificationPermission = "granted",
  endpoint = `https://push.example.com/${test.info().project.name}-${Date.now()}`,
) {
  await page.addInitScript(
    ({ permission, endpoint }) => {
      const KEY = "fake-push";
      const w = window as unknown as { asked: number };
      w.asked = 0;
      const sub = () => ({
        endpoint: localStorage.getItem(KEY)!,
        toJSON: () => ({
          endpoint: localStorage.getItem(KEY)!,
          expirationTime: null,
          keys: {
            // Điểm mẫu công khai của RFC 8291 (khoá trình duyệt giả).
            p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
            auth: "A".repeat(22),
          },
        }),
        unsubscribe: () => {
          localStorage.removeItem(KEY);
          return Promise.resolve(true);
        },
      });
      PushManager.prototype.getSubscription = () =>
        Promise.resolve(localStorage.getItem(KEY) === null ? null : (sub() as never));
      PushManager.prototype.subscribe = (o) => {
        if (typeof o?.applicationServerKey !== "string" || o.applicationServerKey.length !== 87)
          return Promise.reject(new Error("thiếu khoá máy chủ"));
        localStorage.setItem(KEY, endpoint);
        return Promise.resolve(sub() as never);
      };
      Object.defineProperty(Notification, "permission", {
        get: () => (w.asked > 0 ? permission : "default"),
      });
      Notification.requestPermission = () => {
        w.asked++;
        return Promise.resolve(permission);
      };
    },
    { permission, endpoint },
  );
}
const asked = (page: Page) => page.evaluate(() => (window as unknown as { asked: number }).asked);

test.describe("thông báo đẩy ở trang cài đặt (D-005)", () => {
  test("S-PWA-09: chỉ xin quyền sau khi bấm; bật, tải lại vẫn bật, rồi tắt", async ({ page }) => {
    await fakePush(page);
    await login(page, "nv4");
    await page.goto("/app/cai-dat");
    const box = page.getByRole("region", { name: "Thông báo đẩy trên thiết bị này" });
    await expect(box.getByRole("status")).toHaveText("Chưa bật trên thiết bị này.");
    expect(await asked(page)).toBe(0);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expectAccessible(page);
      await expectNoHorizontalScroll(page);
    }

    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(box.getByRole("status")).toHaveText("Đang bật trên thiết bị này.");
    expect(await asked(page)).toBe(1);
    await expect(box.getByRole("button", { name: "Tắt thông báo đẩy" })).toBeFocused();

    // Mở lại ứng dụng: đăng ký được gắn sang phiên đang dùng, không bị huỷ.
    const refreshed = page.waitForResponse((r) => r.url().endsWith("/api/app/push-subscriptions"));
    await page.reload();
    expect(await (await refreshed).json()).toEqual({ subscribed: true });
    await expect(box.getByRole("status")).toHaveText("Đang bật trên thiết bị này.");

    await box.getByRole("button", { name: "Tắt thông báo đẩy" }).click();
    await expect(box.getByRole("status")).toHaveText("Chưa bật trên thiết bị này.");
    await expect(box.getByRole("alert")).toHaveCount(0);
  });

  test("người dùng chặn quyền → nói cách mở lại, không còn nút", async ({ page }) => {
    await fakePush(page, "denied");
    await login(page, "nv4");
    await page.goto("/app/cai-dat");
    const box = page.getByRole("region", { name: "Thông báo đẩy trên thiết bị này" });
    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(box.getByRole("status")).toContainText("Trình duyệt đang chặn thông báo");
    await expect(box.getByRole("button")).toHaveCount(0);
  });

  test("máy chủ từ chối → báo lỗi và huỷ đăng ký ở trình duyệt", async ({ page }) => {
    await fakePush(page, "granted", "https://db.internal/x"); // máy chủ không gọi tới tên miền nội bộ
    await login(page, "nv4");
    await page.goto("/app/cai-dat");
    const box = page.getByRole("region", { name: "Thông báo đẩy trên thiết bị này" });
    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(box.getByRole("alert")).toHaveText("Trình duyệt gửi đăng ký nhận thông báo không hợp lệ");
    expect(await page.evaluate(() => localStorage.getItem("fake-push"))).toBeNull();
  });

  test("máy chủ đã gỡ đăng ký → trang tự về 'chưa bật'; bấm Tắt khi trình duyệt không còn đăng ký thì không bật lại", async ({
    page,
  }) => {
    await fakePush(page);
    await login(page, "nv4");
    await page.goto("/app/cai-dat");
    const box = page.getByRole("region", { name: "Thông báo đẩy trên thiết bị này" });
    const status = box.getByRole("status");
    const held = () => page.evaluate(() => localStorage.getItem("fake-push"));
    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(status).toHaveText("Đang bật trên thiết bị này.");

    // Đăng ký mất giữa chừng (tab khác, trình duyệt thu hồi): "Tắt" vẫn phải là tắt.
    await page.evaluate(() => localStorage.removeItem("fake-push"));
    await box.getByRole("button", { name: "Tắt thông báo đẩy" }).click();
    await expect(status).toHaveText("Chưa bật trên thiết bị này.");
    expect(await held()).toBeNull();

    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(status).toHaveText("Đang bật trên thiết bị này.");
    // Lần mở sau máy chủ trả "không còn đăng ký", và chỉ trả lời khi trang đã hiện "đang bật".
    await page.route("**/api/app/push-subscriptions", async (route) => {
      await expect(status).toHaveText("Đang bật trên thiết bị này.");
      await route.fulfill({ json: { subscribed: false } });
    });
    await page.reload();
    await expect(status).toHaveText("Chưa bật trên thiết bị này.");
    await expect(box.getByRole("button", { name: "Bật thông báo đẩy" })).toBeVisible();
    expect(await held()).toBeNull();
  });

  test("S-PWA-09: đăng xuất khi phiên đã hết ở máy chủ (401) → trình duyệt cũng huỷ đăng ký", async ({
    page,
  }) => {
    await fakePush(page);
    await login(page, "nv4");
    await page.goto("/app/cai-dat");
    const box = page.getByRole("region", { name: "Thông báo đẩy trên thiết bị này" });
    await box.getByRole("button", { name: "Bật thông báo đẩy" }).click();
    await expect(box.getByRole("status")).toHaveText("Đang bật trên thiết bị này.");
    await page.route("**/api/app/auth/logout", async (route) => {
      await page.context().clearCookies();
      await route.fulfill({ status: 401, json: { code: "UNAUTHENTICATED", message: "hết phiên" } });
    });
    await page.goto("/app/me");
    await page.getByRole("button", { name: "Đăng xuất" }).click();
    await page.waitForURL("**/app/login**");
    expect(await page.evaluate(() => localStorage.getItem("fake-push"))).toBeNull();
  });
});
