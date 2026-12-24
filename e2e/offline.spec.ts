// Ngoại tuyến (SPEC-pwa S-PWA-05..08): chấm công từ trang tự đủ, báo tiến độ việc, thiết bị dùng chung, kho bị thu hồi.
// Tài khoản riêng nv7 (chấm công), nv8 (việc) — không giành trạng thái với spec khác.
import { expect, test, type Page } from "@playwright/test";
import http from "node:http";
import type { Socket } from "node:net";
import {
  enterTotp,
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
// Có ghi lần chấm/đổi trạng thái việc: chạy lại trên cùng dữ liệu sẽ đỏ vì dữ liệu đã đổi, không phải vì lỗi.
test.describe.configure({ retries: 0 });

const synced = (page: Page) => expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
/** Chờ service worker cài xong (precache trang ngoại tuyến) rồi mới ngắt mạng. */
const workerReady = (page: Page) => page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
/**
 * Trang ngoại tuyến tự về ứng dụng. Playwright nối mạng cho trang và cho service worker không cùng lúc, nên lần mở đầu có thể
 * còn rơi về trang ngoại tuyến; khi đó trang tự hỏi lại sau 5 giây (PROBE_MS) — chờ đủ cho nhịp ấy.
 */
const reopened = (page: Page) =>
  expect(page.getByRole("heading", { level: 1, name: "Hôm nay" })).toBeVisible({ timeout: 15_000 });
const databases = (page: Page) =>
  page.evaluate(async () => (await indexedDB.databases()).filter((d) => d.name?.startsWith("xc-")).length);

test("S-PWA-05: mở ứng dụng khi mất mạng vẫn vào ca được; có mạng thì tự về trang đang xem và gửi @smoke", async ({
  page,
  context,
}) => {
  await login(page, "nv7");
  await synced(page);
  await workerReady(page);
  await context.setOffline(true);
  await openPage(page, "/app/today");
  await expect(page.getByRole("heading", { name: "Bạn đang ngoại tuyến" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Chấm công cho Sáu" })).toBeVisible();
  await expect(page.getByText("Phan Văn")).toHaveCount(0); // chỉ tên gọi, không họ tên đầy đủ
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 320, height: 800 });
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
  await page.setViewportSize(viewport);

  const into = page.getByRole("button", { name: "Vào ca" });
  const result = page.locator("#ket-qua");
  await into.click();
  await expect(result).toHaveText(/^Vào ca lúc .+: đã lưu trên thiết bị, sẽ gửi khi có mạng\.$/);
  await expect(into).toBeFocused();
  await expect(page.getByText("1 thao tác đang chờ gửi.")).toBeVisible();
  await into.click(); // bấm nhầm hai lần
  await expect(result).toContainText("không lưu thêm lần nữa");
  await expect(page.getByText("1 thao tác đang chờ gửi.")).toBeVisible();
  await expectAccessible(page);
  // Đóng mở lại khi vẫn mất mạng: hàng chờ còn nguyên.
  await page.reload();
  await settled(page);
  await expect(page.getByText(/Lần chấm gần nhất trên thiết bị này: Vào ca/)).toBeVisible();
  await expect(page.getByText("1 thao tác đang chờ gửi.")).toBeVisible();

  await context.setOffline(false);
  await reopened(page);
  await synced(page);
  const recent = page.getByRole("list", { name: "Lần chấm gần đây" });
  await expect(recent.getByRole("listitem")).toHaveText([/Vào ca.*Đã xác nhận/]);
  await expect(page.getByRole("button", { name: "Ra ca" })).toBeEnabled();
  await logout(page);

  // Đã đăng xuất: trang ngoại tuyến không nhận chấm công, không còn tên người trước.
  await openPage(page, "/offline.html");
  await expect(page.getByText(/Chưa chấm công được ở đây/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Vào ca" })).toBeHidden();
  await expect(page.getByText("Sáu")).toHaveCount(0);
  expect(await databases(page)).toBe(0);
});

test("S-PWA-05: tab khác vừa đăng xuất → bấm trên trang ngoại tuyến không ghi gì", async ({ page }) => {
  await login(page, "nv7");
  await synced(page);
  const second = await page.context().newPage();
  await openPage(second, "/offline.html");
  await expect(second.getByRole("button", { name: "Ra ca" })).toBeVisible();
  await logout(page);
  await second.getByRole("button", { name: "Ra ca" }).click();
  await expect(second.getByText(/Chưa chấm công được ở đây/)).toBeVisible();
  expect(await databases(second)).toBe(0);
});

test("S-PWA-08: trình duyệt thu hồi IndexedDB khi còn bản chờ → cảnh báo số bản, bấm Đã hiểu thì thôi", async ({
  page,
  context,
}) => {
  await login(page, "nv7");
  await synced(page);
  await workerReady(page);
  await context.setOffline(true);
  await openPage(page, "/app/today");
  await page.getByRole("button", { name: "Ra ca" }).click();
  await expect(page.getByText("1 thao tác đang chờ gửi.")).toBeVisible();
  await page.evaluate(
    (name) =>
      new Promise<void>((resolve, reject) => {
        const r = indexedDB.deleteDatabase(name);
        r.onsuccess = () => resolve();
        r.onerror = () => reject(r.error!);
      }),
    `xc-${seed().users.nv7!.userId}`,
  );
  await page.reload();
  await settled(page);
  await expect(page.getByRole("alert")).toContainText("còn 1 thao tác chưa gửi");
  await context.setOffline(false);
  const warning = page.getByRole("alert").filter({ hasText: "còn 1 thao tác chưa gửi" });
  await reopened(page);
  await expect(warning).toBeVisible();
  await expectAccessible(page);
  await warning.getByRole("button", { name: "Đã hiểu" }).click();
  await expect(warning).toHaveCount(0);
  await page.reload();
  await settled(page);
  await synced(page);
  await expect(warning).toHaveCount(0);
  await logout(page);
});

/** Proxy trước máy chủ e2e, cắt/nối được: trình duyệt vẫn thấy "có mạng" (navigator.onLine) khi máy chủ không với tới. */
async function startCuttableProxy(port: number, origin: string) {
  const target = new URL(origin);
  let up = true;
  const sockets = new Set<Socket>();
  const drop = () => sockets.forEach((s) => s.destroy());
  const server = http.createServer((req, res) => {
    const headers = { ...req.headers, host: target.host };
    if (req.headers.origin) headers.origin = origin; // máy chủ chỉ nhận APP_ORIGIN
    // Đích cố định; chỉ lấy đường dẫn của yêu cầu (URL tuyệt đối không đổi được máy đích).
    const fwd = http.request(
      { hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers },
      (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      },
    );
    fwd.on("error", () => res.destroy());
    req.pipe(fwd);
  });
  server.on("connection", (s) => {
    s.on("error", () => undefined);
    if (!up) return void s.destroy();
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, resolve);
  });
  return {
    set(next: boolean) {
      up = next;
      if (!up) drop();
    },
    async close() {
      const closed = new Promise((r) => server.close(r));
      drop();
      await closed;
    },
  };
}

test.describe("máy chủ gián đoạn mà thiết bị vẫn báo có mạng", () => {
  test.use({ baseURL: "http://localhost:3101" });
  test("S-PWA-05: kết nối về không có sự kiện online → trang tự mở lại và gửi, không cần bấm", async ({
    page,
  }) => {
    const proxy = await startCuttableProxy(3101, "http://localhost:3100");
    try {
      await login(page, "nv7");
      await synced(page);
      await workerReady(page);
      proxy.set(false);
      await openPage(page, "/app/today");
      await page.getByRole("button", { name: "Ra ca" }).click();
      await expect(page.locator("#ket-qua")).toContainText("đã lưu trên thiết bị");
      expect(await page.evaluate(() => navigator.onLine)).toBe(true);
      // Hỏi mà chưa được thì đứng yên, nút chấm công còn đó.
      await page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/readyz"));
      await expect(page.getByRole("heading", { name: "Bạn đang ngoại tuyến" })).toBeVisible();
      // Sự kiện `online` tới khi máy chủ chưa với tới được: hỏi trước, không tải lại vô ích.
      await page.evaluate(() => {
        document.body.dataset.kept = "1";
      });
      const asked = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/readyz"));
      await page.evaluate(() => void window.dispatchEvent(new Event("online")));
      await asked;
      await expect(page.locator("body")).toHaveAttribute("data-kept", "1");
      proxy.set(true);
      await expect(page.getByRole("heading", { level: 1, name: "Hôm nay" })).toBeVisible({ timeout: 30_000 });
      await synced(page);
      await expect(page.getByRole("list", { name: "Lần chấm gần đây" })).toContainText("Ra ca");
      await logout(page);
    } finally {
      await proxy.close();
    }
  });
});

test.describe("mở bằng mã QR lúc máy chủ gián đoạn", () => {
  test.use({ baseURL: "http://localhost:3101" });
  test("S-PWA-05: URL có #qr= → kết nối về thì trang tải lại thật, còn nguyên mã", async ({ page }) => {
    const proxy = await startCuttableProxy(3101, "http://localhost:3100");
    try {
      await login(page, "nv7");
      await synced(page);
      await workerReady(page);
      proxy.set(false);
      await openPage(page, "/app/cham-qr#qr=THU.abc");
      await expect(page.getByRole("heading", { name: "Bạn đang ngoại tuyến" })).toBeVisible();
      proxy.set(true);
      await expect(page.locator(".qr-actions")).toBeVisible({ timeout: 30_000 });
      await expect(page).toHaveURL(/\/app\/cham-qr#qr=THU\.abc$/);
      await logout(page);
    } finally {
      await proxy.close();
    }
  });
});

test("S-PWA-06: báo tiến độ việc khi mất mạng → tự gửi; việc đã bị đổi trong lúc đó → báo rõ, không ghi đè", async ({
  page,
  context,
  browser,
}) => {
  const [first, second] = ["Kéo cáp trục đứng", "Đấu nối tủ phân phối"];
  await login(page, "nv8");
  await openPage(page, "/app/tasks");
  const row = (p: Page, title: string) => p.getByRole("listitem").filter({ hasText: title }).first();
  await synced(page);

  await context.setOffline(true);
  await row(page, first!).getByRole("button", { name: "Bắt đầu" }).click();
  await expect(row(page, first!).getByRole("status")).toHaveText(
    "Bắt đầu: đã lưu trên thiết bị, sẽ gửi khi có mạng",
  );
  await expect(row(page, first!)).toBeFocused();
  await expect(row(page, first!).getByRole("button")).toHaveCount(0);
  await expectAccessible(page);
  await context.setOffline(false);
  await expect(row(page, first!)).toContainText("Đang làm");
  await synced(page);

  await context.setOffline(true);
  await row(page, second!).getByRole("button", { name: "Bắt đầu" }).click();
  await expect(row(page, second!).getByRole("status")).toBeVisible();
  const other = await browser.newContext();
  const elsewhere = await other.newPage();
  await login(elsewhere, "nv8");
  await openPage(elsewhere, "/app/tasks");
  await row(elsewhere, second!).getByRole("button", { name: "Báo bị chặn" }).click();
  await elsewhere.getByRole("dialog").getByLabel("Lý do").fill("Chờ vật tư");
  await elsewhere.getByRole("dialog").getByRole("button", { name: "Báo bị chặn" }).click();
  await expect(row(elsewhere, second!)).toContainText("Bị chặn");
  await other.close();

  await context.setOffline(false);
  const card = page.getByRole("region", { name: "Đồng bộ" });
  const rejected = card.getByRole("listitem").filter({ hasText: second! });
  await expect(rejected).toContainText("Bị từ chối");
  await expect(rejected).toContainText(/người khác/);
  await expect(row(page, second!)).toContainText("Bị chặn");
  await expect(card.getByRole("link", { name: "Gửi đề nghị sửa công" })).toHaveCount(0);
  await expectAccessible(page);
  await rejected.getByRole("button", { name: "Đã hiểu" }).click();
  await expect(rejected).toHaveCount(0);
  await logout(page);
});

test("S-PWA-07: thiết bị dùng chung → không ghi gì xuống máy, không khai đã lưu; có mạng thì gửi", async ({
  page,
  context,
}) => {
  const s = seed();
  await openPage(page, "/app/login");
  await page.getByLabel("Email").fill(s.users.nv8!.email);
  await page.getByLabel("Mật khẩu").fill(s.password);
  await page.getByLabel("Đây là thiết bị dùng chung").check();
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page).toHaveURL(/\/app\/today$/);
  await synced(page);
  const session = (await context.cookies()).find((c) => c.name.endsWith("xc_session"))!;
  expect(session.expires).toBeLessThanOrEqual(Date.now() / 1000 + 8 * 3600 + 5);
  await workerReady(page);

  await context.setOffline(true);
  await page.getByRole("button", { name: "Vào ca" }).click();
  await expect(page.getByRole("status").first()).toContainText("Chưa gửi. Thiết bị dùng chung không lưu lại");
  await expect(page.getByText(/Chờ gửi:\s*1/)).toBeVisible();
  await expect.poll(() => databases(page)).toBe(0);
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  await context.setOffline(false);
  await synced(page);
  await expect(page.getByRole("list", { name: "Lần chấm gần đây" })).toContainText("Vào ca");

  await context.setOffline(true);
  await openPage(page, "/app/today");
  await expect(page.getByText(/Chưa chấm công được ở đây/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Vào ca" })).toBeHidden();
  await context.setOffline(false);
  await reopened(page);
  await logout(page);
});

test.describe("đăng nhập khi mã trang về chậm", () => {
  test.use({ serviceWorkers: "block" }); // page.route phải thấy mọi request
  test("S-PWA-07: tích ô thiết bị dùng chung trước khi trang hydrate xong vẫn được tính, cả ở bước mã", async ({
    page,
  }) => {
    const s = seed();
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    await page.route("**/_next/static/**/*.js", async (route) => {
      await held;
      await route.continue();
    });
    await page.goto("/app/login", { waitUntil: "commit" });
    const box = page.getByLabel("Đây là thiết bị dùng chung");
    await box.check();
    await page.getByLabel("Email").fill(s.users.exec!.email);
    await page.getByLabel("Mật khẩu").fill(s.password);
    release();
    await page.waitForLoadState("networkidle");
    await expect(box).toBeChecked();
    const sent = page.waitForRequest("**/api/app/auth/login");
    await page.getByRole("button", { name: "Đăng nhập" }).click();
    expect((await sent).postDataJSON()).toMatchObject({ shared: true });
    // Quay lại từ bước mã: lựa chọn còn nguyên và đi tiếp cùng mã xác thực.
    await page.getByRole("button", { name: "Quay lại đăng nhập" }).click();
    await expect(box).toBeChecked();
    await page.getByLabel("Mật khẩu").fill(s.password);
    await page.getByRole("button", { name: "Đăng nhập" }).click();
    await expect(page.getByRole("heading", { name: "Xác thực hai bước" })).toBeVisible();
    const code = page.waitForRequest("**/api/app/auth/mfa");
    await enterTotp(page, s.users.exec!.email);
    expect((await code).postDataJSON()).toMatchObject({ shared: true });
    await expect(page).toHaveURL(/\/app\/today$/);
    await synced(page);
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
    await logout(page);
  });
});

test("hướng dẫn cài: mở từ trang Cá nhân, phần của thiết bị đang dùng nằm đầu", async ({ page }) => {
  await login(page, "nv8");
  await openPage(page, "/app/me");
  await page.getByRole("link", { name: "Cài ứng dụng lên thiết bị" }).click();
  await expect(page).toHaveURL(/\/app\/cai-dat$/);
  const mine = test.info().project.name.startsWith("mobile") ? /Android/ : /Máy tính/;
  await expect(page.getByRole("heading", { level: 2 }).first()).toHaveText(mine);
  await expect(page.getByRole("heading", { level: 2 })).toHaveCount(5); // 3 loại thiết bị, dùng khi mất mạng, thông báo đẩy
  await expect(page.getByRole("heading", { level: 2 }).last()).toHaveText("Thông báo đẩy trên thiết bị này");
  await logout(page);
});
