# Màn hình quản lý — cách thêm một màn hình mới

> Nền chung: `app/components/api-form.tsx` (client duy nhất), `app/components/ui.tsx` (khối server), `app/server/modules.ts` (sổ phân hệ), `requirePageAccess` ở `app/server/session.ts`. Luật lớp: [ARCHITECTURE.md](ARCHITECTURE.md); hợp đồng API: [API-CONTRACT.md](API-CONTRACT.md).

Nguyên tắc: màn hình quản lý là **server component**, đọc dữ liệu qua `lib/`, ghi qua API bằng `<ApiForm>`. Không viết client component mới cho form hay nút hành động — tổng JS tĩnh có trần (`perf-budget.json`), `ApiForm` đã nằm sẵn trong chunk của layout nên trang mới gần như không tăng JS.

## Các bước (cùng một PR)
1. **Nghiệp vụ và route:** hàm ở `lib/<miền>/` (quyền bằng `can()`/`authorize`, `audit.append` cùng giao dịch), route `app/api/app/.../route.ts` chỉ `export const POST = withActor(...)` của `lib/`, bật `{ idempotent: true }` (ApiForm luôn gửi `Idempotency-Key`). ApiForm chỉ gửi POST.
2. **OpenAPI:** thêm mục ở `scripts/gen-openapi.ts` (`ROUTE_PATTERNS` + registry), chạy `npm run -s gen:openapi`.
3. **Trang:** `app/app/(secure)/quan-ly/<phan-he>/page.tsx`; dòng đầu là `await requirePageAccess("<action>")`.
4. **Sổ phân hệ:** một mục trong `MODULES` (`app/server/modules.ts`) với cùng điều kiện quyền: `visible: (a) => canSomewhere(a, "<action>")`. Menu và `/app/quan-ly` tự cập nhật.
5. **`docs/ROUTES.md`** (trang + API) và **`perf-budget.json`** (`200` KB, `14` request như các trang nội bộ khác).
6. **Chuỗi:** `messages/vi.server.json` (server component dùng `t` của `@/lib/i18n`) + mô tả ở `messages/vi.context.json`. Không đưa chuỗi vào `vi.json`/`vi.app.json` — chúng đi vào JS trình duyệt.
7. **Test:** ca quyền ở `tests/http/authz-coverage.ts` + test HTTP; `tests/unit/admin-ui.test.tsx` tự bắt trang thiếu `requirePageAccess` hoặc thiếu mục `MODULES`; e2e: thêm đường dẫn vào `byRole` ở `e2e/pages.spec.ts` (axe + không cuộn ngang ở 320 px) và một luồng ghi chính.
8. Kiểm: `npm run -s typecheck` · `npm run -s lint` · `npm run -s check:arch` · `npm run -s build` rồi `npm run -s check:perf-budget`.

## Nút hành động trên dòng (mã thật, `app/app/(secure)/approvals/page.tsx`)
```tsx
<ApiForm
  action={["/api/app/approvals", i.type, i.id, "reject"].join("/")}
  submit={t("approvals.reject")}
  success={t("approvals.rejected")}
  plain
  confirm={{
    title: t("approvals.rejectTitle"),
    object: t("approvals.subject", { type: TYPE[i.type] ?? i.type, name: i.employeeName }),
    consequence: t("approvals.rejectConsequence"),
    confirmLabel: t("approvals.rejectConfirm"),
    cancelLabel: t("approvals.rejectCancel"),
    reasonLabel: t("approvals.rejectReason"),
    reasonField: "note", // body: { note: "<lý do>" }
  }}
/>
```
Hằng số gửi kèm (vd. phiên bản để chống ghi đè) đi qua `values={{ version: row.version }}`. Đặt mỗi dòng trong `<li>` hoặc `<tr>`: khi dòng biến mất, focus tự sang dòng kế.

## Danh sách + form tạo mới (khuôn, thay `phan-he`/`x.manage`/khoá chuỗi)
```tsx
export default async function Page({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const { actor } = await requirePageAccess("x.manage");
  const params = await searchParams;
  const page = await listX(getPool(), actor, { limit: 20, offset: offsetOf(params.offset) }); // trả toPage(...)
  return (
    <>
      <h1>{t("x.title")}</h1>
      <DataTable caption={t("x.title")} head={[t("x.name"), t("x.status")]} empty={t("x.empty")}>
        {page.items.map((r) => (
          <tr key={r.id}>
            <td>{r.name}</td>
            <td><StatusBadge tone={r.active ? "ok" : "warn"}>{LABEL[r.status]}</StatusBadge></td>
          </tr>
        ))}
      </DataTable>
      <Pager base="/app/quan-ly/phan-he" params={params} page={page} />
      <h2 id="tao">{t("x.create")}</h2>
      <ApiForm action="/api/app/x" submit={t("x.create")} success={t("x.created")} labelledBy="tao" reset>
        <Field name="name" label={t("x.name")} required maxLength={200} />
        <Field name="starts_at" label={t("x.startsAt")} type="datetime-local" />
      </ApiForm>
    </>
  );
}
```

## Ô nhập → JSON (`app/components/form-json.pure.ts`)
| Khai trên `Field` | JSON gửi đi |
|---|---|
| `type="number"` hoặc `kind="int"` | số nguyên; không đọc được → giữ chuỗi để server báo lỗi đúng ô |
| `type="checkbox"` | `true`/`false` |
| `options` + `kind="bool"` (giá trị `"true"`/`"false"`) | `true`/`false` |
| `type="time" kind="minutes"` | số phút từ 00:00 (`08:30` → `510`); không khai `kind` → chuỗi `"08:30"` |
| `type="datetime-local"` | giờ Việt Nam → ISO UTC (`Z`) |
| `options` + `multiple`, hoặc `options` + `type="checkbox"` | mảng chuỗi (không chọn → `[]`) |
| tên có dấu chấm `address.city` | `{ "address": { "city": … } }` (không dựng mảng theo chỉ số) |
| bỏ trống | `null`; `empty="omit"` bỏ khoá; `empty="keep"` gửi `""` |

## Hành vi cần biết
- **Lỗi theo ô:** ô thiếu/sai ràng buộc HTML (`required`, `min`, `maxLength`…) bị chặn trước khi hỏi xác nhận; server trả `fields[].path` trùng `name` (hoặc con của nó) thì hiện dưới đúng ô. Schema zod mới phải khai thông điệp tiếng Việt cho ràng buộc HTML không kiểm được — thông điệp mặc định của zod là tiếng Anh.
- **409:** form một nút tự tải dữ liệu mới. Form có ô nhập thì **không** tự tải: phiên bản mới ghép với nội dung cũ sẽ ghi đè bản của người khác; thông điệp của API phải nói cần mở lại trang.
- **Không có quyền xem trang:** hiện trang 404 của khu nội bộ (`app/app/(secure)/not-found.tsx`), cùng quy ước "404 cả khi không có quyền đọc" của API. Mã HTTP của trang là **200** vì `loading.tsx` đã gửi phần khung trước khi trang chạy; test phải kiểm nội dung, không kiểm mã. API vẫn trả 403/404 thật.
- **Hiện mục trong menu không phải là quyền:** `canSomewhere` chỉ trả lời "có vai trò ở phạm vi nào đó"; dữ liệu và thao tác vẫn lọc bằng `can()` với tài nguyên cụ thể.
- Ô mật khẩu và tải tệp lên: ApiForm bỏ qua ô `type="file"`; tải tệp cần client riêng.
