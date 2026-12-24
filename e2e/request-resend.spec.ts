// Gửi lại đơn từ nháp (SPEC-pwa S-PWA-10, S-PWA-11): máy chủ đã nhận đơn thì không được có đơn thứ hai; nháp không ghi đè ô người
// dùng vừa sửa, không nằm lại trên máy quá hạn, không có nháp rỗng.
import { expect, test, type Page } from "@playwright/test";
import { failOnCspViolation, login, logout, openPage, settled } from "./helpers";

failOnCspViolation();
test.use({ serviceWorkers: "block" }); // page.route phải thấy mọi request

const form = (page: Page, name: string) =>
  page.locator("form").filter({ has: page.getByRole("heading", { name }) });
const leave = (page: Page) => form(page, "Xin nghỉ");
const ot = (page: Page) => form(page, "Làm thêm giờ");
const adj = (page: Page) => form(page, "Đề nghị sửa công");
const drafts = (page: Page) =>
  page.evaluate(() => {
    const m = JSON.parse(localStorage.getItem("xc-device") ?? "{}") as { drafts?: object };
    return Object.keys(m.drafts ?? {});
  });
const countOf = (page: Page, type: string) =>
  page.evaluate(async (type) => {
    const r = await fetch("/api/app/me/requests?limit=100");
    const { items } = (await r.json()) as { items: { type: string }[] };
    return items.filter((i) => i.type === type).length;
  }, type);
/** Đợi trang chạy xong mã (điền nháp nằm trong effect). */
const open = (page: Page) => page.goto("/app/attendance", { waitUntil: "networkidle" });

async function fillOt(page: Page, date: string, reason: string) {
  await ot(page).getByLabel("Ngày").fill(date);
  await ot(page).getByLabel("Số phút").fill("30");
  await ot(page).getByLabel("Lý do").fill(reason);
}
async function sendOt(page: Page) {
  await ot(page).getByRole("checkbox").check();
  await ot(page).getByRole("button", { name: "Gửi đơn OT" }).click();
}
/** Máy chủ xử lý xong yêu cầu đầu tiên nhưng phản hồi không về tới trình duyệt. */
async function loseFirstResponse(page: Page, path: string) {
  await page.route(
    `**${path}`,
    async (route) => {
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    },
    { times: 1 },
  );
}

test("S-PWA-11: rời trang khi đơn đang gửi rồi quay lại → form tự trống và báo đã gửi", async ({ page }) => {
  await login(page, "nv2");
  await open(page);
  const before = await countOf(page, "ot");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/app/ot-requests", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await fillOt(page, "2027-03-08", "Đơn gửi chậm");
  await sendOt(page);
  const nav = page.getByRole("navigation", { name: "Điều hướng ứng dụng" });
  await nav.getByRole("link", { name: "Hôm nay" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Hôm nay" })).toBeVisible();
  await nav.getByRole("link", { name: "Chấm công" }).click();
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("Đơn gửi chậm");
  await expect(ot(page).getByRole("status")).toContainText("có thể đã được gửi");
  release();
  await expect(ot(page).getByRole("status")).toContainText("Đã gửi đơn");
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("");
  await expect(ot(page).getByLabel("Ngày")).toHaveValue("");
  expect(await drafts(page)).toEqual([]);
  expect(await countOf(page, "ot")).toBe(before + 1);
  await logout(page);
});

test("S-PWA-11: đã ghi đơn mà mất phản hồi → tải lại, gửi từ nháp vẫn chỉ một đơn", async ({ page }) => {
  await login(page, "nv2");
  await open(page);
  const before = await countOf(page, "ot");
  await loseFirstResponse(page, "/api/app/ot-requests");
  await fillOt(page, "2027-03-09", "Đơn mất phản hồi");
  await sendOt(page);
  await expect(ot(page).getByRole("status")).toContainText("Không kết nối được máy chủ");
  await page.reload();
  await settled(page);
  await expect(ot(page).getByRole("status")).toContainText("có thể đã được gửi");
  // Sửa rồi trả lại như cũ vẫn là đơn ấy.
  await ot(page).getByLabel("Số phút").fill("31");
  await ot(page).getByLabel("Số phút").fill("30");
  await sendOt(page);
  await expect(ot(page).getByRole("status")).toContainText("Đã gửi đơn");
  expect(await countOf(page, "ot")).toBe(before + 1);
  expect(await drafts(page)).toEqual([]);
  // Nội dung khác là đơn mới.
  await fillOt(page, "2027-03-10", "Đơn khác");
  await sendOt(page);
  await expect(ot(page).getByLabel("Lý do")).toHaveValue("");
  expect(await countOf(page, "ot")).toBe(before + 2);
  await logout(page);
});

test("S-PWA-11: đơn nghỉ gõ lại lý do khác sau khi mất phản hồi → nhắc xem đơn của tôi, không tự tạo đơn thứ hai", async ({
  page,
}) => {
  await login(page, "nv2");
  await open(page);
  const before = await countOf(page, "leave");
  await loseFirstResponse(page, "/api/app/leave-requests");
  await leave(page).getByLabel("Loại nghỉ").selectOption({ label: "Nghỉ không lương" });
  await leave(page).getByLabel("Ngày (bắt buộc)").fill("2027-03-11");
  await leave(page).getByLabel("Lý do").fill("lý do ban đầu");
  const send = leave(page).getByRole("button", { name: "Gửi đơn nghỉ" });
  const status = leave(page).getByRole("status");
  await send.click();
  await expect(status).toContainText("Không kết nối được máy chủ");
  await page.reload();
  await settled(page);
  await expect(status).toHaveText(/có thể đã được gửi.*đơn của tôi/i);
  await leave(page).getByLabel("Lý do").fill("lý do gõ lại");
  const [refused] = await Promise.all([page.waitForResponse("**/api/app/leave-requests"), send.click()]);
  expect(refused.status()).toBe(422);
  await expect(send).toBeEnabled();
  await expect(status).toHaveText(/có thể đã được gửi.*đơn của tôi/i);
  expect(await countOf(page, "leave")).toBe(before + 1);
  await send.click(); // đã được nhắc mà vẫn gửi: là chủ ý
  await expect(status).toContainText("Đã gửi đơn");
  expect(await countOf(page, "leave")).toBe(before + 2);
  await logout(page);
});

test("S-PWA-11: hai tab cùng mở một nháp, gửi ở tab này → tab kia tự trống, không ghi nháp lại", async ({
  page,
}) => {
  await login(page, "nv2");
  await open(page);
  await fillOt(page, "2027-03-12", "Hai tab");
  const second = await page.context().newPage();
  await open(second);
  await expect(ot(second).getByLabel("Lý do")).toHaveValue("Hai tab");
  await adj(second).getByLabel("Lý do").fill("đang gõ dở ở tab hai");
  await sendOt(page);
  await expect(ot(second).getByRole("status")).toContainText("Đã gửi đơn");
  await expect(ot(second).getByLabel("Lý do")).toHaveValue("");
  await expect(adj(second).getByLabel("Lý do")).toHaveValue("đang gõ dở ở tab hai"); // đơn khác không bị đụng
  await ot(second).getByRole("checkbox").check();
  expect(await drafts(second)).toEqual(["adj"]);
  await second.close();
  await logout(page);
});

test("S-PWA-10: ô người dùng sửa khi mã trang về chậm không bị nháp ghi đè, kể cả ô chọn", async ({
  page,
}) => {
  await login(page, "nv2");
  await open(page);
  await adj(page).getByLabel("Lý do").fill("quên chấm");
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/_next/static/**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.reload({ waitUntil: "commit" });
  const kind = adj(page).getByRole("combobox");
  await kind.selectOption("out");
  await adj(page).getByLabel("Giờ").fill("17:30");
  release();
  await expect(adj(page).getByLabel("Lý do")).toHaveValue("quên chấm"); // nháp đã điền vào ô còn trống
  await expect(kind).toHaveValue("out");
  await expect(adj(page).getByLabel("Giờ")).toHaveValue("17:30");
  // Ô chọn chưa đụng tới thì vẫn được điền từ nháp.
  await page.unroute("**/_next/static/**/*.js");
  await adj(page).getByLabel("Ngày").fill("2027-03-15");
  await page.reload();
  await settled(page);
  await expect(adj(page).getByLabel("Ngày")).toHaveValue("2027-03-15");
  await expect(kind).toHaveValue("out");
  await logout(page);
});

test("S-PWA-10: nháp quá 72 giờ bị xoá khỏi máy ngay ở trang đăng nhập; nháp còn hạn thì giữ", async ({
  page,
  context,
}) => {
  await login(page, "nv2");
  await open(page);
  await ot(page).getByLabel("Lý do").fill("nháp cũ");
  await adj(page).getByLabel("Lý do").fill("nháp mới");
  await page.evaluate(() => {
    const m = JSON.parse(localStorage.getItem("xc-device")!) as { drafts: { ot: { at: number } } };
    m.drafts.ot.at -= 73 * 3_600_000;
    localStorage.setItem("xc-device", JSON.stringify(m));
  });
  await context.clearCookies();
  await openPage(page, "/app/login");
  await expect.poll(() => drafts(page)).toEqual(["adj"]);
  expect(await page.evaluate(() => localStorage.getItem("xc-device"))).not.toContain("nháp cũ");
  await login(page, "nv2");
  await open(page);
  await expect(adj(page).getByLabel("Lý do")).toHaveValue("nháp mới");
  await logout(page);
});

test("S-PWA-10: chỉ tích ô đồng ý, hoặc gõ rồi xoá hết → không có nháp, đăng xuất không hỏi", async ({
  page,
}) => {
  await login(page, "nv2");
  await open(page);
  await ot(page).getByRole("checkbox").check();
  await ot(page).getByRole("checkbox").uncheck();
  expect(await drafts(page)).toEqual([]);
  await ot(page).getByLabel("Lý do").fill("gõ nhầm");
  expect(await drafts(page)).toEqual(["ot"]);
  await ot(page).getByLabel("Lý do").fill("");
  expect(await drafts(page)).toEqual([]);
  await openPage(page, "/app/me");
  await page.getByRole("button", { name: "Đăng xuất" }).click();
  await expect(page).toHaveURL(/\/app\/login$/); // không có hộp thoại chặn lại
});
