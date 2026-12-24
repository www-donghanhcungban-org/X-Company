// Dữ liệu trên thiết bị theo người dùng (SPEC-pwa, AT12) — logic thuần; phần IndexedDB nằm ở app/components/offline.
// Mỗi người dùng một database `xc-<userId>`; khởi động với phiên của người khác → xoá DB không thuộc phiên hiện tại.
import type { QueueItem, QueueSummary } from "./queue.ts";

export const DB_PREFIX = "xc-";
export const SCHEMA_VERSION = 2;

export function dbNameFor(userId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("userId không hợp lệ");
  return `${DB_PREFIX}${userId}`;
}

/** DB của người dùng khác (cùng tiền tố) cần xoá khi phiên hiện tại là `currentUserId` (null = chưa đăng nhập). */
export function foreignDatabases(names: string[], currentUserId: string | null): string[] {
  const mine = currentUserId ? dbNameFor(currentUserId) : null;
  return names.filter((n) => n.startsWith(DB_PREFIX) && n !== mine);
}

/** Khoá localStorage của `DeviceMarker` — public/offline.js đọc cùng khoá (tests/unit/offline-page.test.ts khoá hai bên). */
export const DEVICE_KEY = "xc-device";

/** Thông tin phiên trang chủ động ghi xuống thiết bị; thiết bị dùng chung không có. */
export interface DeviceInfo {
  /** Tên gọi (một từ): đủ để trang ngoại tuyến cho biết đang chấm công cho ai, không lưu họ tên đầy đủ. */
  who: string;
  /** Hết hạn tuyệt đối của phiên (ISO): sau mốc này trang ngoại tuyến không nhận chấm công. */
  until: string;
}

/**
 * Dấu "đang đăng nhập trên thiết bị này". Chỉ trang nội bộ vừa được máy chủ dựng cho đúng phiên mới tạo ra nó; đăng xuất, xoá tài
 * khoản, đăng nhập kiểu thiết bị dùng chung hay người khác đăng nhập đều gỡ nó. Không có dấu = trang ngoại tuyến không chấm công.
 */
export interface DeviceMarker extends DeviceInfo {
  userId: string;
  /** Phiên bản lược đồ IndexedDB để trang ngoại tuyến mở đúng database. */
  v: number;
  /** Số bản chờ gửi lần cuối biết. */
  pending: number;
  /** Số bản chờ đã mất vì trình duyệt thu hồi IndexedDB, chưa được người dùng xác nhận đã đọc. */
  lost: number;
  /** Nháp biểu mẫu đơn: sống và mất cùng dấu này (vắng ở dấu do bản cũ ghi). */
  drafts?: Drafts;
}

/** Nháp theo tên đơn: `at` = lần sửa cuối (ms), `v` = giá trị theo tên ô. */
export type Drafts = Record<string, { at: number; v: Record<string, string> }>;
export const DRAFT_TTL_MS = 72 * 3_600_000;

/** Dấu của đúng người này, đã bỏ nháp quá hạn. Lệch hai chiều đều tính là hết hạn: vặn lùi đồng hồ không giữ nháp mãi. */
export function parseMarker(raw: string | null, userId: string, now = Date.now()): DeviceMarker | null {
  try {
    const m = JSON.parse(raw ?? "null") as DeviceMarker | null;
    if (m?.userId !== userId) return null;
    for (const k in m.drafts) if (!(Math.abs(now - m.drafts[k]!.at) < DRAFT_TTL_MS)) delete m.drafts[k];
    return m;
  } catch {
    return null; // dấu hỏng: coi như chưa có, lần mở trang kế ghi lại
  }
}

/** Dấu với nháp của `form` thay bằng `v` (undefined = xoá). Không có dấu của người này → null, không tạo lại. */
export function putDraft(
  raw: string | null,
  userId: string,
  form: string,
  v?: Record<string, string>,
  now = Date.now(),
): DeviceMarker | null {
  const m = parseMarker(raw, userId, now);
  if (!m) return null;
  const drafts = { ...m.drafts };
  if (v) drafts[form] = { at: now, v };
  else delete drafts[form];
  return { ...m, drafts };
}

/** Dấu mới khi mở trang nội bộ; cùng người thì giữ số đếm cũ (để còn so với hàng chờ) và nháp còn hạn. */
export function markDevice(
  raw: string | null,
  userId: string,
  info: DeviceInfo,
  now = Date.now(),
): DeviceMarker {
  return { pending: 0, lost: 0, ...parseMarker(raw, userId, now), ...info, userId, v: SCHEMA_VERSION };
}

/**
 * Cập nhật dấu theo nội dung hàng chờ. Lần trước còn bản chờ mà nay kho trống trơn = trình duyệt đã thu hồi dữ liệu: bản gửi
 * xong hay bị từ chối đều còn nằm trong kho (`prune` giữ 7 ngày). Không có dấu của người này → null, không tạo lại.
 */
export function noteQueue(
  raw: string | null,
  userId: string,
  items: readonly Pick<QueueItem, "state">[],
): DeviceMarker | null {
  const m = parseMarker(raw, userId);
  return (
    m && {
      ...m,
      lost: m.lost + (items.length === 0 ? m.pending : 0),
      pending: items.filter((i) => i.state === "pending").length,
    }
  );
}

export type LogoutChoice = "sync_then_logout" | "discard_and_logout";

export interface LogoutPlan {
  /** Còn bản chưa gửi → phải hỏi người dùng (không âm thầm mất nháp). */
  needsConfirmation: boolean;
  pending: number;
  options: LogoutChoice[];
}

export function logoutPlan(summary: QueueSummary): LogoutPlan {
  if (summary.pending === 0) return { needsConfirmation: false, pending: 0, options: [] };
  return {
    needsConfirmation: true,
    pending: summary.pending,
    options: ["sync_then_logout", "discard_and_logout"],
  };
}

/**
 * Nâng cấp lược đồ: KHÔNG drop store chứa hàng chờ; chuyển bản ghi cũ sang dạng mới (SPEC-pwa: nâng cấp SW không xoá
 * bản chưa gửi). v1 → v2: thêm reviewReason/serverId.
 */
export function migrateItem(oldVersion: number, item: Record<string, unknown>): Record<string, unknown> {
  let out = { ...item };
  if (oldVersion < 2) out = { reviewReason: null, serverId: null, ...out };
  return out;
}
