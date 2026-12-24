// Trang thử của api-form.spec.ts: ApiForm + Field THẬT trong trình duyệt, chỉ thay router và <Link> của Next. `refresh()` giả
// giữ đúng hai tính chất ApiForm dựa vào: chạy trong transition và treo tới khi có dữ liệu mới (test quyết lúc nào).
import { startTransition, Suspense, use, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiForm, KeepRevealed } from "../app/components/api-form";
import { SessionProvider } from "../app/components/session-context";
import { Field } from "../app/components/ui";

export interface Row {
  id: string;
  version: number;
  name: string;
  status: string;
}
export interface Harness {
  /** Bản ghi trên "server"; refresh() đọc nó khi được thả. */
  row: Row;
  /** Đặt true để giữ các lần refresh; false thì thả. */
  hold(on: boolean): void;
  refresh(): void;
}
declare global {
  interface Window {
    harness: Harness;
  }
}

let release: (() => void) | null = null;
let gate: Promise<void> = Promise.resolve();
let show: (p: Promise<Row>) => void = () => {};
window.harness = {
  row: { id: "r1", version: 3, name: "cũ", status: "a" },
  hold(on) {
    release?.();
    release = null;
    if (on) gate = new Promise((ok) => (release = ok));
  },
  refresh: () => startTransition(() => show(gate.then(() => window.harness.row))),
};

const options = [
  { value: "a", label: "Anh" },
  { value: "b", label: "Bình" },
];
const first = Promise.resolve(window.harness.row);

function Page() {
  const [data, setData] = useState(first);
  useEffect(() => {
    show = setData;
  }, []);
  const row = use(data);
  return (
    <SessionProvider csrf="csrf" userId="u">
      <h1>Thử</h1>
      <p>Bản đang có: {row.version}</p>
      <ApiForm
        action={`/api/app/x/${row.id}`}
        submit="Lưu"
        success="Đã lưu."
        values={{ version: row.version }}
      >
        <Field name="name" label="Tên" required defaultValue={row.name} />
        <Field name="status" label="Trạng thái" options={options} defaultValue={row.status} />
      </ApiForm>
      {/* Hai form cùng sửa một bản ghi: form này nhận phiên bản mới khi form kia (hoặc nơi khác) lưu. */}
      <ApiForm
        action={`/api/app/pct/${row.id}`}
        submit="Báo"
        success="Đã báo."
        values={{ version: row.version }}
        version={row.version}
      >
        <Field name="pct" label="Phần trăm" defaultValue={row.name} />
      </ApiForm>
      {/* Như trang nhân viên: dữ liệu mới nói đã có tài khoản thì form tạo tài khoản không còn trong trang. */}
      <KeepRevealed>
        {row.status !== "b" && (
          <ApiForm action="/api/app/secret" submit="Tạo" success="Mật khẩu tạm:" reveal="secret">
            <Field name="email" label="Email" />
          </ApiForm>
        )}
      </KeepRevealed>
      <ApiForm action="/api/app/giao" submit="Giao" success="Đã giao." note="note" />
      <ApiForm action="/api/app/group" submit="Gán" success="Đã gán.">
        <Field name="roles" label="Vai trò" type="checkbox" options={options} required />
      </ApiForm>
    </SessionProvider>
  );
}

createRoot(document.getElementById("root")!).render(
  <Suspense>
    <Page />
  </Suspense>,
);
