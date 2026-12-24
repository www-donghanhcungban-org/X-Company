// Nhập dữ liệu ban đầu từ CSV (logic ở lib/import/index.ts). Mặc định CHẠY THỬ: kiểm mọi dòng như khi ghi thật rồi huỷ, không lưu gì.
//
//   node --import tsx scripts/import-initial.ts --kind <loại> --file <tệp.csv> --batch <mã lô> --actor <email> [--apply]
//
//   --kind   employee · assignment · leave_balance · project · task (nhập theo thứ tự này; tệp sau trỏ tới mã của tệp trước)
//   --file   CSV UTF-8, phân cách phẩy hoặc chấm phẩy, có dòng tiêu đề; ngày YYYY-MM-DD, đúng/sai là true/false
//   --batch  mã lô tự đặt (chữ, số, . _ -). Chạy lại cùng mã và cùng tệp thì bỏ qua; cùng mã khác tệp thì bị từ chối
//   --actor  email đăng nhập của người chịu trách nhiệm: mọi dòng ghi với quyền và tên người này trong nhật ký
//   --apply  ghi thật; một dòng lỗi thì cả lô không ghi gì
//
// Chạy ngoài giờ, KỂ CẢ chạy thử: cả hai đều làm mọi thao tác ghi khác của công ty chờ tới khi lô xong.
// Không tạo tài khoản đăng nhập hay mật khẩu. Không in giá trị trong tệp, chỉ số dòng, tên cột và lý do.
// Cần DATABASE_URL (role ứng dụng) và khoá mã hoá dữ liệu như máy chủ. Mã thoát: 0 xong · 1 có lỗi, không ghi gì · 2 sai tham số.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { registerKms } from "../adapters/register-kms.ts";
import { closePool, getPool } from "../lib/db/index.ts";
import { COLUMNS, IMPORT_KINDS, importActor, importInitial, type ImportKind } from "../lib/import/index.ts";
import { AppError } from "../lib/nen/app-error.ts";

const usage = (reason: string): never => {
  console.error(`${reason}\nCách dùng ở đầu scripts/import-initial.ts. Cột của từng loại:`);
  for (const k of IMPORT_KINDS) console.error(`  ${k}: ${COLUMNS[k].join(",")}`);
  process.exit(2);
};

function options() {
  try {
    return parseArgs({
      options: {
        kind: { type: "string" },
        file: { type: "string" },
        batch: { type: "string" },
        actor: { type: "string" },
        apply: { type: "boolean", default: false },
      },
    }).values;
  } catch {
    return usage("Tham số lạ hoặc thiếu giá trị.");
  }
}

const { kind, file, batch, actor: email, apply } = options();
if (!kind || !file || !batch || !email) usage("Thiếu --kind, --file, --batch hoặc --actor.");
if (!(IMPORT_KINDS as readonly string[]).includes(kind!)) usage("--kind không hợp lệ.");

const STATUS = {
  checked: "Chạy thử đạt, CHƯA ghi gì (thêm --apply để ghi)",
  applied: "Đã ghi",
  already_applied: "Lô này đã ghi trước đó, không làm gì",
  rejected: "Có lỗi, KHÔNG ghi gì",
} as const;

try {
  registerKms();
  const data = await readFile(file!);
  const actor = await importActor(getPool(), email!);
  const r = await importInitial(actor, {
    kind: kind as ImportKind,
    batch: batch!,
    data,
    apply: apply === true,
  });
  for (const e of r.errors) console.error(`Dòng ${e.line}: ${e.message}`);
  console.log(
    `[import] ${kind}: ${STATUS[r.status]} · thêm ${r.created} · đã có ${r.skipped} · lỗi ${r.errors.length}`,
  );
  if (r.status === "rejected") process.exitCode = 1;
} catch (err) {
  // Lỗi lạ chỉ in tên và mã: thông điệp của CSDL có thể kèm giá trị trong tệp.
  const e = err as Error & { code?: string };
  console.error(err instanceof AppError ? `Từ chối: ${err.message}` : `Lỗi: ${e.name} ${e.code ?? ""}`);
  process.exitCode = 1;
} finally {
  await closePool();
}
