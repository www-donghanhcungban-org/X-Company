// Tìm kiếm (kế hoạch §4 P0): quyền lọc trong truy vấn, ký tự đại diện theo nghĩa đen, trần mỗi loại, từ khoá không vào log.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { POST as submitSearch } from "../../app/app/(secure)/tim-kiem/tim/route.ts";
import type { ActorContext, Role } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { withTx } from "../../lib/db/index.ts";
import { SEARCH_LIMIT, type SearchResult } from "../../lib/search/index.ts";
import { getSearch } from "../../lib/search/routes.ts";
import { addMember, createProject, createTask } from "../../lib/work/tasks.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import {
  cookieFrom,
  loginThrough,
  req,
  seedCompany,
  seedUser,
  setTestEnv,
  TEST_ORIGIN,
} from "../helpers/fixtures.ts";

setTestEnv();
interface S {
  cookie: string;
  actor: ActorContext;
}

describe("tìm kiếm", () => {
  let db: TestDb;
  let pm: S, member: S, outsider: S, exec: S, foreign: S;
  let projectId: string, taskId: string;

  const get = (s: S | null, q?: string) =>
    getSearch(
      req("GET", `/api/app/search${q === undefined ? "" : `?${new URLSearchParams({ q })}`}`, {
        cookie: s?.cookie ?? null,
      }),
    );
  const found = async (s: S, q: string): Promise<SearchResult> => {
    const r = await get(s, q);
    assert.equal(r.status, 200, await r.clone().text());
    return (await r.json()) as SearchResult;
  };
  const titles = async (s: S, q: string) => {
    const r = await found(s, q);
    return [
      r.tasks.items.map((x) => x.title),
      r.projects.items.map((x) => x.name),
      r.documents.items.map((x) => x.title),
    ];
  };

  before(async () => {
    db = await freshDb();
    const user = async (companyId: string, role?: Role): Promise<S> => {
      const u = await seedUser(companyId, {
        grants: role !== undefined ? [{ role, scopeType: "company" }] : [],
      });
      const r = await loginThrough(u.email);
      assert.equal(r.status, 200);
      return { cookie: cookieFrom(r), actor: (await loadActor(db.app, u.userId))! };
    };
    const c = await seedCompany();
    const other = await seedCompany("Công ty khác");
    pm = await user(c.companyId, "project_manager");
    member = await user(c.companyId);
    outsider = await user(c.companyId);
    exec = await user(c.companyId, "executive");
    foreign = await user(other.companyId, "executive");
    await withTx(async (tx) => {
      projectId = await createProject(tx, pm.actor, {
        code: "TK-1",
        name: "Nhà máy Alpha",
        managerEmployeeId: pm.actor.employeeId!,
      });
      await addMember(tx, pm.actor, projectId, member.actor.employeeId!);
      const task = (title: string) =>
        createTask(tx, pm.actor, {
          projectId,
          title,
          responsibleEmployeeId: member.actor.employeeId!,
          reviewerEmployeeId: pm.actor.employeeId!,
          acceptanceCriteria: "Xong",
        });
      taskId = await task("Khảo sát Alpha");
      await task("Giảm 50% chi phí");
      await task("Đặt tên a_b");
      await task("Đường dẫn C:\\tam");
    });
    await db.admin.query(
      `INSERT INTO document (company_id, object_type, object_id, title)
       VALUES ($1, 'project', $2, 'Hợp đồng Alpha'), ($1, 'task', $3, 'Bản vẽ Alpha')`,
      [c.companyId, projectId, taskId],
    );
  });
  after(async () => {
    await db.close();
  });

  test("S-WK-84 api1-bola GET /api/app/search: người trong dự án thấy việc, dự án, tài liệu; người ngoài và công ty khác không thấy gì", async () => {
    const all = [["Khảo sát Alpha"], ["Nhà máy Alpha"], ["Bản vẽ Alpha", "Hợp đồng Alpha"]];
    for (const s of [pm, member, exec]) {
      const [tasks, projects, docs] = await titles(s, "alpha");
      assert.deepEqual([tasks, projects, docs!.sort()], all);
    }
    for (const s of [outsider, foreign]) assert.deepEqual(await titles(s, "alpha"), [[], [], []]);
    const docs = (await found(member, "Alpha")).documents.items;
    assert.deepEqual(docs.map((d) => [d.object_type, d.object_id, d.object_name]).sort(), [
      ["project", projectId, "Nhà máy Alpha"],
      ["task", taskId, "Khảo sát Alpha"],
    ]);
    assert.equal((await get(null, "alpha")).status, 401);
    // Mã dự án cũng tìm được; rời dự án thì không còn thấy.
    assert.deepEqual((await titles(member, "tk-1"))[1], ["Nhà máy Alpha"]);
    await db.admin.query("DELETE FROM project_member WHERE employee_id = $1", [member.actor.employeeId]);
    assert.deepEqual(await titles(member, "alpha"), [[], [], []]);
  });

  test("S-WK-85 ký tự %, _ và \\ khớp theo nghĩa đen; từ khoá quá ngắn, quá dài, có NUL → 400", async () => {
    assert.deepEqual((await titles(pm, "0%"))[0], ["Giảm 50% chi phí"]);
    assert.deepEqual((await titles(pm, "%%"))[0], []);
    assert.deepEqual((await titles(pm, "a_b"))[0], ["Đặt tên a_b"]);
    assert.deepEqual((await titles(pm, "K__"))[0], []);
    assert.deepEqual((await titles(pm, ":\\t"))[0], ["Đường dẫn C:\\tam"]);
    // Dạng tổ hợp (NFD) của cùng chữ vẫn khớp tiêu đề lưu dạng NFC.
    assert.deepEqual((await titles(pm, "Khảo".normalize("NFD")))[0], ["Khảo sát Alpha"]);
    for (const q of [undefined, "", " a ", "%", "x".repeat(101), "ab\0c"]) {
      const r = await get(pm, q);
      assert.equal(r.status, 400, JSON.stringify(q));
      assert.equal(((await r.json()) as { fields: { path: string }[] }).fields[0]!.path, "q");
    }
  });

  test("S-WK-85 nhiều kết quả: cắt ở trần và báo còn nữa; việc của người khác không chiếm chỗ", async () => {
    await withTx(async (tx) => {
      const mine = await createProject(tx, exec.actor, {
        code: "TK-2",
        name: "Riêng của lãnh đạo",
        managerEmployeeId: exec.actor.employeeId!,
      });
      const add = (project: string, n: number, title: string, manager: S) =>
        Promise.all([]).then(async () => {
          for (let i = 0; i < n; i++)
            await createTask(tx, manager.actor, {
              projectId: project,
              title: `${title} ${i}`,
              responsibleEmployeeId: manager.actor.employeeId!,
              requiresAcceptance: false,
            });
        });
      await add(projectId, 2, "Lắp đặt cũ", pm);
      await add(mine, SEARCH_LIMIT + 1, "Lắp đặt mới", exec);
      // Thành viên thật của dự án thứ nhất: không có grant toàn công ty.
      await addMember(tx, pm.actor, projectId, outsider.actor.employeeId!);
    });
    const boss = (await found(exec, "Lắp đặt")).tasks;
    assert.deepEqual([boss.items.length, boss.more], [SEARCH_LIMIT, true]);
    const few = (await found(outsider, "Lắp đặt")).tasks;
    assert.deepEqual([few.items.length, few.more], [2, false]);
  });

  test("từ khoá không vào log kể cả khi bị từ chối hoặc lỗi", async (ctx) => {
    const lines: string[] = [];
    const level = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "debug";
    ctx.mock.method(process.stdout, "write", (s: string | Uint8Array) => {
      lines.push(String(s));
      return true;
    });
    try {
      await get(pm, "NguyenBiMat");
      await get(pm, `NguyenBiMat${"x".repeat(100)}`);
    } finally {
      ctx.mock.restoreAll();
      process.env.LOG_LEVEL = level;
    }
    assert.ok(
      lines.some((l) => l.includes("input.validation_failed")),
      "log đang bật",
    );
    assert.ok(!lines.some((l) => l.includes("NguyenBiMat")));
  });

  test("gửi form không cần JS: POST chuyển 303 sang ?q=, chỉ trong trang tìm kiếm", async () => {
    const send = async (q?: string) => {
      const body = new URLSearchParams(q === undefined ? {} : { q });
      const r = await submitSearch(new Request(`${TEST_ORIGIN}/app/tim-kiem/tim`, { method: "POST", body }));
      assert.equal(r.status, 303);
      return r.headers.get("location");
    };
    assert.equal(await send(" a&b=c "), "/app/tim-kiem?q=a%26b%3Dc");
    assert.equal(await send("//evil.test"), "/app/tim-kiem?q=%2F%2Fevil.test");
    assert.equal(await send(), "/app/tim-kiem");
  });
});
