import { expect, test } from "@playwright/test";
import {
  expectAccessible,
  failOnCspViolation,
  login,
  logout,
  openPage,
  ownClientIp,
  seed,
  settled,
} from "./helpers";

failOnCspViolation();

test.describe("website công khai (AT01)", () => {
  test("trang chủ, dịch vụ hiển thị nội dung đã duyệt; bản nháp 404; tiếp cận được @smoke", async ({
    page,
  }) => {
    await openPage(page, "/");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      "Giải pháp cơ điện cho công trình của bạn",
    );
    await expect(page.locator("strong", { hasText: "thiết kế, thi công và bảo trì" })).toBeVisible();
    await expectAccessible(page);
    // giao-dien-11: canonical và Open Graph tuyệt đối theo tên miền, có ở trang chủ lẫn trang Liên hệ.
    for (const path of ["/", "/lien-he"]) {
      await openPage(page, path);
      const url = new URL(path, page.url()).href.replace(/\/$/, "");
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", url);
      await expect(page.locator('meta[property="og:url"]')).toHaveAttribute("content", url);
      await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", /\S/);
    }
    await openPage(page, "/dich-vu");
    await expect(page.getByRole("link", { name: "Tư vấn thiết kế" })).toBeVisible();
    await expectAccessible(page);
    await expect(page.getByText("Bản nháp chưa duyệt")).toHaveCount(0);
    const draft = await page.goto("/dich-vu/dich-vu-nhap");
    expect(draft?.status()).toBe(404);
    const sitemap = await (await page.request.get("/sitemap.xml")).text();
    expect(sitemap).toContain("/dich-vu/tu-van-thiet-ke");
    expect(sitemap).not.toContain("dich-vu-nhap");
  });

  test("gửi liên hệ → nhận mã hồ sơ; header bảo mật có CSP nonce @smoke", async ({ page }) => {
    // Đồng hồ giả (FE-TEST-003): tua qua ngưỡng chống điền tự động 3 s thay vì chờ thật.
    await page.clock.install();
    await page.setExtraHTTPHeaders(ownClientIp());
    const res = await page.goto("/lien-he");
    expect(res?.headers()["content-security-policy"]).toMatch(/script-src 'self' 'nonce-/);
    expect(res?.headers()["x-frame-options"]).toBe("DENY");
    await page.getByLabel("Họ tên (bắt buộc)").fill("Khách E2E");
    await page.getByLabel("Email").fill("khach@e2e.test");
    await page.getByLabel("Nhu cầu (bắt buộc)").fill("Cần báo giá hệ thống điện nhẹ");
    await page.getByRole("checkbox").check();
    await page.clock.fastForward(3100);
    await page.getByRole("button", { name: "Gửi yêu cầu" }).click();
    await expect(page.getByRole("status")).toContainText(/Mã yêu cầu: YC-\d{8}-\d{4}/);
    await expect(page.getByRole("status")).toBeFocused(); // giao-dien-12: form biến mất → focus vào lời cảm ơn, không về <body>
    await expectAccessible(page);
  });
});

test.describe("biểu mẫu: lỗi theo từng ô (FE-FORM-001/002)", () => {
  test("liên hệ: gửi rỗng → không gọi server; ô lỗi có aria-invalid + aria-describedby trỏ tới thông điệp", async ({
    page,
  }) => {
    let posted = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/public/inquiries")) posted += 1;
    });
    await openPage(page, "/lien-he");
    await page.getByRole("button", { name: "Gửi yêu cầu" }).click();
    for (const label of ["Họ tên (bắt buộc)", "Nhu cầu (bắt buộc)"]) {
      const field = page.getByLabel(label);
      await expect(field).toHaveAttribute("aria-invalid", "true");
      const id = await field.getAttribute("aria-describedby");
      await expect(page.locator(`[id="${id}"]`)).not.toBeEmpty();
    }
    await expect(page.locator(".form-error")).toContainText("Vui lòng kiểm tra");
    expect(posted).toBe(0);
    await expectAccessible(page);
  });
});

test.describe("ứng dụng nội bộ", () => {
  test("chưa đăng nhập → /app/login; trang đăng nhập tiếp cận được @smoke", async ({ page }) => {
    await openPage(page, "/app/today");
    await expect(page).toHaveURL(/\/app\/login$/);
    await expectAccessible(page);
    const manifest = await (await page.request.get("/manifest.webmanifest")).json();
    expect(manifest.start_url).toBe("/app/today");
  });

  test("AT03/AT05: vào ca trực tuyến được xác nhận; ra ca khi mất mạng lưu trên thiết bị rồi tự đồng bộ @smoke", async ({
    page,
    context,
  }) => {
    await login(page, "nv");
    await expectAccessible(page);
    await page.getByRole("button", { name: "Vào ca" }).click();
    await expect(page.getByRole("status").first()).toContainText("Vào ca: Đã được xác nhận");
    // AUD-A11Y-002: nút Vào ca vô hiệu trong lúc gửi → xong, focus ở nút Ra ca (không rơi về <body>).
    await expect(page.getByRole("button", { name: "Ra ca" })).toBeFocused();
    await page.reload();
    await settled(page);
    await context.setOffline(true);
    await page.getByRole("button", { name: "Ra ca" }).click();
    await expect(page.getByRole("status").first()).toContainText("Đã lưu trên thiết bị");
    await context.setOffline(false);
    await openPage(page, "/app/me");
    await page.getByRole("button", { name: "Đồng bộ" }).click();
    await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    await expectAccessible(page);
    await openPage(page, "/app/attendance");
    await expect(page.getByText("Ra ca").first()).toBeVisible();
    await expectAccessible(page);
    await logout(page);
  });

  test("giao-dien-2, -6: vào ca rồi ra ca đều khi mất mạng; có mạng lại tự gửi ngay ở Hôm nay, đúng 2 lần chấm @smoke", async ({
    page,
    context,
  }) => {
    await login(page, "nv3");
    await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    await context.setOffline(true);
    await page.getByRole("button", { name: "Vào ca" }).click();
    // giao-dien-10: lý do bằng tiếng Việt, không phải "Failed to fetch".
    await expect(page.getByRole("status").first()).toHaveText(
      "Vào ca: Đã lưu trên thiết bị — sẽ gửi khi có mạng (Mất kết nối)",
    );
    await expect(page.getByRole("button", { name: "Ra ca" })).toBeFocused();
    await page.getByRole("button", { name: "Ra ca" }).click();
    await expect(page.getByRole("status").first()).toContainText("Ra ca: Đã lưu trên thiết bị");
    await expect(page.getByRole("button", { name: "Vào ca" })).toBeEnabled();
    await expect(page.getByText(/Chờ gửi:\s*2/)).toBeVisible();
    // Có mạng lại: không bấm Đồng bộ, không vào màn Cá nhân.
    await context.setOffline(false);
    await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    await expect(page.getByText(/Gửi gần nhất:/)).toBeVisible();
    const recent = page.getByRole("list", { name: "Lần chấm gần đây" });
    await expect(recent.getByRole("listitem")).toHaveText([/Vào ca/, /Ra ca/]);
    await expectAccessible(page);
    await logout(page);
  });

  test("giao-dien-2: bản chờ còn lại từ lần trước được gửi khi mở app ở Hôm nay", async ({
    page,
    context,
  }) => {
    await login(page, "nv4");
    await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    await context.setOffline(true);
    await page.getByRole("button", { name: "Vào ca" }).click();
    await expect(page.getByText(/Chờ gửi:\s*1/)).toBeVisible();
    // Đóng tab khi còn mất mạng → trang này không bao giờ nhận sự kiện `online`.
    const next = await context.newPage();
    await page.close();
    await context.setOffline(false);
    await openPage(next, "/app/today");
    await expect(next.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    // Ra ca để trả nv4 về trạng thái ban đầu: e2e/pages.spec.ts dùng cùng người này và cần nút Vào ca.
    await next.getByRole("button", { name: "Ra ca" }).click();
    await expect(next.getByRole("status").first()).toContainText("Ra ca: Đã được xác nhận");
    await logout(next);
  });

  test.describe("giao-dien-6: lượt đồng bộ nền chậm", () => {
    // Giữ phản hồi bằng page.route: SW đã giành trang thì route bị trượt (check:tests bắt buộc). Có ghi lần chấm → không thử lại.
    test.use({ serviceWorkers: "block" });
    test.describe.configure({ retries: 0 });

    test("bản Vào ca đã tới hạn đang gửi → nút là Ra ca ngay; bấm thì báo đã lưu trước khi có kết quả", async ({
      page,
      context,
    }) => {
      await login(page, "nv3");
      await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
      await context.setOffline(true);
      await page.getByRole("button", { name: "Vào ca" }).click();
      await expect(page.getByText(/Chờ gửi:\s*1/)).toBeVisible();
      const retryAt = Date.now() + 1500; // lần thử đầu hỏng → tới hạn lại sau tối đa 1 giây
      const next = await context.newPage();
      await page.close();
      await expect.poll(() => Date.now() > retryAt).toBe(true);
      await context.setOffline(false);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      await next.route("**/api/app/sync", async (route) => {
        await held;
        await route.continue();
      });
      const sending = next.waitForRequest("**/api/app/sync");
      await openPage(next, "/app/today");
      await sending;
      const out = next.getByRole("button", { name: "Ra ca" });
      await expect(out).toBeEnabled();
      await expect(next.getByText(/Chờ gửi:\s*1/)).toBeVisible();
      await out.click();
      await expect(next.getByRole("status").first()).toHaveText("Ra ca: Đã lưu trên thiết bị — đang gửi…");
      release();
      await expect(next.getByRole("status").first()).toHaveText("Ra ca: Đã được xác nhận");
      await expect(next.getByText(/Chờ gửi:\s*0/)).toBeVisible();
      const recent = next.getByRole("list", { name: "Lần chấm gần đây" });
      await expect(recent.getByRole("listitem")).toHaveText([/Vào ca/, /Ra ca/, /Vào ca/, /Ra ca/]);
      await logout(next);
    });
  });

  test("giao-dien-1 (S-PWA-02): đăng xuất rồi bấm Back không thấy trang của người trước, kể cả khi người khác đã đăng nhập @smoke", async ({
    page,
  }) => {
    const ofA = page.getByText("Lắp đặt tủ điện tầng 3");
    const nav = page.getByRole("navigation", { name: "Điều hướng ứng dụng" });
    await login(page, "nv");
    // Đi bằng liên kết (điều hướng phía client) để Router Cache giữ trang của A.
    await nav.getByRole("link", { name: "Công việc" }).click();
    await expect(ofA).toBeVisible();
    await nav.getByRole("link", { name: "Cá nhân" }).click();
    await page.getByRole("button", { name: "Đăng xuất" }).click();
    await expect(page).toHaveURL(/\/app\/login$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/app\/login$/);
    await expect(ofA).toHaveCount(0);
    await expect(page.getByText("Nguyễn Văn Nhân")).toHaveCount(0);
    // B đăng nhập ngay trên trang này (không tải lại) rồi Back.
    const s = seed();
    await page.getByLabel("Email").fill(s.users.nv2!.email);
    await page.getByLabel("Mật khẩu").fill(s.password);
    await page.getByRole("button", { name: "Đăng nhập" }).click();
    await expect(page.getByText("Lê Thị Hai")).toBeVisible();
    await page.goBack();
    await expect(page.getByText("Lê Thị Hai").or(page.getByLabel("Mật khẩu"))).toBeVisible();
    await expect(ofA).toHaveCount(0);
    await logout(page);
  });

  test("giao-dien-5: đăng xuất khi mất mạng → báo chưa đăng xuất, nút dùng lại được; có mạng thì đăng xuất thật @smoke", async ({
    page,
    context,
  }) => {
    await login(page, "nv2");
    await openPage(page, "/app/me");
    await expect(page.getByText(/Chờ gửi:\s*0/)).toBeVisible();
    const button = page.getByRole("button", { name: "Đăng xuất" });
    await context.setOffline(true);
    await button.click();
    await expect(page.getByRole("status").filter({ hasText: "Chưa đăng xuất được" })).toBeVisible();
    await expect(button).toBeFocused();
    await expect(page).toHaveURL(/\/app\/me$/);
    await context.setOffline(false);
    await button.click();
    await expect(page).toHaveURL(/\/app\/login$/);
    // Clear-Site-Data của máy chủ xoá mọi Cache Storage trên thiết bị (kể cả precache tĩnh, nạp lại ở lần mở app kế tiếp).
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
    await openPage(page, "/app/today");
    await expect(page).toHaveURL(/\/app\/login$/);
  });

  test("giao-dien-4: trình duyệt chặn IndexedDB → chấm công báo lỗi rõ, đăng xuất vẫn được", async ({
    page,
    context,
  }) => {
    await page.addInitScript(() => {
      IDBFactory.prototype.open = () => {
        throw new DOMException("denied", "SecurityError");
      };
    });
    await login(page, "nv2");
    await expect(page.getByRole("alert").filter({ hasText: "chặn lưu dữ liệu" })).toBeVisible();
    await context.setOffline(true);
    await page.getByRole("button", { name: "Vào ca" }).click();
    await expect(page.getByRole("status").first()).toContainText("chặn lưu dữ liệu");
    await expect(page.getByRole("button", { name: "Vào ca" })).toBeEnabled();
    await context.setOffline(false);
    await openPage(page, "/app/me");
    await page.getByRole("button", { name: "Đăng xuất" }).click();
    const dialog = page.getByRole("dialog", { name: "Xoá thao tác chưa gửi và đăng xuất?" });
    await expect(dialog).toContainText("chặn lưu dữ liệu");
    await dialog.getByRole("button", { name: "Xoá và đăng xuất" }).click();
    await expect(page).toHaveURL(/\/app\/login$/);
  });

  test("AUD-A11Y-008: mất mạng → dải 'Đang ngoại tuyến' (role=status); tải lại khi ngoại tuyến cũng có dải @smoke", async ({
    page,
    context,
  }) => {
    await login(page, "nv");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await expect(page.getByRole("status").filter({ hasText: "Đang ngoại tuyến" })).toHaveCount(0);
    await context.setOffline(true);
    await expect(page.getByRole("status").filter({ hasText: "Đang ngoại tuyến" })).toBeVisible();
    // AUD-A11Y-011: dải cố định không che thanh trên (kể cả 320 px) và trang vẫn 0 vi phạm axe khi dải hiện.
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const banner = await page.locator(".net-banner").boundingBox();
      const top = await page.locator(".app-top").boundingBox();
      expect(banner && top && banner.y + banner.height <= top.y + 0.5).toBe(true);
    }
    await expectAccessible(page);
    await context.setOffline(false);
    await expect(page.getByRole("status").filter({ hasText: "Đang ngoại tuyến" })).toHaveCount(0);
    await context.setOffline(true);
    await page.reload();
    await settled(page);
    // Trang /app/** là no-store nên SW trả /offline.html (có dải trạng thái riêng), không phải bản lưu của trang.
    await expect(page.getByRole("heading", { name: "Bạn đang ngoại tuyến" })).toBeVisible();
    await expect(page.locator("main")).toHaveCSS("max-width", "640px"); // offline.css đã precache và áp dụng
    await expect(page.getByRole("status").filter({ hasText: "Đang ngoại tuyến" })).toBeVisible();
    await context.setOffline(false);
    // Trang ngoại tuyến tự mở lại ứng dụng (S-PWA-05); tự điều hướng ở đây sẽ đụng với lần mở đó.
    await expect(page.getByRole("heading", { level: 1, name: "Hôm nay" })).toBeVisible({ timeout: 15_000 });
    await logout(page);
  });

  test.describe("nghiệm thu (mock 409 lúc bắt đầu)", () => {
    // Đổi trạng thái seed (AUD-TEST-003): lần thử lại trên cùng seed sẽ đỏ vì dữ liệu đã đổi, không phải vì lỗi — không thử lại;
    // flake phải hiện đỏ và được sửa tận gốc.
    test.describe.configure({ retries: 0 });
    // Mock bằng page.route: SW đã giành trang thì request đi qua SW, mock bị trượt (check:tests bắt buộc).
    test.use({ serviceWorkers: "block" });

    test("AT09: nhân viên làm và gửi nghiệm thu; trưởng nhóm nghiệm thu @smoke", async ({ page }) => {
      await login(page, "nv");
      await openPage(page, "/app/tasks");
      const item = page.getByRole("listitem").filter({ hasText: "Lắp đặt tủ điện tầng 3" });
      // AUD-CODE-010: thao tác "thành công" nhưng làm mới không đổi trạng thái (mock 200, server không đổi gì) → cờ focus
      // được hạ, focus về nút vừa bấm thay vì rơi về <body> và chờ giật ở lần đổi sau.
      await page.route(
        "**/api/app/tasks/*/start",
        (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
        { times: 1 },
      );
      // Chờ đúng phản hồi mock và nút bật lại trước khi đăng ký route kế (route đăng ký sau được ưu tiên: đăng ký sớm thì
      // request của cú bấm này rơi vào route 409).
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/start") && r.status() === 200),
        item.getByRole("button", { name: "Bắt đầu" }).click(),
      ]);
      await expect(item.getByRole("button", { name: "Bắt đầu" })).toBeEnabled();
      await expect(item.getByRole("button", { name: "Bắt đầu" })).toBeFocused();
      // Thao tác thất bại → focus về nút vừa bấm, không rơi về <body> (review PR #50).
      await page.route(
        "**/api/app/tasks/*/start",
        (route) =>
          route.fulfill({
            status: 409,
            contentType: "application/problem+json",
            body: JSON.stringify({ status: 409, code: "CONFLICT", title: "Xung đột", detail: "Thử lại" }),
          }),
        { times: 1 },
      );
      await item.getByRole("button", { name: "Bắt đầu" }).click();
      await expect(item.getByRole("alert")).toBeVisible();
      await expect(item.getByRole("button", { name: "Bắt đầu" })).toBeFocused();
      // giao-dien-9: xung đột phiên bản → tự tải dữ liệu mới và nói rõ; lần sau thành công thì lỗi cũ biến mất.
      await page.route(
        "**/api/app/tasks/*/start",
        (route) =>
          route.fulfill({
            status: 409,
            contentType: "application/problem+json",
            body: JSON.stringify({ status: 409, code: "VERSION_CONFLICT", error: { message: "cũ" } }),
          }),
        { times: 1 },
      );
      const refreshed = page.waitForRequest((q) => q.url().includes("/app/tasks") && "rsc" in q.headers());
      await item.getByRole("button", { name: "Bắt đầu" }).click();
      await refreshed;
      await expect(item.getByRole("alert")).toContainText("Đã tải dữ liệu mới");
      await item.getByRole("button", { name: "Bắt đầu" }).click();
      await expect(item.getByRole("button", { name: "Gửi nghiệm thu" })).toBeVisible();
      await expect(item.getByRole("alert")).toHaveCount(0);
      // AUD-A11Y-002: báo bị chặn rồi tiếp tục → mỗi lần bộ nút đổi, focus ở KHỐI của việc (không rơi về <body>, và không đặt lên
      // nút thao tác: Enter lần nữa không được vô tình "Gửi nghiệm thu" — review PR #50).
      await item.getByRole("button", { name: "Báo bị chặn" }).click();
      const blockDialog = page.getByRole("dialog", { name: "Báo việc bị chặn?" });
      await blockDialog.getByLabel("Lý do").fill("Chờ vật tư về");
      await blockDialog.getByRole("button", { name: "Báo bị chặn" }).click();
      await expect(item.getByRole("button", { name: "Tiếp tục" })).toBeVisible();
      await expect(item).toBeFocused();
      await item.getByRole("button", { name: "Tiếp tục" }).click();
      await expect(item.getByRole("button", { name: "Gửi nghiệm thu" })).toBeVisible();
      await expect(item).toBeFocused();
      await page.keyboard.press("Enter"); // focus ở khối việc, không phải nút → không gửi nghiệm thu
      await expect(item.getByRole("button", { name: "Gửi nghiệm thu" })).toBeEnabled();
      await expect(item).not.toContainText("Chờ nghiệm thu");
      await item.getByRole("button", { name: "Gửi nghiệm thu" }).click();
      // Người làm vẫn thấy việc, ở trạng thái chờ nghiệm thu, không còn nút thao tác.
      await expect(item).toContainText("Chờ nghiệm thu");
      await expect(item.getByRole("button")).toHaveCount(0);
      await expectAccessible(page);
      await logout(page);
      await login(page, "tl");
      await openPage(page, "/app/tasks");
      const r = page.getByRole("listitem").filter({ hasText: "Lắp đặt tủ điện tầng 3" });
      await expect(r).toContainText("bạn nghiệm thu");
      await r.getByRole("button", { name: "Nghiệm thu" }).click();
      // UX-STATE-008: hộp thoại nêu tên việc; Esc đóng mà không nghiệm thu; nút ghi đúng động từ.
      const dialog = page.getByRole("dialog", { name: "Nghiệm thu việc?" });
      await expect(dialog).toContainText("Lắp đặt tủ điện tầng 3");
      await expectAccessible(page);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(r).toBeVisible();
      await r.getByRole("button", { name: "Nghiệm thu" }).click();
      await dialog.getByRole("button", { name: "Nghiệm thu việc" }).click();
      await expect(page.getByText("Lắp đặt tủ điện tầng 3")).toHaveCount(0);
      await expectAccessible(page);
      await logout(page);
    });
  });

  test.describe("lỗi server không kèm fields (AUD-A11Y-009)", () => {
    // page.route cần chặn service worker (check:tests).
    test.use({ serviceWorkers: "block" });

    test("AUD-A11Y-009: lỗi server không kèm fields → focus về khối thông báo của form, không rơi về body", async ({
      page,
    }) => {
      await login(page, "nv2");
      await openPage(page, "/app/attendance");
      await page.route("**/api/app/adjustments", (route) =>
        route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          body: JSON.stringify({ title: "Lỗi máy chủ", status: 500 }),
        }),
      );
      const adj = page
        .locator("form")
        .filter({ has: page.getByRole("heading", { name: "Đề nghị sửa công (quên chấm)" }) });
      await adj.getByLabel("Ngày").fill("2026-10-02");
      await adj.getByLabel("Giờ").fill("17:00");
      await adj.getByLabel("Lý do (bắt buộc)").fill("Quên bấm ra ca, có tổ trưởng xác nhận");
      await adj.getByRole("button", { name: "Gửi đề nghị" }).click();
      await expect(adj.getByRole("status")).not.toBeEmpty();
      await expect(adj.getByRole("status")).toBeFocused();
    });
  });

  test("AT06/AT07: đề nghị sửa công và đơn nghỉ → trưởng nhóm thấy trong hộp duyệt, duyệt và từ chối có lý do @smoke", async ({
    page,
  }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    const adj = page
      .locator("form")
      .filter({ has: page.getByRole("heading", { name: "Đề nghị sửa công (quên chấm)" }) });
    await adj.getByLabel("Ngày").fill("2026-10-01");
    await adj.getByLabel("Giờ").fill("17:00");
    await adj.getByLabel("Lý do (bắt buộc)").fill("Quên bấm ra ca, có tổ trưởng xác nhận");
    await adj.getByRole("button", { name: "Gửi đề nghị" }).click();
    await expect(adj.getByRole("status")).toContainText("Đã gửi đơn");
    // AUD-A11Y-009: nút gửi bị vô hiệu lúc gửi → focus phải về khối thông báo của form, không rơi về <body>.
    await expect(adj.getByRole("status")).toBeFocused();
    await expectAccessible(page);
    const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
    await leave.getByLabel("Ngày (bắt buộc)").fill("2026-12-01");
    await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
    await expect(leave.getByRole("status")).toContainText("Đã gửi đơn");
    await logout(page);
    await login(page, "tl");
    await openPage(page, "/app/approvals");
    await expectAccessible(page);
    const adjItem = page.getByRole("listitem").filter({ hasText: "Sửa công" });
    await adjItem.getByRole("button", { name: "Duyệt" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Sửa công" })).toHaveCount(0);
    const leaveItem = page.getByRole("listitem").filter({ hasText: "Nghỉ phép" });
    // AUD-A11Y-002: mục đã xử lý biến mất → focus sang mục kế (chính mục, không phải nút Duyệt của nó: Enter lần nữa
    // không được duyệt luôn đơn kế mà không xác nhận — review PR #50), không rơi về <body>.
    await expect(leaveItem).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(leaveItem.getByRole("button", { name: "Duyệt" })).toBeEnabled();
    await expect(leaveItem).toBeVisible();
    await leaveItem.getByRole("button", { name: "Từ chối" }).click();
    // UX-STATE-008 + FE-FORM-002: hộp thoại nêu đối tượng; Esc = huỷ (đơn còn nguyên); lý do bắt buộc.
    const dialog = page.getByRole("dialog", { name: "Từ chối đơn?" });
    await expect(dialog).toContainText("Nghỉ phép của Lê Thị Hai");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(leaveItem).toBeVisible();
    await leaveItem.getByRole("button", { name: "Từ chối" }).click();
    await dialog.getByRole("button", { name: "Từ chối đơn" }).click();
    const reason = dialog.getByLabel("Lý do từ chối");
    await expect(reason).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByText("Vui lòng nhập lý do.")).toBeVisible();
    await reason.fill("Trùng lịch kiểm tra công trình");
    await dialog.getByRole("button", { name: "Từ chối đơn" }).click();
    await expect(page.getByText("Không có đơn chờ bạn duyệt.")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused(); // hết mục → về tiêu đề trang
    await expectAccessible(page);
    await logout(page);
  });

  test("giao-dien-9: duyệt đơn đã bị từ chối ở tab khác → lỗi hiện ngay tại đơn đó, tải lại thì đơn biến mất", async ({
    page,
    context,
  }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
    await leave.getByLabel("Ngày (bắt buộc)").fill("2026-12-03");
    await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
    await expect(leave.getByRole("status")).toContainText("Đã gửi đơn");
    await logout(page);
    await login(page, "tl");
    await openPage(page, "/app/approvals");
    const other = await context.newPage();
    await openPage(other, "/app/approvals");
    const itemOf = (p: typeof page) => p.getByRole("listitem").filter({ hasText: "Nghỉ phép" });
    await itemOf(other).getByRole("button", { name: "Từ chối" }).click();
    const dialog = other.getByRole("dialog", { name: "Từ chối đơn?" });
    await dialog.getByLabel("Lý do từ chối").fill("Trùng lịch nghiệm thu");
    await dialog.getByRole("button", { name: "Từ chối đơn" }).click();
    await expect(itemOf(other)).toHaveCount(0);
    await itemOf(page).getByRole("button", { name: "Duyệt" }).click();
    await expect(itemOf(page).getByRole("alert")).toHaveText("Đơn đã được xử lý");
    await itemOf(page).getByRole("button", { name: "Tải lại dữ liệu" }).click();
    await expect(itemOf(page)).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await expectAccessible(page);
    await other.close();
    await logout(page);
  });

  test("UX-STATE-006: bấm đúp nút gửi đơn → chỉ 1 request, request có Idempotency-Key", async ({ page }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    const sent: { key: string | undefined }[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/app/ot-requests"))
        sent.push({ key: r.headers()["idempotency-key"] });
    });
    const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
    await ot.getByLabel("Ngày").fill("2026-12-05");
    await ot.getByLabel("Lý do").fill("Hoàn thiện hạng mục gấp");
    await ot.getByRole("checkbox").check();
    await ot.getByRole("button", { name: "Gửi đơn OT" }).dblclick();
    await expect(ot.getByRole("status")).toContainText("Đã gửi đơn");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toMatch(/^[0-9a-f-]{16,}$/);
  });

  test("AT12: đăng xuất rồi người khác đăng nhập cùng trình duyệt không thấy dữ liệu người trước @smoke", async ({
    page,
  }) => {
    await login(page, "nv");
    await expect(page.getByText("Nguyễn Văn Nhân")).toBeVisible();
    await logout(page);
    const back = await page.goto("/app/today");
    await expect(page).toHaveURL(/\/app\/login$/);
    expect(back?.status()).toBe(200);
    await login(page, "nv2");
    await expect(page.getByText("Lê Thị Hai")).toBeVisible();
    await expect(page.getByText("Nguyễn Văn Nhân")).toHaveCount(0);
    await expectAccessible(page);
    const dbs = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
    // Chỉ còn tối đa DB của người đang đăng nhập (DB của người trước đã bị xoá).
    expect(dbs.filter((n) => n?.startsWith("xc-")).length).toBeLessThanOrEqual(1);
    await logout(page);
  });
});

test.describe("lỗi máy chủ (UX-STATE-005)", () => {
  // Service worker xử lý fetch nên page.route không thấy request; chặn để mock được phản hồi 500.
  test.use({ serviceWorkers: "block" });

  test("UX-STATE-005: API trả 500 → thông báo không lộ chi tiết; gửi lại (cùng Idempotency-Key) thành công", async ({
    page,
  }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    const keys: (string | undefined)[] = [];
    let calls = 0;
    await page.route("**/api/app/ot-requests", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 500,
          contentType: "application/problem+json",
          body: JSON.stringify({ error: { message: "Lỗi hệ thống, vui lòng thử lại" } }),
        });
      } else await route.continue();
    });
    const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
    await ot.getByLabel("Ngày").fill("2026-12-07");
    await ot.getByLabel("Lý do").fill("Hoàn thiện hạng mục gấp");
    await ot.getByRole("checkbox").check();
    await ot.getByRole("button", { name: "Gửi đơn OT" }).click();
    const status = ot.getByRole("status");
    await expect(status).toContainText("Lỗi hệ thống");
    await expect(status).not.toContainText(/(Error:|at .*\.js|SELECT|Exception|TypeError)/);
    await ot.getByRole("button", { name: "Gửi đơn OT" }).click();
    await expect(status).toContainText("Đã gửi đơn");
    expect(keys[1]).toBe(keys[0]);
    await logout(page);
  });
});

test.describe("focus và thông báo sau thao tác bất đồng bộ (AUD-A11Y-003..005)", () => {
  test("A11Y-003: gửi form nghỉ rỗng nhiều lần → ô ngày đầu tiên luôn nhận focus", async ({ page }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
    for (let i = 0; i < 4; i++) {
      await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
      await expect(leave.getByLabel("Ngày (bắt buộc)")).toBeFocused();
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    }
    await logout(page);
  });

  test.describe("ở 320 px", () => {
    // Trễ phản hồi bằng page.route: chặn SW để request không đi vòng qua SW (check:tests bắt buộc).
    test.use({ viewport: { width: 320, height: 800 }, serviceWorkers: "block" });

    test("A11Y-004: thông báo nằm cạnh form vừa gửi, trong khung nhìn; form khác không bị khoá", async ({
      page,
    }) => {
      await login(page, "nv2");
      await openPage(page, "/app/attendance");
      const adj = page
        .locator("form")
        .filter({ has: page.getByRole("heading", { name: "Đề nghị sửa công (quên chấm)" }) });
      const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
      // Trễ phản hồi để thấy form kia KHÔNG bị khoá trong lúc form này đang gửi.
      await page.route("**/api/app/adjustments", async (route) => {
        await new Promise((r) => setTimeout(r, 800));
        await route.continue();
      });
      await adj.getByLabel("Ngày").fill("2026-10-02");
      await adj.getByLabel("Giờ").fill("17:00");
      await adj.getByLabel("Lý do (bắt buộc)").fill("Quên bấm ra ca, có tổ trưởng xác nhận");
      await adj.getByRole("button", { name: "Gửi đề nghị" }).click();
      await expect(adj.getByRole("button", { name: /Gửi đề nghị/ })).toBeDisabled();
      await expect(ot.getByRole("button", { name: "Gửi đơn OT" })).toBeEnabled();
      await expect(adj.getByRole("status")).toContainText("Đã gửi đơn");
      await expect(adj.getByRole("status")).toBeInViewport();
      await expect(ot.getByRole("status")).toBeEmpty();
      await logout(page);
    });
  });

  test("A11Y-005: mọi ô bắt buộc của form đơn có '(bắt buộc)' trong nhãn", async ({ page }) => {
    await login(page, "nv2");
    await openPage(page, "/app/attendance");
    await expect(page.getByRole("heading", { name: "Xin nghỉ" })).toBeVisible();
    const bad = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLInputElement>("main [required]")]
        .filter((el) => !/\(bắt buộc\)/.test([...(el.labels ?? [])].map((l) => l.textContent).join(" ")))
        .map((el) => el.name),
    );
    expect(bad).toEqual([]);
    expect(await page.locator("main [required]").count()).toBeGreaterThanOrEqual(8);
    await logout(page);
  });
});
