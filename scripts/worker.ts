// npm run worker — relay outbox: lấy việc, giao qua kênh, thử lại có backoff, DLQ. Tắt êm khi nhận SIGTERM/SIGINT:
// xong lượt đang chạy rồi đóng pool, thoát 0 (lib/nen/shutdown dành cho http.Server nên không dùng ở đây).
import { outboundChannelsFromEnv } from "../adapters/notify-channels.ts";
import { registerStorage } from "../adapters/register-storage.ts";
import { closePool, getPool } from "../lib/db/index.ts";
import { closeDueOffboardings } from "../lib/identity/offboarding.ts";
import { env } from "../lib/nen/env.ts";
import { log } from "../lib/nen/log.ts";
import { alertConfig, runAlertLoop } from "../lib/ops/index.ts";
import { engineFromConfig } from "./alert-channels.ts";
import { MS_PER_MINUTE } from "../lib/nen/units.ts";
import { queueDigests } from "../lib/notify/digest.ts";
import {
  defaultRegistry,
  registerDigests,
  REMINDER_WINDOW_DAYS,
  runEvery,
  runLoops,
  scanReminders,
} from "../lib/worker/index.ts";

const ctl = new AbortController();
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log.warn(`[worker] nhận ${sig}: xong lượt hiện tại rồi dừng`);
    ctl.abort();
  });
}

log.info("[worker] bắt đầu");
// FILE_STORAGE=s3: handler `files.blob_delete` (T-125) phải xoá ở CÙNG kho với web; thiếu bước này worker rơi về đĩa cục bộ,
// "xoá" thành công giả và blob S3 thành mồ côi không dấu vết. Thiếu cấu hình S3 → ném ngay lúc khởi động.
registerStorage();
// Email và Web Push (D-005): chưa cấu hình → tắt, thông báo trong ứng dụng vẫn đủ.
const channels = outboundChannelsFromEnv();
log.info("[worker] kênh gửi ra ngoài", { smtp: !!channels.mail, push: !!channels.push });
try {
  // Cảnh báo vận hành cục bộ (T-046): cùng tiến trình, mặc định tắt (ALERTS_ENABLED=true để bật).
  const alerts = alertConfig();
  const alertLoop = alerts.enabled
    ? runAlertLoop(ctl.signal, engineFromConfig(alerts), alerts.intervalMs)
    : Promise.resolve();
  if (alerts.enabled) log.info("[worker] bật đánh giá cảnh báo", { interval_ms: alerts.intervalMs });
  await Promise.all([
    runLoops(ctl.signal, {
      registry: registerDigests(defaultRegistry(), channels),
      maxAttempts: env("WORKER_MAX_ATTEMPTS"),
      batchSize: env("WORKER_BATCH_SIZE"),
      pollMs: env("WORKER_POLL_MS"),
    }),
    // Người tới ngày nghỉ việc: vô hiệu tài khoản, thu hồi vai trò, bỏ ca (S-ID-36). Truy cập đã bị chặn từ 0 giờ dù vòng này trễ.
    runEvery(ctl.signal, MS_PER_MINUTE, "offboarding", () => closeDueOffboardings(getPool())),
    // Mục mới chờ duyệt và việc tới hạn. Cửa sổ không dài hơn thời hạn giữ outbox đã xong, nếu không khoá chống trùng mất trước.
    runEvery(ctl.signal, MS_PER_MINUTE, "reminders", () =>
      scanReminders(getPool(), new Date(), Math.min(REMINDER_WINDOW_DAYS, env("RETENTION_OUTBOX_DONE_DAYS"))),
    ),
    runEvery(ctl.signal, MS_PER_MINUTE, "digests", () =>
      queueDigests(getPool(), { mail: !!channels.mail, push: !!channels.push }),
    ),
    alertLoop,
  ]);
  log.info("[worker] đã dừng");
} finally {
  await closePool();
}
