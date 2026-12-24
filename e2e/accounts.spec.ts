import { expect, test } from "@playwright/test";
import { localDate } from "../lib/nen/time";
import { expectAccessible, expectNoHorizontalScroll, failOnCspViolation, login, openPage } from "./helpers";

failOnCspViolation();

// Luồng tài khoản (docs/specs/SPEC-identity-org.md S-ID-14): quản trị tạo tài khoản → mật khẩu tạm hiện một lần → người mới
// buộc đổi mật khẩu → cấp vai trò → vô hiệu có hiệu lực ngay. Email theo thời điểm chạy nên chạy lại được trên cùng dữ liệu.

/** Trong trình duyệt: hàng chờ của người đang đăng nhập (SyncProvider đã tạo); `add` thêm một lượt chưa gửi. Trả số bản. */
async function queueSize(add: boolean): Promise<number> {
  const name = (await indexedDB.databases()).find((d) => d.name?.startsWith("xc-"))!.name!;
  const done = <T>(r: IDBRequest<T>) =>
    new Promise<T>((ok, fail) => {
      r.onsuccess = () => ok(r.result);
      r.onerror = () => fail(r.error);
    });
  const db = await done(indexedDB.open(name));
  const store = db.transaction("queue", "readwrite").objectStore("queue");
  if (add) {
    const at = new Date();
    await done(
      store.put({
        id: crypto.randomUUID(),
        userId: name.slice(3),
        kind: "attendance",
        payload: { kind: "in", device_time: at.toISOString() },
        createdAt: at.toISOString(),
        attempts: 0,
        nextAttemptAt: at.getTime(),
        state: "pending",
        lastError: null,
        reviewReason: null,
        serverId: null,
      }),
    );
  }
  const n = await done(store.count());
  db.close();
  return n;
}
const deviceDatabases = async () => (await indexedDB.databases()).length;

test("tạo tài khoản, đổi mật khẩu tạm, cấp vai trò, vô hiệu", async ({ page, browser }, info) => {
  test.slow(); // đăng nhập nhiều lần, có thể phải chờ bước mã TOTP kế tiếp
  const stamp = `${Date.now()}`;
  const email = `moi${stamp}@e2e.test`;
  const name = `Áo Mới ${stamp}`;
  await login(page, "qt");
  await openPage(page, "/app/quan-ly/tai-khoan");
  const create = page.getByRole("form", { name: "Tạo tài khoản" });
  await create.getByRole("button", { name: "Tạo tài khoản" }).click();
  await expect(create.getByRole("alert")).toBeVisible(); // thiếu ô bắt buộc: báo lỗi, không gửi
  await create.getByLabel("Email đăng nhập").fill(email);
  await create.getByLabel("Tên hiển thị").fill(name);
  await create.getByRole("button", { name: "Tạo tài khoản" }).click();
  const status = create.getByRole("status");
  await expect(status).toContainText("Đã tạo tài khoản");
  const temp = /([2-9b-z]{5}(?:-[2-9b-z]{5}){3})/.exec((await status.textContent()) ?? "")?.[1];
  expect(temp).toBeTruthy();
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);

  // Người mới, thiết bị khác: đăng nhập xong chỉ tới được trang đổi mật khẩu.
  const ctx = await browser.newContext({ ...info.project.use, baseURL: info.project.use.baseURL });
  const mine = await ctx.newPage();
  await openPage(mine, "/app/login");
  await mine.getByLabel("Email").fill(email);
  await mine.getByLabel("Mật khẩu").fill(temp!);
  await mine.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(mine).toHaveURL(/\/app\/doi-mat-khau$/);
  await expect(mine.getByRole("heading", { level: 1, name: "Đổi mật khẩu tạm" })).toBeVisible();

  // Còn lượt chấm công chưa gửi trên thiết bị (SPEC-pwa): đăng xuất ở đây phải hỏi; giữ lại thì không mất, xoá thì xoá thật.
  await expect.poll(() => mine.evaluate(deviceDatabases)).toBe(1);
  expect(await mine.evaluate(queueSize, true)).toBe(1);
  await mine.getByRole("button", { name: "Đăng xuất" }).click();
  const discard = mine.getByRole("dialog", { name: "Đăng xuất khi chưa đổi mật khẩu?" });
  await expect(discard).toContainText(
    "Lượt chấm công và nháp đơn chưa gửi trên thiết bị này (nếu có) sẽ bị xoá",
  );
  await expectAccessible(mine);
  await discard.getByRole("button", { name: "Ở lại" }).click();
  await expect(discard).toBeHidden();
  await expect(mine).toHaveURL(/\/app\/doi-mat-khau$/);
  expect(await mine.evaluate(queueSize, false)).toBe(1);
  await mine.getByRole("button", { name: "Đăng xuất" }).click();
  await discard.getByRole("button", { name: "Xoá và đăng xuất" }).click();
  await expect(mine).toHaveURL(/\/app\/login$/);
  await expect.poll(() => mine.evaluate(deviceDatabases)).toBe(0);
  await mine.getByLabel("Email").fill(email);
  await mine.getByLabel("Mật khẩu").fill(temp!);
  await mine.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(mine).toHaveURL(/\/app\/doi-mat-khau$/);
  // Trình duyệt không hiểu Clear-Site-Data: trang vẫn phải tự xoá dấu đăng nhập, nháp đơn và hàng chờ.
  await expect.poll(() => mine.evaluate(() => localStorage.length)).toBe(1);
  await expect.poll(() => mine.evaluate(deviceDatabases)).toBe(1);
  await mine.evaluate(() => {
    const m = JSON.parse(localStorage.getItem("xc-device")!) as object;
    const drafts = { ot: { at: Date.now(), v: { reason: "nháp riêng tư" } } };
    localStorage.setItem("xc-device", JSON.stringify({ ...m, drafts }));
  });
  await mine.route("**/api/app/auth/logout", async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    expect(headers["clear-site-data"]).toBeTruthy();
    delete headers["clear-site-data"];
    await route.fulfill({ response, headers });
  });
  await mine.getByRole("button", { name: "Đăng xuất" }).click();
  await discard.getByRole("button", { name: "Xoá và đăng xuất" }).click();
  await expect(mine).toHaveURL(/\/app\/login$/);
  expect(await mine.evaluate(() => localStorage.length)).toBe(0);
  await expect.poll(() => mine.evaluate(deviceDatabases)).toBe(0);
  await mine.getByLabel("Email").fill(email);
  await mine.getByLabel("Mật khẩu").fill(temp!);
  await mine.getByRole("button", { name: "Đăng nhập" }).click();
  await expect(mine).toHaveURL(/\/app\/doi-mat-khau$/);
  await openPage(mine, "/app/me");
  await expect(mine).toHaveURL(/\/app\/doi-mat-khau$/);
  await expectNoHorizontalScroll(mine);
  await expectAccessible(mine);
  const change = mine.getByRole("form", { name: "Đổi mật khẩu" });
  await change.getByLabel("Mật khẩu hiện tại của bạn").fill(temp!);
  await change.getByLabel("Mật khẩu mới (bắt buộc)", { exact: true }).fill("Mat-khau-rieng-cua-toi-2026");
  await change.getByLabel("Nhập lại mật khẩu mới").fill("Mat-khau-rieng-cua-toi-2026");
  await change.getByRole("button", { name: "Đổi mật khẩu" }).click();
  await expect(mine).toHaveURL(/\/app\/today$/);
  await openPage(mine, "/app/me");
  await expect(mine.getByRole("heading", { level: 2, name: "Đổi mật khẩu" })).toBeVisible();

  // Cấp rồi thu hồi vai trò, cuối cùng vô hiệu: phiên của người đó mất hiệu lực.
  await openPage(page, "/app/quan-ly/tai-khoan");
  await page.getByRole("link", { name }).click();
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  const grant = page.getByRole("form", { name: "Cấp vai trò" });
  await grant.getByLabel("Vai trò").selectOption({ label: "Nhân viên" });
  await grant.getByLabel("Phạm vi").selectOption({ label: "Chỉ dữ liệu của chính người đó" });
  await grant.getByRole("button", { name: "Cấp vai trò" }).click();
  await expect(grant.getByRole("status")).toContainText("Đã cấp vai trò");
  const roles = page.getByRole("table", { name: "Vai trò" });
  await expect(roles.getByRole("cell", { name: "Nhân viên", exact: true })).toBeVisible();
  await roles.getByRole("button", { name: "Thu hồi" }).click();
  const dialog = page.getByRole("dialog", { name: "Thu hồi vai trò?" });
  await dialog.getByLabel("Lý do").fill("Cấp nhầm");
  await dialog.getByRole("button", { name: "Thu hồi vai trò" }).click();
  await expect(roles.getByRole("button", { name: "Thu hồi" })).toHaveCount(0);

  await page.getByRole("button", { name: "Vô hiệu tài khoản" }).click();
  const confirm = page.getByRole("dialog", { name: "Vô hiệu tài khoản này?" });
  await confirm.getByLabel("Lý do").fill("Hết thử nghiệm");
  await confirm.getByRole("button", { name: "Vô hiệu tài khoản" }).click();
  await expect(page.getByText("Đã vô hiệu", { exact: true })).toBeVisible();
  await openPage(mine, "/app/today");
  await expect(mine).toHaveURL(/\/app\/login/);
  await ctx.close();
});

test("HR ở 320 px: sửa hồ sơ, đặt rồi huỷ ngày nghỉ việc, cho nghỉ ngay", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 800 });
  const stamp = `${Date.now()}`;
  await login(page, "hr");
  await openPage(page, "/app/quan-ly/nhan-vien");
  const emp = page.getByRole("form", { name: "Tạo nhân viên" });
  await emp.getByLabel("Mã nhân viên (bắt buộc)", { exact: true }).fill(`N${stamp}`);
  await emp.getByLabel("Họ tên").fill(`Nghi ${stamp}`);
  await emp.getByLabel("Ngày vào làm").fill("2026-03-01");
  await emp.getByLabel("Phòng ban").selectOption({ label: "KT · Kỹ thuật" });
  await emp.getByRole("button", { name: "Tạo nhân viên" }).click();
  await expect(emp.getByRole("status")).toContainText("Đã tạo nhân viên");
  await page.getByRole("link", { name: `Nghi ${stamp}` }).click();

  const edit = page.getByRole("form", { name: "Sửa hồ sơ" });
  await edit.getByLabel("Họ tên").fill(`Nghỉ ${stamp}`);
  await edit.getByLabel("Email công việc").fill(`nghi${stamp}@e2e.test`);
  await edit.getByRole("button", { name: "Lưu hồ sơ" }).click();
  await expect(edit.getByRole("status")).toContainText("Đã lưu hồ sơ");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Nghỉ ${stamp}`);
  await expect(page.getByText("Không còn việc nào cần bàn giao.")).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);

  const leave = page.getByRole("form", { name: "Cho nghỉ việc" });
  const send = async (date: string) => {
    await leave.getByLabel("Ngày đầu tiên không còn làm việc").fill(date);
    await leave.getByLabel("Lý do").fill("Hết hợp đồng");
    await leave.getByRole("button", { name: "Cho nghỉ việc" }).click();
    const dialog = page.getByRole("dialog", { name: "Cho người này nghỉ việc?" });
    await expect(dialog).toContainText(`nghỉ việc từ ${date.split("-").reverse().join("/")}`);
    await expect(dialog).toContainText("số điện thoại");
    await expectAccessible(page);
    await dialog.getByRole("button", { name: "Cho nghỉ việc" }).click();
  };
  await send("2099-01-01");
  await expect(page.getByText(/^Sẽ nghỉ việc từ/)).toBeVisible();
  await page.getByRole("button", { name: "Huỷ ngày nghỉ việc" }).click();
  const undo = page.getByRole("dialog", { name: "Huỷ ngày nghỉ việc" });
  await undo.getByLabel("Lý do").fill("Nhập nhầm ngày");
  await undo.getByRole("button", { name: "Huỷ ngày nghỉ việc" }).click();
  await expect(leave).toBeVisible();
  await expect(page.getByText(/^Sẽ nghỉ việc từ/)).toHaveCount(0);
  await send(localDate(new Date()));
  await expect(page.getByText(/^Nghỉ việc từ/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Huỷ ngày nghỉ việc" })).toHaveCount(0);
  await expectAccessible(page);
  await expectNoHorizontalScroll(page);
});

test("HR: tạo phòng ban, nhân viên, chuyển phòng ban", async ({ page }) => {
  test.slow();
  const stamp = `${Date.now()}`;
  await login(page, "hr");
  await openPage(page, "/app/quan-ly/phong-ban");
  const dept = page.getByRole("form", { name: "Tạo phòng ban" });
  await dept.getByLabel("Mã (bắt buộc)", { exact: true }).fill(`P${stamp}`);
  await dept.getByLabel("Tên (bắt buộc)", { exact: true }).fill(`Phòng ${stamp}`);
  await dept.getByLabel("Thuộc chi nhánh").selectOption({ label: "HN · Hà Nội" });
  await dept.getByRole("button", { name: "Tạo phòng ban" }).click();
  await expect(dept.getByRole("status")).toContainText("Đã tạo phòng ban");

  await openPage(page, "/app/quan-ly/nhan-vien");
  const emp = page.getByRole("form", { name: "Tạo nhân viên" });
  await emp.getByLabel("Mã nhân viên (bắt buộc)", { exact: true }).fill(`A${stamp}`);
  await emp.getByLabel("Họ tên").fill(`An ${stamp}`);
  await emp.getByLabel("Ngày vào làm").fill("2026-03-01");
  await emp.getByLabel("Phòng ban").selectOption({ label: `P${stamp} · Phòng ${stamp}` });
  await emp.getByRole("button", { name: "Tạo nhân viên" }).click();
  await expect(emp.getByRole("status")).toContainText("Đã tạo nhân viên");
  await page.getByRole("link", { name: `An ${stamp}` }).click();
  const account = page.getByRole("form", { name: "Tạo tài khoản" });
  await expect(account).toBeVisible();
  await expectAccessible(page);
  // Mật khẩu tạm chỉ hiện một lần: form khác trên trang làm mới dữ liệu (nhân viên đã có tài khoản) cũng không gỡ nó.
  await account.getByLabel("Email đăng nhập").fill(`an${stamp}@e2e.test`);
  await account.getByRole("button", { name: "Tạo tài khoản" }).click();
  const secret = account.getByRole("status");
  await expect(secret).toContainText(/[2-9b-z]{5}(-[2-9b-z]{5}){3}/);
  const shown = await secret.textContent();
  const place = page.locator("form").filter({ has: page.getByLabel("Hiệu lực từ ngày") });
  await place.getByLabel("Hiệu lực từ ngày").fill("2026-04-01");
  await place.getByLabel("Phòng ban").selectOption({ label: "KT · Kỹ thuật" });
  await place.getByRole("button").click();
  await expect(page.getByRole("link", { name: "Xem tài khoản đăng nhập" })).toBeVisible();
  await expect(secret).toHaveText(shown!);

  await openPage(page, "/app/quan-ly/phong-ban");
  await page.getByRole("link", { name: `Phòng ${stamp}` }).click();
  const move = page.getByRole("form", { name: "Chuyển phòng ban" });
  await move.getByLabel("Chuyển tới dưới phòng ban").selectOption({ label: "KT · Kỹ thuật" });
  await move.getByRole("button", { name: "Chuyển phòng ban" }).click();
  await expect(move.getByRole("status")).toContainText("Đã chuyển phòng ban");
  await expect(page.getByText("phòng ban cha: Kỹ thuật")).toBeVisible();
  await expectAccessible(page);
});
