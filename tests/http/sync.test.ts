import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { ActorRequestContext } from "../../lib/http/index.ts";
import { renderMetrics, resetMetrics } from "../../lib/http/metrics.ts";
import { AppError } from "../../lib/nen/app-error.ts";
import { postSync, processBatch } from "../../lib/offline/sync-route.ts";
import { withTx } from "../../lib/db/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { addMember, createProject, createTask } from "../../lib/work/tasks.ts";
import { postTaskAction } from "../../lib/work/routes.ts";
import { flush, memoryStore, newItem, type ItemResult, type QueueItem } from "../../lib/offline/queue.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, req, seedCompany, seedUser, setTestEnv, loginThrough } from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  csrf: string;
}
async function login(email: string): Promise<S> {
  const r = await loginThrough(email);
  return { cookie: cookieFrom(r), csrf: (await r.json()).csrf_token };
}
const sync = (s: S, items: unknown) =>
  postSync(req("POST", "/api/app/sync", { cookie: s.cookie, csrf: s.csrf, body: { items } }));
/** Bộ gửi thật: hàng chờ (lib/offline) → handler /api/app/sync, như client trong trình duyệt. */
const sender =
  (s: S) =>
  async (items: QueueItem[]): Promise<ItemResult[]> => {
    const res = await sync(
      s,
      items.map((i) => ({ id: i.id, kind: i.kind, payload: i.payload, created_at: i.createdAt })),
    );
    if (res.status === 401) throw new Error("401");
    return (await res.json()).results;
  };

describe("đồng bộ hàng chờ /api/app/sync (T-021, AT05)", () => {
  let db: TestDb;
  let companyId: string;
  let u: Awaited<ReturnType<typeof seedUser>>;
  let s: S;

  before(async () => {
    db = await freshDb();
    ({ companyId } = await seedCompany());
    u = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    s = await login(u.email);
  });
  after(async () => {
    await db.close();
  });

  test("S-PWA-01: mất phản hồi sau khi server đã ghi → gửi lại cùng id → vẫn đúng 1 sự kiện, client thành confirmed", async () => {
    const store = memoryStore();
    const it = newItem(
      u.userId,
      "attendance",
      { kind: "in", device_time: new Date(Date.now() - 60 * 60_000).toISOString(), source: "gps" },
      randomUUID(),
    );
    await store.put(it);
    // Lần 1: server nhận và ghi, nhưng phản hồi mất (timeout) → client coi như lỗi mạng.
    await flush(
      store,
      async (items) => {
        await sender(s)(items);
        throw new Error("timeout");
      },
      Date.now(),
      true,
    );
    assert.equal((await store.all())[0]!.state, "pending");
    // Lần 2: gửi lại cùng id.
    await flush(store, sender(s), Date.now(), true);
    const final = (await store.all())[0]!;
    assert.equal(final.state, "confirmed");
    const n = await db.admin.query(
      "SELECT count(*)::int AS n, bool_and(queued) AS q FROM attendance_event WHERE idempotency_key = $1",
      [it.id],
    );
    assert.deepEqual(n.rows[0], { n: 1, q: true });
  });

  test("một bản ghi chứa U+0000 chỉ hỏng riêng nó: bản khác vẫn được ghi, kèm giờ máy chủ", async () => {
    const [good, bad] = [randomUUID(), randomUUID()];
    const payload = { kind: "in", device_time: new Date().toISOString(), source: "gps" };
    const res = await sync(s, [
      {
        id: bad,
        kind: "attendance",
        payload: { ...payload, qr: "x\u0000y" },
        created_at: payload.device_time,
      },
      { id: good, kind: "attendance", payload, created_at: payload.device_time },
    ]);
    assert.equal(res.status, 200);
    const { results } = (await res.json()) as { results: ItemResult[] };
    const [b, g] = results;
    assert.ok(b && !b.ok && b.httpStatus === 400 && b.code === "VALIDATION");
    assert.ok(g?.ok && Math.abs(Date.parse(g.receivedAt!) - Date.now()) < 60_000);
    const n = await db.admin.query(
      "SELECT idempotency_key FROM attendance_event WHERE idempotency_key = ANY($1)",
      [[good, bad]],
    );
    assert.deepEqual(n.rows, [{ idempotency_key: good }]);
  });

  test("mỗi bản ghi độc lập: bản hỏng không làm hỏng bản tốt; hàng chờ quá 72 giờ → needs_review", async () => {
    const good = randomUUID();
    const old = randomUUID();
    const bad = randomUUID();
    const res = await sync(s, [
      {
        id: good,
        kind: "attendance",
        payload: { kind: "out", device_time: new Date().toISOString(), source: "gps" },
        created_at: new Date().toISOString(),
      },
      {
        id: old,
        kind: "attendance",
        payload: {
          kind: "out",
          device_time: new Date(Date.now() - 80 * 3600_000).toISOString(),
          source: "gps",
        },
        created_at: new Date().toISOString(),
      },
      {
        id: bad,
        kind: "attendance",
        payload: { kind: "nhay", device_time: "x", source: "gps" },
        created_at: new Date().toISOString(),
      },
    ]);
    assert.equal(res.status, 200);
    const r = (await res.json()).results as ItemResult[];
    const by = new Map(r.map((x) => [x.id, x]));
    assert.deepEqual(by.get(good), {
      id: good,
      ok: true,
      status: "accepted",
      reviewReason: null,
      reviewText: null,
      eventId: (by.get(good) as { eventId: string }).eventId,
      receivedAt: (by.get(good) as { receivedAt: string }).receivedAt,
    });
    assert.equal((by.get(old) as { status: string }).status, "needs_review");
    assert.equal((by.get(old) as { reviewReason: string }).reviewReason, "OFFLINE_TOO_OLD");
    assert.equal((by.get(old) as { reviewText: string }).reviewText, "gửi lên quá muộn");
    assert.deepEqual(
      [(by.get(bad) as { ok: boolean }).ok, (by.get(bad) as { httpStatus: number }).httpStatus],
      [false, 400],
    );
  });

  test("S-PWA-03: mất quyền chấm công → bản chờ bị từ chối 403, client đánh dấu rejected; nghỉ việc → 401 cả lô, không ghi gì", async () => {
    const v = await seedUser(companyId, { grants: [{ role: "employee", scopeType: "self" }] });
    const sv = await login(v.email);
    const store = memoryStore();
    await store.put(
      newItem(
        v.userId,
        "attendance",
        { kind: "in", device_time: new Date().toISOString(), source: "gps" },
        randomUUID(),
      ),
    );
    await db.admin.query("UPDATE employee SET terminated_on = current_date - 1 WHERE id = $1", [
      v.employeeId,
    ]);
    const gone = await flush(store, sender(sv), Date.now(), true);
    assert.deepEqual([gone.networkError, gone.rejected], [true, 0]);
    assert.equal((await store.all())[0]!.state, "pending");
    await db.admin.query("UPDATE employee SET terminated_on = NULL WHERE id = $1", [v.employeeId]);
    await db.admin.query("UPDATE app_user SET employee_id = NULL WHERE id = $1", [v.userId]);
    const rep = await flush(store, sender(sv), Date.now(), true);
    assert.equal(rep.rejected, 1);
    const it = (await store.all())[0]!;
    assert.deepEqual([it.state, it.lastError], ["rejected", "Tài khoản không gắn hồ sơ nhân viên"]);
    assert.equal(
      (
        await db.admin.query("SELECT count(*)::int AS n FROM attendance_event WHERE employee_id = $1", [
          v.employeeId,
        ])
      ).rows[0].n,
      0,
    );
  });

  test("phiên hết hạn → 401 cả lô, client giữ pending; lô rỗng/quá 50/sai kiểu → 400", async () => {
    const store = memoryStore();
    await store.put(
      newItem(
        u.userId,
        "attendance",
        { kind: "in", device_time: new Date().toISOString(), source: "gps" },
        randomUUID(),
      ),
    );
    const rep = await flush(store, sender({ cookie: "xc_session=het-han", csrf: "x" }), Date.now(), true);
    assert.equal(rep.networkError, true);
    assert.equal((await store.all())[0]!.state, "pending");
    assert.equal((await sync(s, [])).status, 400);
    const many = Array.from({ length: 51 }, () => ({
      id: randomUUID(),
      kind: "attendance",
      payload: {},
      created_at: new Date().toISOString(),
    }));
    assert.equal((await sync(s, many)).status, 400);
    assert.equal(
      (
        await sync(s, [
          { id: randomUUID(), kind: "approve", payload: {}, created_at: new Date().toISOString() },
        ])
      ).status,
      400,
    );
  });
});

describe("S-PWA-06: báo tiến độ việc qua hàng chờ", () => {
  let db: TestDb;
  type U = Awaited<ReturnType<typeof seedUser>>;
  let worker: U;
  let reviewer: U;
  let manager: U;
  let outsider: U;
  let projectId: string;
  const self = { role: "employee", scopeType: "self" } as const;

  before(async () => {
    db = await freshDb();
    const { companyId } = await seedCompany();
    worker = await seedUser(companyId, { grants: [self] });
    reviewer = await seedUser(companyId, { grants: [self] });
    outsider = await seedUser(companyId, { grants: [self] });
    manager = await seedUser(companyId, {
      grants: [{ role: "project_manager", scopeType: "company" }, self],
    });
    await withTx(async (tx) => {
      const pm = (await loadActor(tx, manager.userId))!;
      projectId = await createProject(tx, pm, {
        code: "DA-OFF",
        name: "Dự án",
        managerEmployeeId: manager.employeeId!,
      });
      for (const m of [worker, reviewer]) await addMember(tx, pm, projectId, m.employeeId!);
    });
  });
  after(async () => {
    await db.close();
  });

  const task = () =>
    withTx(async (tx) =>
      createTask(tx, (await loadActor(tx, manager.userId))!, {
        projectId,
        title: "Kéo cáp",
        responsibleEmployeeId: worker.employeeId!,
        reviewerEmployeeId: reviewer.employeeId!,
        acceptanceCriteria: "Biên bản",
      }),
    );
  const item = (
    task_id: string,
    action: string,
    version: number,
    id = randomUUID(),
    reason: string | null = null,
  ) => ({
    id,
    kind: "task",
    payload: { task_id, action, version, reason, label: "x" },
    created_at: new Date().toISOString(),
  });
  const send = async (who: U, ...items: unknown[]) => {
    const res = await sync(await login(who.email), items);
    assert.equal(res.status, 200);
    return (await res.json()).results as { id: string; ok: boolean; httpStatus?: number; code?: string }[];
  };
  const state = async (id: string) =>
    (
      await db.admin.query(
        `SELECT status, version::int AS version,
                (SELECT count(*)::int FROM task_history h WHERE h.task_id = t.id AND h.action <> 'create') AS moves
         FROM task t WHERE id = $1`,
        [id],
      )
    ).rows[0];

  test("gửi lại cùng bản ghi → chuyển một lần; hai việc trong một lô độc lập", async () => {
    const [a, b] = [await task(), await task()];
    const first = item(a, "start", 1);
    const r = await send(worker, first, item(b, "block", 1, randomUUID(), "Thiếu vật tư"));
    assert.deepEqual(
      r.map((x) => x.ok),
      [true, true],
    );
    assert.equal((await send(worker, first))[0]!.ok, true);
    assert.deepEqual(await state(a), { status: "in_progress", version: 2, moves: 1 });
    assert.deepEqual(await state(b), { status: "blocked", version: 2, moves: 1 });
  });

  test("bấm trực tuyến đã ghi nhưng mất phản hồi, rồi hàng chờ gửi cùng khoá → vẫn một lần, báo thành công", async () => {
    const id = await task();
    const key = randomUUID();
    const s = await login(worker.email);
    const online = await postTaskAction(
      req("POST", `/api/app/tasks/${id}/start`, {
        cookie: s.cookie,
        csrf: s.csrf,
        body: { version: 1, reason: null },
        idempotencyKey: key,
      }),
    );
    assert.equal(online.status, 200);
    assert.equal((await send(worker, item(id, "start", 1, key)))[0]!.ok, true);
    assert.deepEqual(await state(id), { status: "in_progress", version: 2, moves: 1 });
  });

  test("người khác đã đổi việc → 409 VERSION_CONFLICT, không ghi đè; client đánh dấu bị từ chối", async () => {
    const id = await task();
    assert.equal((await send(manager, item(id, "block", 1, randomUUID(), "Chờ bản vẽ")))[0]!.ok, true);
    const store = memoryStore();
    await store.put(newItem(worker.userId, "task", item(id, "start", 1).payload, randomUUID()));
    await flush(store, sender(await login(worker.email)), Date.now(), true);
    const it = (await store.all())[0]!;
    assert.equal(it.state, "rejected");
    assert.match(it.lastError ?? "", /công việc/i);
    assert.deepEqual(await state(id), { status: "blocked", version: 2, moves: 1 });
  });

  test("phê duyệt và thao tác lạ không đi qua hàng chờ; thiếu trường → 400 của riêng bản ghi", async () => {
    const id = await task();
    await send(worker, item(id, "start", 1));
    await send(worker, item(id, "submit", 2));
    for (const action of ["accept", "return", "reopen", "cancel", "xoa"]) {
      const [r] = await send(reviewer, item(id, action, 3, randomUUID(), "x"));
      assert.deepEqual([r!.ok, r!.httpStatus], [false, 400], action);
    }
    const bad = { ...item(id, "start", 3), payload: { task_id: id } };
    assert.equal((await send(worker, bad))[0]!.httpStatus, 400);
    assert.equal((await state(id)).status, "awaiting_acceptance");
  });

  test("BFLA: người ngoài dự án 404; thành viên không phụ trách 403 kèm audit denied; chưa đăng nhập 401, thiếu CSRF 403", async () => {
    const id = await task();
    assert.equal((await send(outsider, item(id, "start", 1)))[0]!.httpStatus, 404);
    assert.equal((await send(reviewer, item(id, "start", 1)))[0]!.httpStatus, 403);
    const denied = await db.admin.query(
      "SELECT count(*)::int AS n FROM audit_event WHERE object_id = $1 AND action = 'task.start' AND result = 'denied'",
      [id],
    );
    assert.equal(denied.rows[0].n, 1);
    assert.equal((await sync({ cookie: "", csrf: "" }, [item(id, "start", 1)])).status, 401);
    const s = await login(worker.email);
    assert.equal((await sync({ ...s, csrf: "sai" }, [item(id, "start", 1)])).status, 403);
    assert.deepEqual(await state(id), { status: "todo", version: 1, moves: 0 });
  });
});

describe("lỗi lạ khi đồng bộ không bị nuốt (AUD-XFEAT-002)", () => {
  test("handler ném Error thường → INTERNAL + log ERROR kèm stack + sync_item_errors_total tăng; AppError không đếm", async () => {
    const lines: string[] = [];
    const saved = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      const s = String(chunk);
      if (s.startsWith("{")) lines.push(...s.trim().split("\n"));
      else return orig(chunk);
      return true;
    }) as typeof process.stdout.write;
    resetMetrics();
    const ids = [randomUUID(), randomUUID()];
    let results: ItemResult[];
    try {
      results = await processBatch(
        {} as ActorRequestContext,
        ids.map((id) => ({
          id,
          kind: "attendance" as const,
          payload: {},
          created_at: new Date().toISOString(),
        })),
        async (_ctx, item) => {
          if (item.id === ids[0]) throw new Error("hỏng bất ngờ");
          throw new AppError("RATE_LIMITED", 429, "chậm lại");
        },
      );
    } finally {
      process.stdout.write = orig;
      if (saved === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = saved;
    }
    assert.equal(results[0]!.ok, false);
    assert.equal((results[0] as { code: string }).code, "INTERNAL");
    assert.equal((results[1] as { code: string }).code, "RATE_LIMITED");
    const errLog = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.level === "error");
    assert.ok(errLog, "phải có log ERROR");
    assert.match(String(errLog!["exception.stacktrace"]), /hỏng bất ngờ/);
    assert.match(renderMetrics(null), /^sync_item_errors_total 1$/m);
  });
});
