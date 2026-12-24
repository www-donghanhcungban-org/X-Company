import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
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

// CMS, hộp tiếp nhận, quyền dữ liệu, kho lỗi (day-du-7, day-du-8, day-du-12): luồng ghi chính trong trình duyệt ở 320 px, kèm axe ở các
// trang chi tiết (trang danh sách đã có ở byRole của pages.spec.ts).
const NARROW = { width: 320, height: 800 };

async function checkHere(page: Page) {
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
}

/** Bấm nút rồi xác nhận trong hộp thoại; `reason` = điền ô lý do bắt buộc. */
async function confirm(page: Page, scope: Page | Locator, button: string, reason?: string) {
  await scope.getByRole("button", { name: button, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if (reason) await dialog.getByRole("textbox").fill(reason);
  await dialog.getByRole("button", { name: button, exact: true }).click();
}

// @desktop: website công khai thuộc công ty desktop của seed.
test.describe("CMS @desktop", () => {
  test.use({ viewport: NARROW });

  test("biên tập viên soạn và xem trước, người khác duyệt và xuất bản, khách đọc được; gỡ thì 404", async ({
    page,
  }) => {
    const slug = `thong-bao-${randomUUID().slice(0, 8)}`;
    const title = `Thông báo ${slug}`;
    await login(page, "ed");
    await openPage(page, "/app/quan-ly/noi-dung");
    const create = page.getByRole("form", { name: "Tạo trang" });
    await create.getByLabel("Loại trang").selectOption("page");
    await create.getByLabel("Đường dẫn").fill(slug);
    await create.getByLabel("Tiêu đề (bắt buộc)").fill(title);
    await create.getByLabel("Nội dung (Markdown)").fill("Bản đầu");
    await create.getByRole("button", { name: "Tạo trang" }).click();
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(page.getByText("Chưa xuất bản")).toHaveCount(1); // chờ danh sách cũ rời trang hẳn
    await checkHere(page);

    await page.getByRole("link", { name: "Mở bản 1" }).click();
    const edit = page.getByRole("form", { name: "Soạn nội dung" });
    await edit.getByLabel("Nội dung (Markdown)").fill("Lịch **nghỉ lễ** <script>alert(1)</script>");
    await edit.getByRole("button", { name: "Lưu bản nháp" }).click();
    const preview = page.getByRole("region", { name: "Xem trước bản đã lưu" });
    await expect(preview.locator("strong")).toHaveText("nghỉ lễ");
    await expect(preview.locator("script")).toHaveCount(0);
    await checkHere(page);
    await confirm(page, page, "Gửi duyệt");
    await expect(page.getByText("Bạn là người viết bản này nên cần người khác duyệt.")).toBeVisible();
    const revision = page.url();
    expect((await page.request.get(`/${slug}`)).status()).toBe(404);
    await logout(page);

    await login(page, "ed2");
    await openPage(page, "/app/quan-ly/noi-dung?state=in_review");
    await expect(page.getByRole("link", { name: title })).toBeVisible();
    await openPage(page, revision);
    await checkHere(page);
    await page.getByRole("button", { name: "Duyệt", exact: true }).click();
    await expect(page.getByLabel("Hẹn giờ (giờ Việt Nam)")).toBeVisible();
    await checkHere(page);
    await confirm(page, page, "Xuất bản");
    await expect(page.getByText("Đang hiện", { exact: true })).toBeVisible();
    await openPage(page, `/${slug}`);
    await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();

    await openPage(page, revision);
    await page.getByRole("link", { name: "Về trang và lịch sử phiên bản" }).click();
    await confirm(page, page, "Gỡ khỏi website", "Hết hiệu lực");
    await expect(page.getByText("Đã gỡ", { exact: true })).toHaveCount(2); // trang và phiên bản duy nhất của nó
    await checkHere(page);
    expect((await page.request.get(`/${slug}`)).status()).toBe(404);
    await openPage(page, revision);
    await expect(page.getByText("Đã gỡ", { exact: true })).toBeVisible();
    await expect(page.getByText("Đang hiện", { exact: true })).toHaveCount(0);
    await logout(page);
  });

  test("ảnh: tải lên, làm ảnh đại diện và chèn vào nội dung; nháp chỉ xem trước được, xuất bản thì khách xem được", async ({
    page,
  }) => {
    const slug = `co-anh-${randomUUID().slice(0, 8)}`;
    const alt = `Trạm điện [${slug}]`;
    await login(page, "ed");
    await openPage(page, "/app/quan-ly/noi-dung");
    // JPEG thật do trình duyệt tạo: bỏ metadata xong vẫn phải giải mã được.
    const buffer = await page.screenshot({ type: "jpeg", clip: { x: 0, y: 0, width: 160, height: 90 } });
    const upload = page.getByRole("form", { name: "Tải ảnh lên" });
    await upload.getByLabel("Tệp ảnh").setInputFiles({ name: "tram.jpg", mimeType: "image/jpeg", buffer });
    await upload.getByLabel("Mô tả ảnh").fill(alt);
    await upload.getByRole("button", { name: "Tải ảnh lên" }).click();
    const snippet = page.getByRole("region", { name: "Ảnh", exact: true }).locator("code").first();
    await expect(snippet).toContainText(slug);
    const markdown = await snippet.innerText();
    const url = /\((\/api\/public\/media\/[0-9a-f-]{36})\)$/.exec(markdown)![1]!;
    await checkHere(page);

    const create = page.getByRole("form", { name: "Tạo trang" });
    await create.getByLabel("Loại trang").selectOption("page");
    await create.getByLabel("Đường dẫn").fill(slug);
    await create.getByLabel("Tiêu đề (bắt buộc)").fill(slug);
    await create.getByLabel("Nội dung (Markdown)").fill(markdown);
    await create.getByLabel("Ảnh đại diện").selectOption({ index: 1 });
    await create.getByRole("button", { name: "Tạo trang" }).click();
    await page.getByRole("link", { name: slug }).click();
    await page.getByRole("link", { name: "Mở bản 1" }).click();
    const shown = (scope: Page | Locator) =>
      expect
        .poll(() =>
          scope.locator("img").evaluateAll((els) => els.map((e) => (e as HTMLImageElement).naturalWidth)),
        )
        .toEqual([160, 160]);
    await shown(page.getByRole("region", { name: "Xem trước bản đã lưu" }));
    await expect(page.getByRole("img", { name: alt })).toBeVisible();
    expect((await page.request.get(url)).status()).toBe(404);
    await checkHere(page);
    await confirm(page, page, "Gửi duyệt");
    await expect(page.getByText("Bạn là người viết bản này nên cần người khác duyệt.")).toBeVisible();
    const revision = page.url();
    await logout(page);

    await login(page, "ed2");
    await openPage(page, revision);
    await page.getByRole("button", { name: "Duyệt", exact: true }).click();
    await expect(page.getByLabel("Hẹn giờ (giờ Việt Nam)")).toBeVisible();
    await confirm(page, page, "Xuất bản");
    await expect(page.getByText("Đang hiện", { exact: true })).toBeVisible();
    await logout(page);

    await openPage(page, `/${slug}`);
    await shown(page.getByRole("article"));
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute("content", new RegExp(`${url}$`));
    await checkHere(page);
    const image = await page.request.get(url);
    expect([image.status(), image.headers()["content-type"]]).toEqual([200, "image/jpeg"]);
  });

  test("gỡ trang chính sách dữ liệu: khách vẫn thấy bản mặc định trung thực, không 404; khôi phục thì về bản của công ty", async ({
    page,
  }) => {
    await login(page, "ed2");
    await openPage(page, "/app/quan-ly/noi-dung?state=live");
    await page.getByRole("link", { name: "Chính sách dữ liệu cá nhân" }).click();
    await expect(page.getByRole("heading", { name: "Lịch sử phiên bản" })).toBeVisible();
    const detail = page.url();
    await confirm(page, page, "Gỡ khỏi website", "Thử bản mặc định");
    await expect(page.getByText("Đã gỡ", { exact: true })).toHaveCount(2); // trang và phiên bản duy nhất của nó

    await openPage(page, "/lien-he");
    await page.getByRole("link", { name: "chính sách dữ liệu cá nhân" }).first().click();
    await expect(page.getByRole("heading", { level: 1, name: "Chính sách dữ liệu cá nhân" })).toBeVisible();
    await expect(page.getByText("Đây là bản mặc định")).toBeVisible();
    await expect(page.getByText("Yêu cầu liên hệ được ẩn danh sau 730 ngày.")).toBeVisible();
    await checkHere(page);
    expect(await (await page.request.get("/sitemap.xml")).text()).toContain("/chinh-sach-du-lieu<");
    await openPage(page, "/app/quan-ly/noi-dung");
    // Theo vai trò: bỏ qua bản ẩn React dựng tạm khi trang đang truyền dần (strict mode thấy hai phần tử).
    await expect(
      page.getByRole("paragraph").filter({ hasText: "đang hiện bản mặc định của hệ thống" }),
    ).toBeVisible();

    await openPage(page, detail);
    await confirm(page, page, "Khôi phục bản 1");
    await expect(page.getByText("Đang hiện", { exact: true }).first()).toBeVisible();
    await openPage(page, "/chinh-sach-du-lieu");
    await expect(page.getByText("Mục đích, căn cứ, thời hạn lưu.")).toBeVisible();
    await expect(page.getByText("Đây là bản mặc định")).toHaveCount(0);

    // Đổi đường dẫn: liên kết gắn cứng ở biểu mẫu chuyển hướng TẠM (307) để trình duyệt không nhớ đích; đổi lại thì hết chuyển hướng.
    const rename = async (slug: string) => {
      await openPage(page, detail);
      const form = page.getByRole("form", { name: "Đổi đường dẫn" });
      await form.getByLabel("Đường dẫn").fill(slug);
      await form.getByRole("button", { name: "Đổi đường dẫn" }).click();
      await expect(page.getByText(`Địa chỉ: /${slug}`, { exact: true })).toBeVisible();
    };
    const visit = () => page.request.get("/chinh-sach-du-lieu", { maxRedirects: 0 });
    await rename("chinh-sach-bao-mat");
    const moved = await visit();
    expect([moved.status(), moved.headers().location]).toEqual([307, "/chinh-sach-bao-mat"]);
    await rename("chinh-sach-du-lieu");
    expect((await visit()).status()).toBe(200);
    await logout(page);
  });
});

test.describe("hộp tiếp nhận và quyền dữ liệu @desktop", () => {
  test.use({ viewport: NARROW });

  test("kinh doanh: mở yêu cầu liên hệ, ghi chú, chuyển trạng thái; lịch sử hiện đúng", async ({ page }) => {
    const res = await page.request.post("/api/public/inquiries", {
      headers: ownClientIp(),
      data: {
        submission_id: randomUUID(),
        name: "Khách Màn Hình",
        phone: "0123456782",
        message: "Dòng một\nDòng hai",
        consent: true,
        elapsed_ms: 9000,
      },
    });
    expect(res.status()).toBe(201);
    const { code } = (await res.json()) as { code: string };
    await login(page, "sales");
    await openPage(page, "/app/quan-ly/lien-he?mine=1");
    await page.getByRole("link", { name: code }).click();
    await expect(page.getByRole("heading", { level: 1, name: code })).toBeVisible();
    await expect(page.getByText("0123456782")).toBeVisible();
    await checkHere(page);
    const form = page.getByRole("form", { name: "Cập nhật xử lý" });
    await form.getByRole("button", { name: "Lưu cập nhật" }).click();
    await expect(form.getByRole("alert")).toContainText("Chưa có thay đổi nào");
    await form.getByLabel("Trạng thái").selectOption("in_progress");
    await form.getByLabel("Ghi chú nội bộ").fill("Đã gọi lại, hẹn khảo sát");
    await form.getByRole("button", { name: "Lưu cập nhật" }).click();
    const latest = page.getByRole("main").getByRole("listitem").first();
    await expect(latest).toContainText("Đang xử lý");
    await expect(latest).toContainText("Đã gọi lại, hẹn khảo sát");
    await logout(page);
  });

  test("quy tắc phân công: thêm phạm vi cuối cùng, đổi người nhận: câu Đã lưu còn đó, focus không rơi", async ({
    page,
  }) => {
    await login(page, "sales");
    await openPage(page, "/app/quan-ly/lien-he/phan-cong");
    // Seed: quy tắc mặc định đã có và chỉ một dịch vụ đang hiện → thêm xong là hết phạm vi.
    const add = page.getByRole("form", { name: "Thêm quy tắc" });
    await add.getByLabel("Người nhận").selectOption({ label: "Đỗ Kinh Doanh" });
    await add.getByRole("button", { name: "Thêm quy tắc" }).click();
    await expect(add).toContainText("Mọi phạm vi đã có quy tắc.");
    await expect(add.getByRole("status")).toHaveText("Đã lưu quy tắc");
    await expect(add.getByRole("button")).toHaveCount(0);
    await expect(add).toBeFocused();
    await checkHere(page);

    const rule = page.getByRole("main").getByRole("listitem").filter({ hasText: "tu-van-thiet-ke" });
    const change = rule.getByRole("form");
    for (const label of ["Tô Bán Hàng", "Đỗ Kinh Doanh"]) {
      await change.getByLabel("Người nhận").selectOption({ label });
      await change.getByRole("button", { name: "Đổi người nhận" }).click();
      await expect(rule.getByText(`Người nhận: ${label}`)).toBeVisible();
      await expect(change.getByRole("status")).toHaveText("Đã lưu quy tắc");
    }
    await confirm(page, rule, "Xoá quy tắc");
    await expect(rule).toHaveCount(0);
    await expect(add.getByRole("button", { name: "Thêm quy tắc" })).toBeVisible();
    await logout(page);
  });

  test("nhân sự: chuyển hồ sơ ứng viên, rồi ghi nhận và hoàn tất yêu cầu hạn chế xử lý; hồ sơ chỉ còn xem", async ({
    page,
  }) => {
    const res = await page.request.post("/api/public/applications", {
      data: {
        submission_id: randomUUID(),
        name: "Ứng Viên Màn Hình",
        email: "uv.man.hinh@example.test",
        cover_letter: "Tôi có năm năm kinh nghiệm.",
        consent: true,
        elapsed_ms: 9000,
      },
    });
    expect(res.status()).toBe(201);
    const { code } = (await res.json()) as { code: string };
    await login(page, "hr");
    await openPage(page, "/app/quan-ly/ung-vien");
    await page.getByRole("link", { name: code }).click();
    await expect(page.getByText("Tôi có năm năm kinh nghiệm.")).toBeVisible();
    const detail = page.url();
    await checkHere(page);
    await page.getByRole("button", { name: "Chuyển sang: Đang sàng lọc" }).click();
    await expect(page.getByRole("button", { name: "Chuyển sang: Phỏng vấn" })).toBeVisible();

    await openPage(page, "/app/quan-ly/quyen-du-lieu");
    const create = page.getByRole("form", { name: "Ghi nhận yêu cầu mới" });
    await create.getByLabel("Dữ liệu của ai").selectOption("job_application");
    await create.getByLabel("Mã hồ sơ").fill(code);
    await create.getByLabel("Loại yêu cầu").selectOption("restrict");
    await create.getByRole("button", { name: "Ghi nhận yêu cầu" }).click();
    const item = page.getByRole("main").getByRole("listitem").filter({ hasText: code });
    await expect(item).toContainText("Mới nhận");
    await checkHere(page);
    await item.getByRole("button", { name: "Bắt đầu xử lý" }).click();
    await expect(item).toContainText("Đang xử lý");
    await confirm(page, item, "Gia hạn", "Cần đối chiếu hồ sơ giấy");
    await expect(item).toContainText("Cần đối chiếu hồ sơ giấy");
    await confirm(page, item, "Hoàn tất");
    await expect(item.getByRole("button", { name: "Hoàn tất" })).toHaveCount(0);

    await openPage(page, detail);
    await expect(page.getByText("Chỉ xem, không xử lý tiếp.")).toBeVisible();
    await expect(page.getByRole("button", { name: /Chuyển sang/ })).toHaveCount(0);
    await logout(page);
  });
});

test.describe("chỉnh sửa dữ liệu theo yêu cầu của chủ thể @desktop", () => {
  test.use({ viewport: NARROW });

  test("HR: ghi nhận yêu cầu, sửa dữ liệu ứng viên, hoàn tất", async ({ page, request }) => {
    const res = await request.post("/api/public/applications", {
      headers: ownClientIp(),
      data: {
        submission_id: randomUUID(),
        name: "Tên Gõ Sai",
        email: "ung.vien.sua@example.test",
        cover_letter: "Thư của tôi.",
        consent: true,
        elapsed_ms: 9000,
      },
    });
    expect(res.status()).toBe(201);
    const { code } = (await res.json()) as { code: string };
    await login(page, "hr");
    await openPage(page, "/app/quan-ly/quyen-du-lieu");
    const create = page.getByRole("form", { name: "Ghi nhận yêu cầu mới" });
    await create.getByLabel("Dữ liệu của ai").selectOption("job_application");
    await create.getByLabel("Mã hồ sơ").fill(code);
    await create.getByLabel("Loại yêu cầu").selectOption("rectify");
    await create.getByRole("button", { name: "Ghi nhận yêu cầu" }).click();
    const item = page.getByRole("main").getByRole("listitem").filter({ hasText: code });
    await expect(item).toContainText("Chưa ghi nhận trường nào được sửa");
    await item.getByRole("link", { name: "Sửa dữ liệu" }).click();
    const form = page.getByRole("form", { name: "Sửa dữ liệu theo yêu cầu" });
    await expect(form.getByLabel("Họ tên")).toHaveValue("Tên Gõ Sai");
    await checkHere(page);
    await form.getByLabel("Họ tên").fill("Tên Đã Đúng");
    await form.getByRole("button", { name: "Lưu dữ liệu đã sửa" }).click();
    await expect(form.getByRole("status")).toContainText("Đã lưu");
    await page.getByRole("link", { name: "Về danh sách yêu cầu" }).click();
    await expect(item).toContainText("Đã sửa: Họ tên");
    await confirm(page, item, "Hoàn tất");
    await expect(item).toContainText("Hoàn tất");
    await expect(item.getByRole("link", { name: "Sửa dữ liệu" })).toHaveCount(0);
    await logout(page);
  });
});

test.describe("kho lỗi và quyền vào trang", () => {
  test.use({ viewport: NARROW });

  test("quản trị hệ thống: mở nhóm lỗi, đọc dấu vết gọi hàm", async ({ page }) => {
    await login(page, "sys2");
    await openPage(page, "/app/quan-ly");
    await page.getByRole("list", { name: "Phân hệ quản lý" }).getByRole("link", { name: "Kho lỗi" }).click();
    // Đúng nhóm lỗi đã gieo: spec chặn service worker làm Playwright trả đăng ký rỗng, trình duyệt cũng báo một TypeError khác.
    const seeded = page.getByRole("row").filter({ hasText: "Không đọc được thuộc tính của undefined" });
    await seeded.getByRole("link", { name: "TypeError" }).click();
    await expect(page.getByRole("region", { name: "Dấu vết gọi hàm" })).toContainText("render");
    await checkHere(page);
    await logout(page);
  });

  test("người không có quyền mở thẳng trang quản lý nội dung, liên hệ, ứng viên, quyền dữ liệu, kho lỗi → 404", async ({
    page,
  }) => {
    await login(page, "nv");
    for (const p of ["noi-dung", "lien-he", "lien-he/phan-cong", "ung-vien", "quyen-du-lieu", "loi"]) {
      await openPage(page, `/app/quan-ly/${p}`);
      await expect(page.getByRole("heading", { level: 1, name: "Không tìm thấy trang" })).toBeVisible();
    }
    await logout(page);
  });
});
