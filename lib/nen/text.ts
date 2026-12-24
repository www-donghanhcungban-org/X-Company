// Chuẩn hoá văn bản ở biên (BASE-DATA-002, UX-CONTENT-002, XC-I18N-005): mọi chuỗi người nhập → Unicode NFC trước khi
// validate/lưu, để "Việt" gõ kiểu tổ hợp (NFD, macOS/iOS) và dựng sẵn (NFC) là MỘT giá trị — so sánh, UNIQUE, tìm kiếm khớp.
// Surrogate UTF-16 lẻ (JSON `"\ud83d"`) → U+FFFD: Postgres không lưu được, giá trị trong bộ nhớ (đem băm, so sánh) phải bằng giá trị lưu.
// Thuần — dùng được ở client và module thuần.

const nfc = (s: string): string => s.toWellFormed().normalize("NFC");

/** Chuẩn hoá UTF-16 hợp lệ + NFC đệ quy cho chuỗi trong giá trị JSON (cả khoá object); giá trị khác giữ nguyên. */
export function normalizeNfc(v: unknown): unknown {
  if (typeof v === "string") return nfc(v);
  if (Array.isArray(v)) return v.map(normalizeNfc);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[nfc(k)] = normalizeNfc(x);
    return out;
  }
  return v;
}

/** Có ký tự U+0000 trong bất kỳ chuỗi hay khoá nào của giá trị JSON (PostgreSQL text/jsonb không lưu được). */
export function containsNul(v: unknown): boolean {
  if (typeof v === "string") return v.includes("\0");
  if (Array.isArray(v)) return v.some(containsNul);
  if (v !== null && typeof v === "object")
    return Object.entries(v).some(([k, x]) => k.includes("\0") || containsNul(x));
  return false;
}

/** Khoá so sánh duy nhất (email, mã…): NFC + bỏ khoảng trắng hai đầu + chữ thường (BASE-DATA-002, XC-UNITS-012). */
export function comparisonKey(s: string): string {
  return nfc(s).trim().toLowerCase();
}

/**
 * Khoá TÌM KIẾM không phân biệt dấu/hoa thường (XC-I18N-005): "Việt" ↔ "viet". Chủ ý: chỉ dùng để so khớp tìm kiếm, không
 * dùng làm khoá duy nhất ("Việt" và "Viet" là hai giá trị khác nhau). Hiện sản phẩm chưa có tính năng tìm theo tên;
 * khi thêm, tính cột chuẩn hoá bằng hàm này (hoặc unaccent + lower ở DB) cả hai phía.
 */
export function searchKey(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").trim();
}

/**
 * Độ dài tối đa của đường dẫn (slug) trang CMS — MỘT nguồn cho màn hình soạn, API CMS và biểu mẫu công khai gửi slug kèm theo
 * (tin tuyển dụng, dịch vụ): slug CMS nhận được thì biểu mẫu của trang đó phải gửi được.
 */
export const SLUG_MAX = 120;
