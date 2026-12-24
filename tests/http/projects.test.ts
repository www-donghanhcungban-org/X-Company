// Dự án, công việc, giờ dự án qua route thật (day-du-4, day-du-5, day-du-10): 2xx, 403 người trong dự án không quản lý, 404 người
// ngoài dự án, xung đột phiên bản, ca biên. 401 và CSRF của mọi route: tests/http/authz-matrix.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { getApprovals, postDecision } from "../../lib/attendance/request-routes.ts";
import { documentVersions, listDocuments } from "../../lib/files/documents.ts";
import * as files from "../../lib/files/routes.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { localDate } from "../../lib/nen/time.ts";
import { MS_PER_DAY } from "../../lib/nen/units.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { listBaselines, listPeople, listProjects } from "../../lib/work/project-read.ts";
import { taskDetail } from "../../lib/work/task-read.ts";
import { listReconcilable } from "../../lib/work/timesheet.ts";
import * as projects from "../../lib/work/project-routes.ts";
import * as work from "../../lib/work/routes.ts";
import * as time from "../../lib/work/time-routes.ts";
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
const PDF = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const today = localDate(new Date());
const dayFrom = (n: number) => new Date(Date.parse(today) + n * MS_PER_DAY).toISOString().slice(0, 10);

type Handler = (r: Request) => Promise<Response>;
interface S {
  cookie: string;
  csrf: string;
  employeeId: string;
  userId: string;
}
interface Json {
  [k: string]: unknown;
  id: string;
  version: number;
  code?: string;
  items: Record<string, unknown>[];
  warnings: { code: string }[];
}

const post = (s: S, h: Handler, p: string, body: unknown = {}) =>
  h(req("POST", `/api/app/${p}`, { cookie: s.cookie, csrf: s.csrf, body }));
const get = (s: S, h: Handler, p: string) => h(req("GET", `/api/app/${p}`, { cookie: s.cookie }));
async function expect(r: Promise<Response>, status: number, code?: string): Promise<Json> {
  const res = await r;
  const body = (await res.json()) as Json;
  assert.equal(res.status, status, JSON.stringify(body));
  if (code !== undefined) assert.equal(body.code, code);
  return body;
}

let db: TestDb;
let filesDir: string;
/** Quản lý dự án · hai thành viên · nhân viên ngoài dự án · lãnh đạo (duyệt baseline). */
let pm: S, ed: S, rev: S, outsider: S, exec: S;
let companyId: string;
let projectId: string;

before(async () => {
  db = await freshDb();
  filesDir = mkdtempSync(path.join(tmpdir(), "xc-projects-"));
  setStorage(diskStorage(filesDir));
  const c = await seedCompany();
  companyId = c.companyId;
  const user = async (role: "project_manager" | "employee" | "executive"): Promise<S> => {
    // Nhân viên thường không có grant nào trên dự án: quyền đọc chỉ đến từ tư cách thành viên.
    const u = await seedUser(companyId, {
      grants: role === "employee" ? [] : [{ role, scopeType: "company" }],
    });
    const r = await loginThrough(u.email);
    assert.equal(r.status, 200);
    const { csrf_token } = (await r.clone().json()) as { csrf_token: string };
    return { cookie: cookieFrom(r), csrf: csrf_token, employeeId: u.employeeId!, userId: u.userId };
  };
  pm = await user("project_manager");
  ed = await user("employee");
  rev = await user("employee");
  outsider = await user("employee");
  exec = await user("executive");
  projectId = await newProject("DA-01");
  for (const m of [ed, rev]) await addMember(projectId, m);
});
after(async () => {
  setStorage(undefined);
  await db.close();
});

async function newProject(code: string): Promise<string> {
  const body = { code, name: `Dự án ${code}`, manager_employee_id: pm.employeeId };
  return (await expect(post(pm, projects.postProject, "projects", body), 201)).id;
}
const addMember = (id: string, m: S) =>
  expect(post(pm, projects.postMember, `projects/${id}/members`, { employee_id: m.employeeId }), 200);
const newTask = async (extra: Record<string, unknown> = {}, project = projectId) =>
  (
    await expect(
      post(pm, work.postTask, "tasks", {
        project_id: project,
        title: "Dựng trang giới thiệu",
        responsible_employee_id: ed.employeeId,
        reviewer_employee_id: rev.employeeId,
        requires_acceptance: true,
        acceptance_criteria: "Trang mở được trên điện thoại",
        due_date: dayFrom(7),
        ...extra,
      }),
      201,
    )
  ).id;
const act = (s: S, id: string, action: string, version: number, reason?: string) =>
  post(s, work.postTaskAction, `tasks/${id}/${action}`, { version, reason });
const patch = (s: S, id: string, body: Record<string, unknown>) =>
  post(s, work.postTaskUpdate, `tasks/${id}/update`, body);
const count = async (sql: string, args: unknown[]) =>
  Number((await db.admin.query<{ n: string }>(sql, args)).rows[0]!.n);
const upload = (s: S, taskId: string, name: string, data: Buffer) => {
  const fd = new FormData();
  fd.set("file", new File([new Uint8Array(data)], name));
  return work.postEvidenceFile(
    new Request(`${TEST_ORIGIN}/api/app/tasks/${taskId}/evidence-file`, {
      method: "POST",
      headers: {
        origin: TEST_ORIGIN,
        cookie: s.cookie,
        "x-csrf-token": s.csrf,
        "idempotency-key": randomUUID(),
      },
      body: fd,
    }),
  );
};

describe("dự án", () => {
  test("api5-bfla: POST /api/app/projects chỉ người có quyền tạo; trùng mã 409, thiếu tên 400 kèm lỗi theo ô", async () => {
    const body = { code: "DA-X", name: "X", manager_employee_id: pm.employeeId };
    await expect(post(ed, projects.postProject, "projects", body), 403, "FORBIDDEN");
    const bad = await expect(post(pm, projects.postProject, "projects", { ...body, name: " " }), 400);
    assert.deepEqual(
      (bad.fields as { path: string; message: string }[]).map((f) => [f.path, f.message]),
      [["name", "Vui lòng nhập nội dung."]],
    );
    await expect(post(pm, projects.postProject, "projects", { ...body, code: "DA-01" }), 409);
    await expect(
      post(pm, projects.postProject, "projects", { ...body, manager_employee_id: randomUUID() }),
      422,
    );
  });

  test("api1-bola: GET /api/app/projects chỉ trả dự án của mình; GET /api/app/projects/[id]/progress của dự án người khác → 404", async () => {
    const ids = async (s: S) =>
      (await expect(get(s, projects.getProjects, "projects"), 200)).items.map((p) => p.id);
    assert.deepEqual(await ids(ed), [projectId]);
    assert.deepEqual(await ids(outsider), []);
    await expect(get(outsider, projects.getProgress, `projects/${projectId}/progress`), 404);
    const p = await expect(get(ed, projects.getProgress, `projects/${projectId}/progress`), 200);
    assert.deepEqual(
      [p.baseline_version, p.planned_pct, p.reported_pct, p.accepted_pct],
      [null, null, null, null],
    );
  });

  test("api1-bola api5-bfla: POST /api/app/projects/[id]/update: ngoài dự án 404, thành viên 403; phiên bản cũ 409", async () => {
    const id = await newProject("DA-SUA");
    await addMember(id, ed);
    const url = `projects/${id}/update`;
    const body = {
      version: 1,
      name: "Tên mới",
      manager_employee_id: pm.employeeId,
      start_date: today,
      due_date: dayFrom(30),
      status: "active",
      reason: "Chốt phạm vi",
    };
    await expect(post(outsider, projects.postProjectUpdate, url, body), 404);
    await expect(post(ed, projects.postProjectUpdate, url, body), 403);
    assert.equal((await expect(post(pm, projects.postProjectUpdate, url, body), 200)).version, 2);
    await expect(post(pm, projects.postProjectUpdate, url, body), 409, "VERSION_CONFLICT");
    const late = { ...body, version: 2, due_date: dayFrom(-1) };
    await expect(post(pm, projects.postProjectUpdate, url, late), 422);
    // Còn việc mở: không đóng được. Huỷ việc rồi đóng; dự án đã đóng không nhận việc mới.
    const task = await newTask({}, id).catch(() => null);
    assert.equal(task, null, "người nghiệm thu chưa là thành viên");
    await addMember(id, rev);
    const open = await newTask({}, id);
    const close = { ...body, version: 2, status: "closed" };
    await expect(post(pm, projects.postProjectUpdate, url, close), 409, "PROJECT_HAS_OPEN_TASKS");
    await expect(act(pm, open, "cancel", 1, "Không làm nữa"), 200);
    await expect(post(pm, projects.postProjectUpdate, url, close), 200);
    await assert.rejects(newTask({}, id), /đã đóng/);
    assert.equal(
      await count(
        "SELECT count(*) AS n FROM audit_event WHERE object_id = $1 AND action = 'project.update'",
        [id],
      ),
      2,
    );
  });

  test("api1-bola api5-bfla: POST /api/app/projects/[id]/members, POST /api/app/projects/[id]/members/[employeeId]/remove: còn việc mở hoặc là quản lý → 409", async () => {
    const id = await newProject("DA-TV");
    const url = `projects/${id}/members`;
    const add = { employee_id: rev.employeeId };
    await expect(post(ed, projects.postMember, url, add), 404);
    await addMember(id, ed);
    await expect(post(ed, projects.postMember, url, add), 403);
    await expect(post(pm, projects.postMember, url, { employee_id: randomUUID() }), 422);
    await addMember(id, rev);
    await addMember(id, rev); // thêm lần hai: không lỗi, không nhân đôi
    const remove = (s: S, who: S) =>
      post(s, projects.postMemberRemove, `projects/${id}/members/${who.employeeId}/remove`);
    await expect(remove(outsider, rev), 404);
    await expect(remove(ed, rev), 403);
    const taskId = await newTask({}, id);
    await expect(remove(pm, rev), 409, "MEMBER_HAS_OPEN_TASKS");
    await expect(remove(pm, pm), 409, "MEMBER_IS_MANAGER");
    await expect(act(pm, taskId, "cancel", 1, "Đổi hướng"), 200);
    await expect(remove(pm, rev), 200);
    await expect(remove(pm, rev), 404);
    await expect(get(rev, projects.getProgress, `projects/${id}/progress`), 404);
  });

  test("api1-bola api5-bfla: POST /api/app/projects/[id]/milestones, POST /api/app/milestones/[id]/update: hạn gốc giữ nguyên khi lùi hạn", async () => {
    const url = `projects/${projectId}/milestones`;
    const body = { name: "Bàn giao đợt 1", due_date: dayFrom(10) };
    await expect(post(outsider, projects.postMilestone, url, body), 404);
    await expect(post(ed, projects.postMilestone, url, body), 403);
    await expect(post(pm, projects.postMilestone, url, { ...body, due_date: "2026-02-30" }), 400);
    const { id } = await expect(post(pm, projects.postMilestone, url, body), 201);
    const update = {
      version: 1,
      name: "Bàn giao đợt 1",
      due_date: dayFrom(20),
      achieved: true,
      reason: "Khách lùi lịch",
    };
    await expect(post(outsider, projects.postMilestoneUpdate, `milestones/${id}/update`, update), 404);
    await expect(post(ed, projects.postMilestoneUpdate, `milestones/${id}/update`, update), 403);
    await expect(post(pm, projects.postMilestoneUpdate, `milestones/${id}/update`, update), 200);
    await expect(
      post(pm, projects.postMilestoneUpdate, `milestones/${id}/update`, update),
      409,
      "VERSION_CONFLICT",
    );
    const { rows } = await db.admin.query(
      "SELECT due_date::text AS due, baseline_due_date::text AS base, achieved_at IS NOT NULL AS done FROM milestone WHERE id = $1",
      [id],
    );
    assert.deepEqual(rows, [{ due: dayFrom(20), base: dayFrom(10), done: true }]);
  });

  test("api1-bola api5-bfla: POST /api/app/projects/[id]/work-packages, POST /api/app/projects/[id]/baselines, POST /api/app/baselines/[id]/[decision]: ba con số tiến độ tách bạch", async () => {
    const id = await newProject("DA-BL");
    for (const m of [ed, rev]) await addMember(id, m);
    const wpUrl = `projects/${id}/work-packages`;
    await expect(post(outsider, projects.postWorkPackage, wpUrl, { code: "A", name: "A" }), 404);
    await expect(post(ed, projects.postWorkPackage, wpUrl, { code: "A", name: "A" }), 403);
    const a = (await expect(post(pm, projects.postWorkPackage, wpUrl, { code: "A", name: "Khảo sát" }), 201))
      .id;
    const b = (await expect(post(pm, projects.postWorkPackage, wpUrl, { code: "B", name: "Thi công" }), 201))
      .id;
    await expect(post(pm, projects.postWorkPackage, wpUrl, { code: "A", name: "Trùng" }), 409, "DUPLICATE");
    // Hạng mục A có hai việc: một đã nghiệm thu, một mới báo 50%.
    const done = await newTask({ work_package_id: a, due_date: dayFrom(-2) }, id);
    await expect(act(ed, done, "start", 1), 200);
    await expect(act(ed, done, "submit", 2), 200);
    await expect(act(rev, done, "accept", 3), 200);
    const half = await newTask({ work_package_id: a, due_date: dayFrom(5) }, id);
    await expect(patch(ed, half, { version: 1, reported_pct: 50 }), 200);

    const blUrl = `projects/${id}/baselines`;
    const body = { weights: { [a]: 60, [b]: 40 }, reason: "Theo dự toán" };
    await expect(post(outsider, projects.postBaseline, blUrl, body), 404);
    await expect(post(ed, projects.postBaseline, blUrl, body), 403);
    await expect(post(pm, projects.postBaseline, blUrl, { ...body, weights: { [a]: -1 } }), 400);
    const bl = (await expect(post(pm, projects.postBaseline, blUrl, body), 201)).id;
    const decide = (s: S, bid: string, d: string, note: string | null = null) =>
      post(s, projects.postBaselineDecision, `baselines/${bid}/${d}`, { note });
    await expect(decide(outsider, bl, "approve"), 404);
    await expect(decide(ed, bl, "approve"), 403);
    await expect(decide(exec, bl, "publish"), 404);
    await expect(decide(exec, bl, "approve"), 200);
    await expect(decide(exec, bl, "approve"), 409);
    const p = await expect(get(ed, projects.getProgress, `projects/${id}/progress`), 200);
    assert.equal(p.baseline_version, 1);
    assert.equal(p.accepted_pct, 30); // 60 × 1/2 việc đã nghiệm thu; hạng mục B chưa có việc
    assert.equal(p.reported_pct, 45); // 60 × (100 + 50)/2
    assert.notEqual(p.accepted_pct, p.reported_pct);
    // Từ chối bản sau: cần lý do, bản đã duyệt vẫn là gốc tính tiến độ.
    const next = (await expect(post(pm, projects.postBaseline, blUrl, body), 201)).id;
    await expect(decide(exec, next, "reject"), 422);
    await expect(decide(exec, next, "reject", "Trọng số chưa khớp dự toán"), 200);
    const again = await expect(get(ed, projects.getProgress, `projects/${id}/progress`), 200);
    assert.equal(again.baseline_version, 1);
  });

  test("hạng mục đang có việc không nhận hạng mục con; việc chỉ gắn vào hạng mục lá; baseline cũ hoặc hết là lá không duyệt được", async () => {
    const id = await newProject("DA-LA");
    for (const m of [ed, rev]) await addMember(id, m);
    const pack = (code: string, parent_id: string | null = null) =>
      post(pm, projects.postWorkPackage, `projects/${id}/work-packages`, { code, name: code, parent_id });
    const propose = async (weights: Record<string, number>) =>
      (
        await expect(
          post(pm, projects.postBaseline, `projects/${id}/baselines`, { weights, reason: "Dự toán" }),
          201,
        )
      ).id;
    const decide = (bid: string, d: string, note: string | null = null) =>
      post(exec, projects.postBaselineDecision, `baselines/${bid}/${d}`, { note });
    const progress = () => expect(get(ed, projects.getProgress, `projects/${id}/progress`), 200);

    const a = (await expect(pack("A"), 201)).id;
    const inA = await newTask({ work_package_id: a }, id);
    await expect(pack("A1", a), 409, "WORK_PACKAGE_HAS_TASKS");
    const stale = await propose({ [a]: 20 });
    await expect(act(pm, inA, "cancel", 1, "Chia nhỏ"), 200);
    const a1 = (await expect(pack("A1", a), 201)).id;
    // A đã thành cha: không gắn việc (tạo hoặc chuyển), không duyệt trọng số cũ.
    await assert.rejects(newTask({ work_package_id: a }, id), /NOT_LEAF/);
    const loose = await newTask({}, id);
    await expect(patch(pm, loose, { version: 1, work_package_id: a, reason: "Gắn" }), 422, "NOT_LEAF");
    await expect(decide(stale, "approve"), 409, "BASELINE_NOT_LEAF");

    // Bản 2 và bản 3 cùng chờ; duyệt bản 3 trước thì bản 2 chỉ còn từ chối được.
    const v2 = await propose({ [a1]: 10 });
    const v3 = await propose({ [a1]: 20 });
    const approvable = async () => {
      const actor = (await loadActor(db.admin, exec.userId))!;
      return (await listBaselines(db.admin, actor, id)).items.map((r) => [r.version, r.approvable]);
    };
    // prettier-ignore
    assert.deepEqual(await approvable(), [[3, true], [2, true], [1, false]]);
    await expect(decide(v3, "approve"), 200);
    await expect(decide(v2, "approve"), 409, "BASELINE_SUPERSEDED");
    // prettier-ignore
    assert.deepEqual(await approvable(), [[3, false], [2, false], [1, false]]);
    await expect(decide(v2, "reject", "Đã có bản mới"), 200);
    // Việc ngoài hạng mục của baseline được đếm riêng, không lẫn vào phần trăm; việc đã huỷ không tính.
    assert.equal((await progress()).tasks_outside_baseline, 1);
    await expect(patch(pm, loose, { version: 1, work_package_id: a1, reason: "Gắn" }), 200);
    assert.equal((await progress()).tasks_outside_baseline, 0);

    // Thêm con và giao việc vào cha cùng lúc: đúng một bên thắng.
    const b = (await expect(pack("B"), 201)).id;
    const body = {
      project_id: id,
      work_package_id: b,
      title: "Việc B",
      responsible_employee_id: ed.employeeId,
      requires_acceptance: false,
    };
    const both = await Promise.all([pack("B1", b), post(pm, work.postTask, "tasks", body)]);
    assert.equal(both.filter((r) => r.status === 201).length, 1);
  });
});

describe("công việc", () => {
  test("api1-bola api5-bfla: POST /api/app/tasks: ngoài dự án 404, thành viên 403, giao người ngoài dự án 422", async () => {
    const body = { project_id: projectId, title: "Việc", responsible_employee_id: ed.employeeId };
    await expect(post(outsider, work.postTask, "tasks", body), 404);
    await expect(post(ed, work.postTask, "tasks", body), 403);
    await expect(
      post(pm, work.postTask, "tasks", { ...body, responsible_employee_id: outsider.employeeId }),
      422,
    );
    const noCriteria = { ...body, reviewer_employee_id: rev.employeeId, requires_acceptance: true };
    await expect(post(pm, work.postTask, "tasks", noCriteria), 422);
  });

  test("người thực hiện nghỉ vào ngày hạn → vẫn giao được, kèm cảnh báo ASSIGNEE_ON_LEAVE", async () => {
    const { rows } = await db.admin.query<{ id: string }>(
      "INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'P-DA', 'Phép') RETURNING id",
      [companyId],
    );
    await db.admin.query(
      `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, reason, status, created_by_user_id)
       VALUES ($1, $2, $3, $4::date, $4::date + interval '12 hours', 480, 'Việc nhà', 'approved', $5)`,
      [companyId, ed.employeeId, rows[0]!.id, dayFrom(3), ed.userId],
    );
    const body = {
      project_id: projectId,
      title: "Việc trùng ngày nghỉ",
      responsible_employee_id: ed.employeeId,
      requires_acceptance: false,
      due_date: dayFrom(3),
    };
    const r = await expect(post(pm, work.postTask, "tasks", body), 201);
    assert.deepEqual(
      r.warnings.map((w) => w.code),
      ["ASSIGNEE_ON_LEAVE"],
    );
    const moved = await expect(
      patch(pm, r.id, { version: 1, due_date: dayFrom(4), reason: "Tránh ngày nghỉ" }),
      200,
    );
    assert.deepEqual(moved.warnings, []);
  });

  test("api1-bola api5-bfla: POST /api/app/tasks/[id]/update: người làm chỉ báo %, đổi hạn cần lý do, phiên bản cũ 409", async () => {
    const id = await newTask();
    const due = { version: 1, due_date: dayFrom(9), reason: "Chờ nội dung" };
    await expect(patch(outsider, id, due), 404);
    await expect(patch(ed, id, due), 403);
    await expect(patch(ed, id, { version: 1 }), 422);
    await expect(patch(ed, id, { version: 1, reported_pct: 101 }), 400);
    await expect(patch(pm, id, { version: 1, due_date: dayFrom(9) }), 422);
    assert.equal((await expect(patch(ed, id, { version: 1, reported_pct: 40 }), 200)).version, 2);
    await expect(patch(pm, id, due), 409, "VERSION_CONFLICT");
    await expect(patch(pm, id, { ...due, version: 2 }), 200);
    const { rows } = await db.admin.query(
      "SELECT due_date::text AS due, reported_pct::int AS pct, title FROM task WHERE id = $1",
      [id],
    );
    assert.deepEqual(rows, [{ due: dayFrom(9), pct: 40, title: "Dựng trang giới thiệu" }]);
  });

  test("api1-bola: POST /api/app/tasks/[id]/evidence, GET /api/app/tasks/[id]/evidence, POST /api/app/tasks/[id]/evidence-file: bắt buộc bằng chứng trước khi nghiệm thu, mở lại và huỷ cần lý do", async () => {
    const id = await newTask({ evidence_required: true });
    const url = `tasks/${id}/evidence`;
    const link = { kind: "link", ref: "https://example.test/ban-dung" };
    await expect(act(ed, id, "start", 1), 200);
    await expect(act(ed, id, "submit", 2), 422);
    await expect(post(outsider, work.postEvidence, url, link), 404);
    await expect(post(rev, work.postEvidence, url, link), 403);
    await expect(post(ed, work.postEvidence, url, { kind: "link", ref: "javascript:alert(1)" }), 422);
    await expect(get(outsider, work.getEvidence, url), 404);
    // Tệp: người ngoài và người chỉ nghiệm thu bị chặn trước khi tệp vào kho; tệp sai loại không để lại dòng nào.
    await expect(upload(outsider, id, "a.pdf", PDF), 404);
    await expect(upload(rev, id, "a.pdf", PDF), 403);
    await expect(upload(ed, id, "a.pdf", Buffer.from("<html>")), 415);
    await expect(upload(ed, id, "a.pdf", Buffer.alloc(0)), 422);
    assert.deepEqual(readdirSync(filesDir), []);
    await expect(upload(ed, id, "bien-ban.pdf", PDF), 201);
    await expect(post(ed, work.postEvidence, url, link), 201);
    const list = await expect(get(rev, work.getEvidence, `${url}?limit=1`), 200);
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0]!.file_name, "bien-ban.pdf");
    assert.equal(list.next_offset, 1);
    await expect(act(ed, id, "submit", 2), 200);
    await expect(act(rev, id, "accept", 3), 200);
    await expect(post(ed, work.postEvidence, url, link), 409, "INVALID_STATE");
    await expect(act(pm, id, "reopen", 4), 422);
    await expect(act(ed, id, "reopen", 4, "Sửa thêm"), 403);
    await expect(act(pm, id, "reopen", 4, "Khách đổi yêu cầu"), 200);
    await expect(act(ed, id, "cancel", 5, "x"), 403);
    await expect(act(pm, id, "cancel", 5), 422);
    await expect(act(pm, id, "cancel", 5, "Dừng hạng mục"), 200);
  });

  test("việc chờ nghiệm thu mà đổi người thực hiện → về đang làm: người đã làm không tự nghiệm thu được (R5/W2)", async () => {
    const id = await newTask({ responsible_employee_id: pm.employeeId });
    await expect(act(pm, id, "start", 1), 200);
    await expect(act(pm, id, "submit", 2), 200);
    await expect(act(pm, id, "accept", 3), 409, "SELF_APPROVAL");
    const swap = {
      version: 3,
      responsible_employee_id: ed.employeeId,
      reviewer_employee_id: pm.employeeId,
      reason: "Giao lại",
    };
    await expect(patch(pm, id, swap), 200);
    await expect(act(pm, id, "accept", 4), 409, "INVALID_STATE");
    const { rows } = await db.admin.query(
      "SELECT from_status, to_status FROM task_history WHERE task_id = $1 AND action = 'update'",
      [id],
    );
    assert.deepEqual(rows, [{ from_status: "awaiting_acceptance", to_status: "in_progress" }]);
    // Người mới gửi lại thì nghiệm thu được. Chỉ đổi người nghiệm thu thì việc vẫn chờ nghiệm thu.
    await expect(act(ed, id, "submit", 4), 200);
    await expect(patch(pm, id, { version: 5, reviewer_employee_id: rev.employeeId, reason: "Bận" }), 200);
    await expect(act(rev, id, "accept", 6), 200);
  });

  test("mở lại: người của việc đã rời dự án → 422; dự án đã đóng → 409, kể cả đóng và mở lại cùng lúc", async () => {
    const id = await newProject("DA-ML");
    for (const m of [ed, rev]) await addMember(id, m);
    const task = await newTask({}, id);
    await expect(act(ed, task, "start", 1), 200);
    await expect(act(ed, task, "submit", 2), 200);
    await expect(act(rev, task, "accept", 3), 200);
    const reopen = () => act(pm, task, "reopen", 4, "Sửa thêm");
    const setStatus = (version: number, status: string) =>
      post(pm, projects.postProjectUpdate, `projects/${id}/update`, {
        version,
        name: "Dự án mở lại",
        manager_employee_id: pm.employeeId,
        start_date: null,
        due_date: null,
        status,
        reason: "Kết thúc",
      });
    await expect(post(pm, projects.postMemberRemove, `projects/${id}/members/${ed.employeeId}/remove`), 200);
    await expect(reopen(), 422, "NOT_MEMBER");
    await addMember(id, ed);
    await expect(setStatus(1, "closed"), 200);
    await expect(reopen(), 409, "INVALID_STATE");
    await expect(setStatus(2, "active"), 200);
    const both = await Promise.all([setStatus(3, "closed"), reopen()]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    assert.equal(
      await count(
        `SELECT count(*) AS n FROM task t JOIN project p ON p.id = t.project_id
         WHERE t.id = $1 AND p.status = 'closed' AND t.status <> 'done'`,
        [task],
      ),
      0,
    );
  });

  test("api1-bola api5-bfla: POST /api/app/tasks/[id]/dependencies: vòng lặp bị chặn, kể cả hai yêu cầu ngược chiều cùng lúc", async () => {
    const [a, b, c] = [await newTask({ title: "A" }), await newTask({ title: "B" }), await newTask()];
    const link = (s: S, pre: string, next: string) =>
      post(s, work.postDependency, `tasks/${next}/dependencies`, { predecessor_id: pre });
    await expect(link(outsider, a, b), 404);
    await expect(link(ed, a, b), 403);
    await expect(link(pm, a, randomUUID()), 404);
    const both = await Promise.all([link(pm, a, b), link(pm, b, a)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 422]);
    await expect(link(pm, c, c), 422);
  });

  test("S-WK-82 api1-bola api5-bfla: POST /api/app/tasks/[id]/dependencies/remove: quyền như lúc thêm, có lịch sử và audit, gỡ lần hai 404", async () => {
    const [a, b] = [await newTask({ title: "Trước" }), await newTask({ title: "Sau" })];
    await expect(post(pm, work.postDependency, `tasks/${b}/dependencies`, { predecessor_id: a }), 200);
    const unlink = (s: S, pre: string, next: string) =>
      post(s, work.postDependencyRemove, `tasks/${next}/dependencies/remove`, { predecessor_id: pre });
    await expect(unlink(outsider, a, b), 404);
    await expect(unlink(ed, a, b), 403);
    await expect(unlink(pm, b, a), 404); // ngược chiều: không có phụ thuộc này
    await expect(unlink(pm, a, randomUUID()), 404);
    const left = () => db.admin.query("SELECT 1 FROM task_dependency WHERE successor_id = $1", [b]);
    assert.equal((await left()).rowCount, 1, "bị từ chối thì còn nguyên");
    // Hai người cùng gỡ: đúng một lần có hiệu lực, một dòng lịch sử.
    const both = await Promise.all([unlink(pm, a, b), unlink(pm, a, b)]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 404]);
    assert.equal((await left()).rowCount, 0);
    const { rows } = await db.admin.query(
      `SELECT h.changes, (SELECT count(*)::int FROM audit_event e
                           WHERE e.action = 'task.dependency_remove' AND e.object_id = $1 AND e.result = 'ok') AS audits
         FROM task_history h WHERE h.task_id = $1::uuid AND h.action = 'dependency_remove'`,
      [b],
    );
    assert.deepEqual(rows, [{ changes: { predecessorId: a }, audits: 1 }]);
    // Gỡ xong thì thêm chiều ngược lại được.
    await expect(post(pm, work.postDependency, `tasks/${a}/dependencies`, { predecessor_id: b }), 200);
  });
});

describe("tài liệu và bình luận của dự án", () => {
  test("S-WK-83 thành viên thêm được, người chỉ đọc bình luận nhưng không thêm tài liệu, người ngoài 404", async () => {
    const upload = (s: S) => {
      const form = new FormData();
      form.set("object_type", "project");
      form.set("object_id", projectId);
      form.set("title", "Hợp đồng");
      form.set("file", new File([new Uint8Array(PDF)], "hd.pdf"));
      return files.postFile(
        new Request("http://xc.test/api/app/files", {
          method: "POST",
          headers: {
            origin: "http://xc.test",
            cookie: s.cookie,
            "x-csrf-token": s.csrf,
            "idempotency-key": randomUUID(),
          },
          body: form,
        }),
      );
    };
    const say = (s: S) =>
      post(s, files.postComment, "comments", { object_type: "project", object_id: projectId, body: "Đã ký" });
    await expect(upload(ed), 201);
    await expect(say(ed), 201);
    await expect(upload(exec), 403);
    await expect(say(exec), 201);
    await expect(upload(outsider), 404);
    await expect(say(outsider), 404);

    const actor = async (s: S) => (await loadActor(db.app, s.userId))!;
    const page = { limit: 10, offset: 0 };
    const docs = await listDocuments(db.app, await actor(exec), "project", projectId, page);
    assert.deepEqual(
      docs.items.map((d) => [d.title, d.evidence, d.versionCount]),
      [["Hợp đồng", false, 1]],
    );
    const doc = docs.items[0]!.id;
    const h = await documentVersions(db.app, await actor(ed), "project", projectId, doc, page);
    assert.equal(h.versions.items.length, 1);
    await assert.rejects(listDocuments(db.app, await actor(outsider), "project", projectId, page), {
      status: 404,
    });
  });
});

describe("giờ dự án", () => {
  test("api1-bola: POST /api/app/timesheets, GET /api/app/timesheets: chỉ khai cho việc mình làm, chỉ thấy giờ của mình; ngày tương lai 422", async () => {
    const id = await newTask();
    const body = { task_id: id, business_date: today, minutes: 90, note: "Dựng khung" };
    await expect(post(outsider, time.postTimesheet, "timesheets", body), 403);
    await expect(post(ed, time.postTimesheet, "timesheets", { ...body, business_date: dayFrom(1) }), 422);
    await expect(post(ed, time.postTimesheet, "timesheets", { ...body, minutes: 0 }), 400);
    const entry = (await expect(post(ed, time.postTimesheet, "timesheets", body), 201)).id;
    await expect(post(ed, time.postTimesheet, "timesheets", { ...body, minutes: 1400 }), 422);
    const mine = await expect(get(ed, time.getTimesheets, "timesheets"), 200);
    assert.deepEqual(
      mine.items.map((i) => [i.id, i.status, i.minutes]),
      [[entry, "submitted", 90]],
    );
    assert.deepEqual((await expect(get(rev, time.getTimesheets, "timesheets"), 200)).items, []);

    // Hộp Phê duyệt: quản lý dự án thấy và duyệt; người khai và người ngoài thì không.
    const inbox = async (s: S) =>
      (await expect(get(s, getApprovals, "approvals"), 200)).items.filter((i) => i.type === "timesheet");
    assert.deepEqual(
      (await inbox(pm)).map((i) => i.id),
      [entry],
    );
    assert.deepEqual(await inbox(ed), []);
    assert.deepEqual(await inbox(outsider), []);
    const decide = (s: S, d: string, note?: string) =>
      post(s, postDecision, `approvals/timesheet/${entry}/${d}`, { note });
    await expect(decide(outsider, "approve"), 404);
    await expect(decide(ed, "approve"), 403);
    await expect(decide(pm, "reject"), 422);
    await expect(decide(pm, "approve"), 200);
    await expect(decide(pm, "approve"), 409);
    assert.deepEqual(await inbox(pm), []);
  });

  test("api1-bola api5-bfla: GET /api/app/reconcile, POST /api/app/reconcile: của mình thì được, của người khác cần attendance.read; giờ duyệt vượt có mặt → cảnh báo", async () => {
    const q = (id: string, from = today, to = today) => `reconcile?employee_id=${id}&from=${from}&to=${to}`;
    const own = await expect(get(ed, time.getReconcile, q(ed.employeeId)), 200);
    assert.equal(own.items[0]!.project_approved_minutes, 90);
    assert.deepEqual(own.items[0]!.warnings, ["PROJECT_GT_PRESENT", "DIFF_NEEDS_REASON"]);
    const denied = await get(outsider, time.getReconcile, q(ed.employeeId));
    assert.ok([403, 404].includes(denied.status), String(denied.status));
    await expect(get(exec, time.getReconcile, q(ed.employeeId)), 200);
    await expect(get(ed, time.getReconcile, q(ed.employeeId, dayFrom(-40), today)), 400);
    await expect(get(ed, time.getReconcile, q(ed.employeeId, today, dayFrom(-1))), 400);
    const note = { employee_id: ed.employeeId, business_date: today, note: "Quên chấm công" };
    const blocked = await post(outsider, time.postExplain, "reconcile", note);
    assert.ok([403, 404].includes(blocked.status), String(blocked.status));
    await expect(post(ed, time.postExplain, "reconcile", { ...note, business_date: dayFrom(1) }), 422);
    await expect(post(ed, time.postExplain, "reconcile", note), 200);
    const after1 = await expect(get(ed, time.getReconcile, q(ed.employeeId)), 200);
    assert.deepEqual(after1.items[0]!.warnings, ["PROJECT_GT_PRESENT"]);
    assert.equal(after1.items[0]!.note, "Quên chấm công");
  });
});

describe("dữ liệu của màn hình", () => {
  const load = async (userId: string) => (await loadActor(db.admin, userId))!;

  test("listProjects lọc đúng grant phạm vi dự án; trang chi tiết việc chỉ đưa thao tác người xem làm được", async () => {
    const id = await newProject("DA-PV");
    for (const m of [ed, rev]) await addMember(id, m);
    const scoped = await seedUser(companyId, {
      grants: [{ role: "project_manager", scopeType: "project", scopeId: id }],
    });
    const list = await listProjects(db.admin, await load(scoped.userId));
    assert.deepEqual(
      list.items.map((p) => p.id),
      [id],
    );
    const task = await newTask({}, id);
    const actions = async (userId: string) => (await taskDetail(db.admin, await load(userId), task)).actions;
    assert.deepEqual(await actions(ed.userId), ["start", "block"]);
    assert.deepEqual(await actions(rev.userId), []);
    assert.deepEqual(await actions(scoped.userId), ["start", "block", "cancel"]);
    await assert.rejects(actions(outsider.userId), { status: 404 });
  });

  test("ô chọn người: bỏ thành viên và người đã nghỉ việc, phân trang; đối chiếu chỉ thấy người trong phạm vi", async () => {
    const actor = await load(pm.userId);
    const left = await seedUser(companyId);
    await db.admin.query("UPDATE employee SET terminated_on = $2 WHERE id = $1", [left.employeeId, today]);
    const ids = (p: { items: { id: string }[] }) => p.items.map((x) => x.id);
    const all = ids(await listPeople(db.admin, actor));
    assert.equal(all[0], pm.employeeId);
    assert.ok(all.includes(ed.employeeId) && !all.includes(left.employeeId!));
    const free = ids(await listPeople(db.admin, actor, projectId));
    assert.ok(free.includes(outsider.employeeId) && !free.includes(ed.employeeId));
    const paged = await listPeople(db.admin, actor, null, { limit: 1, offset: 1 });
    assert.deepEqual([ids(paged), paged.next_offset], [[all[1]], 2]);
    assert.deepEqual(ids(await listReconcilable(db.admin, await load(ed.userId))), [ed.employeeId]);
    assert.ok(ids(await listReconcilable(db.admin, await load(exec.userId))).includes(ed.employeeId));
  });
});
