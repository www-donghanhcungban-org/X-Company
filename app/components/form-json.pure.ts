// Ô biểu mẫu → JSON cho API (dùng bởi ApiForm). Hàm thuần trên giao diện tối thiểu của ô nhập nên test không cần DOM.
// Kiểu lấy từ `data-kind`, không có thì suy từ `type` của ô. Giá trị không đọc được theo kiểu thì giữ NGUYÊN CHUỖI để
// server trả lỗi đúng ô, không âm thầm thành null/NaN/0 (BASE-DATA-003).

/** int · bool ("true"/"false" ở select, tích ở checkbox) · minutes ("HH:MM" → số phút) · datetime (giờ VN → ISO UTC) · list. */
export type FieldKind = "int" | "bool" | "minutes" | "datetime" | "list" | "text";
/** Ô bỏ trống: gửi null (mặc định) · bỏ khoá khỏi body · giữ chuỗi rỗng. */
export type EmptyRule = "null" | "omit" | "keep";

/** Phần của HTMLInputElement/HTMLSelectElement/HTMLTextAreaElement mà việc chuyển đổi cần. */
export interface Control {
  name: string;
  type: string;
  value: string;
  disabled: boolean;
  checked?: boolean;
  dataset: { kind?: string; empty?: string };
  selectedOptions?: ArrayLike<{ value: string }>;
}
export type JsonObject = { [key: string]: unknown };

const SKIP = /^(submit|button|reset|image|file|fieldset|output)$/;
const KIND_OF_TYPE: Record<string, FieldKind> = {
  number: "int",
  "datetime-local": "datetime",
  "select-multiple": "list",
};

/** Đặt giá trị theo tên có dấu chấm: `address.city` → `{ address: { city } }`. Không sửa đối tượng con dùng chung. */
export function setPath(target: JsonObject, name: string, value: unknown): void {
  const keys = name.split(".");
  const last = keys.pop() ?? "";
  let o = target;
  for (const k of keys) o = o[k] = { ...(o[k] as JsonObject | undefined) };
  o[last] = value;
}

function convert(raw: string, kind: string | undefined): unknown {
  if (kind === "int") return /^\s*-?\d{1,15}\s*$/.test(raw) ? Number(raw) : raw;
  if (kind === "bool") return raw === "true" ? true : raw === "false" ? false : raw;
  if (kind === "minutes") {
    const m = /^(\d{2}):(\d{2})/.exec(raw);
    return m ? Number(m[1]) * 60 + Number(m[2]) : raw;
  }
  if (kind === "datetime") {
    // Việt Nam +07:00, không đổi giờ mùa hè; múi giờ của thiết bị không ảnh hưởng.
    const at = new Date(`${raw}+07:00`);
    return Number.isNaN(at.getTime()) ? raw : at.toISOString();
  }
  return raw;
}

export function formToJson(controls: Iterable<Control>): JsonObject {
  const out: JsonObject = {};
  const lists = new Map<string, string[]>();
  for (const c of controls) {
    if (c.name === "" || c.disabled || SKIP.test(c.type)) continue;
    const kind = c.dataset.kind ?? KIND_OF_TYPE[c.type];
    if (kind === "list") {
      const list = lists.get(c.name) ?? [];
      lists.set(c.name, list);
      if (c.selectedOptions) for (const o of Array.from(c.selectedOptions)) list.push(o.value);
      else if (c.checked) list.push(c.value);
      setPath(out, c.name, list);
    } else if (c.type === "checkbox") setPath(out, c.name, c.checked === true);
    else if (c.type === "radio" && !c.checked) continue;
    else if (c.value.trim() !== "" || c.dataset.empty === "keep")
      setPath(out, c.name, convert(c.value, kind));
    else if (c.dataset.empty !== "omit") setPath(out, c.name, null);
  }
  return out;
}

/** Tên ô ứng với đường dẫn lỗi của API: khớp đúng, hoặc cha gần nhất (`ids.2` → `ids`); không có ô → null. */
export function controlFor(names: { has(name: string): boolean }, path: string): string | null {
  for (let p = path; p !== ""; p = p.slice(0, Math.max(0, p.lastIndexOf(".")))) if (names.has(p)) return p;
  return null;
}
