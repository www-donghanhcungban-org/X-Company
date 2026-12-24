// FE-TEST-001, FE-FORM-001/002, UX-STATE-001/005/008, UX-DS-001..003, UX-A11Y-002.
// Không thêm phụ thuộc DOM: logic tách khỏi JSX + react-dom/server (renderToStaticMarkup) cho thuộc tính ARIA;
// truy vấn theo vai trò/nhãn (không testid). Hành vi thật trong trình duyệt do E2E (e2e/flows.spec.ts) phủ.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ConfirmDialog,
  escapeCancels,
  reasonError,
  resolveConfirm,
} from "../../app/components/confirm-dialog.tsx";
import { ApplicationFormView, applicationResult } from "../../app/components/application-form.tsx";
import {
  ContactFormView,
  contactPayload,
  contactResult,
  inquirySource,
} from "../../app/components/contact-form.tsx";
import { ServiceField } from "../../app/components/service-field.tsx";
import {
  notificationTarget,
  notificationText,
  NotificationsView,
  type NotificationRow,
} from "../../app/components/notification-list.tsx";
import { invalidInput } from "../../app/components/intake-form.ts";
import { ErrorView } from "../../app/components/error-view.tsx";
import { ERROR_VIEW_TEXT, syncErrorMessage } from "../../app/components/messages.ts";
import { FieldError, fieldA11y, SubmitButton, toFieldErrors } from "../../app/components/form-parts.tsx";
import { SyncStatusView } from "../../app/components/sync-status.tsx";
import { newItem } from "../../lib/offline/queue.ts";
import { adjMap, leaveMap, otMap } from "../../app/components/request-forms.tsx";
import {
  AdjustmentInput,
  LeaveFormInput,
  OtFormInput,
  OtInput,
} from "../../lib/attendance/request-schema.pure.ts";
import { ApplicationInput, InquiryInput } from "../../lib/inquiry/index.ts";
import {
  ApplicationInput as SharedApplicationInput,
  INQUIRY_SOURCE_MAX,
  InquiryInput as SharedInquiryInput,
} from "../../lib/inquiry/schema.pure.ts";
// @ts-expect-error -- script .mjs thuần JS, không có khai báo kiểu
import * as tokenScript from "../../scripts/check-tokens.mjs";
// @ts-expect-error -- script .mjs thuần JS
import * as buildScript from "../../scripts/build-tokens.mjs";
import manifest from "../../app/manifest.ts";
import {
  codeOrNull,
  groupSecret,
  isMfaChallenge,
  MfaStepView,
  mfaFailure,
  withWait,
  type MfaText,
} from "../../app/app/login/mfa-step.tsx";
import { THEME_COLOR } from "../../lib/web/theme.ts";
import { deleteAccountErrors } from "../../app/components/delete-account-form.tsx";
import { SELF_DELETE_CONFIRM } from "../../lib/privacy/self-delete.pure.ts";

const { check, checkContrast, contrastRatio, hardcodedColors, parseHex } = tokenScript;
const { parseTokens, renderTheme } = buildScript;
const html = (n: ReactElement) => renderToStaticMarkup(n);
/** Thẻ mở của phần tử có name="…" (thứ tự thuộc tính do React quyết định nên test không dựa vào thứ tự). */
const field = (markup: string, name: string) =>
  new RegExp(`<(?:input|textarea|select)[^>]*\\bname="${name}"[^>]*>`).exec(markup)?.[0] ?? "";
/** Phần tử trong markup theo thuộc tính id. */
const byId = (markup: string, id: string) =>
  new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>([^<]*)`).exec(markup);

describe("UX-STATE-008: hộp thoại xác nhận", () => {
  const base = {
    title: "Từ chối đơn?",
    object: "Nghỉ phép của Nguyễn Văn A",
    consequence: "Người gửi sẽ nhận được lý do.",
    confirmLabel: "Từ chối đơn",
  };

  test("là <dialog> có tên + mô tả; nêu đối tượng; nút ghi đúng động từ (không 'OK'); huỷ có sẵn", () => {
    const m = html(<ConfirmDialog request={base} onResult={() => undefined} />);
    assert.match(m, /<dialog[^>]*aria-labelledby="([^"]+)-t"[^>]*aria-describedby="\1-d"/);
    assert.match(m, /<strong>Nghỉ phép của Nguyễn Văn A<\/strong>/);
    assert.match(m, /<button[^>]*type="submit"[^>]*>Từ chối đơn<\/button>/);
    assert.match(m, /<button[^>]*type="button"[^>]*>Huỷ<\/button>/);
    assert.ok(!/>OK</.test(m));
    assert.ok(!/<textarea/.test(m), "không cần lý do → không có ô nhập");
  });

  test("huỷ là nút focus mặc định khi không cần lý do (hành động an toàn trước)", () => {
    const m = html(<ConfirmDialog request={base} onResult={() => undefined} />);
    assert.match(m, /<button[^>]*autofocus=""[^>]*>Huỷ<\/button>/);
  });

  test("không có yêu cầu → <dialog> rỗng (không lộ nội dung cũ)", () => {
    const m = html(<ConfirmDialog request={null} onResult={() => undefined} />);
    assert.match(m, /<dialog[^>]*><\/dialog>/);
  });

  test("cần lý do: ô nhập có nhãn gắn chương trình, bắt buộc, được focus đầu tiên", () => {
    const m = html(
      <ConfirmDialog request={{ ...base, reasonLabel: "Lý do từ chối" }} onResult={() => undefined} />,
    );
    const label = /<label for="([^"]+)">Lý do từ chối<\/label>/.exec(m);
    assert.ok(label, "có <label for>");
    assert.match(m, new RegExp(`<textarea[^>]*id="${label[1]}"[^>]*required=""`));
    assert.match(m, /<textarea[^>]*autofocus=""/);
  });

  test("reasonError/resolveConfirm: rỗng, toàn khoảng trắng, Unicode, có lý do", () => {
    assert.equal(reasonError(""), "Vui lòng nhập lý do.");
    assert.equal(reasonError(" \n\t "), "Vui lòng nhập lý do.");
    assert.equal(reasonError("Trùng lịch"), null);
    assert.deepEqual(resolveConfirm(false, ""), { result: { confirmed: true } });
    assert.deepEqual(resolveConfirm(true, "   "), { error: "Vui lòng nhập lý do." });
    assert.deepEqual(resolveConfirm(true, "  Trùng lịch kiểm tra công trình  "), {
      result: { confirmed: true, reason: "Trùng lịch kiểm tra công trình" },
    });
  });

  test("Esc = huỷ: chặn đóng mặc định và trả confirmed=false (không thực hiện hành động)", () => {
    const got: unknown[] = [];
    let prevented = false;
    escapeCancels((r) => got.push(r))({ preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
    assert.deepEqual(got, [{ confirmed: false }]);
  });

  test("mọi xác nhận trong app/ đi qua hộp thoại riêng: không còn window.confirm/prompt/alert", () => {
    for (const f of [
      "app/components/logout-button.tsx",
      "app/components/task-actions.tsx",
      "app/components/api-form.tsx",
    ]) {
      const src = readFileSync(f, "utf8");
      assert.ok(!/window\.(confirm|prompt|alert)\(/.test(src), f);
      assert.match(src, /useConfirm\(\)/, f);
    }
  });
});

describe("FE-FORM-001/002: biểu mẫu lỗi theo từng ô", () => {
  test("toFieldErrors: lấy lỗi đầu tiên mỗi ô; trường không có ô → lỗi chung; rỗng → không lỗi", () => {
    assert.deepEqual(toFieldErrors([]), { fields: {}, general: [] });
    const r = toFieldErrors(
      [
        { path: ["name"], message: "a" },
        { path: ["name"], message: "b" },
        { path: ["submission_id"], message: "c" },
      ],
      (p) => (p === "name" ? "name" : null),
    );
    assert.deepEqual(r, { fields: { name: "a" }, general: ["c"] });
  });

  test("fieldA11y: chỉ gắn aria-invalid/describedby khi ô lỗi; giữ gợi ý có sẵn", () => {
    assert.deepEqual(fieldA11y("f", "x", {}), {});
    assert.deepEqual(fieldA11y("f", "x", {}, "hint"), { "aria-describedby": "hint" });
    assert.deepEqual(fieldA11y("f", "x", { x: "sai" }, "hint"), {
      "aria-invalid": true,
      "aria-describedby": "f-x-err hint",
    });
  });

  test("FieldError: không lỗi → không render; có lỗi → phần tử có id mà describedby trỏ tới", () => {
    assert.equal(html(<FieldError base="f" name="x" errors={{}} />), "");
    assert.equal(
      html(<FieldError base="f" name="x" errors={{ x: "Sai rồi" }} />),
      '<span id="f-x-err" class="field-error err">Sai rồi</span>',
    );
  });

  test("liên hệ: gửi rỗng → lỗi từng ô (schema dùng chung), aria-invalid + describedby trỏ tới phần tử lỗi", () => {
    const parsed = InquiryInput.safeParse({
      submission_id: "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b",
      name: "  ",
      email: null,
      phone: null,
      message: "",
      consent: false,
    });
    assert.ok(!parsed.success);
    const { fields } = toFieldErrors(parsed.error.issues);
    assert.deepEqual(Object.keys(fields).sort(), ["consent", "email", "message", "name"]);
    const m = html(
      <ContactFormView
        base="c"
        state={{ kind: "error", message: "Vui lòng kiểm tra các ô được đánh dấu.", fields }}
      />,
    );
    for (const [name, msg] of Object.entries(fields)) {
      const tag = field(m, name);
      assert.match(tag, /aria-invalid="true"/, name);
      assert.match(tag, new RegExp(`aria-describedby="c-${name}-err"`), name);
      assert.equal(byId(m, `c-${name}-err`)?.[1], msg, `phần tử lỗi của ${name}`);
    }
    assert.match(m, /<p id="c-form-error" role="alert"/);
    assert.ok(!/aria-invalid/.test(field(m, "phone")), "ô không lỗi không bị đánh dấu");
  });

  test("liên hệ: source chỉ giữ đường dẫn + utm_*; schema cắt 300 ký tự — URL quảng cáo dài vẫn hợp lệ (bao-mat-1, giao-dien-3)", () => {
    assert.equal(inquirySource("/lien-he", ""), "/lien-he");
    assert.equal(
      inquirySource(
        "/lien-he",
        `?utm_source=facebook&fbclid=${"x".repeat(300)}&email=a%40example.test&utm_medium=cpc`,
      ),
      "/lien-he?utm_source=facebook&utm_medium=cpc",
    );
    const parsed = InquiryInput.safeParse({
      submission_id: "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b",
      name: "Khách",
      email: "khach@example.test",
      message: "Nhu cầu",
      consent: true,
      source: inquirySource("/lien-he", `?utm_campaign=${"y".repeat(500)}`),
    });
    assert.ok(parsed.success);
    assert.equal(parsed.data.source?.length, INQUIRY_SOURCE_MAX);
  });

  test("biểu mẫu công khai: lỗi chỉ ở trường không có ô → không nói 'ô được đánh dấu' (giao-dien-3)", () => {
    const inputs = new Set(["name"]);
    const hidden = invalidInput([{ path: ["submission_id"], message: "x" }], inputs);
    assert.ok(hidden.kind === "error");
    assert.deepEqual(hidden.fields, {});
    assert.ok(!/đánh dấu/.test(hidden.message) && hidden.message !== "", hidden.message);
    const marked = invalidInput([{ path: ["name"], message: "Vui lòng nhập họ tên" }], inputs);
    assert.ok(marked.kind === "error" && /đánh dấu/.test(marked.message));
    assert.deepEqual(marked.fields, { name: "Vui lòng nhập họ tên" });
  });

  test("S-WEB-40 liên hệ: ô dịch vụ là danh sách đang công khai, điền sẵn theo mã đã biết, gửi kèm khi được chọn", () => {
    const services = [
      { slug: "dien", title: "Thi công điện" },
      { slug: "nuoc", title: "Thi công nước" },
    ];
    const view = (selected?: string | string[]) =>
      html(
        <ContactFormView base="c" state={{ kind: "idle" }}>
          <ServiceField services={services} selected={selected} />
        </ContactFormView>,
      );
    assert.match(view(), /<option value="" selected="">Chưa chọn<\/option>/);
    assert.match(view("nuoc"), /<option value="nuoc" selected="">Thi công nước<\/option>/);
    for (const odd of ["la-lam", ["dien", "nuoc"]])
      assert.match(view(odd), /<option value="" selected="">/, "mã lạ thì để trống");
    assert.equal(html(<ServiceField services={[]} />), "", "chưa có dịch vụ thì không có ô");

    const f = new FormData();
    for (const [k, v] of Object.entries({ name: "Khách", email: "k@x.test", message: "Cần", consent: "on" }))
      f.set(k, v);
    const send = () =>
      InquiryInput.parse(contactPayload(f, { submission_id: "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b" }));
    assert.equal(send().service, null);
    f.set("service", "dien");
    assert.equal(send().service, "dien");
  });

  test("liên hệ: ô điện thoại giữ gợi ý trong aria-describedby cùng lỗi", () => {
    const m = html(
      <ContactFormView
        base="c"
        state={{ kind: "error", message: "x", fields: { phone: "Số điện thoại không hợp lệ" } }}
      />,
    );
    const phone = field(m, "phone");
    assert.match(phone, /aria-invalid="true"/);
    assert.match(phone, /aria-describedby="c-phone-err c-phone-hint"/);
    assert.ok(byId(m, "c-phone-hint"));
  });

  test("liên hệ: trạng thái đang gửi khoá nút + aria-busy; idle thì không khoá; xong thì báo mã", () => {
    const sending = html(<ContactFormView base="c" state={{ kind: "sending" }} />);
    assert.match(sending, /<button type="submit" disabled="" aria-busy="true">Đang gửi…<\/button>/);
    const idle = html(<ContactFormView base="c" state={{ kind: "idle" }} />);
    assert.match(idle, /<button type="submit" aria-busy="false">Gửi yêu cầu<\/button>/);
    assert.ok(!/aria-invalid/.test(idle));
    const done = html(<ContactFormView base="c" state={{ kind: "done", code: "LH-1" }} />);
    assert.match(done, /<p role="status">[^]*<strong>LH-1<\/strong>/);
  });

  test("liên hệ: phản hồi không phải JSON (502/5xx HTML) → lỗi máy chủ có mã, không báo mất mạng (AUD-XFEAT-007)", () => {
    const bad = contactResult(502, "<html><body>Bad Gateway</body></html>");
    assert.equal(bad.kind, "error");
    assert.ok(
      bad.kind === "error" && /502/.test(bad.message) && !/kết nối/i.test(bad.message),
      JSON.stringify(bad),
    );
    const empty = contactResult(500, "");
    assert.ok(empty.kind === "error" && /500/.test(empty.message));
    // 2xx mà thân không đọc được (proxy cắt) → không khai "đã gửi" khi không có mã hồ sơ
    assert.equal(contactResult(200, "<html>").kind, "error");
    assert.deepEqual(contactResult(201, JSON.stringify({ code: "LH-9" })), { kind: "done", code: "LH-9" });
    const v = contactResult(
      400,
      JSON.stringify({
        error: { message: "Sai" },
        fields: [{ path: "email", message: "Email không hợp lệ" }],
      }),
    );
    assert.deepEqual(v, { kind: "error", message: "Sai", fields: { email: "Email không hợp lệ" } });
  });

  test("SubmitButton: busy khoá nút; không busy thì không", () => {
    assert.match(html(<SubmitButton busy>Gửi</SubmitButton>), /disabled="" aria-busy="true"/);
    assert.ok(!/disabled/.test(html(<SubmitButton busy={false}>Gửi</SubmitButton>)));
  });

  test("lỗi từ server (problem+json fields) map về đúng ô liên hệ", () => {
    const serverFields = [{ path: "email", message: "Cần email hoặc điện thoại" }];
    assert.deepEqual(toFieldErrors(serverFields).fields, { email: "Cần email hoặc điện thoại" });
  });

  test("đơn nghỉ: ngày trống → lỗi ở ô Ngày; có ngày mà giờ kết thúc ≤ bắt đầu → lỗi ở ô Đến", () => {
    const leaveType = "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b";
    const empty = new FormData();
    const bad = LeaveFormInput.safeParse({
      leave_type_id: leaveType,
      start_at: "T08:00:00+07:00",
      end_at: "T17:00:00+07:00",
      minutes: 480,
      reason: null,
    });
    assert.ok(!bad.success);
    assert.deepEqual(Object.keys(toFieldErrors(bad.error.issues, leaveMap(empty)).fields), ["date"]);
    const withDate = new FormData();
    withDate.set("date", "2026-12-01");
    const reversed = LeaveFormInput.safeParse({
      leave_type_id: leaveType,
      start_at: "2026-12-01T17:00:00+07:00",
      end_at: "2026-12-01T08:00:00+07:00",
      minutes: 480,
    });
    assert.ok(!reversed.success);
    assert.deepEqual(toFieldErrors(reversed.error.issues, leaveMap(withDate)).fields, {
      to: "Giờ kết thúc phải sau giờ bắt đầu",
    });
    const minutes = LeaveFormInput.safeParse({
      leave_type_id: leaveType,
      start_at: "2026-12-01T08:00:00+07:00",
      end_at: "2026-12-01T17:00:00+07:00",
      minutes: 0,
    });
    assert.ok(!minutes.success);
    assert.deepEqual(toFieldErrors(minutes.error.issues, leaveMap(withDate)).fields, {
      minutes: "Số phút phải lớn hơn 0",
    });
  });

  test("giao-dien-13: đơn nghỉ có ngày nhưng trống giờ Từ → chỉ ô Từ lỗi, không đánh dấu Ngày và Đến", () => {
    const f = new FormData();
    f.set("date", "2026-12-28");
    const at = (from: string, to: string) => {
      const r = LeaveFormInput.safeParse({
        leave_type_id: "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b",
        start_at: `2026-12-28T${from}:00+07:00`,
        end_at: `2026-12-28T${to}:00+07:00`,
        minutes: 480,
      });
      assert.ok(!r.success);
      return Object.keys(toFieldErrors(r.error.issues, leaveMap(f)).fields);
    };
    assert.deepEqual(at("", "17:00"), ["from"]);
    assert.deepEqual(at("08:00", ""), ["to"]);
    assert.deepEqual(at("", ""), ["from", "to"]);
  });

  test("đơn nghỉ: ngày cuối sớm hơn ngày đầu → lỗi ở ô Đến hết ngày; cùng ngày hoặc trống giờ → vẫn ô Đến", () => {
    const at = (until: string, to: string) => {
      const f = new FormData();
      f.set("date", "2026-12-11");
      f.set("until", until);
      f.set("to", to);
      const r = LeaveFormInput.safeParse({
        leave_type_id: "3f2b1c9e-8d4a-4f6e-9b1a-2c3d4e5f6a7b",
        start_at: "2026-12-11T08:00:00+07:00",
        end_at: `${until}T${to}:00+07:00`,
        minutes: 480,
      });
      assert.ok(!r.success);
      return Object.keys(toFieldErrors(r.error.issues, leaveMap(f)).fields);
    };
    assert.deepEqual(at("2026-12-10", "17:00"), ["until"]);
    assert.deepEqual(at("2026-12-11", "07:00"), ["to"]);
    assert.deepEqual(at("2026-12-12", ""), ["to"]);
  });

  test("OT: chưa tích đồng ý / lý do trống → lỗi theo ô; server (OtInput) không ép đồng ý (hành vi cũ)", () => {
    const body = { business_date: "2026-11-03", minutes: 60, reason: "  ", consent: false };
    const r = OtFormInput.safeParse(body);
    assert.ok(!r.success);
    assert.deepEqual(toFieldErrors(r.error.issues, otMap).fields, {
      reason: "Vui lòng nhập lý do",
      consent: "Cần đồng ý làm thêm giờ để gửi đơn",
    });
    assert.ok(OtInput.safeParse({ ...body, reason: "Gấp tiến độ" }).success);
    assert.equal(OtFormInput.safeParse({ ...body, reason: "Gấp tiến độ", consent: true }).success, true);
  });

  test("sửa công: thiếu giờ → lỗi ở ô Giờ (đã có ngày) hoặc ô Ngày (chưa có); thiếu lý do → ô Lý do", () => {
    const r = AdjustmentInput.safeParse({
      action: "add_event",
      new_kind: "in",
      new_at: "2026-10-01T:00+07:00",
      reason: "",
    });
    assert.ok(!r.success);
    const noDate = new FormData();
    const withDate = new FormData();
    withDate.set("date", "2026-10-01");
    assert.deepEqual(Object.keys(toFieldErrors(r.error.issues, adjMap(noDate)).fields).sort(), [
      "date",
      "reason",
    ]);
    assert.deepEqual(Object.keys(toFieldErrors(r.error.issues, adjMap(withDate)).fields).sort(), [
      "reason",
      "time",
    ]);
  });

  test("FE-FORM-001: client và server import CÙNG module schema", () => {
    assert.strictEqual(InquiryInput, SharedInquiryInput, "lib/inquiry/index.ts tái xuất schema dùng chung");
    const need: [string, RegExp][] = [
      ["app/components/contact-form.tsx", /lib\/inquiry\/schema\.pure/],
      ["app/components/request-forms.tsx", /lib\/attendance\/request-schema\.pure/],
      ["lib/attendance/request-routes.ts", /\.\/request-schema\.pure\.ts/],
      ["lib/inquiry/index.ts", /\.\/schema\.pure\.ts/],
    ];
    for (const [file, re] of need) assert.match(readFileSync(file, "utf8"), re, file);
    for (const f of ["lib/inquiry/schema.pure.ts", "lib/attendance/request-schema.pure.ts"]) {
      assert.ok(!/from "(pg|next|\.\.\/db)/.test(readFileSync(f, "utf8")), `${f} không import pg/next/db`);
    }
  });
});

describe("UX-STATE-001/005: trạng thái lỗi/đang tải, thông báo không lộ chi tiết", () => {
  const leak = /(Error:|at .*\.js|SELECT|Exception|TypeError)/;

  test("ErrorView: có nút Thử lại gọi reset; thông báo thân thiện, không lộ nội dung lỗi", () => {
    let resets = 0;
    const el = ErrorView({ reset: () => resets++, homeHref: "/", homeLabel: "Về trang chủ" });
    const m = html(el);
    assert.match(m, /<button[^>]*type="button"[^>]*>Thử lại<\/button>/);
    assert.ok(!leak.test(m));
    const find = (n: ReactNode): ReactElement | null => {
      if (n === null || n === undefined || typeof n !== "object" || !("props" in n)) return null;
      const e = n as ReactElement<{ children?: ReactNode; onClick?: () => void }>;
      if (e.type === "button") return e;
      for (const c of [e.props.children].flat()) {
        const r = find(c);
        if (r) return r;
      }
      return null;
    };
    const btn = find(el) as ReactElement<{ onClick: () => void }>;
    btn.props.onClick();
    assert.equal(resets, 1);
    assert.equal(ERROR_VIEW_TEXT.retry, "Thử lại");
  });

  test("error.tsx (gốc + khu nội bộ) và loading.tsx tồn tại, không render error.message", () => {
    for (const f of ["app/error.tsx", "app/app/(secure)/error.tsx"]) {
      const src = readFileSync(f, "utf8");
      assert.match(src, /^"use client";/, f);
      assert.match(src, /<ErrorView reset=\{reset\}/, f);
      assert.ok(!/\{[^}]*error\.(message|stack)/.test(src), `${f} không hiển thị message/stack`);
    }
    assert.ok(existsSync("app/app/(secure)/loading.tsx"));
    assert.match(readFileSync("app/app/(secure)/loading.tsx", "utf8"), /role="status"/);
  });

  test("syncErrorMessage: không bao giờ chứa nguyên message gốc; map theo tên lỗi IndexedDB", () => {
    const secret = new Error("SELECT * FROM queue — at idb.js:1");
    secret.name = "UnknownError";
    assert.ok(!syncErrorMessage(secret).includes("SELECT"));
    assert.ok(!leak.test(syncErrorMessage(secret)));
    assert.match(syncErrorMessage(Object.assign(new Error("x"), { name: "QuotaExceededError" })), /đã đầy/);
    assert.match(syncErrorMessage(Object.assign(new Error("x"), { name: "VersionError" })), /phiên bản/);
    assert.match(syncErrorMessage("chuỗi lạ"), /Không đọc được dữ liệu/);
    assert.match(syncErrorMessage(null), /Không đọc được dữ liệu/);
    assert.ok(!/e\.message/.test(readFileSync("app/components/sync-status.tsx", "utf8")));
  });
});

describe("UX-DS-001..003, UX-A11Y-002: token màu + tương phản", () => {
  test("contrastRatio: đen/trắng = 21, cùng màu = 1, đối xứng, #rgb rút gọn", () => {
    assert.equal(contrastRatio("#000000", "#ffffff"), 21);
    assert.equal(contrastRatio("#123456", "#123456"), 1);
    assert.equal(contrastRatio("#0f3d5e", "#ffffff"), contrastRatio("#ffffff", "#0f3d5e"));
    assert.equal(contrastRatio("#fff", "#000"), 21);
    assert.deepEqual(parseHex("#0f3d5e"), [15, 61, 94]);
    assert.equal(parseHex("rgb(1,2,3)"), null);
    assert.throws(() => contrastRatio("xanh", "#fff"));
  });

  test("contrastRatio khớp giá trị WCAG đã biết: #777 / trắng ≈ 4,48; viền focus cũ #f2a900 / trắng ≈ 2,0 (< 3)", () => {
    assert.ok(Math.abs(contrastRatio("#777777", "#ffffff") - 4.48) < 0.01);
    const old = contrastRatio("#f2a900", "#ffffff");
    assert.ok(old > 1.9 && old < 2.1, String(old));
  });

  test("checkContrast: bắt cặp trượt (chữ < 4,5; focus < 3), thiếu token, màu không phải hex", () => {
    const ok =
      ":root{--fg:#12202b;--bg:#ffffff;--muted:#4b5b67;--brand:#0f3d5e;--brand-fg:#ffffff;--danger:#a4161a;--ok:#1b6e3c;--warn:#8a5300;--focus:#0a58ca;}";
    assert.deepEqual(checkContrast(ok), []);
    const badFocus = checkContrast(ok.replace("#0a58ca", "#f2a900"));
    assert.equal(badFocus.length, 1);
    assert.match(badFocus[0], /--focus/);
    assert.match(checkContrast(ok.replace("--muted:#4b5b67", "--muted:#999999")).join("\n"), /--muted/);
    assert.match(checkContrast(ok.replace("--warn:#8a5300;", "")).join("\n"), /thiếu token --warn/);
    assert.match(checkContrast(ok.replace("#12202b", "red")).join("\n"), /không phải #rgb/);
    assert.match(checkContrast("").join("\n"), /không có khối :root/);
  });

  test("checkContrast: theme thứ hai (tối) cũng bị kiểm", () => {
    const light =
      ":root{--fg:#12202b;--bg:#ffffff;--muted:#4b5b67;--brand:#0f3d5e;--brand-fg:#ffffff;--danger:#a4161a;--ok:#1b6e3c;--warn:#8a5300;--focus:#0a58ca;}";
    const dark = '[data-theme="dark"]{--bg:#111111;--fg:#222222;}';
    const errs: string[] = checkContrast(light + dark);
    assert.equal(
      errs.some((e) => e.includes("data-theme")),
      true,
      errs.join("\n"),
    );
  });

  test("hardcodedColors: bắt hex/rgb ngoài khối token; bỏ qua trong :root và chú thích; TSX chỉ chuỗi màu", () => {
    const css =
      ":root{--a:#112233;} /* #ff0000 */ .x{color:#8a5300;background:rgb(1 2 3);border:1px solid var(--a)}";
    assert.deepEqual(hardcodedColors("a.css", css), ["#8a5300", "rgb("]);
    assert.deepEqual(hardcodedColors("a.css", ":root{--a:#112233;}.y{color:var(--a)}"), []);
    assert.deepEqual(hardcodedColors("a.tsx", '<p style={{ color: "#a4161a" }}>#noi-dung</p>'), ["#a4161a"]);
    assert.deepEqual(hardcodedColors("a.tsx", '<a href="#noi-dung">x</a>\n// "#fff"'), []);
    assert.deepEqual(hardcodedColors("a.css", ""), []);
  });

  test("parseTokens/renderTheme: theme gốc là :root đầu tiên; thiếu --brand → lỗi", () => {
    const { themes } = parseTokens(":root{--brand:#0f3d5e;--bg:#fff;font-family:system-ui,sans-serif;}");
    assert.equal(themes.get("gốc").get("--brand"), "#0f3d5e");
    assert.match(renderTheme(":root{--brand:#0f3d5e;--bg:#ffffff;}"), /THEME_COLOR = "#0f3d5e"/);
    assert.throws(() => renderTheme(":root{--bg:#fff;}"), /thiếu --brand/);
  });

  test("kho thật: token đạt tương phản, không màu cứng, theme_color khớp token (manifest + viewport dùng một nguồn)", () => {
    assert.deepEqual(check(process.cwd()), []);
    assert.equal(manifest().theme_color, THEME_COLOR);
    assert.match(readFileSync("app/layout.tsx", "utf8"), /themeColor: THEME_COLOR/);
    assert.ok(
      contrastRatio(
        readFileSync("app/globals.css", "utf8").match(/--focus:\s*(#[0-9a-f]+)/i)?.[1] ?? "#fff",
        "#ffffff",
      ) >= 3,
    );
  });
});

describe("F-003: form ứng tuyển (ApplicationFormView + schema dùng chung)", () => {
  const ok = {
    submission_id: "6f1c2a3e-0000-4000-8000-000000000001",
    name: "Ứng viên A",
    email: "uv@example.test",
    consent: true,
  };

  test("render đủ ô; email + đồng ý bắt buộc; kho nhân tài là ô riêng, KHÔNG tích sẵn, không bắt buộc", () => {
    const m = html(<ApplicationFormView base="a" jobSlug="ky-su-dien" state={{ kind: "idle" }} />);
    for (const n of ["name", "email", "phone", "cover_letter", "website", "consent", "talent_pool"])
      assert.notEqual(field(m, n), "", n);
    assert.match(field(m, "email"), /required/);
    assert.match(field(m, "consent"), /required/);
    const pool = field(m, "talent_pool");
    assert.ok(!/checked/.test(pool) && !/required/.test(pool), pool);
    assert.ok(!/checked/.test(field(m, "consent")));
    assert.match(m, /href="\/chinh-sach-du-lieu"/);
    assert.match(m, /<h2>Ứng tuyển<\/h2>/);
    assert.match(
      html(<ApplicationFormView base="a" jobSlug={null} state={{ kind: "idle" }} />),
      /Ứng tuyển chung/,
    );
  });

  test("lỗi theo ô có aria-invalid + aria-describedby; ô khác không bị đánh dấu", () => {
    const parsed = ApplicationInput.safeParse({ ...ok, email: null, consent: false, name: "  " });
    assert.ok(!parsed.success);
    const { fields } = toFieldErrors(parsed.error.issues);
    assert.deepEqual(Object.keys(fields).sort(), ["consent", "email", "name"]);
    assert.equal(fields.email, "Vui lòng nhập email hợp lệ");
    const m = html(
      <ApplicationFormView base="a" jobSlug={null} state={{ kind: "error", message: "Sai", fields }} />,
    );
    for (const [name, msg] of Object.entries(fields)) {
      assert.match(field(m, name), /aria-invalid="true"/, name);
      assert.match(field(m, name), new RegExp(`aria-describedby="a-${name}-err"`), name);
      assert.equal(byId(m, `a-${name}-err`)?.[1], msg);
    }
    assert.match(m, /<p id="a-form-error" role="alert"/);
    assert.ok(!/aria-invalid/.test(field(m, "phone")));
  });

  test("xong: role=status hiện mã UV-; đang gửi khoá nút", () => {
    const done = html(
      <ApplicationFormView base="a" jobSlug={null} state={{ kind: "done", code: "UV-20261024-0001" }} />,
    );
    assert.match(done, /<p role="status">[^]*<strong>UV-20261024-0001<\/strong>/);
    const sending = html(<ApplicationFormView base="a" jobSlug={null} state={{ kind: "sending" }} />);
    assert.match(sending, /disabled="" aria-busy="true">Đang gửi…<\/button>/);
  });

  test("schema: talent_pool vắng → false; cover_letter 8000 qua, 8001 lỗi; phone/cover_letter null được; consent=false bị từ chối", () => {
    assert.equal(ApplicationInput.parse(ok).talent_pool, false);
    assert.equal(ApplicationInput.parse({ ...ok, talent_pool: true }).talent_pool, true);
    assert.ok(ApplicationInput.safeParse({ ...ok, cover_letter: "x".repeat(8000), phone: null }).success);
    assert.ok(!ApplicationInput.safeParse({ ...ok, cover_letter: "x".repeat(8001) }).success);
    assert.ok(!ApplicationInput.safeParse({ ...ok, consent: false }).success);
    assert.ok(!ApplicationInput.safeParse({ ...ok, email: "" }).success);
    assert.ok(!ApplicationInput.safeParse({ ...ok, job_slug: "Sai Slug" }).success);
    assert.ok(ApplicationInput.safeParse({ ...ok, job_slug: null }).success);
    assert.strictEqual(ApplicationInput, SharedApplicationInput);
  });

  test("phản hồi: JSON mã UV → done; HTML 502 → lỗi máy chủ; fields API gắn vào ô", () => {
    assert.deepEqual(applicationResult(201, JSON.stringify({ code: "UV-1" })), {
      kind: "done",
      code: "UV-1",
    });
    const bad = applicationResult(502, "<html>");
    assert.ok(bad.kind === "error" && /502/.test(bad.message));
    assert.equal(applicationResult(200, "<html>").kind, "error");
    const v = applicationResult(
      400,
      JSON.stringify({
        error: { message: "Sai" },
        fields: [
          { path: "email", message: "E" },
          { path: "job_slug", message: "J" },
        ],
      }),
    );
    assert.ok(v.kind === "error" && v.fields.email === "E" && !("job_slug" in v.fields));
  });
});

describe("AUD-DOC-002: danh sách thông báo (View thuần)", () => {
  const row = (over: Partial<NotificationRow>): NotificationRow => ({
    id: "n1",
    topic: "task.assigned",
    ref_type: "task",
    ref_id: "t1",
    code: null,
    created_at: new Date("2026-03-01T03:00:00Z"),
    read_at: null,
    ...over,
  });

  test("câu theo chủ đề; mã chỉ chèn khi có; chủ đề lạ có câu dự phòng", () => {
    assert.equal(notificationText("inquiry.assigned", "LH-1"), "Bạn được giao liên hệ LH-1");
    assert.equal(notificationText("inquiry.assigned", null), "Bạn được giao một liên hệ mới");
    assert.equal(notificationText("application.received", "UV-9"), "Hồ sơ ứng tuyển mới UV-9");
    assert.equal(notificationText("inquiry.received", "YC-2"), "Liên hệ mới YC-2 chưa có người phụ trách");
    assert.equal(notificationText("task.assigned", null), "Bạn được giao một việc mới");
    assert.equal(notificationText("task.submit", null), "Việc của bạn có cập nhật");
    assert.equal(notificationText("task.feedback", null), "Người làm phản hồi về kế hoạch của một việc");
    assert.equal(notificationText("khac.la", null), "Có thông báo mới");
    assert.equal(
      notificationText("approval.requested", null, "leave_request"),
      "Có đơn nghỉ mới chờ bạn duyệt",
    );
    assert.equal(
      notificationText("approval.requested", null, "attendance_trip"),
      "Có đơn công tác hoặc làm từ xa mới chờ bạn duyệt",
    );
    assert.equal(
      notificationText("request.approved", null, "attendance_trip"),
      "Đơn công tác hoặc làm từ xa của bạn đã được duyệt",
    );
    assert.equal(
      notificationText("request.rejected", null, "attendance_trip"),
      "Đơn công tác hoặc làm từ xa của bạn bị từ chối",
    );
    assert.equal(notificationText("approval.requested", null, "la"), "Có thông báo mới");
    assert.equal(
      notificationText("approval.overdue", null, "leave_request"),
      "Có đơn nghỉ quá hạn, đang chờ bạn duyệt",
    );
    assert.equal(notificationText("approval.overdue", null, "la"), "Có thông báo mới");
    // Mọi chủ đề về nhân viên nghỉ việc nêu mã, và mỗi chủ đề một câu.
    const staff = ["leaving", "leaving_team", "handover_open", "handover_open_team"].map((x) =>
      notificationText(`employee.${x}`, "NV-7", "employee"),
    );
    assert.equal(new Set(staff).size, 4);
    assert.ok(staff.every((x) => x.startsWith("Nhân viên NV-7 ")));
    assert.match(notificationText("grant.outdated", null, "app_user"), /xem lại vai trò/);
    assert.equal(notificationText("task.due_soon", null, "task"), "Việc của bạn sắp đến hạn");
    assert.equal(notificationText("task.overdue", null, "task"), "Việc của bạn đã quá hạn");
    assert.equal(
      notificationText("request.approved", null, "leave_request"),
      "Đơn nghỉ của bạn đã được duyệt",
    );
    assert.equal(
      notificationText("request.rejected", null, "attendance_adjustment"),
      "Đề nghị sửa công của bạn bị từ chối",
    );
    assert.equal(notificationText("request.khac", null, "ot_request"), "Có thông báo mới");
    assert.equal(
      notificationText("request.approved", null, "timesheet_entry"),
      "Giờ dự án của bạn đã được duyệt",
    );
    assert.equal(
      notificationText("request.rejected", null, "timesheet_entry"),
      "Giờ dự án của bạn bị từ chối",
    );
  });

  test("trang đích theo loại đối tượng; loại lạ không có liên kết", () => {
    // Trang chi tiết: việc đã đóng hoặc mình chỉ phối hợp không có trong danh sách /app/tasks.
    assert.equal(notificationTarget("task", "t1")?.href, "/app/tasks/t1");
    assert.deepEqual(notificationTarget("timesheet_entry", "g1"), {
      href: "/app/gio-du-an",
      label: "Xem giờ dự án",
    });
    assert.deepEqual(notificationTarget("inquiry", "i1"), {
      href: "/app/quan-ly/lien-he/i1",
      label: "Xem yêu cầu",
    });
    assert.deepEqual(notificationTarget("job_application", "a1"), {
      href: "/app/quan-ly/ung-vien/a1",
      label: "Xem hồ sơ",
    });
    for (const ref of ["leave_request", "ot_request", "attendance_adjustment", "attendance_trip"])
      assert.equal(notificationTarget(ref, "r1")?.href, "/app/don-cua-toi");
    // Cùng đối tượng, người duyệt mở hộp duyệt chứ không phải "Đơn của tôi"; đơn cần đồng ý thì vẫn là đơn của mình.
    for (const ref of [
      "leave_request",
      "ot_request",
      "attendance_adjustment",
      "timesheet_entry",
      "attendance_trip",
    ])
      assert.equal(notificationTarget(ref, "r1", "approval.requested")?.href, "/app/approvals");
    assert.equal(notificationTarget("ot_request", "r1", "approval.consent_needed")?.href, "/app/don-cua-toi");
    assert.equal(notificationTarget("project", "p1", "approval.requested")?.href, "/app/du-an/p1/ke-hoach");
    assert.equal(notificationTarget("leave_request", "r1", "approval.overdue")?.href, "/app/approvals");
    assert.equal(notificationTarget("project", "p1", "approval.overdue")?.href, "/app/du-an/p1/ke-hoach");
    assert.equal(notificationTarget("employee", "e1", "employee.leaving")?.href, "/app/quan-ly/nhan-vien/e1");
    // Quản lý trực tiếp không mở được hồ sơ nên không có liên kết dẫn tới 404.
    assert.equal(notificationTarget("employee", "e1", "employee.leaving_team"), null);
    assert.equal(notificationTarget("app_user", "u1", "grant.outdated")?.href, "/app/quan-ly/tai-khoan/u1");
    assert.equal(notificationTarget("khac", "x"), null);
  });

  test("rỗng: thông điệp rỗng, không nút 'tất cả'", () => {
    const m = html(<NotificationsView items={[]} unread={0} markAll={<button>TẤT CẢ</button>} />);
    assert.match(m, /Chưa có thông báo nào\./);
    assert.match(m, /Bạn đã đọc hết thông báo\./);
    assert.doesNotMatch(m, /TẤT CẢ/);
  });

  test("chưa đọc có nhãn chữ + nút; đã đọc có nhãn ẩn và không nút; liên kết việc; phân trang", () => {
    const m = html(
      <NotificationsView
        items={[
          row({ id: "a" }),
          row({ id: "b", read_at: new Date(), topic: "inquiry.assigned", ref_type: "inquiry", code: "LH-2" }),
        ]}
        unread={1}
        markAll={<button>TẤT CẢ</button>}
        markOne={(n) => <button>ĐỌC-{n.id}</button>}
        prevHref="/app/thong-bao"
        nextHref="/app/thong-bao?offset=40"
      />,
    );
    assert.match(m, /<span class="badge">Chưa đọc<\/span>/);
    assert.match(m, /<span class="visually-hidden">Đã đọc<\/span>/);
    assert.match(m, /ĐỌC-a/);
    assert.doesNotMatch(m, /ĐỌC-b/);
    assert.match(m, /TẤT CẢ/);
    assert.equal(m.match(/href="\/app\/tasks\/t1"/g)?.length, 1);
    assert.match(m, /1 thông báo chưa đọc/);
    assert.match(m, /href="\/app\/thong-bao\?offset=40"/);
    assert.match(m, /Trang trước/);
  });
});

describe("AUD-SEC-002 (T-087): bước mã TOTP ở màn đăng nhập", () => {
  const text: MfaText = {
    heading: "H",
    intro: "Intro",
    code: "Mã",
    submit: "Gửi",
    submitting: "Đang gửi",
    back: "Quay lại",
    badFormat: "Sai dạng",
    wait: "Chờ {minutes} phút.",
    enrollHeading: "Đăng ký",
    enrollIntro: "EI",
    enrollOpen: "Mở app",
    enrollManual: "Thủ công",
    copy: "Chép",
    copied: "Đã chép",
    enrollDone: "Xong",
  };
  const totp = { mfa: "totp", challenge: "c" } as const;
  const enroll = {
    mfa: "totp_enroll",
    challenge: "c",
    secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
    otpauth_uri: "otpauth://totp/X-Company:a%40b?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
  } as const;

  test("nhận diện thử thách; phản hồi phiên thường / rỗng / sai kiểu không phải thử thách", () => {
    assert.ok(isMfaChallenge(totp));
    assert.ok(isMfaChallenge(enroll));
    assert.ok(!isMfaChallenge({ user_id: "u", csrf_token: "x" }));
    assert.ok(!isMfaChallenge(null));
    assert.ok(!isMfaChallenge(undefined));
    assert.ok(!isMfaChallenge({ mfa: "sms", challenge: "c" }));
    assert.ok(!isMfaChallenge({ mfa: "totp", challenge: 1 }));
  });

  test("mã: bỏ khoảng trắng, đúng 6 chữ số ASCII; rỗng/null/5-7 số/chữ số Unicode → null", () => {
    assert.equal(codeOrNull("123456"), "123456");
    assert.equal(codeOrNull(" 123 456 "), "123456");
    assert.equal(codeOrNull("012345"), "012345");
    for (const bad of ["", "12345", "1234567", "12345a", "１２３４５６", "١٢٣٤٥٦"])
      assert.equal(codeOrNull(bad), null, bad);
    assert.equal(codeOrNull(null), null);
  });

  test("khoá chia nhóm 4 ký tự; rỗng → rỗng", () => {
    assert.equal(groupSecret("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"), "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP");
    assert.equal(groupSecret("ABCDEF"), "ABCD EF");
    assert.equal(groupSecret(""), "");
  });

  test("429: kèm thời gian chờ (giây → phút làm tròn lên); không Retry-After / 0 → giữ nguyên", () => {
    assert.equal(withWait("Sai quá nhiều lần.", text.wait, 125), "Sai quá nhiều lần. Chờ 3 phút.");
    assert.equal(withWait("Sai", text.wait, 1), "Sai. Chờ 1 phút.");
    assert.equal(withWait("Sai", text.wait), "Sai");
    assert.equal(withWait("Sai", text.wait, 0), "Sai");
  });

  test("lỗi bước mã: thử thách hỏng → về bước mật khẩu; mã sai/429/mạng → lỗi theo ô", () => {
    assert.deepEqual(mfaFailure({ code: "MFA_CHALLENGE_INVALID", error: "Hết hạn" }, "F", text.wait), {
      kind: "restart",
      message: "Hết hạn",
    });
    assert.deepEqual(mfaFailure({ code: "INVALID_MFA_CODE", error: "Sai mã" }, "F", text.wait), {
      kind: "field",
      message: "Sai mã",
    });
    assert.deepEqual(
      mfaFailure({ code: "RATE_LIMITED", error: "Chậm lại", retryAfter: 60 }, "F", text.wait),
      {
        kind: "field",
        message: "Chậm lại. Chờ 1 phút.",
      },
    );
    assert.deepEqual(mfaFailure({}, "F", text.wait), { kind: "field", message: "F" });
  });

  test("ô mã: inputMode numeric, autocomplete one-time-code, có nhãn; lỗi → aria-invalid + describedby trỏ lỗi", () => {
    const ok = html(<MfaStepView base="m" text={text} step={totp} error={null} busy={false} />);
    const input = field(ok, "code");
    assert.match(input, /inputMode="numeric"/);
    assert.match(input, /autoComplete="one-time-code"/);
    assert.match(input, /aria-describedby="m-hint"/);
    assert.doesNotMatch(input, /aria-invalid/);
    assert.match(ok, /<label[^>]*for="m-code"[^>]*>Mã/);
    assert.doesNotMatch(ok, /otpauth:|Đăng ký/); // không phải đăng ký → không lộ khoá
    const bad = html(<MfaStepView base="m" text={text} step={totp} error="Sai mã" busy={false} />);
    const badInput = field(bad, "code");
    assert.match(badInput, /aria-invalid="true"/);
    assert.match(badInput, /aria-describedby="m-code-err m-hint"/);
    assert.equal(byId(bad, "m-code-err")?.[1], "Sai mã");
    assert.match(bad, /<button[^>]*type="button"[^>]*>Quay lại<\/button>/);
  });

  test("đăng ký lần đầu: khoá nhóm 4 + liên kết otpauth; nút chép chỉ khi có Clipboard API; không ảnh QR ngoài", () => {
    const m = html(<MfaStepView base="m" text={text} step={enroll} error={null} busy={false} />);
    assert.match(m, /<code class="secret">JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP<\/code>/);
    assert.match(m, /<a href="otpauth:\/\/totp\/X-Company:a%40b\?secret=JBSW[^"]*">Mở app<\/a>/);
    assert.doesNotMatch(m, />Chép</);
    assert.doesNotMatch(m, /<img/);
    const withCopy = html(
      <MfaStepView
        base="m"
        text={text}
        step={enroll}
        error={null}
        busy={false}
        copied
        onCopy={() => undefined}
      />,
    );
    assert.match(withCopy, /<button[^>]*type="button"[^>]*>Chép<\/button>/);
    assert.match(withCopy, /role="status"[^>]*>Đã chép/);
  });
});

describe("T-121: form xoá tài khoản — kiểm phía client trước khi hỏi xác nhận", () => {
  test("thiếu mật khẩu, chuỗi xác nhận rỗng/sai chữ hoa-thường → lỗi theo ô; đúng chuỗi (cho phép khoảng trắng thừa) → không lỗi", () => {
    const text = { passwordRequired: "thiếu", confirmMismatch: "sai" };
    assert.deepEqual(deleteAccountErrors({ password: null, confirm: null }, text), {
      password: "thiếu",
      confirm: "sai",
    });
    assert.deepEqual(deleteAccountErrors({ password: "x", confirm: "xoa tai khoan" }, text), {
      confirm: "sai",
    });
    assert.deepEqual(deleteAccountErrors({ password: "x", confirm: ` ${SELF_DELETE_CONFIRM} ` }, text), {});
  });
});

describe("giao-dien-8 (AC-PWA-03): trạng thái đồng bộ nêu lý do từng bản", () => {
  const U = "11111111-1111-4111-8111-111111111111";
  const at = "2026-10-18T01:05:00.000Z"; // 08:05 giờ VN
  const mk = (id: string, kind: string) =>
    newItem(U, "attendance", { kind, device_time: at }, id, Date.parse(at));
  const view = (items: Parameters<typeof SyncStatusView>[0]["items"], err: string | null = null) =>
    html(<SyncStatusView items={items} err={err} onSync={() => undefined} onDismiss={() => undefined} />);

  test("bị từ chối / chờ xác minh: loại, giờ, lý do, nút Đã hiểu, liên kết sửa công", () => {
    const m = view([
      { ...mk("a", "in"), state: "rejected", lastError: "Hồ sơ nhân viên không còn hiệu lực" },
      { ...mk("b", "out"), state: "needs_review", reviewReason: "CLOCK_SKEW" },
      { ...mk("d", "in"), state: "needs_review", reviewReason: "FUTURE_TIME", reviewText: "giờ ở tương lai" },
      mk("c", "in"),
    ]);
    assert.equal(m.match(/<li/g)?.length, 3, "bản đang chờ gửi không nằm trong danh sách cần xử lý");
    assert.match(m, /Vào ca[^]*08:05[^]*Bị từ chối[^]*Hồ sơ nhân viên không còn hiệu lực/);
    assert.match(m, /Ra ca[^]*Chờ xác minh[^]*CLOCK_SKEW/); // bản lưu trước khi có câu: còn mã, không mất lý do
    assert.match(m, /giờ ở tương lai/);
    assert.doesNotMatch(m, /FUTURE_TIME/);
    assert.equal(m.match(/>Đã hiểu</g)?.length, 3);
    assert.match(m, /href="\/app\/attendance"/);
  });

  test("chưa đọc xong / rỗng / lỗi đọc: không danh sách, không khẳng định số liệu", () => {
    assert.match(view(null), /Đang kiểm tra/);
    const empty = view([]);
    assert.match(empty, /Chờ gửi:/);
    assert.ok(!/<li|Đã hiểu|Gửi gần nhất/.test(empty));
    const failed = view(null, "Bộ nhớ đầy");
    assert.match(failed, /role="alert"[^>]*>Bộ nhớ đầy/);
    assert.ok(!/Đang kiểm tra/.test(failed));
  });

  test("S-PWA-06: thao tác việc bị từ chối → tên việc và lý do, không mời gửi đề nghị sửa công", () => {
    const m = view([
      {
        ...newItem(
          U,
          "task",
          { task_id: U, action: "start", label: "Bắt đầu · Kéo cáp" },
          "t",
          Date.parse(at),
        ),
        state: "rejected",
        lastError: "Công việc đã được người khác cập nhật",
      },
    ]);
    assert.match(m, /Bắt đầu · Kéo cáp[^]*Bị từ chối[^]*đã được người khác cập nhật/);
    assert.ok(!m.includes('href="/app/attendance"'));
  });

  test("S-PWA-08: trình duyệt thu hồi dữ liệu → cảnh báo role=alert nêu số bản, có nút Đã hiểu", () => {
    const m = html(
      <SyncStatusView items={[]} err={null} lost={2} onSync={() => undefined} onDismiss={() => undefined} />,
    );
    assert.match(m, /role="alert"[^>]*>[^<]*còn 2 thao tác chưa gửi[^]*Đã hiểu/);
    assert.ok(!view([]).includes('role="alert"'));
  });

  test("có lần gửi → hiện thời điểm gửi gần nhất", () => {
    const m = view([{ ...mk("a", "in"), state: "confirmed", sentAt: "2026-10-18T05:30:00.000Z" }]);
    assert.match(m, /Gửi gần nhất: 12:30 18\/10\/2026/);
  });
});
