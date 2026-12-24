// Kế hoạch tuần, kiểu xem bảng/lịch, checklist, tài liệu có phiên bản (SPEC-work S-WK-50…62) trên Postgres thật; mọi ghi qua route.
// 401 và CSRF của mọi route: tests/http/authz-matrix.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { SYSTEM_ACTOR, type ActorContext, type Role, type ScopeType } from "../../lib/authz/index.ts";
import { loadActor } from "../../lib/authz/load.ts";
import { documentVersions, listDocuments } from "../../lib/files/documents.ts";
import { getFile, postFile } from "../../lib/files/routes.ts";
import { diskStorage, setStorage } from "../../lib/files/storage.ts";
import { withTx } from "../../lib/db/index.ts";
import { MAX_PAGE } from "../../lib/nen/pagination.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { exportEmployeeRecords } from "../../lib/privacy/employee-records.ts";
import { CHECKLIST_MAX, listChecklist } from "../../lib/work/checklist.ts";
import { postMember, postMemberRemove, postMilestone, postProject } from "../../lib/work/project-routes.ts";
import { listProjectTasks } from "../../lib/work/project-read.ts";
import * as work from "../../lib/work/routes.ts";
import { BOARD_COLUMN_MAX, taskBoard, taskCalendar } from "../../lib/work/task-views.ts";
import { listHistory, taskDetail } from "../../lib/work/task-read.ts";
import { canOpenTeamPlan, myWeek, teamWeek } from "../../lib/work/week-plan.ts";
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
import { outcome, queuedOnAudit } from "../helpers/locks.ts";

setTestEnv();
const PDF = "%PDF-1.7\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n";
/** Tuần vắt qua hai tháng. */
const WEEK = { from: "2027-03-29", to: "2027-04-04" };
const PAGE = { limit: 50, offset: 0 };

type Handler = (r: Request) => Promise<Response>;
interface S {
  cookie: string;
  csrf: string;
  employeeId: string;
  userId: string;
}
interface Json {
  id: string;
  version: number;
  code?: string;
}

let db: TestDb;
let org: Awaited<ReturnType<typeof seedCompany>>;
/** Quản lý dự án (không có attendance.read) · người làm · người nghiệm thu/phối hợp · ngoài dự án · nhân sự kiêm đọc dự án · công ty khác. */
let pm: S, dev: S, rev: S, outsider: S, lead: S, foreign: S;
let projectId: string;

const post = (s: S, h: Handler, p: string, body: unknown = {}) =>
  h(req("POST", `/api/app/${p}`, { cookie: s.cookie, csrf: s.csrf, body }));
async function expect(r: Promise<Response>, status: number, code?: string): Promise<Json> {
  const res = await r;
  const body = (await res.json()) as Json;
  assert.equal(res.status, status, JSON.stringify(body));
  if (code !== undefined) assert.equal(body.code, code);
  return body;
}
const actor = async (s: S): Promise<ActorContext> => (await loadActor(db.app, s.userId))!;
const q = async <T extends Record<string, unknown>>(sql: string, args: unknown[] = []) =>
  (await db.admin.query<T>(sql, args)).rows;
const isStatus = (status: number) => (e: unknown) => (e as { status?: number }).status === status;

async function newProject(members: S[]): Promise<string> {
  const code = randomUUID().slice(0, 8);
  const body = { code, name: `Dự án ${code}`, manager_employee_id: pm.employeeId };
  const { id } = await expect(post(pm, postProject, "projects", body), 201);
  for (const m of members)
    await expect(post(pm, postMember, `projects/${id}/members`, { employee_id: m.employeeId }), 200);
  return id;
}
const newTask = async (extra: Record<string, unknown> = {}, project = projectId) =>
  (
    await expect(
      post(pm, work.postTask, "tasks", {
        project_id: project,
        title: "Kéo cáp",
        responsible_employee_id: dev.employeeId,
        reviewer_employee_id: rev.employeeId,
        requires_acceptance: true,
        acceptance_criteria: "Đo đạt",
        ...extra,
      }),
      201,
    )
  ).id;
const act = (s: S, id: string, action: string, version: number, reason?: string) =>
  post(s, work.postTaskAction, `tasks/${id}/${action}`, { version, reason });
const feedback = (s: S, id: string, body: Record<string, unknown>) =>
  post(s, work.postFeedback, `tasks/${id}/feedback`, {
    version: 1,
    kind: "overload",
    reason: "Trùng hai công trình",
    ...body,
  });
const addItem = (s: S, id: string, text: string) =>
  post(s, work.postChecklistItem, `tasks/${id}/checklist`, { text });
const changeItem = (s: S, id: string, item: string, op: string, version: number) =>
  post(s, work.postChecklistOp, `tasks/${id}/checklist/${item}/${op}`, { version });
const upload = (s: S, taskId: string, name: string, documentId?: string, h: Handler = postFile) => {
  const fd = new FormData();
  if (h === postFile) {
    fd.set("object_type", "task");
    fd.set("object_id", taskId);
  }
  if (documentId) fd.set("document_id", documentId);
  fd.set("file", new File([PDF], name));
  return h(
    new Request(`${TEST_ORIGIN}/api/app/${h === postFile ? "files" : `tasks/${taskId}/evidence-file`}`, {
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
/** Người (theo hồ sơ nhân viên) nhận sự kiện `topic` gần nhất của việc. */
const notified = async (topic: string, taskId: string) =>
  (
    await q<{ ids: string[] }>(
      "SELECT payload->'employeeIds' AS ids FROM outbox_event WHERE topic = $1 AND payload->>'taskId' = $2 ORDER BY id DESC LIMIT 1",
      [topic, taskId],
    )
  )[0]?.ids.toSorted();
const shift = async (s: S, day: string) => {
  const [tpl] = await q<{ id: string }>(
    `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
     VALUES ($1, 'HC', 'Hành chính', '08:00', '17:00', 60)
     ON CONFLICT (company_id, code) DO UPDATE SET name = excluded.name RETURNING id`,
    [org.companyId],
  );
  await q(
    "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4)",
    [org.companyId, s.employeeId, day, tpl!.id],
  );
};
const leave = (s: S, from: string, to: string, status = "approved") =>
  q(
    `INSERT INTO leave_request (company_id, employee_id, leave_type_id, start_at, end_at, minutes, status, created_by_user_id)
     VALUES ($1, $2, (SELECT id FROM leave_type WHERE company_id = $1 LIMIT 1), $3, $4, 60, $5, $6)`,
    [org.companyId, s.employeeId, from, to, status, s.userId],
  );

const user = async (
  companyId: string,
  grants: { role: Role; scopeType: ScopeType; scopeId?: string }[] = [],
): Promise<S> => {
  const u = await seedUser(companyId, { grants });
  const r = await loginThrough(u.email);
  assert.equal(r.status, 200);
  const { csrf_token } = (await r.clone().json()) as { csrf_token: string };
  return { cookie: cookieFrom(r), csrf: csrf_token, employeeId: u.employeeId!, userId: u.userId };
};

before(async () => {
  db = await freshDb();
  setStorage(diskStorage(mkdtempSync(path.join(tmpdir(), "xc-plan-"))));
  org = await seedCompany();
  pm = await user(org.companyId, [{ role: "project_manager", scopeType: "company" }]);
  dev = await user(org.companyId);
  rev = await user(org.companyId);
  outsider = await user(org.companyId);
  lead = await user(org.companyId, [{ role: "executive", scopeType: "company" }]);
  const other = await seedCompany("Công ty khác");
  foreign = await user(other.companyId, [{ role: "executive", scopeType: "company" }]);
  await q("INSERT INTO leave_type (company_id, code, name) VALUES ($1, 'OM', 'Nghỉ ốm')", [org.companyId]);
  projectId = await newProject([dev, rev]);
});
after(async () => {
  setStorage(undefined);
  await db.close();
});

describe("kế hoạch tuần (F-007)", () => {
  let inWeek: string, late: string, undated: string, mine: string;
  before(async () => {
    inWeek = await newTask({ title: "Trong tuần", due_date: "2027-04-01", estimate_minutes: 900 });
    late = await newTask({ title: "Tồn", due_date: "2027-03-28" });
    undated = await newTask({ title: "Chưa hạn" });
    mine = await newTask({
      title: "Phối hợp",
      responsible_employee_id: rev.employeeId,
      reviewer_employee_id: pm.employeeId,
      collaborator_ids: [dev.employeeId],
      due_date: WEEK.to,
    });
    await newTask({ title: "Tuần sau", due_date: "2027-04-05" });
    await expect(
      post(pm, postMilestone, `projects/${projectId}/milestones`, { name: "Bàn giao", due_date: WEEK.to }),
      201,
    );
    await shift(dev, "2027-03-31");
    // 14:00–17:00 ngày 01/04 giờ Việt Nam; đơn chưa duyệt không được tính.
    await leave(dev, "2027-04-01T07:00:00Z", "2027-04-01T10:00:00Z");
    await leave(dev, "2027-04-02T01:00:00Z", "2027-04-02T10:00:00Z", "pending");
  });
  const team = async (s: S, project: string | null = projectId) =>
    teamWeek(db.app, await actor(s), WEEK, { projectId: project, backlog: PAGE, people: PAGE });

  test("S-WK-50: nhóm thấy mốc, việc tồn, ca, nghỉ, việc trong tuần từng người; ước lượng vượt ca → quá tải", async () => {
    const w = await team(lead);
    assert.deepEqual(
      w.milestones.items.map((m) => [m.name, m.due_date]),
      [["Bàn giao", WEEK.to]],
    );
    assert.deepEqual(
      w.backlog.items.map((x) => x.id),
      [late, undated],
    );
    const p = w.people.items.find((x) => x.id === dev.employeeId)!;
    assert.deepEqual(
      p.tasks.map((x) => x.id),
      [inWeek],
    );
    assert.deepEqual(
      p.shifts.map((x) => [x.date, x.start, x.end, x.minutes]),
      [["2027-03-31", "08:00", "17:00", 480]],
    );
    assert.deepEqual(p.leaves, [
      { date: "2027-04-01", hours: { from: "14:00", to: "17:00", allDay: false } },
    ]);
    assert.deepEqual([p.estimateMinutes, p.shiftMinutes, p.overload], [900, 480, true]);
    const r = w.people.items.find((x) => x.id === rev.employeeId)!;
    assert.deepEqual([r.shiftMinutes, r.overload], [0, false], "không có ca thì không kết luận quá tải");
    assert.equal(w.assignable.size, 0, "đọc được dự án nhưng không quản lý: không có người để giao");
    const people = (await team(pm)).assignable.get(projectId)!.map((x) => x.id);
    assert.deepEqual(people.toSorted(), [pm, dev, rev].map((x) => x.employeeId).toSorted());
  });

  test("S-WK-51: quản lý dự án không có attendance.read chỉ biết NGÀY nghỉ; người không quản lý gì và công ty khác không thấy", async () => {
    const p = (await team(pm)).people.items.find((x) => x.id === dev.employeeId)!;
    assert.deepEqual(p.shifts, []);
    assert.deepEqual(p.leaves, [{ date: "2027-04-01", hours: null }]);
    assert.equal(p.overload, false);
    assert.doesNotMatch(JSON.stringify(await team(lead)), /Nghỉ ốm/, "không hiện loại nghỉ");
    for (const s of [dev, outsider]) {
      await assert.rejects(team(s, null), isStatus(404));
      assert.equal(await canOpenTeamPlan(db.app, await actor(s)), false);
    }
    // Không có grant nào nhưng đang quản lý một dự án: mở được, chỉ thấy người của dự án đó.
    const body = { code: "RIENG", name: "Dự án riêng", manager_employee_id: outsider.employeeId };
    const own = (await expect(post(pm, postProject, "projects", body), 201)).id;
    const o = await team(outsider, null);
    assert.deepEqual(
      [o.managed.map((x) => x.id), o.people.items.map((x) => x.id)],
      [[own], [outsider.employeeId]],
    );
    assert.deepEqual([o.backlog.items, o.milestones.items], [[], []]);
    await assert.rejects(team(foreign), isStatus(404), "lọc theo dự án của công ty khác");
    const f = await team(foreign, null);
    assert.deepEqual([f.backlog.items, f.milestones.items, f.managed], [[], [], []]);
    assert.deepEqual(
      f.people.items.map((x) => x.id),
      [foreign.employeeId],
    );
  });

  test("S-WK-52: kế hoạch của tôi: việc thực hiện + phối hợp, việc tồn, ca, nghỉ của chính mình", async () => {
    const w = (await myWeek(db.app, await actor(dev), WEEK))!;
    assert.deepEqual(
      w.tasks.items.map((x) => x.id),
      [inWeek, mine],
    );
    assert.deepEqual(
      w.backlog.items.map((x) => x.id),
      [late, undated],
    );
    assert.deepEqual([w.shifts.length, w.leaves.length, w.leaves[0]!.hours?.from], [1, 1, "14:00"]);
    const o = (await myWeek(db.app, await actor(outsider), WEEK))!;
    assert.deepEqual([o.tasks.items, o.backlog.items, o.shifts, o.leaves], [[], [], [], []]);
    assert.equal(await myWeek(db.app, { ...(await actor(dev)), employeeId: null }, WEEK), null);
  });

  test("S-WK-53: phản hồi quá tải → lịch sử, báo quản lý, version giữ nguyên; quản lý đổi hạn → hết chờ xử lý", async () => {
    await expect(feedback(dev, inWeek, {}), 201);
    const a = await actor(dev);
    const h = (await listHistory(db.app, a, inWeek, PAGE)).items[0]!;
    assert.deepEqual([h.action, h.changes?.kind, h.reason], ["feedback", "overload", "Trùng hai công trình"]);
    const t = await taskDetail(db.app, a, inWeek);
    assert.deepEqual([t.version, t.status], [1, "todo"]);
    assert.deepEqual(await notified("task.feedback", inWeek), [pm.employeeId]);
    const pending = async () => [
      (await team(pm)).feedback.items.map((f) => [f.task_id, f.kind, f.reason]),
      (await myWeek(db.app, a, WEEK))!.feedback.length,
    ];
    assert.deepEqual(await pending(), [[[inWeek, "overload", "Trùng hai công trình"]], 1]);
    // Người làm báo % không phải là xử lý phản hồi.
    await expect(
      post(dev, work.postTaskUpdate, `tasks/${inWeek}/update`, { version: 1, reported_pct: 0 }),
      200,
    );
    assert.equal((await pending())[1], 1);
    await expect(
      post(pm, work.postTaskUpdate, `tasks/${inWeek}/update`, {
        version: 2,
        due_date: "2027-04-02",
        reason: "Giãn việc",
      }),
      200,
    );
    assert.deepEqual(await pending(), [[], 0]);
    // Trả lời "thiếu điều kiện" bằng cách bổ sung mô tả cũng là đã xử lý.
    await expect(feedback(dev, late, { kind: "missing_condition", reason: "Chưa có bản vẽ" }), 201);
    assert.equal((await pending())[1], 1);
    const answer = { version: 1, description: "Bản vẽ ở kho tài liệu", reason: "Bổ sung" };
    await expect(post(pm, work.postTaskUpdate, `tasks/${late}/update`, answer), 200);
    assert.deepEqual(await pending(), [[], 0]);
    const data = await exportEmployeeRecords(db.app, org.companyId, dev.employeeId);
    assert.deepEqual(
      (data.task_feedback as { kind: string; reason: string }[]).map((r) => [r.kind, r.reason]),
      [
        ["overload", "Trùng hai công trình"],
        ["missing_condition", "Chưa có bản vẽ"],
      ],
    );
  });

  test("S-WK-54: api1-bola api5-bfla: POST /api/app/tasks/[id]/feedback: thiếu lý do 400, không làm việc đó 403, ngoài dự án 404, version cũ hoặc đã đóng 409", async () => {
    const id = await newTask();
    await expect(feedback(dev, id, { reason: "  " }), 400);
    await expect(feedback(dev, id, { kind: "khac" }), 400);
    for (const s of [rev, pm]) await expect(feedback(s, id, {}), 403, "FORBIDDEN");
    for (const s of [outsider, foreign]) await expect(feedback(s, id, {}), 404);
    await expect(feedback(dev, id, { version: 9 }), 409, "VERSION_CONFLICT");
    await expect(act(pm, id, "cancel", 1, "Thôi"), 200);
    await expect(feedback(dev, id, { version: 2 }), 409, "INVALID_STATE");
  });

  test("S-WK-55: đổi hạn và người thực hiện → lịch sử trước/sau; báo người cũ, người mới, người phối hợp", async () => {
    const project = await newProject([dev, rev, outsider]);
    const id = await newTask(
      {
        due_date: "2027-03-30",
        reviewer_employee_id: pm.employeeId,
        collaborator_ids: [outsider.employeeId],
      },
      project,
    );
    await expect(
      post(pm, work.postTaskUpdate, `tasks/${id}/update`, {
        version: 1,
        due_date: "2027-04-03",
        responsible_employee_id: rev.employeeId,
        reason: "Đổi ca",
      }),
      200,
    );
    const [h] = await q<{ changes: { before: Record<string, string>; after: Record<string, string> } }>(
      "SELECT changes FROM task_history WHERE task_id = $1 AND action = 'update'",
      [id],
    );
    assert.deepEqual(h!.changes.before, { dueDate: "2027-03-30", responsibleEmployeeId: dev.employeeId });
    assert.deepEqual(h!.changes.after, { dueDate: "2027-04-03", responsibleEmployeeId: rev.employeeId });
    assert.deepEqual(
      await notified("task.updated", id),
      [dev, rev, outsider].map((s) => s.employeeId).toSorted(),
    );
  });
});

describe("kế hoạch tuần: tải việc, phạm vi và vòng đời phản hồi", () => {
  const team = async (s: S, project: string | null) =>
    teamWeek(db.app, await actor(s), WEEK, { projectId: project, backlog: PAGE, people: PAGE });
  const person = async (s: S, project: string | null, who: S) =>
    (await team(s, project)).people.items.find((x) => x.id === who.employeeId)!;

  test("S-WK-63: tải việc: lọc dự án không làm mất cảnh báo, việc phối hợp không tính ở cả hai trang, giờ ca trừ nghỉ đã duyệt", async () => {
    const w = await user(org.companyId);
    const a = await newProject([w, rev]);
    const b = await newProject([w, rev]);
    const due = { due_date: "2027-04-01", responsible_employee_id: w.employeeId, estimate_minutes: 300 };
    const inA = await newTask(due, a);
    await newTask(due, b);
    await newTask(
      {
        due_date: "2027-04-01",
        responsible_employee_id: rev.employeeId,
        reviewer_employee_id: pm.employeeId,
        collaborator_ids: [w.employeeId],
        estimate_minutes: 5000,
      },
      a,
    );
    await shift(w, "2027-04-01");
    const load = (x: { estimateMinutes: number; shiftMinutes: number; overload: boolean }) => [
      x.estimateMinutes,
      x.shiftMinutes,
      x.overload,
    ];
    const both = async () => {
      const mine = (await myWeek(db.app, await actor(w), WEEK))!;
      const p = await person(lead, a, w);
      assert.deepEqual(load(mine), load(p), "hai trang phải nói cùng một con số");
      return p;
    };
    const p = await both();
    assert.deepEqual(load(p), [600, 480, true]);
    assert.deepEqual(
      p.tasks.map((x) => x.id),
      [inA],
      "danh sách vẫn theo dự án đang lọc",
    );
    await shift(w, "2027-04-02");
    assert.deepEqual(load(await both()), [600, 960, false]);
    // Nghỉ 08:00–12:00 ngày 02/04, và 13:00 tới hết ngày 01/04 (nửa đêm thuộc ngày sau).
    await leave(w, "2027-04-02T01:00:00Z", "2027-04-02T05:00:00Z");
    await leave(w, "2027-04-01T06:00:00Z", "2027-04-01T17:00:00Z");
    const q2 = await both();
    assert.deepEqual(load(q2), [600, 480, true]);
    assert.deepEqual(q2.leaves[0]!.hours, { from: "13:00", to: null, allDay: false });
    // Nghỉ trọn mọi ca: không còn giờ nào mà vẫn có việc → vẫn phải cảnh báo.
    const off = await user(org.companyId);
    const c = await newProject([off, rev]);
    await newTask({ ...due, responsible_employee_id: off.employeeId }, c);
    await shift(off, "2027-04-01");
    await leave(off, "2027-03-31T17:00:00Z", "2027-04-01T17:00:00Z");
    assert.deepEqual(load(await person(lead, c, off)), [300, 0, true]);
  });

  test("S-WK-64: việc mở hạn trong tuần của người không có trong danh sách vẫn hiện và giao lại được", async () => {
    const gone = await user(org.companyId);
    const id = await newProject([gone, rev]);
    const task = await newTask({ due_date: "2027-04-01", responsible_employee_id: gone.employeeId }, id);
    const listed = await newTask(
      {
        due_date: "2027-04-01",
        responsible_employee_id: rev.employeeId,
        reviewer_employee_id: pm.employeeId,
      },
      id,
    );
    assert.deepEqual((await team(pm, id)).unlisted.items, []);
    await q("UPDATE employee SET terminated_on = '2027-03-01' WHERE id = $1", [gone.employeeId]);
    const w = await team(pm, id);
    assert.deepEqual(
      w.unlisted.items.map((x) => x.id),
      [task],
    );
    assert.ok(w.assignable.get(id)!.some((x) => x.id === rev.employeeId));
    assert.deepEqual(
      w.people.items.flatMap((x) => x.tasks.map((y) => y.id)),
      [listed],
    );
    // Người ở trang khác của danh sách không bị coi là "không có trong danh sách".
    const first = await teamWeek(db.app, await actor(pm), WEEK, {
      projectId: id,
      backlog: PAGE,
      people: { limit: 1, offset: 0 },
    });
    assert.deepEqual(
      [first.people.items.length, first.people.next_offset, first.unlisted.items.map((x) => x.id)],
      [1, 1, [task]],
    );
  });

  test("S-WK-64: nghỉ việc giữa tuần này → việc chuyển sang khối riêng; đã hẹn nghỉ → ca từ ngày đó không tính", async () => {
    const who = await user(org.companyId);
    const id = await newProject([who, rev]);
    const task = await newTask({ due_date: "2027-04-02", responsible_employee_id: who.employeeId }, id);
    const [shift] = await q<{ id: string }>(
      `INSERT INTO shift_template (company_id, code, name, start_time, end_time, break_minutes)
       VALUES ($1, $2, 'Ca ngày', '08:00', '16:00', 0) RETURNING id`,
      [org.companyId, randomUUID().slice(0, 8)],
    );
    for (const day of ["2027-03-29", "2027-03-31", "2027-04-02"])
      await q(
        "INSERT INTO shift_assignment (company_id, employee_id, business_date, shift_template_id) VALUES ($1, $2, $3, $4)",
        [org.companyId, who.employeeId, day, shift!.id],
      );
    const hr = await user(org.companyId, [
      { role: "hr", scopeType: "company" },
      { role: "executive", scopeType: "company" },
    ]);
    const mine = async () => (await team(hr, id)).people.items.find((x) => x.id === who.employeeId);
    // Hẹn nghỉ từ Thứ Tư 31/03 (hôm nay còn trước đó): vẫn trong danh sách, chỉ còn ca Thứ Hai.
    await q("UPDATE employee SET terminated_on = '2027-03-31' WHERE id = $1", [who.employeeId]);
    const scheduled = await mine();
    assert.deepEqual(
      [scheduled!.terminatedOn, scheduled!.shifts.map((x) => x.date)],
      ["2027-03-31", ["2027-03-29"]],
    );
    // Đã nghỉ (ngày nghỉ không sau hôm nay) dù tuần đang xem bắt đầu trước đó: việc phải giao lại được.
    mock.timers.enable({ apis: ["Date"], now: new Date("2027-04-01T03:00:00Z") });
    try {
      const w = await team(hr, id);
      assert.equal(
        w.people.items.some((x) => x.id === who.employeeId),
        false,
      );
      assert.deepEqual(
        w.unlisted.items.map((x) => x.id),
        [task],
      );
    } finally {
      mock.timers.reset();
    }
  });

  test("S-WK-65: chuyển phòng giữa tuần: mỗi trưởng phòng chỉ thấy ca và nghỉ của những ngày người đó ở phòng mình", async () => {
    const [before, now] = [
      await user(org.companyId, [{ role: "team_lead", scopeType: "department", scopeId: org.deptId }]),
      await user(org.companyId, [{ role: "team_lead", scopeType: "department", scopeId: org.otherDeptId }]),
    ];
    const w = await user(org.companyId);
    for (const [departmentId, validFrom] of [
      [org.deptId, "2026-01-01"],
      [org.otherDeptId, "2027-04-01"],
    ] as const)
      await withTx((tx) =>
        assignEmployment(tx, SYSTEM_ACTOR, org.companyId, w.employeeId, { departmentId, validFrom }),
      );
    for (const day of ["2027-03-31", "2027-04-01"]) await shift(w, day);
    await leave(w, "2027-03-30T01:00:00Z", "2027-03-30T05:00:00Z");
    await leave(w, "2027-04-02T01:00:00Z", "2027-04-02T05:00:00Z");
    const seen = async (s: S) => {
      const p = await person(s, null, w);
      return [p.shifts.map((x) => x.date), p.leaves.map((x) => x.date), p.shiftMinutes];
    };
    assert.deepEqual(await seen(before), [["2027-03-31"], ["2027-03-30"], 480]);
    assert.deepEqual(await seen(now), [["2027-04-01"], ["2027-04-02"], 480]);
  });

  test("S-WK-66: mở lại việc không làm phản hồi cũ sống lại; rời dự án thì không còn thấy việc đã xong của dự án đó", async () => {
    const w = await user(org.companyId);
    const id = await newProject([w]);
    const task = await newTask(
      {
        due_date: "2027-04-01",
        responsible_employee_id: w.employeeId,
        reviewer_employee_id: null,
        requires_acceptance: false,
      },
      id,
    );
    await expect(feedback(w, task, {}), 201);
    await expect(act(w, task, "start", 1), 200);
    assert.equal((await team(pm, id)).feedback.items.length, 1, "bắt đầu làm không phải là xử lý");
    await expect(act(w, task, "submit", 2), 200);
    await expect(act(pm, task, "reopen", 3, "Thiếu ảnh"), 200);
    assert.deepEqual((await team(pm, id)).feedback.items, []);
    assert.deepEqual((await myWeek(db.app, await actor(w), WEEK))!.feedback, []);
    await expect(act(w, task, "submit", 4), 200);
    const mine = async () => (await myWeek(db.app, await actor(w), WEEK))!.tasks.items.map((x) => x.id);
    assert.deepEqual(await mine(), [task]);
    await expect(post(pm, postMemberRemove, `projects/${id}/members/${w.employeeId}/remove`), 200);
    assert.deepEqual(await mine(), []);
  });
});

describe("bảng và lịch công việc", () => {
  test("S-WK-56: bảng: cùng tập việc với danh sách, thao tác hợp lệ theo vai; cột quá trần báo tổng thật", async () => {
    const id = await newProject([dev, rev]);
    const tasks: string[] = [];
    for (let i = 0; i < 3; i++) tasks.push(await newTask({ title: `Việc ${i}` }, id));
    await expect(act(dev, tasks[0]!, "start", 1), 200);
    await expect(act(dev, tasks[0]!, "submit", 2), 200);
    await expect(act(pm, tasks[1]!, "cancel", 1, "Thôi"), 200);
    const board = async (s: S) => taskBoard(db.app, await actor(s), { projectId: id });
    const cols = await board(rev);
    assert.deepEqual(
      cols.filter((c) => c.total > 0).map((c) => [c.status, c.items.map((x) => x.id)]),
      [
        ["todo", [tasks[2]]],
        ["awaiting_acceptance", [tasks[0]]],
        ["cancelled", [tasks[1]]],
      ],
    );
    assert.deepEqual(
      cols.flatMap((c) => c.items.map((x) => x.id)).toSorted(),
      (await listProjectTasks(db.app, await actor(rev), id)).items.map((x) => x.id).toSorted(),
    );
    const actions = async (s: S, task: string) =>
      (await board(s)).flatMap((c) => c.items).find((x) => x.id === task)!.actions;
    assert.deepEqual(await actions(rev, tasks[0]!), ["accept", "return"]);
    assert.ok(!(await actions(dev, tasks[0]!)).includes("accept"), "người làm không tự nghiệm thu");
    assert.deepEqual(await actions(rev, tasks[2]!), []);
    for (const s of [outsider, foreign]) await assert.rejects(board(s), isStatus(404));
    // Việc của tôi: đúng tập của GET /api/app/tasks.
    const a = await actor(rev);
    assert.deepEqual(
      (await taskBoard(db.app, a, null)).flatMap((c) => c.items.map((x) => x.id)).toSorted(),
      (await work.myTasks(db.app, a.companyId, a.employeeId)).map((x) => x.id).toSorted(),
    );
    await q(
      `INSERT INTO task (company_id, project_id, title, responsible_employee_id, requires_acceptance, created_by_user_id)
       SELECT $1, $2, 'Đông ' || g, $3, false, $4 FROM generate_series(1, 30) g`,
      [org.companyId, id, dev.employeeId, pm.userId],
    );
    const todo = (await board(pm)).find((c) => c.status === "todo")!;
    assert.deepEqual([todo.items.length, todo.total], [BOARD_COLUMN_MAX, 31]);
    assert.equal(
      (await board(pm)).find((c) => c.status === "cancelled")!.total,
      1,
      "cột khác không bị đẩy ra",
    );
  });

  test("S-WK-57: lịch: đúng khoảng kể cả hai đầu và qua năm; việc chưa hạn đếm riêng; quá trần thì báo", async () => {
    const id = await newProject([dev, rev]);
    for (const due of ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-31", "2027-02-01", null])
      await newTask({ title: due ?? "Không hạn", due_date: due }, id);
    const cal = async (s: S, from: string, to: string) =>
      taskCalendar(db.app, await actor(s), { projectId: id }, from, to);
    const c = await cal(rev, "2026-12-31", "2027-01-31");
    assert.deepEqual(
      c.tasks.items.map((x) => x.due_date),
      ["2026-12-31", "2027-01-01", "2027-01-31"],
    );
    assert.deepEqual([c.undated, c.tasks.next_offset], [1, null]);
    await assert.rejects(cal(outsider, "2026-12-31", "2027-01-31"), isStatus(404));
    await q(
      `INSERT INTO task (company_id, project_id, title, responsible_employee_id, requires_acceptance, created_by_user_id, due_date)
       SELECT $1, $2, 'Đông ' || g, $3, false, $4, '2027-05-05' FROM generate_series(1, 201) g`,
      [org.companyId, id, dev.employeeId, pm.userId],
    );
    const many = await cal(pm, "2027-05-01", "2027-05-31");
    assert.equal(many.tasks.items.length, MAX_PAGE.limit);
    assert.notEqual(many.tasks.next_offset, null);
  });
});

describe("checklist", () => {
  const items = async (id: string) =>
    (await listChecklist(db.app, await actor(dev), id)).map((i) => [i.text, i.done]);

  test("S-WK-58: thêm, tích, đổi chỗ, bỏ; việc không đổi version, tiến độ, trạng thái; lịch sử và audit không chép nội dung", async () => {
    const id = await newTask();
    const a = (await expect(addItem(dev, id, "Mua dây"), 201)).id;
    const b = (await expect(addItem(pm, id, "Đo điện trở"), 201)).id;
    assert.equal((await expect(changeItem(dev, id, a, "check", 1), 200)).version, 2);
    assert.equal((await expect(changeItem(dev, id, a, "check", 2), 200)).version, 2, "tích lại: không đổi");
    assert.equal((await expect(changeItem(dev, id, b, "up", 1), 200)).version, 2);
    assert.equal((await expect(changeItem(dev, id, b, "up", 2), 200)).version, 2, "đã ở đầu");
    assert.deepEqual(await items(id), [
      ["Đo điện trở", false],
      ["Mua dây", true],
    ]);
    // Mục kề chỉ nhường chỗ nên version cũ vẫn dùng được.
    await expect(changeItem(dev, id, a, "uncheck", 2), 200);
    await expect(changeItem(dev, id, b, "down", 2), 200);
    await expect(changeItem(dev, id, a, "remove", 3), 200);
    assert.deepEqual(await items(id), [["Đo điện trở", false]]);
    const t = await taskDetail(db.app, await actor(dev), id);
    assert.deepEqual([t.version, t.reportedPct, t.status], [1, 0, "todo"]);
    const log = await q<{ op: string }>(
      "SELECT changes->>'op' AS op FROM task_history WHERE task_id = $1 AND action = 'checklist' ORDER BY id",
      [id],
    );
    assert.deepEqual(
      log.map((r) => r.op),
      ["add", "add", "check", "up", "uncheck", "down", "remove"],
    );
    const audits = await q("SELECT * FROM audit_event WHERE object_id = $1 AND action = 'task.checklist'", [
      id,
    ]);
    assert.equal(audits.length, 7);
    assert.doesNotMatch(JSON.stringify(audits), /Mua dây|Đo điện trở/);
    const data = await exportEmployeeRecords(db.app, org.companyId, pm.employeeId);
    assert.deepEqual(
      (data.task_checklist_items as { text: string }[]).map((r) => r.text),
      ["Đo điện trở"],
    );
  });

  test("S-WK-59: api1-bola api5-bfla: POST /api/app/tasks/[id]/checklist, POST /api/app/tasks/[id]/checklist/[itemId]/[op]: không làm việc đó 403, ngoài dự án 404, việc đóng 409, quá 50 mục 422", async () => {
    const id = await newTask();
    const item = (await expect(addItem(dev, id, "Một"), 201)).id;
    await expect(addItem(rev, id, "Hai"), 403, "FORBIDDEN");
    await expect(changeItem(rev, id, item, "check", 1), 403, "FORBIDDEN");
    for (const s of [outsider, foreign]) {
      await expect(addItem(s, id, "Hai"), 404);
      await expect(changeItem(s, id, item, "remove", 1), 404);
    }
    await expect(addItem(dev, id, "   "), 400);
    await expect(addItem(dev, id, "x".repeat(301)), 400);
    await expect(changeItem(dev, id, item, "xoa", 1), 404);
    // Mục của việc khác: không chạm được qua id việc của mình.
    await expect(changeItem(dev, await newTask(), item, "remove", 1), 404);
    await q(
      `INSERT INTO task_checklist_item (company_id, task_id, seq, text, created_by_user_id)
       SELECT $1, $2, g, 'Mục ' || g, $3 FROM generate_series(2, $4::int) g`,
      [org.companyId, id, dev.userId, CHECKLIST_MAX],
    );
    await expect(addItem(dev, id, "Thừa"), 422, "CHECKLIST_FULL");
    await expect(act(pm, id, "cancel", 1, "Thôi"), 200);
    await expect(changeItem(dev, id, item, "check", 1), 409, "INVALID_STATE");
  });

  test("S-WK-60: hai người cùng sửa một mục → người sau 409; cùng thêm vào chỗ cuối còn trống → đúng một mục", async () => {
    const id = await newTask();
    const item = (await expect(addItem(dev, id, "Một"), 201)).id;
    const [x, y] = await queuedOnAudit(
      db,
      org.companyId,
      () => changeItem(dev, id, item, "check", 1).then((r) => r.status),
      () => changeItem(pm, id, item, "remove", 1).then((r) => r.status),
    );
    assert.deepEqual([outcome(x), outcome(y)], [200, 409]);
    await q(
      `INSERT INTO task_checklist_item (company_id, task_id, seq, text, created_by_user_id)
       SELECT $1, $2, g, 'Mục ' || g, $3 FROM generate_series(2, $4::int) g`,
      [org.companyId, id, dev.userId, CHECKLIST_MAX - 1],
    );
    const [a, b] = await queuedOnAudit(
      db,
      org.companyId,
      () => addItem(dev, id, "Cuối A").then((r) => r.status),
      () => addItem(pm, id, "Cuối B").then((r) => r.status),
    );
    assert.deepEqual([outcome(a), outcome(b)], [201, 422]);
    assert.equal((await items(id)).length, CHECKLIST_MAX);
  });
});

describe("tài liệu có phiên bản ở trang việc", () => {
  const docs = async (s: S, id: string) =>
    (await listDocuments(db.app, await actor(s), "task", id, PAGE)).items;

  test("S-WK-61: tải phiên bản mới → lịch sử đủ các bản, tải được từng bản; người ngoài 404", async () => {
    const id = await newTask();
    await expect(upload(dev, id, "ban-ve-1.pdf"), 201);
    const [doc] = await docs(rev, id);
    for (const n of [2, 3, 4, 5, 6]) await expect(upload(dev, id, `ban-ve-${n}.pdf`, doc!.id), 201);
    const [now] = await docs(rev, id);
    assert.deepEqual(
      [now!.versionCount, now!.evidence, now!.versions.map((v) => v.version)],
      [6, false, [6, 5, 4, 3, 2]],
    );
    const all = await documentVersions(db.app, await actor(rev), "task", id, doc!.id, PAGE);
    assert.deepEqual(
      all.versions.items.map((v) => v.name),
      [6, 5, 4, 3, 2, 1].map((n) => `ban-ve-${n}.pdf`),
    );
    const first = all.versions.items.at(-1)!.fileId;
    const get = (s: S) => getFile(req("GET", `/api/app/files/${first}`, { cookie: s.cookie }));
    assert.equal((await get(rev)).status, 200);
    for (const s of [outsider, foreign]) {
      assert.equal((await get(s)).status, 404);
      await assert.rejects(docs(s, id), isStatus(404));
      await expect(upload(s, id, "x.pdf", doc!.id), 404);
    }
    const elsewhere = await newTask();
    await assert.rejects(
      documentVersions(db.app, await actor(dev), "task", elsewhere, doc!.id, PAGE),
      isStatus(404),
    );
  });

  test("S-WK-62: tệp bằng chứng chỉ người làm thay được (403); việc đã nghiệm thu không nhận phiên bản mới (409)", async () => {
    const id = await newTask();
    await expect(upload(dev, id, "bien-ban.pdf", undefined, work.postEvidenceFile), 201);
    const [doc] = await docs(dev, id);
    assert.equal(doc!.evidence, true);
    // Id viết hoa là cùng một tài liệu: không lách được luật.
    for (const s of [pm, rev])
      for (const ref of [doc!.id, doc!.id.toUpperCase()])
        await expect(upload(s, id, "thay.pdf", ref), 403, "FORBIDDEN");
    await expect(upload(dev, id, "bien-ban-2.pdf", doc!.id), 201);
    await expect(act(dev, id, "start", 1), 200);
    await expect(act(dev, id, "submit", 2), 200);
    await expect(act(rev, id, "accept", 3), 200);
    await expect(upload(dev, id, "sau.pdf", doc!.id), 409, "INVALID_STATE");
    await expect(upload(pm, id, "moi.pdf"), 409, "INVALID_STATE");
    assert.equal((await docs(dev, id))[0]!.versionCount, 2);
  });

  test("S-WK-67: thay tệp bằng chứng khi chờ nghiệm thu → tăng version: nghiệm thu theo bản đã xem trước đó bị 409", async () => {
    const id = await newTask();
    await expect(upload(dev, id, "a.pdf", undefined, work.postEvidenceFile), 201);
    const [doc] = await docs(dev, id);
    const version = async () => (await taskDetail(db.app, await actor(dev), id)).version;
    await expect(upload(dev, id, "b.pdf", doc!.id), 201);
    assert.equal(await version(), 1, "chưa gửi nghiệm thu thì không đổi");
    await expect(act(dev, id, "start", 1), 200);
    await expect(act(dev, id, "submit", 2), 200);
    await expect(upload(pm, id, "phu-luc.pdf"), 201);
    assert.equal(await version(), 3, "tài liệu không phải bằng chứng thì không đổi");
    // Thay tệp chạy trước, nghiệm thu xếp hàng sau với version đã xem.
    const [up, ok] = await queuedOnAudit(
      db,
      org.companyId,
      () => upload(dev, id, "c.pdf", doc!.id.toUpperCase()).then((r) => r.status),
      () => act(rev, id, "accept", 3).then((r) => r.status),
    );
    assert.deepEqual([outcome(up), outcome(ok)], [201, 409]);
    assert.equal(await version(), 4);
    assert.equal(
      (await listHistory(db.app, await actor(rev), id, PAGE)).items[0]!.action,
      "evidence_replace",
    );
    await expect(act(rev, id, "accept", 4), 200);
  });

  test("tải phiên bản mới × đổi việc cùng lúc: khoá dòng việc trước audit, cả hai xong", async () => {
    const id = await newTask();
    await expect(upload(dev, id, "a.pdf"), 201);
    const [doc] = await docs(dev, id);
    const [up, edit] = await queuedOnAudit(
      db,
      org.companyId,
      () => upload(dev, id, "b.pdf", doc!.id).then((r) => r.status),
      () =>
        post(pm, work.postTaskUpdate, `tasks/${id}/update`, { version: 1, priority: 1 }).then(
          (r) => r.status,
        ),
    );
    assert.deepEqual([outcome(up), outcome(edit)], [201, 200]);
  });
});
