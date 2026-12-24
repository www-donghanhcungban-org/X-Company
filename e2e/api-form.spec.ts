import { createRequire } from "node:module";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { Row } from "./api-form.harness";

// ApiForm có ô nhập trong trình duyệt: chống ghi đè theo phiên bản, ô thiếu. Chạy trên trang thử (api-form.harness.tsx) vì
// các tình huống cần dữ liệu đổi đúng lúc; nút trên dòng của màn hình thật do manage.spec.ts phủ.

interface Esbuild {
  build(o: object): Promise<{ outputFiles: { text: string }[] }>;
}
let bundle = "";
test.beforeAll(async () => {
  // esbuild đi kèm tsx (phụ thuộc đã khai) — không thêm gói chỉ để gộp trang thử.
  const { build } = createRequire(createRequire(import.meta.url).resolve("tsx"))("esbuild") as Esbuild;
  const stub = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
  const out = await build({
    entryPoints: [path.resolve("e2e/api-form.harness.tsx")],
    bundle: true,
    write: false,
    jsx: "automatic",
    alias: {
      "next/navigation": stub("export const useRouter = () => window.harness;"),
      "next/link": stub("export default () => null;"),
    },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  bundle = out.outputFiles[0]!.text;
});

test.use({ serviceWorkers: "block" }); // page.route cần chặn service worker

/** Mở trang thử; trả danh sách thân yêu cầu đã gửi tới API (API giả luôn nhận). */
async function open(page: Page): Promise<unknown[]> {
  const bodies: unknown[] = [];
  await page.route("**/trang-thu", (r) =>
    r.fulfill({ contentType: "text/html; charset=utf-8", body: '<!doctype html><div id="root"></div>' }),
  );
  await page.route("**/api/app/**", async (r) => {
    bodies.push(r.request().postDataJSON());
    await r.fulfill({ json: r.request().url().endsWith("/secret") ? { secret: "abc-234" } : {} });
  });
  await page.goto("/trang-thu");
  await page.addScriptTag({ content: bundle });
  await expect(page.getByRole("button", { name: "Lưu" })).toBeVisible();
  return bodies;
}

/** Trang được làm mới từ nơi khác (nút trên dòng…) sau khi bản ghi đổi. */
async function refreshedWith(page: Page, row: Partial<Row>) {
  const version = await page.evaluate((x) => {
    window.harness.row = { ...window.harness.row, ...x };
    window.harness.refresh();
    return window.harness.row.version;
  }, row);
  await expect(page.getByText(`Bản đang có: ${version}`)).toBeVisible();
}

test("trang làm mới từ nơi khác: phiên bản gửi đi vẫn là bản của nội dung đang thấy → server báo 409 được", async ({
  page,
}) => {
  const bodies = await open(page);
  await page.getByLabel("Tên").fill("tôi sửa");
  await refreshedWith(page, { version: 4, name: "người khác sửa", status: "b" });
  await expect(page.getByLabel("Tên")).toHaveValue("tôi sửa");
  await page.getByRole("button", { name: "Lưu" }).click();
  await expect(page.getByText("Đã lưu.")).toBeVisible();
  expect(bodies).toEqual([{ name: "tôi sửa", status: "a", version: 3 }]);
});

test("lưu xong: nội dung và phiên bản cùng lấy từ bản mới; đang tải lại thì bấm nữa không gửi; focus không rơi", async ({
  page,
}) => {
  const bodies = await open(page);
  await page.evaluate(() => {
    window.harness.hold(true);
    // Có người khác lưu tiếp ngay sau lần lưu này: bản 5, không phải bản 4 của mình.
    window.harness.row = { id: "r1", version: 5, name: "bản năm", status: "b" };
  });
  await page.getByLabel("Tên").fill("tôi sửa");
  await page.getByLabel("Tên").press("Enter");
  const save = page.getByRole("button", { name: "Lưu" });
  await expect(page.getByText("Đã lưu.")).toBeVisible();
  await expect(save).toHaveAttribute("aria-disabled", "true");
  await page.getByLabel("Tên").press("Enter");
  await page.evaluate(() => window.harness.hold(false));
  await expect(save).toHaveAttribute("aria-disabled", "false");
  await expect(page.getByLabel("Tên")).toHaveValue("bản năm");
  await expect(page.getByLabel("Trạng thái")).toHaveValue("b");
  await expect(save).toBeFocused();
  await save.click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies).toEqual([
    { name: "tôi sửa", status: "a", version: 3 },
    { name: "bản năm", status: "b", version: 5 },
  ]);
});

test("form khai version: lưu xong câu Đã lưu còn đó, ô và phiên bản theo bản mới; nơi khác lưu thì cũng theo", async ({
  page,
}) => {
  const bodies = await open(page);
  const report = page.getByRole("button", { name: "Báo" });
  await page.evaluate(() => {
    window.harness.row = { ...window.harness.row, version: 4, name: "bốn" };
  });
  await page.getByLabel("Phần trăm").fill("50");
  await report.click();
  await expect(page.getByText("Bản đang có: 4")).toBeVisible();
  await expect(page.getByLabel("Phần trăm")).toHaveValue("bốn");
  await expect(page.getByText("Đã báo.")).toBeVisible();
  await expect(report).toBeFocused();
  await refreshedWith(page, { version: 5, name: "năm" });
  await expect(page.getByLabel("Phần trăm")).toHaveValue("năm");
  await expect(page.getByText("Đã báo.")).toBeVisible();
  await report.click();
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies).toEqual([
    { pct: "50", version: 3 },
    { pct: "năm", version: 5 },
  ]);
});

test("giá trị chỉ hiện một lần: trang làm mới từ nơi khác, kể cả lúc đang gửi, không gỡ nó", async ({
  page,
}) => {
  await open(page);
  let answer = () => {};
  const held = new Promise<void>((ok) => (answer = ok));
  await page.route("**/api/app/secret", async (r) => {
    await held;
    await r.fallback();
  });
  await page.getByRole("button", { name: "Tạo" }).click();
  await refreshedWith(page, { version: 4, status: "b" });
  answer();
  await expect(page.getByText("Mật khẩu tạm: abc-234")).toBeVisible();
  await refreshedWith(page, { version: 5 });
  await expect(page.getByText("Mật khẩu tạm: abc-234")).toBeVisible();
});

test("giá trị chỉ hiện một lần: trang đã làm mới, gửi lại bị từ chối → form, giá trị và câu lỗi đều còn", async ({
  page,
}) => {
  await open(page);
  const create = page.getByRole("button", { name: "Tạo" });
  await create.click();
  await expect(page.getByText("Mật khẩu tạm: abc-234")).toBeVisible();
  await refreshedWith(page, { version: 4, status: "b" });
  await page.route("**/api/app/secret", (r) =>
    r.fulfill({ status: 409, json: { code: "DUPLICATE", error: { message: "Đã có tài khoản" } } }),
  );
  await create.click();
  await expect(page.getByRole("alert")).toHaveText("Đã có tài khoản");
  await expect(page.getByText("Mật khẩu tạm: abc-234")).toBeVisible();
  await refreshedWith(page, { version: 5 });
  await expect(page.getByRole("alert")).toHaveText("Đã có tài khoản");
});

test("giá trị chỉ hiện một lần: trang làm mới lúc lần gửi đầu đang chờ rồi thất bại → câu lỗi vẫn hiện", async ({
  page,
}) => {
  await open(page);
  let answer = () => {};
  const held = new Promise<void>((ok) => (answer = ok));
  await page.route("**/api/app/secret", async (r) => {
    await held;
    await r.fulfill({ status: 409, json: { code: "DUPLICATE", error: { message: "Đã có tài khoản" } } });
  });
  await page.getByRole("button", { name: "Tạo" }).click();
  await refreshedWith(page, { version: 4, status: "b" });
  answer();
  await expect(page.getByRole("alert")).toHaveText("Đã có tài khoản");
});

test("giá trị chỉ hiện một lần: chưa tạo gì thì form vẫn theo dữ liệu mới", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("button", { name: "Tạo" })).toBeVisible();
  await refreshedWith(page, { version: 4, status: "b" });
  await expect(page.getByRole("button", { name: "Tạo" })).toHaveCount(0);
});

test("cùng chỗ trên trang chuyển sang bản ghi khác: không mang nội dung của bản ghi cũ sang", async ({
  page,
}) => {
  const bodies = await open(page);
  await page.getByLabel("Tên").fill("của r1");
  await refreshedWith(page, { id: "r2", version: 9, name: "của r2" });
  await expect(page.getByLabel("Tên")).toHaveValue("của r2");
  await page.getByRole("button", { name: "Lưu" }).click();
  await expect.poll(() => bodies).toEqual([{ name: "của r2", status: "a", version: 9 }]);
});

test("ô bắt buộc chỉ có khoảng trắng, nhóm ô tích bắt buộc chưa chọn: báo thiếu dưới ô, không gửi", async ({
  page,
}) => {
  const bodies = await open(page);
  const name = page.getByLabel("Tên");
  await name.fill("   ");
  await page.getByRole("button", { name: "Lưu" }).click();
  await expect(page.getByText("Vui lòng nhập hoặc chọn: Tên.")).toBeVisible();
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");

  const group = page.getByRole("group", { name: "Vai trò (bắt buộc)" });
  await page.getByRole("button", { name: "Gán" }).click();
  await expect(group.getByText("Vui lòng nhập hoặc chọn: Vai trò.")).toBeVisible();
  await expect(group.getByLabel("Anh")).toBeFocused();
  expect(bodies).toEqual([]);
  await group.getByLabel("Bình").check();
  await page.getByRole("button", { name: "Gán" }).click();
  await expect(page.getByText("Đã gán.")).toBeVisible();
  expect(bodies).toEqual([{ roles: ["b"] }]);
});

test("câu nối từ phản hồi (note): hiện sau khi lưu, lần gửi sau bị từ chối thì chỉ còn câu lỗi", async ({
  page,
}) => {
  await open(page);
  await page.route("**/api/app/giao", (r) => r.fulfill({ json: { note: "Có 1 cảnh báo." } }));
  const send = page.getByRole("button", { name: "Giao" });
  await send.click();
  await expect(page.getByText("Đã giao. Có 1 cảnh báo.")).toBeVisible();
  await page.route("**/api/app/giao", (r) =>
    r.fulfill({ status: 409, json: { code: "SHIFT_OVERLAP", error: { message: "Chồng giờ" } } }),
  );
  await expect(send).toHaveAttribute("aria-disabled", "false");
  await send.click();
  await expect(page.getByRole("alert")).toHaveText("Chồng giờ");
  await expect(page.getByText("Đã giao.")).toHaveCount(0);
});
