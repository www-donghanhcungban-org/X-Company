// Worker outbox (ARC-INT-003/005, BE-JOB-001/003/004/007): lấy việc `FOR UPDATE SKIP LOCKED`, xử lý theo topic,
// thử lại với backoff mũ có jitter, hết lần/sai schema/lỗi vĩnh viễn → DLQ (`status = 'dead'`), khử trùng consumer.
// Mô hình: (1) giao dịch ngắn "claim" đánh dấu processing + thuê (locked_until) rồi commit; (2) mỗi việc có một hay nhiều consumer
// (AUD-ARCH-005), mỗi consumer một giao dịch riêng gồm processed_message + tác động; giao dịch của consumer cuối đánh dấu done khi mọi
// consumer đã xong. Một consumer lỗi/kênh tắt không lùi và không chặn consumer khác; lượt sau chỉ chạy lại phần chưa xong.
// Worker chết → thuê hết hạn → việc được lấy lại.
// Mỗi lượt lấy sinh `lease_id` mới (0037); gia hạn/kết thúc việc phải khớp dấu này → worker quá hạn thuê không ghi đè việc đã sang
// tay worker khác (giao dịch của nó lùi, kết quả tính là `lost`).
// Gọi mạng chậm không chặn thông báo trong ứng dụng: `runLoops` chia hàng đợi thành làn theo topic, email và Web Push có làn riêng (AUD-ARCH-005).
// Handler có `effect` (gọi mạng, vd xoá blob S3) chạy effect TRƯỚC giao dịch (2), ngoài mọi giao dịch (DB-TX-003); effect lũy đẳng.
import type pg from "pg";
import { getPool, withTx, type Queryable } from "../db/index.ts";
import { log, redactString } from "../nen/log.ts";
import { DEFAULT_MAX_ATTEMPTS, nextAttemptDelay } from "./backoff.pure.ts";
import { ChannelDisabledError, PermanentJobError } from "./channels.ts";
import { DIGEST_MAIL_TOPIC, DIGEST_PUSH_TOPIC } from "../notify/digest.ts";
import { defaultRegistry, type Handler, type JobEvent, type Registry } from "./handlers.ts";
import { msToSeconds } from "../nen/units.ts";

export { DEFAULT_MAX_ATTEMPTS, nextAttemptDelay } from "./backoff.pure.ts";
export { ChannelDisabledError, PermanentJobError, RecipientRejectedError, logChannel } from "./channels.ts";
export type {
  Channel,
  DeliveryMessage,
  MailMessage,
  MailSender,
  OutboundChannels,
  PushSender,
  PushTarget,
} from "./channels.ts";
export { registerDigests } from "./digest-handlers.ts";
export { BLOB_DELETE_TOPIC, defaultRegistry, Registry } from "./handlers.ts";
export type { Handler, JobEvent } from "./handlers.ts";
export { REMINDER_WINDOW_DAYS, scanReminders } from "./reminders.ts";

/** Phần hàng đợi một vòng lặp được lấy; vắng cả hai = mọi topic. */
export interface TopicFilter {
  only?: readonly string[];
  except?: readonly string[];
}

export interface WorkerOptions {
  registry?: Registry;
  topics?: TopicFilter;
  /** Số việc tối đa mỗi lần lấy. */
  batchSize?: number;
  maxAttempts?: number;
  /** Thời gian thuê một việc (ms): quá hạn mà chưa xong → lấy lại. */
  leaseMs?: number;
  /** Chờ (ms) trước khi thử lại việc bị hoãn vì kênh tắt. */
  channelOffDelayMs?: number;
  now?: () => Date;
  rand?: () => number;
  pool?: pg.Pool;
}

export interface RunStats {
  claimed: number;
  done: number;
  retried: number;
  deferred: number;
  dead: number;
  /** Đã mất quyền thuê (quá hạn, worker khác lấy lại; hoặc việc bị đóng từ nơi khác) — không ghi gì. */
  lost: number;
}

interface Claimed extends JobEvent {
  payload: unknown;
  /** Dấu chủ sở hữu lượt thuê này. */
  leaseId: string;
}

/** Việc không còn thuộc lượt thuê này — ném trong giao dịch để mọi tác động lùi lại. */
class LeaseLostError extends Error {}

const MAX_ERROR_CHARS = 500;
const errorText = (e: unknown): string =>
  redactString(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, MAX_ERROR_CHARS);

/** Lấy tối đa `limit` việc đến hạn trong `topics` (pending, hoặc processing quá hạn thuê) và đánh dấu processing; không lấy trùng giữa các worker. */
export async function claimEvents(
  pool: pg.Pool,
  limit: number,
  leaseMs: number,
  now: Date = new Date(),
  topics: TopicFilter = {},
): Promise<Claimed[]> {
  const r = await withTx(
    (tx) =>
      tx.query<{
        id: string;
        company_id: string | null;
        topic: string;
        payload: unknown;
        attempts: number;
        lease_id: string;
      }>(
        `WITH picked AS (
         SELECT id FROM outbox_event
          WHERE ((status = 'pending' AND next_attempt_at <= $2) OR (status = 'processing' AND locked_until < $2))
            AND ($4::text[] IS NULL OR topic = ANY ($4)) AND ($5::text[] IS NULL OR topic <> ALL ($5))
          ORDER BY next_attempt_at, id
          LIMIT $1
          FOR UPDATE SKIP LOCKED)
       UPDATE outbox_event e
          SET status = 'processing', attempts = e.attempts + 1, lease_id = gen_random_uuid(),
              locked_until = $2::timestamptz + make_interval(secs => $3::double precision)
         FROM picked
        WHERE e.id = picked.id
       RETURNING e.id, e.company_id, e.topic, e.payload, e.attempts, e.lease_id`,
        [limit, now, msToSeconds(leaseMs), topics.only ?? null, topics.except ?? null],
      ),
    pool,
  );
  return r.rows
    .map((x) => ({
      id: Number(x.id),
      companyId: x.company_id,
      topic: x.topic,
      payload: x.payload,
      attempts: x.attempts,
      leaseId: x.lease_id,
    }))
    .sort((a, b) => a.id - b.id);
}

type Outcome = "done" | "retried" | "deferred" | "dead" | "lost";

/** Gia hạn thuê ngay trước khi xử lý (lô chạy tuần tự nên việc xếp sau có thể đã gần/quá hạn). false = đã mất quyền thuê. */
async function renewLease(db: Queryable, ev: Claimed, leaseMs: number, now: Date): Promise<boolean> {
  const r = await db.query(
    `UPDATE outbox_event SET locked_until = $3::timestamptz + make_interval(secs => $4::double precision)
      WHERE id = $1 AND lease_id = $2 AND status = 'processing'`,
    [ev.id, ev.leaseId, now, msToSeconds(leaseMs)],
  );
  return (r.rowCount ?? 0) > 0;
}

async function markDead(pool: pg.Pool, ev: Claimed, error: string, now: Date): Promise<Outcome> {
  const r = await pool.query(
    `UPDATE outbox_event SET status = 'dead', dead_at = $3, last_error = $4, locked_until = NULL
      WHERE id = $1 AND lease_id = $2 AND status = 'processing'`,
    [ev.id, ev.leaseId, now, error],
  );
  return (r.rowCount ?? 0) > 0 ? "dead" : "lost";
}

async function processOne(pool: pg.Pool, ev: Claimed, o: Required<WorkerOptions>): Promise<Outcome> {
  const now = o.now();
  if (!(await renewLease(pool, ev, o.leaseMs, now))) return "lost";
  const handlers = o.registry.findAll(ev.topic);
  if (handlers.length === 0) {
    // i18n-ignore: lý do DLQ cho vận hành (cột last_error của hàng outbox), không tới người dùng
    return markDead(pool, ev, `không có handler cho topic ${ev.topic}`, now);
  }
  // Kiểm schema của MỌI consumer trước khi chạy consumer nào: payload sai → DLQ, không tác động dở dang.
  const jobs: { handler: Handler; payload: unknown }[] = [];
  for (const handler of handlers) {
    const parsed = handler.schema.safeParse(ev.payload);
    if (!parsed.success) {
      // Chỉ nêu đường dẫn trường + mã lỗi, không in giá trị payload.
      const issues = parsed.error.issues
        // i18n-ignore: lý do DLQ cho vận hành (đường dẫn trường + mã lỗi), không tới người dùng
        .map((i) => `${i.path.length > 0 ? i.path.join(".") : "(gốc)"}: ${i.code}`)
        .join("; ");
      return markDead(pool, ev, `payload sai schema — ${issues}`, now);
    }
    jobs.push({ handler, payload: parsed.data });
  }
  let error: unknown;
  for (const [i, { handler, payload }] of jobs.entries()) {
    // Consumer trước có thể đã gọi mạng lâu → gia hạn lại; mất quyền thuê thì dừng hẳn.
    if (i > 0 && !(await renewLease(pool, ev, o.leaseMs, o.now()))) return "lost";
    try {
      await runConsumer(pool, ev, handler, payload, o, i === jobs.length - 1 && error === undefined);
    } catch (err) {
      if (err instanceof LeaseLostError) return "lost";
      // Lỗi thật thắng "kênh tắt": phải tính lần thử và có trần, không hoãn vô hạn.
      if (error === undefined || error instanceof ChannelDisabledError) error = err;
    }
  }
  return error === undefined ? "done" : failed(pool, ev, error, o);
}

/** Một consumer: effect (ngoài giao dịch) rồi giao dịch khử trùng + tác động; `close` = consumer cuối, mọi consumer trước đã xong → done. */
async function runConsumer(
  pool: pg.Pool,
  ev: Claimed,
  handler: Handler,
  payload: unknown,
  o: Required<WorkerOptions>,
  close: boolean,
): Promise<void> {
  if (handler.effect) {
    // Đã xong ở lượt trước (consumer khác lỗi nên việc quay lại) → không gọi mạng lần nữa.
    const seen = await pool.query("SELECT 1 FROM processed_message WHERE consumer = $1 AND event_id = $2", [
      handler.consumer,
      ev.id,
    ]);
    // Tác động mạng chạy NGOÀI giao dịch và không giữ kết nối pool (DB-TX-003); lũy đẳng nên lượt sau chạy lại được.
    if ((seen.rowCount ?? 0) === 0) await handler.effect(payload, ev);
  }
  await withTx(async (tx) => {
    // Khử trùng: đã có (consumer, event_id) → không chạy lại tác động, chỉ đóng việc.
    const mark = await tx.query(
      "INSERT INTO processed_message (consumer, event_id) VALUES ($1, $2) ON CONFLICT (consumer, event_id) DO NOTHING",
      [handler.consumer, ev.id],
    );
    if ((mark.rowCount ?? 0) > 0) await handler.handle(tx, payload, ev);
    const owned = close
      ? ((
          await tx.query(
            `UPDATE outbox_event SET status = 'done', processed_at = $3, locked_until = NULL, last_error = NULL
              WHERE id = $1 AND lease_id = $2 AND status = 'processing'`,
            [ev.id, ev.leaseId, o.now()],
          )
        ).rowCount ?? 0) > 0
      : await renewLease(tx, ev, o.leaseMs, o.now());
    if (!owned) throw new LeaseLostError();
  }, pool);
}

/**
 * Việc lỗi: kênh tắt → hoãn (không tính lần); lỗi vĩnh viễn/hết lần → DLQ; còn lại → pending với backoff.
 * Mốc thời gian lấy LÚC LỖI (không phải lúc lấy việc): `effect` gọi mạng có thể mất tới hết timeout, tính backoff từ mốc cũ
 * thì `next_attempt_at` rơi vào quá khứ và việc bị lấy lại ngay, đốt hết lượt thử (review #100).
 */
async function failed(
  pool: pg.Pool,
  ev: Claimed,
  err: unknown,
  o: Required<WorkerOptions>,
): Promise<Outcome> {
  const now = o.now();
  if (err instanceof ChannelDisabledError) {
    // Kênh tắt: không tính là lần lỗi; giữ pending, thử lại sau.
    const r = await pool.query(
      `UPDATE outbox_event SET status = 'pending', attempts = GREATEST(attempts - 1, 0), locked_until = NULL,
              last_error = $4, next_attempt_at = $3::timestamptz + make_interval(secs => $5::double precision)
        WHERE id = $1 AND lease_id = $2 AND status = 'processing'`,
      [ev.id, ev.leaseId, now, errorText(err), msToSeconds(o.channelOffDelayMs)],
    );
    return (r.rowCount ?? 0) > 0 ? "deferred" : "lost";
  }
  const own = o.registry.findAll(ev.topic).map((h) => h.maxAttempts ?? o.maxAttempts);
  if (err instanceof PermanentJobError || ev.attempts >= Math.max(...own))
    return markDead(pool, ev, errorText(err), now);
  const delay = nextAttemptDelay(ev.attempts, o.rand());
  const r = await pool.query(
    `UPDATE outbox_event SET status = 'pending', locked_until = NULL, last_error = $4,
            next_attempt_at = $3::timestamptz + make_interval(secs => $5::double precision)
      WHERE id = $1 AND lease_id = $2 AND status = 'processing'`,
    [ev.id, ev.leaseId, now, errorText(err), msToSeconds(delay)],
  );
  return (r.rowCount ?? 0) > 0 ? "retried" : "lost";
}

/** Một lượt: lấy việc đến hạn và xử lý tuần tự. */
export async function runOnce(opts: WorkerOptions = {}): Promise<RunStats> {
  const o: Required<WorkerOptions> = {
    registry: opts.registry ?? defaultRegistry(),
    topics: opts.topics ?? {},
    batchSize: opts.batchSize ?? 10,
    maxAttempts: opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
    leaseMs: opts.leaseMs ?? 60_000,
    channelOffDelayMs: opts.channelOffDelayMs ?? 60_000,
    now: opts.now ?? (() => new Date()),
    rand: opts.rand ?? Math.random,
    pool: opts.pool ?? getPool(),
  };
  const events = await claimEvents(o.pool, o.batchSize, o.leaseMs, o.now(), o.topics);
  const stats: RunStats = { claimed: events.length, done: 0, retried: 0, deferred: 0, dead: 0, lost: 0 };
  for (const ev of events) {
    const out = await processOne(o.pool, ev, o);
    stats[out]++;
    if (out === "dead")
      log.error("việc outbox vào DLQ", { event_id: ev.id, topic: ev.topic, attempts: ev.attempts });
    if (out === "lost")
      log.warn("việc outbox đã mất quyền thuê — bỏ qua kết quả của lượt này", {
        event_id: ev.id,
        topic: ev.topic,
        attempts: ev.attempts,
      });
  }
  return stats;
}

/** Vòng lặp tới khi `signal` huỷ: còn việc → chạy tiếp ngay; hết việc → ngủ `pollMs`. Lượt đang chạy luôn xong trọn. */
export async function runLoop(
  signal: AbortSignal,
  opts: WorkerOptions & { pollMs?: number } = {},
): Promise<void> {
  const pollMs = opts.pollMs ?? 2_000;
  while (!signal.aborted) {
    let busy = false;
    try {
      busy = (await runOnce(opts)).claimed > 0;
    } catch (err) {
      log.error("lượt worker lỗi", { err });
    }
    if (!busy && !signal.aborted) await sleep(pollMs, signal);
  }
}

/** Số vòng gửi push song song: một người đăng ký nhiều endpoint im lặng (mỗi cái chờ hết timeout) không giữ hết đường gửi của người khác. */
const PUSH_LANES = 4;

/**
 * Các vòng lặp của tiến trình worker. Email và Web Push có làn riêng nên máy chủ thư hay endpoint push treo chỉ làm chậm chính kênh đó; làn
 * chính nhận mọi topic còn lại, kể cả topic lạ. Làn gọi mạng lấy từng việc một để SIGTERM chỉ phải chờ lượt gửi đang dở.
 */
export async function runLoops(
  signal: AbortSignal,
  opts: Omit<WorkerOptions, "topics"> & { pollMs?: number } = {},
): Promise<void> {
  const lane = (topic: string) => runLoop(signal, { ...opts, batchSize: 1, topics: { only: [topic] } });
  await Promise.all([
    runLoop(signal, { ...opts, topics: { except: [DIGEST_MAIL_TOPIC, DIGEST_PUSH_TOPIC] } }),
    lane(DIGEST_MAIL_TOPIC),
    ...Array.from({ length: PUSH_LANES }, () => lane(DIGEST_PUSH_TOPIC)),
  ]);
}

/** Việc định kỳ chạy cùng tiến trình worker (vd đóng tài khoản nghỉ việc): lượt lỗi ghi log rồi chờ lượt sau; `signal` huỷ thì xong lượt rồi dừng. */
export async function runEvery(
  signal: AbortSignal,
  intervalMs: number,
  name: string,
  run: () => Promise<unknown>,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await run();
    } catch (err) {
      log.error("việc định kỳ của worker lỗi", { job: name, err });
    }
    if (!signal.aborted) await sleep(intervalMs, signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}

/** Đưa việc `dead` về pending (redrive, RUNBOOK). `ids` rỗng/không truyền = tất cả. Trả số hàng. */
export async function redriveDead(pool: pg.Pool, ids?: number[]): Promise<number> {
  const r = await pool.query(
    // Cắt về mili giây: worker so `next_attempt_at <= $now` với giờ JS (độ phân giải ms) — giữ micro giây của now()
    // làm việc vừa redrive bị bỏ qua nếu worker chạy trong cùng mili giây.
    `UPDATE outbox_event SET status = 'pending', attempts = 0, dead_at = NULL,
            next_attempt_at = date_trunc('milliseconds', now())
      WHERE status = 'dead' AND ($1::bigint[] IS NULL OR id = ANY($1::bigint[]))`,
    [ids && ids.length > 0 ? ids : null],
  );
  return r.rowCount ?? 0;
}
