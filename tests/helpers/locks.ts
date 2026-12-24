// Dựng va chạm khoá có thứ tự CỐ ĐỊNH thay cho chạy song song nhiều lượt rồi mong gặp: giữ khoá audit của công ty, cho từng thao
// tác chạy tới khi nó thật sự chờ khoá rồi mới thả thao tác kế, cuối cùng nhả khoá. Khoá chéo (40P01) nếu có thì luôn xảy ra.
import type { TestDb } from "./db.ts";
import { waitFor } from "./wait.ts";

export const queuedOnAudit = <A, B>(
  db: TestDb,
  companyId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
) =>
  queuedOn(
    db,
    ["SELECT pg_advisory_xact_lock(hashtextextended('audit:' || $1, 0))", [companyId]],
    first,
    second,
  );

/** Như `queuedOnAudit` nhưng giữ khoá do `hold` lấy (câu SQL + tham số), vd một dòng nhân viên. */
export async function queuedOn<A, B>(
  db: TestDb,
  hold: [sql: string, params: unknown[]],
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[PromiseSettledResult<A>, PromiseSettledResult<B>]> {
  const waiting = (n: number) => async () =>
    (
      await db.admin.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      )
    ).rowCount === n;
  const holder = await db.admin.connect();
  const running: Promise<unknown>[] = [];
  try {
    await holder.query("BEGIN");
    await holder.query(...hold);
    const a = first();
    running.push(a);
    await waitFor(waiting(1), "thao tác thứ nhất chờ khoá");
    const b = second();
    running.push(b);
    await waitFor(waiting(2), "thao tác thứ hai chờ khoá");
    await holder.query("COMMIT");
    return await Promise.allSettled([a, b]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
    await Promise.allSettled(running);
  }
}

/** Kết quả gọn để so sánh: giá trị khi xong, mã lỗi (`40P01`, `FORBIDDEN`…) khi hỏng. */
export const outcome = <T>(r: PromiseSettledResult<T>): T | string =>
  r.status === "fulfilled" ? r.value : ((r.reason as { code?: string }).code ?? String(r.reason));
