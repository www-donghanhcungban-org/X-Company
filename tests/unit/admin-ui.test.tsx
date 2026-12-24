// Nền màn hình quản lý (docs/design/ADMIN-UI.md): FormData → JSON, khối giao diện server, sổ phân hệ, quyền vào trang.
// Hành vi trong trình duyệt của ApiForm (CSRF, focus, bấm đúp, xác nhận) do e2e/manage.spec.ts phủ.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { controlFor, formToJson, setPath, type Control } from "../../app/components/form-json.pure.ts";
import { DataTable, Field, Pager, StatusBadge } from "../../app/components/ui.tsx";
import { MODULES, visibleModules } from "../../app/server/modules.ts";
import { dateParam, offsetOf, pageHref, textParam } from "../../app/server/page-params.ts";
import { canSomewhere, type ActorContext, type Grant } from "../../lib/authz/index.ts";

const html = (n: ReactElement) => renderToStaticMarkup(n);
const c = (name: string, value: string, extra: Partial<Control> = {}): Control => ({
  name,
  value,
  type: "text",
  disabled: false,
  dataset: {},
  ...extra,
});
const one = (value: string, extra: Partial<Control> = {}) => formToJson([c("x", value, extra)]).x;

test("thẻ Phê duyệt nêu cả giờ dự án (quản lý dự án chỉ duyệt được loại này)", () => {
  assert.match(MODULES.find((m) => m.href === "/app/approvals")!.description, /giờ dự án/);
});

describe("formToJson", () => {
  test("bỏ trống: null mặc định (kể cả toàn khoảng trắng), omit bỏ khoá, keep giữ chuỗi; số 0 không phải trống", () => {
    assert.deepEqual(formToJson([c("a", ""), c("b", "  "), c("d", "", { dataset: { empty: "omit" } })]), {
      a: null,
      b: null,
    });
    assert.equal(one("", { dataset: { empty: "keep" } }), "");
    assert.equal(one("", { type: "number" }), null);
    assert.equal(one("0", { type: "number" }), 0);
  });

  test("int: số nguyên an toàn; giá trị lạ giữ nguyên chuỗi để server báo lỗi đúng ô", () => {
    assert.equal(one("-12", { type: "number" }), -12);
    assert.equal(one("7", { type: "hidden", dataset: { kind: "int" } }), 7);
    for (const bad of ["1.5", "1e3", "abc", "9".repeat(17)]) assert.equal(one(bad, { type: "number" }), bad);
  });

  test("bool: checkbox theo tích (không tích = false, không mất khoá); select theo chuỗi", () => {
    assert.equal(one("on", { type: "checkbox", checked: true }), true);
    assert.equal(one("on", { type: "checkbox", checked: false }), false);
    assert.equal(one("false", { type: "select-one", dataset: { kind: "bool" } }), false);
    assert.equal(one("true", { type: "select-one", dataset: { kind: "bool" } }), true);
    assert.equal(one("", { type: "select-one", dataset: { kind: "bool" } }), null);
  });

  test("minutes từ HH:MM; 00:00 là 0; không khai kind thì giữ chuỗi giờ", () => {
    const m = { type: "time", dataset: { kind: "minutes" } };
    assert.equal(one("08:30", m), 510);
    assert.equal(one("00:00", m), 0);
    assert.equal(one("8h", m), "8h");
    assert.equal(one("08:30", { type: "time" }), "08:30");
  });

  test("datetime-local là giờ Việt Nam → ISO UTC (qua nửa đêm, có giây), không theo múi giờ thiết bị", () => {
    const d = { type: "datetime-local" };
    assert.equal(one("2026-12-23T08:00", d), "2026-12-23T01:00:00.000Z");
    assert.equal(one("2026-01-01T06:59:30", d), "2025-12-31T23:59:30.000Z");
    assert.equal(one("hôm qua", d), "hôm qua");
  });

  test("list: nhóm checkbox cùng tên và select nhiều lựa chọn; không chọn gì → []", () => {
    const box = (v: string, checked: boolean) =>
      c("roles", v, { type: "checkbox", checked, dataset: { kind: "list" } });
    assert.deepEqual(formToJson([box("hr", true), box("sales", false), box("editor", true)]), {
      roles: ["hr", "editor"],
    });
    assert.deepEqual(formToJson([box("hr", false)]), { roles: [] });
    const sel = { type: "select-multiple", selectedOptions: [{ value: "a" }, { value: "b" }] };
    assert.deepEqual(one("a", sel), ["a", "b"]);
  });

  test("tên có dấu chấm → lồng; bỏ nút, ô không tên, ô disabled, radio không chọn", () => {
    assert.deepEqual(
      formToJson([
        c("address.city", "Huế"),
        c("address.geo.lat", "16", { type: "number" }),
        c("", "bỏ"),
        c("go", "bỏ", { type: "submit" }),
        c("off", "bỏ", { disabled: true }),
        c("kind", "a", { type: "radio", checked: false }),
        c("kind", "b", { type: "radio", checked: true }),
      ]),
      { address: { city: "Huế", geo: { lat: 16 } }, kind: "b" },
    );
  });

  test("setPath không sửa đối tượng con dùng chung (hằng `values` của form)", () => {
    const shared = { a: 1 };
    const body: Record<string, unknown> = { meta: shared };
    setPath(body, "meta.reason", "x");
    assert.deepEqual(body, { meta: { a: 1, reason: "x" } });
    assert.deepEqual(shared, { a: 1 });
  });

  test("controlFor: đúng tên, cha gần nhất, không có ô → null", () => {
    const names = new Set(["ids", "address.city"]);
    assert.equal(controlFor(names, "address.city"), "address.city");
    assert.equal(controlFor(names, "ids.2"), "ids");
    assert.equal(controlFor(names, "address"), null);
    assert.equal(controlFor(names, ""), null);
  });
});

describe("khối giao diện server", () => {
  test("Field: nhãn gắn ô, đánh dấu bắt buộc, gợi ý + chỗ chứa lỗi đều trong aria-describedby", () => {
    const m = html(
      <Field name="address.city" label="Thành phố" hint="Theo giấy phép" required kind="text" empty="keep" />,
    );
    const id = /<label for="([^"]+)">Thành phố \(bắt buộc\)<\/label>/.exec(m)?.[1];
    assert.ok(id);
    const input = /<input[^>]*>/.exec(m)?.[0] ?? "";
    assert.ok(input.includes(`id="${id}"`) && input.includes('required=""'));
    assert.ok(input.includes(`aria-describedby="${id}-h ${id}-e"`));
    assert.ok(input.includes('data-kind="text"') && input.includes('data-empty="keep"'));
    assert.ok(input.includes('data-missing="Vui lòng nhập hoặc chọn: Thành phố."'));
    assert.match(m, new RegExp(`<span id="${id}-e"[^>]*data-err="address.city"[^>]*></span>`));
  });

  test("Field: hai ô cùng tên trên một trang có id khác nhau", () => {
    const m = html(
      <>
        <Field name="note" label="A" />
        <Field name="note" label="B" />
      </>,
    );
    const ids = [...m.matchAll(/<input[^>]* id="([^"]+)"/g)].map((x) => x[1]);
    assert.equal(new Set(ids).size, 2);
  });

  test("Field: select, textarea, nhóm checkbox (fieldset + legend, data-kind=list)", () => {
    const options = [
      { value: "a", label: "Anh" },
      { value: "b", label: "Bình" },
    ];
    assert.match(
      html(<Field name="s" label="S" options={options} defaultValue="b" />),
      /<select[^>]*name="s"[^>]*>.*<option value="b" selected="">Bình<\/option><\/select>/,
    );
    assert.match(html(<Field name="t" label="T" rows={3} defaultValue="xin" />), /<textarea[^>]*>xin</);
    const g = html(<Field name="g" label="G" type="checkbox" options={options} selected={["a"]} />);
    assert.match(g, /<fieldset[^>]*><legend>G<\/legend>/);
    assert.equal([...g.matchAll(/data-kind="list"/g)].length, 2);
    assert.equal([...g.matchAll(/checked=""/g)].length, 1);
  });

  test("Field: thuộc tính HTML tới đúng thẻ; nhóm ô tích bắt buộc có dấu để ApiForm kiểm", () => {
    const options = [{ value: "a", label: "Anh" }];
    const area = html(<Field name="t" label="T" rows={3} minLength={10} placeholder="p" readOnly required />);
    for (const x of ['rows="3"', 'minLength="10"', 'placeholder="p"', 'readOnly=""', 'required=""'])
      assert.ok(area.includes(x), `${x}: ${area}`);
    assert.match(
      html(<Field name="s" label="S" options={options} autoComplete="off" />),
      /autoComplete="off"/,
    );
    const group = (p: { required?: boolean; disabled?: boolean }) =>
      html(<Field name="g" label="G" type="checkbox" options={options} {...p} />);
    assert.match(
      group({ required: true }),
      /<fieldset[^>]* data-required="g" data-missing="Vui lòng nhập hoặc chọn: G\."/,
    );
    assert.doesNotMatch(group({}), /data-required/);
    assert.doesNotMatch(group({ required: true, disabled: true }), /data-required/);
    // Thứ không hỗ trợ phải là lỗi lúc biên dịch (npm run -s typecheck), không bị bỏ qua âm thầm.
    // @ts-expect-error <select> không có placeholder
    void (<Field name="s" label="S" options={options} placeholder="p" />);
    // @ts-expect-error nhóm ô tích không có readOnly
    void (<Field name="g" label="G" type="checkbox" options={options} readOnly />);
  });

  test("DataTable: caption, tiêu đề cột scope, khung cuộn focus được; không dòng → trạng thái rỗng", () => {
    const rows = ["x"].map((k) => (
      <tr key={k}>
        <td>{k}</td>
      </tr>
    ));
    const m = html(
      <DataTable caption="Phòng ban" head={["Tên"]} empty="Chưa có">
        {rows}
      </DataTable>,
    );
    const id = /<caption id="([^"]+)"[^>]*>Phòng ban<\/caption>/.exec(m)?.[1];
    assert.ok(id && m.includes(`role="region" aria-labelledby="${id}" tabindex="0"`));
    assert.match(m, /<th scope="col">Tên<\/th>/);
    const e = html(
      <DataTable caption="Phòng ban" head={["Tên"]} empty="Chưa có phòng ban.">
        {[]}
      </DataTable>,
    );
    assert.equal(e, '<p class="muted">Chưa có phòng ban.</p>');
  });

  test("Pager/pageHref/offsetOf: giữ bộ lọc, về đầu bỏ offset, một trang không hiện, tham số hỏng → 0", () => {
    const m = html(
      <Pager
        base="/app/quan-ly/x"
        params={{ q: "lê", tag: ["1", "2"], offset: "20", trong: undefined }}
        page={{ limit: 20, offset: 20, next_offset: 40 }}
      />,
    );
    assert.ok(m.includes('href="/app/quan-ly/x?q=l%C3%AA&amp;tag=1&amp;tag=2"'), m);
    assert.ok(m.includes("tag=2&amp;offset=40"), m);
    assert.equal(html(<Pager base="/x" page={{ limit: 20, offset: 0, next_offset: null }} />), "");
    assert.equal(pageHref("/x", {}, 0), "/x");
    assert.equal(offsetOf(["40", "9"]), 40);
    for (const bad of [undefined, "", "-1", "1.5", "abc"]) assert.equal(offsetOf(bad), 0);
    assert.equal(offsetOf("999999999"), 10_000);
    assert.equal(dateParam("2026-02-28"), "2026-02-28");
    for (const bad of [undefined, "", "2026-02-31", "2026-13-01", "0001-01-01", "28/02/2026"])
      assert.equal(dateParam(bad), null, String(bad));
  });

  test("Pager nhiều danh sách: mỗi danh sách một tham số, giữ vị trí của danh sách kia; textParam lấy giá trị đầu, cắt dài", () => {
    assert.equal(
      pageHref("/x", { comments: "50", history: "20" }, 40, "history"),
      "/x?comments=50&history=40",
    );
    assert.equal(pageHref("/x", { comments: "50", history: "20" }, 0, "history"), "/x?comments=50");
    assert.equal(textParam([" a ", "b"]), "a");
    assert.equal(textParam(undefined), "");
    assert.equal(textParam("x".repeat(500)).length, 100);
  });

  test("StatusBadge: màu kèm chữ", () => {
    assert.equal(html(<StatusBadge tone="warn">Chờ</StatusBadge>), '<span class="badge warn">Chờ</span>');
  });
});

describe("sổ phân hệ và quyền vào trang quản lý", () => {
  const actor = (grants: Partial<Grant>[]): ActorContext => ({
    userId: "u",
    companyId: "c1",
    employeeId: "e",
    grants: grants.map((g) => ({ role: "hr", companyId: "c1", scopeType: "company", scopeId: null, ...g })),
  });

  test("canSomewhere: đúng vai trò ở phạm vi bất kỳ; công ty khác, phạm vi self, vai trò khác → không", () => {
    assert.equal(
      canSomewhere(actor([{ role: "team_lead", scopeType: "department" }]), "attendance.approve"),
      true,
    );
    assert.equal(canSomewhere(actor([{ companyId: "c2" }]), "attendance.approve"), false);
    assert.equal(canSomewhere(actor([{ scopeType: "self" }]), "attendance.approve"), false);
    assert.equal(canSomewhere(actor([{ role: "employee" }]), "attendance.approve"), false);
    assert.equal(canSomewhere(actor([]), "attendance.approve"), false);
  });

  test("visibleModules: người duyệt thấy Phê duyệt, nhân viên không thấy gì", () => {
    assert.deepEqual(
      visibleModules(actor([{}])).map((m) => m.href),
      MODULES.filter((m) => m.visible(actor([{}]))).map((m) => m.href),
    );
    assert.ok(visibleModules(actor([{}])).some((m) => m.href === "/app/approvals"));
    assert.deepEqual(visibleModules(actor([{ role: "employee", scopeType: "self" }])), []);
  });

  test("hàng rào: mọi trang (secure) tự gọi requireSession/requirePageAccess (layout cho qua phiên còn mật khẩu tạm)", () => {
    const secure = path.resolve(import.meta.dirname, "../../app/app/(secure)");
    const open = readdirSync(secure, { recursive: true, encoding: "utf8" })
      .map((f) => f.split(path.sep).join("/"))
      .filter((f) => /(^|\/)page\.tsx$/.test(f))
      .filter(
        (f) => !/await (requireSession|requirePageAccess)\(/.test(readFileSync(path.join(secure, f), "utf8")),
      );
    assert.deepEqual(open, ["doi-mat-khau/page.tsx"]);
  });

  test("hàng rào: mọi trang dưới /app/quan-ly gọi requirePageAccess; mỗi phân hệ có trang thật và ngược lại", () => {
    const secure = path.resolve(import.meta.dirname, "../../app/app/(secure)");
    const pages = readdirSync(path.join(secure, "quan-ly"), { recursive: true, encoding: "utf8" })
      .map((f) => f.split(path.sep).join("/"))
      .filter((f) => /(^|\/)page\.tsx$/.test(f));
    assert.ok(pages.length > 0);
    for (const f of pages)
      assert.match(readFileSync(path.join(secure, "quan-ly", f), "utf8"), /await requirePageAccess\(/, f);
    assert.equal(new Set(MODULES.map((m) => m.href)).size, MODULES.length);
    for (const m of MODULES)
      assert.ok(existsSync(path.join(secure, m.href.replace("/app/", ""), "page.tsx")), m.href);
    const listed = new Set(MODULES.map((m) => m.href));
    for (const f of pages) {
      const top = f.replace(/\/.*/, "");
      if (top !== "page.tsx") assert.ok(listed.has(`/app/quan-ly/${top}`), `${f}: chưa có trong MODULES`);
    }
  });
});
