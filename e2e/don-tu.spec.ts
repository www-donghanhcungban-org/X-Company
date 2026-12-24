import { expect, test, type Locator, type Page } from "@playwright/test";
import { localDate } from "../lib/nen/time.ts";
import {
  expectAccessible,
  expectNoHorizontalScroll,
  failOnCspViolation,
  login,
  logout,
  openPage,
} from "./helpers";

failOnCspViolation();

// Đơn công tác, tạo hộ, bình luận trên đơn ở 320 px (S-AT-64, S-AT-65, S-AT-67). Dùng nv3 ở ngày xa; mọi đơn được xử lý trong ca
// nên hộp duyệt trở lại như trước.
test.use({ viewport: { width: 320, height: 800 } });
const NAME = "Đinh Văn Ba";
const inDays = (n: number) => localDate(new Date(Date.now() + n * 86_400_000));
const vn = (iso: string) => iso.split("-").reverse().join("/");

async function check(page: Page) {
  await expectNoHorizontalScroll(page);
  await expectAccessible(page);
}

test("nhân viên gửi đơn công tác → trưởng nhóm duyệt; hai bên bình luận trên đơn nghỉ; trưởng nhóm tạo hộ đơn, không tự duyệt (S-AT-64, S-AT-65, S-AT-67)", async ({
  page,
}) => {
  test.slow(); // bốn lượt đăng nhập
  const [from, to, leaveDate, behalf] = [inDays(200), inDays(202), inDays(210), inDays(220)];

  await login(page, "nv3");
  await openPage(page, "/app/attendance");
  const trip = page.getByRole("form", { name: "Công tác, làm từ xa" });
  // Câu "được giữ làm nháp" chỉ đúng với các đơn đứng sau nó; đơn công tác không giữ nháp.
  const about = page.getByText("được giữ làm nháp trên máy này");
  await expect(about).toBeVisible();
  const notice = await about.elementHandle();
  const afterNotice = (form: Locator) =>
    form.evaluate(
      (f, n) => Boolean(n!.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING),
      notice,
    );
  expect(await afterNotice(trip), "đơn công tác đứng trước câu nói về nháp").toBe(false);
  await trip.getByLabel("Hình thức").selectOption({ label: "Công tác" });
  await trip.getByLabel("Từ ngày").fill(from);
  await trip.getByLabel("Đến hết ngày").fill(to);
  await trip
    .getByLabel("Người phụ trách")
    .selectOption({ label: await optionWith(page, "Trần Trưởng Nhóm") });
  await trip.getByLabel("Lý do").fill("Khảo sát công trường");
  await check(page);
  await trip.getByRole("button", { name: "Gửi đơn công tác, từ xa" }).click();
  await expect(trip.getByRole("status")).toContainText("Đã gửi đơn");
  const leave = page.locator("form").filter({ has: page.getByRole("heading", { name: "Xin nghỉ" }) });
  expect(await afterNotice(leave), "đơn nghỉ đứng sau câu nói về nháp").toBe(true);
  await leave.getByLabel("Loại nghỉ").selectOption({ label: "Nghỉ không lương" });
  await leave.getByLabel("Ngày (bắt buộc)").fill(leaveDate);
  await leave.getByRole("button", { name: "Gửi đơn nghỉ" }).click();
  await expect(leave.getByRole("status")).toContainText("Đã gửi đơn");
  await logout(page);

  await login(page, "tl");
  await openPage(page, "/app/approvals");
  const mine = page.getByRole("listitem").filter({ hasText: NAME });
  const tripItem = mine.filter({ hasText: "Khảo sát công trường" });
  await expect(tripItem).toContainText(`Công tác · ${vn(from)} – ${vn(to)} · phụ trách: Trần Trưởng Nhóm`);
  await expect(tripItem.getByRole("link", { name: /Bình luận/ })).toHaveCount(0);
  await tripItem.getByRole("button", { name: "Duyệt" }).click();
  await expect(tripItem).toHaveCount(0);

  const leaveItem = mine.filter({ hasText: vn(leaveDate) });
  await leaveItem.getByRole("link", { name: "Bình luận (0)" }).click();
  const thread = page.getByRole("form", { name: "Bình luận về đơn" });
  await thread.getByLabel("Nội dung").fill("Ai thay ca hôm đó?");
  await thread.getByRole("button", { name: "Gửi bình luận" }).click();
  await expect(leaveItem.first().getByText("Ai thay ca hôm đó?", { exact: true })).toBeVisible();
  await check(page);

  // Tạo hộ: đơn đứng tên nhân viên, người tạo không thấy nó trong hộp duyệt của mình.
  await openPage(page, "/app/approvals");
  const open = page.locator("details").filter({ hasText: "Đơn công tác, làm từ xa" });
  await open.locator("summary").click();
  const form = open.locator("form");
  await form.getByLabel("Nhân viên").selectOption({ label: await optionWith(page, NAME) });
  await form.getByLabel("Hình thức").selectOption({ label: "Làm từ xa" });
  await form.getByLabel("Từ ngày").fill(behalf);
  await form.getByLabel("Đến hết ngày").fill(behalf);
  await form
    .getByLabel("Người phụ trách")
    .selectOption({ label: await optionWith(page, "Trần Trưởng Nhóm") });
  await form.getByLabel("Lý do").fill("Trực từ nhà");
  await check(page);
  await form.getByRole("button", { name: "Gửi đơn công tác, từ xa hộ" }).click();
  await expect(form.getByRole("status")).toBeVisible();
  await openPage(page, "/app/approvals");
  await expect(leaveItem).toHaveCount(1);
  await expect(mine.filter({ hasText: vn(behalf) })).toHaveCount(0);
  await logout(page);

  await login(page, "nv3");
  await openPage(page, "/app/don-cua-toi");
  const row = (text: string) => page.getByRole("listitem").filter({ hasText: text });
  await expect(row(vn(from))).toContainText("Đã duyệt");
  await row(vn(leaveDate)).getByRole("link", { name: "Bình luận (1)" }).click();
  await expect(page.getByText("Ai thay ca hôm đó?", { exact: true })).toBeVisible();
  await thread.getByLabel("Nội dung").fill("Anh Tư nhận thay");
  await thread.getByRole("button", { name: "Gửi bình luận" }).click();
  await expect(page.getByText("Anh Tư nhận thay", { exact: true })).toBeVisible();
  await check(page);
  // Dọn: huỷ hai đơn còn chờ.
  for (const day of [leaveDate, behalf]) {
    await openPage(page, "/app/don-cua-toi");
    await row(vn(day)).getByRole("button", { name: "Huỷ đơn" }).click();
    await page
      .getByRole("dialog", { name: "Huỷ đơn này?" })
      .getByRole("button", { name: "Huỷ đơn đã gửi" })
      .click();
    await expect(row(vn(day))).toContainText("Đã huỷ");
  }
  await logout(page);
});

/** Nhãn đầy đủ (mã · tên) của lựa chọn chứa `name`: mã nhân viên do seed sinh. */
const optionWith = async (page: Page, name: string): Promise<string> =>
  (await page.locator("option").filter({ hasText: name }).first().textContent()) ?? "";
