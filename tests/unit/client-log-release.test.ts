// AUD-CODE-017: lỗi render ở lần tải trang đầu xảy ra TRƯỚC effect của ErrorReporter → release chưa đặt → báo cáo bị bỏ.
// Release phải lấy được từ thẻ <meta name="xc-release"> do root layout render sẵn.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { RELEASE_META, sendClientError } from "../../app/components/client-log.ts";

const g = globalThis as unknown as Record<string, unknown>;
const saved = { document: g.document, navigator: g.navigator, location: g.location };

function stub(meta: string | null): { sent: string[] } {
  const sent: string[] = [];
  g.document = {
    querySelector: (sel: string) =>
      sel.includes(RELEASE_META) && meta !== null ? { getAttribute: () => meta } : null,
  };
  g.location = { pathname: "/dich-vu" };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      sendBeacon: (_u: string, b: Blob) => {
        void b.text().then((t) => sent.push(t));
        return true;
      },
    },
  });
  return { sent };
}

describe("client-log: release từ <meta> (AUD-CODE-017)", () => {
  afterEach(() => {
    g.document = saved.document;
    g.location = saved.location;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: saved.navigator });
  });

  test("chưa gọi setErrorRelease nhưng có <meta> → vẫn gửi, kèm release của meta", async () => {
    const { sent } = stub("1.2.3");
    sendClientError("lỗi hiển thị trang", new Error("boom"));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent.length, 1);
    const body = JSON.parse(sent[0] ?? "{}") as { release: string; page: string; message: string };
    assert.equal(body.release, "1.2.3");
    assert.equal(body.page, "/dich-vu");
    assert.equal(body.message, "boom");
  });

  test("không có <meta> và chưa đặt release → không gửi (không ném)", async () => {
    const { sent } = stub(null);
    sendClientError("khác", new Error("không gửi"));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent, []);
  });
});
