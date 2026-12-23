# Màn hình quản lý — cách thêm một màn hình mới

> Nền chung: `app/components/api-form.tsx` (client duy nhất), `app/components/ui.tsx` (khối server), `app/server/modules.ts` (sổ phân hệ), `requirePageAccess` ở `app/server/session.ts`. Luật lớp: [ARCHITECTURE.md](ARCHITECTURE.md); hợp đồng API: [API-CONTRACT.md](API-CONTRACT.md).

Nguyên tắc: màn hình quản lý là **server component**, đọc dữ liệu qua `lib/`, ghi qua API bằng `<ApiForm>`. Không viết client component mới cho form hay nút hành động — tổng JS tĩnh có trần (`perf-budget.json`), `ApiForm` đã nằm sẵn trong chunk của layout nên trang mới gần như không tăng JS.

## Các bước (cùng một PR)
1. **Nghiệp vụ và route:** hàm ở `lib/<miền>/` (quyền bằng `can()`/`authorize`, `audit.append` cùng giao dịch), route `app/api/app/.../route.ts` chỉ `export const POST = withActor(...)` của `lib/`, bật `{ idempotent: true }` (ApiForm luôn gửi `Idempotency-Key`). ApiForm chỉ gửi POST.
2. **OpenAPI:** thêm mục ở `scripts/gen-openapi.ts` (`ROUTE_PATTERNS` + registry), chạy `npm run -s gen:openapi`.
3. **Trang:** `app/app/(secure)/quan-ly/<phan-he>/page.tsx`; dòng đầu là `await requirePageAccess("<action>")`.
4. **Sổ phân hệ:** một mục trong `MODULES` (`app/server/modules.ts`) với cùng điều kiện quyền: `visible: (a) => canSomewhere(a, "<action>")`. Menu và `/app/quan-ly` tự cập nhật.
5. **`docs/ROUTES.md`** (trang + API) và **`perf-budget.json`** (`200` KB, `15` request như các trang nội bộ khác).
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
- **Lỗi theo ô:** ô thiếu/sai ràng buộc HTML (`required`, `min`, `maxLength`…) bị chặn trước khi hỏi xác nhận; ô bắt buộc chỉ có khoảng trắng và nhóm ô tích bắt buộc chưa chọn ô nào cũng là thiếu; server trả `fields[].path` trùng `name` (hoặc con của nó) thì hiện dưới đúng ô. Schema zod mới phải khai thông điệp tiếng Việt cho ràng buộc HTML không kiểm được — thông điệp mặc định của zod là tiếng Anh.
- **409:** không tự tải lại, vì dòng sẽ biến mất cùng thông báo lỗi. Form một nút hiện lỗi kèm nút "Tải lại dữ liệu"; form có ô nhập giữ nguyên nội dung người dùng đang gõ, thông điệp của API phải nói cần mở lại trang.
- **Phiên bản đi cùng nội dung:** form có ô nhập gửi `values` của đúng lần render đã dựng ô nhập. Trang được làm mới từ nơi khác (nút trên dòng…) không đổi nội dung lẫn phiên bản sẽ gửi, nên server vẫn báo 409 được. Chỉ sau khi chính form lưu thành công, hoặc khi `action` đổi (bản ghi khác), ô nhập mới được dựng lại từ dữ liệu mới. Vì vậy đường dẫn `action` phải chứa id của bản ghi đang sửa; nếu không, đặt `key` theo id. Hai form cùng sửa một bản ghi trên một trang: khai `version={row.version}` cho cả hai (ô nhập và `values` dựng lại theo bản mới, câu "Đã lưu" còn nguyên), nếu không form còn lại sẽ nhận 409 sau khi form kia lưu. Đừng dùng `key` theo phiên bản, kể cả ở `<li>` chứa form: cả form bị gỡ cùng câu thành công.
- **Nút gửi khoá tới khi dữ liệu mới về:** bấm thêm trong lúc tải lại không gửi lần nữa.
- **Không có quyền xem trang:** hiện trang 404 của khu nội bộ (`app/app/(secure)/not-found.tsx`), cùng quy ước "404 cả khi không có quyền đọc" của API. Mã HTTP của trang là **200** vì `loading.tsx` đã gửi phần khung trước khi trang chạy; test phải kiểm nội dung, không kiểm mã. API vẫn trả 403/404 thật.
- **Hiện mục trong menu không phải là quyền:** `canSomewhere` chỉ trả lời "có vai trò ở phạm vi nào đó"; dữ liệu và thao tác vẫn lọc bằng `can()` với tài nguyên cụ thể.
- **Giá trị chỉ hiện một lần** (mật khẩu tạm): API khai `{ idempotent: true, oneTimeFields: ["x"] }` để bản lưu phát lại mang `null`; form khai `reveal="x"` để nối giá trị vào thông báo thành công. Form có `reveal` không làm mới trang sau khi lưu (làm mới có thể gỡ form cùng giá trị đang hiện). Form khác trên trang hay đồng bộ nền vẫn làm mới được: trang gỡ form theo dữ liệu thì bọc form bằng `<KeepRevealed key={id}>`; gửi lại bị từ chối thì form, giá trị đang hiện và câu lỗi đều còn.
- **Nối câu từ phản hồi** (cảnh báo, kết quả phụ): form khai `note="<trường>"`, API luôn trả chuỗi. Khác `reveal`: trang vẫn làm mới và câu mất ở lần gửi sau.
- **Hết thứ để gửi** (đã thêm đủ mọi phạm vi): giữ `ApiForm`, bỏ `submit` và thay ô nhập bằng `EmptyState`, để câu "Đã lưu" của lần gửi cuối còn được đọc; focus về form.
- **Thao tác chiếm được tài khoản hoặc không đảo ngược** (đặt lại mật khẩu): đòi xác thực lại bằng `withReauth` (`lib/identity/account.ts`) và `<ReauthFields />` (`app/components/account-forms.tsx`).
- **Tải tệp:** form có ô `type="file"` được gửi nguyên dạng `multipart/form-data` (vd. `/api/app/tasks/:id/evidence-file`); khi đó `values`, `kind` và ô lý do của hộp xác nhận không được gửi; hằng số đặt trong `<input type="hidden">` (mẫu: `TaskRef` ở `app/components/task-parts.tsx`). Trang có nhiều danh sách: `<Pager name="…" label="…">`, mỗi danh sách một tham số.
