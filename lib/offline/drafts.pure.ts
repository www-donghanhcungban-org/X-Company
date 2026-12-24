// Nháp biểu mẫu đơn trong dấu đăng nhập (SPEC-pwa S-PWA-10). Tệp riêng, không phụ thuộc gì: trang đăng nhập cũng nạp để dọn nháp
// quá hạn mà không kéo theo mã hàng chờ.

/** Khoá localStorage của dấu đăng nhập (`DeviceMarker`) — public/offline.js đọc cùng khoá (tests/unit/offline-page.test.ts khoá hai bên). */
export const DEVICE_KEY = "xc-device";

/**
 * Nháp theo tên đơn: `at` = lần sửa cuối (ms), `v` = giá trị theo tên ô. `sent` = lần gửi chưa rõ kết quả: Idempotency-Key và
 * nội dung (JSON của `v`) đã gửi bằng khoá đó.
 */
export type Drafts = Record<
  string,
  { at: number; v: Record<string, string>; sent?: { key: string; v: string } | null }
>;
export const DRAFT_TTL_MS = 72 * 3_600_000;

/** Bỏ nháp quá hạn (sửa tại chỗ). Lệch hai chiều đều tính là hết hạn: vặn lùi đồng hồ không giữ nháp mãi. */
export function dropExpired<M extends { drafts?: Drafts }>(m: M, now: number): M {
  for (const k in m.drafts) if (!(Math.abs(now - m.drafts[k]!.at) < DRAFT_TTL_MS)) delete m.drafts[k];
  return m;
}
