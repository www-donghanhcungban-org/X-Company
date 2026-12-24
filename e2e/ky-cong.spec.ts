import { readFileSync } from "node:fs";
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

/** Quét ở bề rộng điện thoại nhỏ nhất và máy tính, rồi trả lại khung cũ. */
async function scan(page: Page) {
  const size = page.viewportSize()!;
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page);
    await expectAccessible(page);
  }
  await page.setViewportSize(size);
}

/** Bấm nút trên trang rồi nút xác nhận trong hộp thoại. */
async function confirmed(page: Page, button: string, confirm: string) {
  await page.getByRole("button", { name: button }).click();
  await page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }).click();
}

// Kỳ một ngày ở ngày ngẫu nhiên 2030–2099 để chạy lặp không chồng kỳ cũ; đơn OT chờ duyệt đúng ngày đó là ngoại lệ thật.
test("F-006: HR mở kỳ → nhân viên báo sai → quản lý trả lời → HR giải trình, khoá → kế toán tải CSV và xác nhận nhận", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const day = new Date(Date.UTC(2030, 0, 1 + Math.floor(Math.random() * 25_000))).toISOString().slice(0, 10);
  const code = `E2E-${day}`;

  await login(page, "nv4");
  await openPage(page, "/app/attendance");
  const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
  await ot.getByLabel("Ngày").fill(day);
  await ot.getByLabel("Lý do").fill("Trực thiết bị");
  await ot.getByRole("checkbox").check();
  await ot.getByRole("button", { name: "Gửi đơn OT" }).click();
  await expect(ot.getByRole("status")).toContainText("Đã gửi đơn");
  await logout(page);

  await login(page, "hr");
  await openPage(page, "/app/quan-ly");
  await page.getByRole("list", { name: "Phân hệ quản lý" }).getByRole("link", { name: "Kỳ công" }).click();
  await page.getByLabel("Mã kỳ (bắt buộc)").fill(code);
  await page.getByLabel("Ngày đầu kỳ (bắt buộc)").fill(day);
  await page.getByLabel("Ngày cuối kỳ (bắt buộc)").fill(day);
  await page.getByRole("button", { name: "Mở kỳ mới" }).click();
  await expect(page.getByText("Đã mở kỳ công.")).toBeVisible();
  // Kỳ mới nằm đâu đó trong danh sách xếp theo ngày (chạy lặp có thể quá một trang): tìm qua các trang.
  const link = page.getByRole("link", { name: code, exact: true });
  for (let offset = 0; offset <= 200; offset += 20) {
    await openPage(page, `/app/quan-ly/ky-cong?offset=${offset}`);
    await expect(page.getByRole("table")).toBeVisible();
    if ((await link.count()) > 0) break;
  }
  await link.click();
  await expect(page.getByRole("heading", { level: 1, name: `Kỳ công ${code}` })).toBeVisible();
  await expect(page.getByText("1 ngoại lệ, 1 chưa giải trình.")).toBeVisible();
  const row = page
    .locator('section[aria-labelledby="ngoai-le"]')
    .getByRole("row")
    .filter({ hasText: "Bùi Thị Tư" });
  await expect(row).toContainText("Đơn chờ duyệt");
  await scan(page);

  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()),
  );
  await page.getByLabel("Hạn đối chiếu (bắt buộc)").fill(today);
  const advance = async (step: string) => {
    await confirmed(page, `Chuyển sang: ${step}`, "Chuyển bước");
    await expect(page.locator(".badge", { hasText: step })).toBeVisible();
  };
  await advance("Nhân viên rà soát");
  await expect(page.getByText(/^Hạn đối chiếu: /)).toBeVisible();
  await expect(page.getByText(/^Còn 1 người có ngoại lệ hoặc báo sai/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Chuyển sang/ })).toHaveCount(0);
  const url = page.url();
  await logout(page);

  // Nhân viên báo sai công của mình.
  await login(page, "nv4");
  await openPage(page, "/app/me");
  await page.getByRole("link", { name: "Bảng công của tôi" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Bảng công của tôi" })).toBeVisible();
  await openPage(page, `/app/bang-cong?ky=${url.split("/").pop()}`);
  await expect(page.getByRole("heading", { name: `Kỳ công ${code}` })).toBeVisible();
  await expect(page.locator(".badge", { hasText: "Chưa đối chiếu" })).toBeVisible();
  await page.getByText("Bảng công có chỗ sai").click();
  await scan(page);
  await page.getByLabel("Chỗ sai (bắt buộc)").fill("Đơn làm thêm chưa được duyệt");
  await page.getByRole("button", { name: "Gửi báo sai" }).click();
  await expect(page.locator(".badge", { hasText: "Báo sai" })).toBeVisible();
  await logout(page);

  // Trưởng nhóm đọc, trả lời và xác nhận.
  await login(page, "tl");
  await openPage(page, url);
  await expect(page.getByRole("button", { name: /^Chuyển sang/ })).toHaveCount(0);
  await page.getByRole("link", { name: "Bùi Thị Tư" }).click();
  const person = page.locator('section[aria-labelledby="bang-cong"]');
  await expect(person.getByText("Đơn làm thêm chưa được duyệt")).toBeVisible();
  await scan(page);
  await person.getByLabel("Trả lời nhân viên (bắt buộc)").fill("Xử lý sau khi khoá kỳ");
  await person.getByRole("button", { name: "Trả lời và xác nhận" }).click();
  await expect(person.getByText(/^Quản lý xác nhận lúc /)).toBeVisible();
  await expect(person.getByRole("button", { name: "Trả lời và xác nhận" })).toHaveCount(0);
  await logout(page);

  await login(page, "hr");
  await openPage(page, url);
  await advance("Quản lý đã xác nhận");
  await advance("HR đã chốt");
  await expect(page.getByText("Còn 1 ngoại lệ chưa giải trình nên chưa khoá được.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Khoá kỳ" })).toHaveCount(0);
  await row.getByRole("button", { name: "Lưu giải trình" }).click();
  await expect(row.getByText("Vui lòng nhập hoặc chọn: Giải trình.")).toBeVisible();
  await row.getByLabel("Giải trình (bắt buộc)").fill("Xử lý sau khoá");
  await row.getByRole("button", { name: "Lưu giải trình" }).click();
  await confirmed(page, "Khoá kỳ", "Khoá kỳ");
  await expect(page.getByText(/^Khoá lúc /)).toBeVisible();
  await expect(page.getByText("Cần được cấp quyền xuất dữ liệu nhạy cảm để tải tệp.")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Tải CSV/ })).toHaveCount(0);
  await expect(page.locator(".badge", { hasText: "Chưa nhận" })).toBeVisible();
  await expectAccessible(page);
  await logout(page);

  await login(page, "kt");
  await openPage(page, url);
  await scan(page);
  const waiting = page.waitForEvent("download");
  await page.getByRole("link", { name: "Tải CSV phiên bản 1" }).click();
  const file = await waiting;
  expect(file.suggestedFilename()).toBe(`bang-cong-${code}-v1.csv`);
  expect(readFileSync(await file.path(), "utf8")).toMatch(/^\ufeffma_nv,ho_ten,ngay,/);
  await confirmed(page, "Đã nhận phiên bản 1", "Tôi đã nhận đúng bản này");
  await expect(page.locator(".badge", { hasText: "Chưa nhận" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Đã nhận phiên bản 1" })).toHaveCount(0);
  await openPage(page, "/app/quan-ly/ky-cong");
  await expect(page.getByRole("button", { name: "Mở kỳ mới" })).toHaveCount(0);
  await logout(page);

  // Trả hộp duyệt về như cũ.
  await login(page, "tl");
  await openPage(page, "/app/approvals");
  const mine = page.getByRole("listitem").filter({ hasText: "Bùi Thị Tư" }).filter({ hasText: "Làm thêm" });
  await expect(mine.first()).toBeVisible(); // như trên: chờ danh sách hiện rồi mới đếm
  const left = await mine.count();
  await mine.first().getByRole("button", { name: "Từ chối" }).click();
  await page.getByRole("dialog").getByLabel("Lý do từ chối").fill("Đơn thử");
  await page.getByRole("dialog").getByRole("button", { name: "Từ chối đơn" }).click();
  await expect(mine).toHaveCount(left - 1);
  await logout(page);
});

// Hai người cùng có ngoại lệ: màn của người sau không được giữ form của người trước (nội dung đang gõ, câu thành công, mã nhân viên).
test("F-006: quản lý mở bảng công người này rồi chuyển sang người khác → xác nhận ghi đúng người đang xem", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const day = new Date(Date.UTC(2030, 0, 1 + Math.floor(Math.random() * 25_000))).toISOString().slice(0, 10);
  const code = `E2E-2N-${day}`;
  for (const user of ["nv3", "nv4"]) {
    await login(page, user);
    await openPage(page, "/app/attendance");
    const ot = page.locator("form").filter({ has: page.getByRole("heading", { name: "Làm thêm giờ" }) });
    await ot.getByLabel("Ngày").fill(day);
    await ot.getByLabel("Lý do").fill("Trực thiết bị");
    await ot.getByRole("checkbox").check();
    await ot.getByRole("button", { name: "Gửi đơn OT" }).click();
    await expect(ot.getByRole("status")).toContainText("Đã gửi đơn");
    await logout(page);
  }

  await login(page, "hr");
  await openPage(page, "/app/quan-ly/ky-cong");
  await page.getByLabel("Mã kỳ (bắt buộc)").fill(code);
  await page.getByLabel("Ngày đầu kỳ (bắt buộc)").fill(day);
  await page.getByLabel("Ngày cuối kỳ (bắt buộc)").fill(day);
  await page.getByRole("button", { name: "Mở kỳ mới" }).click();
  await expect(page.getByText("Đã mở kỳ công.")).toBeVisible();
  const link = page.getByRole("link", { name: code, exact: true });
  for (let offset = 0; offset <= 200; offset += 20) {
    await openPage(page, `/app/quan-ly/ky-cong?offset=${offset}`);
    await expect(page.getByRole("table")).toBeVisible();
    if ((await link.count()) > 0) break;
  }
  await link.click();
  const today = await page.evaluate(() =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh" }).format(new Date()),
  );
  await page.getByLabel("Hạn đối chiếu (bắt buộc)").fill(today);
  await confirmed(page, "Chuyển sang: Nhân viên rà soát", "Chuyển bước");

  const list = page.locator('section[aria-labelledby="doi-chieu"]');
  const names = list.getByRole("row").getByRole("link");
  await expect(names).toHaveCount(2);
  const [first, second] = await names.allTextContents();
  const card = page.locator('section[aria-labelledby="bang-cong"]');
  const rowOf = (name: string) => list.getByRole("row").filter({ hasText: name });
  await list.getByRole("link", { name: first! }).click();
  await expect(card.getByRole("heading", { level: 2 })).toContainText(first!);
  await card.getByLabel("Ghi chú", { exact: true }).fill("Ghi chú dành cho người trước");
  await list.getByRole("link", { name: second! }).click();
  await expect(card.getByRole("heading", { level: 2 })).toContainText(second!);
  await expect(card.getByLabel("Ghi chú", { exact: true })).toHaveValue("");
  await card.getByRole("button", { name: "Xác nhận bảng công" }).click();
  await expect(card.getByText(/^Quản lý xác nhận lúc /)).toBeVisible();
  await expect(rowOf(second!)).toContainText("Đã xác nhận");
  await expect(rowOf(first!)).toContainText("Cần xác nhận");
  await list.getByRole("link", { name: first! }).click();
  await expect(card.getByRole("heading", { level: 2 })).toContainText(first!);
  await expect(card.getByText("Đã ghi nhận xác nhận.")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Xác nhận bảng công" })).toBeVisible();
  await expect(list.getByRole("columnheader")).toHaveText([
    "Nhân viên",
    "Nhân viên đối chiếu",
    "Ngoại lệ",
    "Quản lý xác nhận",
  ]);
  await logout(page);

  // Trả hộp duyệt về như cũ.
  await login(page, "tl");
  await openPage(page, "/app/approvals");
  for (const name of [first!, second!]) {
    const mine = page.getByRole("listitem").filter({ hasText: name }).filter({ hasText: "Làm thêm" });
    await expect(mine.first()).toBeVisible(); // chờ danh sách hiện rồi mới đếm
    const left = await mine.count();
    await mine.first().getByRole("button", { name: "Từ chối" }).click();
    await page.getByRole("dialog").getByLabel("Lý do từ chối").fill("Đơn thử");
    await page.getByRole("dialog").getByRole("button", { name: "Từ chối đơn" }).click();
    await expect(mine).toHaveCount(left - 1);
  }
  await logout(page);
});

test("F-006: HR thêm rồi bỏ một ngày nghỉ lễ", async ({ page }) => {
  test.setTimeout(90_000);
  const day = new Date(Date.UTC(2030, 0, 1 + Math.floor(Math.random() * 25_000))).toISOString().slice(0, 10);
  const name = `Lễ thử ${day}`;
  await login(page, "hr");
  await openPage(page, "/app/quan-ly");
  await page
    .getByRole("list", { name: "Phân hệ quản lý" })
    .getByRole("link", { name: "Ngày nghỉ lễ" })
    .click();
  await page.getByLabel("Ngày (bắt buộc)").fill(day);
  await page.getByLabel("Tên ngày lễ (bắt buộc)").fill(name);
  await page.getByRole("button", { name: "Thêm ngày lễ" }).click();
  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
  await row.getByRole("button", { name: "Bỏ ngày lễ" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Bỏ ngày lễ" }).click();
  await expect(row).toHaveCount(0);
  await logout(page);
});

test("R-002: màn hình QR tự đổi mã; nhân viên quét khi chưa đăng nhập → đăng nhập → vào ca; rồi đề nghị huỷ lần chấm", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await login(page, "hr");
  await openPage(page, "/app/quan-ly/diem-qr");
  await page.getByRole("link", { name: "Hiển thị QR: Công trường E2E" }).click();
  const path = page.getByRole("img", { name: "Mã QR chấm công tại Công trường E2E" }).locator("path");
  await expect(path).toBeVisible();
  await scan(page);
  const worksiteId = page.url().split("/").pop()!;
  await page.clock.install();
  await page.reload();
  await settled(page);
  const first = await path.getAttribute("d");
  await page.clock.fastForward(31_000); // nửa thời hạn 60 s
  await expect(path).not.toHaveAttribute("d", first!);
  const { token } = (await (await page.request.get(`/api/app/attendance/qr/${worksiteId}`)).json()) as {
    token: string;
  };
  await logout(page);

  // Camera mở URL trong mã: token ở fragment, còn nguyên qua chuyển hướng tới đăng nhập và quay lại.
  const seen: string[] = [];
  page.on("request", (r) => seen.push(r.url()));
  await openPage(page, `/app/cham-qr#qr=${token}`);
  await expect(page).toHaveURL(/\/app\/login#qr=/);
  const s = seed();
  await page.getByLabel("Email").fill(s.users.nv6!.email);
  await page.getByLabel("Mật khẩu").fill(s.password);
  await page.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(page).toHaveURL(/\/app\/cham-qr#qr=/);
  await scan(page);
  const button = page.locator(".qr-actions .btn-primary");
  const kind = (await button.textContent())!;
  const events = page.getByRole("list", { name: "Các lần chấm gần đây" }).getByRole("listitem");
  const before = await events.count();
  await button.click();
  await expect(events).toHaveCount(before + 1);
  await expect(events.first()).toContainText(kind);
  await expect(events.first()).toContainText("Đã xác nhận");
  expect(seen.filter((u) => u.includes(token))).toEqual([]);

  // Mở trang không có mã (dấu trang cũ): báo rõ, không ghi gì.
  await openPage(page, "/app/today");
  await openPage(page, "/app/cham-qr");
  await page.getByRole("button", { name: "Vào ca" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "mã QR" })).toBeVisible();
  await expect(events).toHaveCount(before + 1);

  await openPage(page, "/app/attendance");
  const history = page.getByRole("listitem").filter({ hasText: /Vào ca|Ra ca/ });
  await expect(history.first()).toBeVisible(); // đếm trước khi danh sách tải xong thì ra 0
  const total = await history.count();
  const latest = history.first();
  await latest.getByRole("button", { name: "Huỷ hiệu lực" }).click();
  const dialog = page.getByRole("dialog");
  await expectAccessible(page);
  await dialog.getByLabel("Lý do huỷ").fill("Bấm nhầm");
  await dialog.getByRole("button", { name: "Gửi đề nghị huỷ" }).click();
  await expect(latest).toContainText("Chờ duyệt huỷ");
  await expect(latest.getByRole("button", { name: "Huỷ hiệu lực" })).toHaveCount(0);
  await expectAccessible(page);
  const voided = `Sửa công: huỷ ${kind} lúc `;
  await openPage(page, "/app/don-cua-toi");
  await expect(page.getByRole("listitem").filter({ hasText: voided })).toHaveCount(1);
  await logout(page);

  await login(page, "tl");
  await openPage(page, "/app/approvals");
  const request = page.getByRole("listitem").filter({ hasText: "Cao Văn Sáu" });
  await expect(request).toContainText(voided);
  await expect(request).toContainText("Bấm nhầm");
  await request.getByRole("button", { name: "Duyệt" }).click();
  await expect(request).toHaveCount(0);
  await logout(page);

  await login(page, "nv6");
  await openPage(page, "/app/attendance");
  await expect(page.getByRole("heading", { level: 1, name: "Chấm công" })).toBeVisible();
  await expect(history).toHaveCount(total - 1);
  await logout(page);
});

test.describe("R-002: giả phản hồi API", () => {
  test.use({ serviceWorkers: "block" });

  test("R-002: màn hình QR gặp 502 rồi mất mạng → ẩn mã hết hạn, báo lỗi, tự hiện lại mã khi có kết nối", async ({
    page,
    context,
  }) => {
    await login(page, "hr");
    await openPage(page, "/app/quan-ly/diem-qr");
    await page.getByRole("link", { name: "Hiển thị QR: Công trường E2E" }).click();
    const code = page.getByRole("img", { name: "Mã QR chấm công tại Công trường E2E" });
    await expect(code).toBeVisible();
    const url = page.url();
    await page.clock.install();
    await page.reload();
    await settled(page);
    await expect(code).toBeVisible();
    const notice = page.getByRole("status").filter({ hasText: "Màn hình đang tự thử lại" });
    const api = "**/api/app/attendance/qr/*";

    await page.route(api, (r) =>
      r.fulfill({ status: 502, contentType: "text/html", body: "502 Bad Gateway" }),
    );
    await page.clock.fastForward(31_000); // quá nửa thời hạn 60 s: chưa đổi được mã
    await expect(notice).toBeVisible();
    await page.clock.fastForward(61_000); // mã cũ chắc chắn đã hết hạn
    await expect(code).toHaveCount(0);
    await expectAccessible(page);
    await page.unroute(api);
    await page.clock.fastForward(6_000);
    await expect(code).toBeVisible();
    await expect(notice).toHaveCount(0);

    await context.setOffline(true);
    await page.clock.fastForward(61_000);
    await expect(code).toHaveCount(0);
    await expect(notice).toContainText("Không kết nối được máy chủ");
    await context.setOffline(false);
    await page.clock.fastForward(6_000);
    await expect(code).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(page).toHaveURL(url);
    await logout(page);
  });

  test("R-002: quét lại mã mới trong cùng tab → gửi mã mới, không gửi mã cũ", async ({ page }) => {
    await login(page, "nv6");
    const sent: unknown[] = [];
    await page.route("**/api/app/attendance/events", (r) => {
      sent.push((r.request().postDataJSON() as { qr?: string }).qr);
      return r.fulfill({ status: 422, json: { code: "QR_EXPIRED", error: { message: "Mã đã hết hạn" } } });
    });
    for (const code of ["CU.a", "MOI.b"]) {
      await openPage(page, `/app/cham-qr#qr=${code}`);
      await page.locator(".qr-actions .btn-primary:visible").click();
      await expect.poll(() => sent.at(-1)).toBe(code);
      await expect(page.getByRole("alert").filter({ hasText: "Mã đã hết hạn" })).toBeVisible();
    }
    expect(sent).toEqual(["CU.a", "MOI.b"]);
    await logout(page);
  });
});

test("nhân viên mở thẳng trang kỳ công/QR → 404 trong khung", async ({ page }) => {
  await login(page, "nv6");
  for (const p of ["/app/quan-ly/ky-cong", "/app/quan-ly/diem-qr"]) {
    await openPage(page, p);
    await expect(page.getByRole("heading", { level: 1, name: "Không tìm thấy trang" })).toBeVisible();
  }
  await logout(page);
});
