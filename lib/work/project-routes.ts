// Route dự án (F-007/F-008): GET|POST /api/app/projects, POST /projects/:id/{update,manager,members,work-packages,milestones,baselines},
// POST /projects/:id/members/:employeeId/remove, GET /projects/:id/progress, POST /milestones/:id/update,
// POST /baselines/:id/:decision. Quyền kiểm trong lib/work (projectAccess): ngoài dự án → 404, đọc được mà không quản lý → 403.
import { getPool, withTx } from "../db/index.ts";
import { json, readJson, withActor, type GuardOptions } from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { parsePage } from "../nen/pagination.ts";
import { localDate } from "../nen/time.ts";
import { t } from "../i18n/index.ts";
import {
  addWorkPackage,
  createMilestone,
  removeMember,
  replaceProjectManager,
  updateMilestone,
  updateProject,
} from "./plan.ts";
import { decideBaseline, projectProgress, proposeBaseline } from "./progress.ts";
import { listProjects } from "./project-read.ts";
import { pathId } from "./path.ts";
import {
  BaselineBody,
  BaselineDecisionBody,
  MemberBody,
  MilestoneBody,
  MilestoneUpdateBody,
  ProjectCreateBody,
  ProjectManagerBody,
  ProjectUpdateBody,
  WorkPackageBody,
} from "./schemas.ts";
import { addMember, createProject, requireProjectRead } from "./tasks.ts";

const IDEMPOTENT: GuardOptions = { idempotent: true }; // ARC-INT-001, BE-API-008

export const getProjects = withActor(async (ctx) =>
  json(await listProjects(getPool(), ctx.actor, parsePage(new URL(ctx.req.url).searchParams))),
);

export const postProject = withActor(async (ctx) => {
  const b = ProjectCreateBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    createProject(tx, ctx.actor, {
      code: b.code,
      name: b.name,
      managerEmployeeId: b.manager_employee_id,
      startDate: b.start_date,
      dueDate: b.due_date,
    }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postProjectUpdate = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = ProjectUpdateBody.parse(await readJson(ctx.req));
  const version = await withTx((tx) =>
    updateProject(
      tx,
      ctx.actor,
      id,
      b.version,
      {
        name: b.name,
        managerEmployeeId: b.manager_employee_id,
        startDate: b.start_date ?? null,
        dueDate: b.due_date ?? null,
        status: b.status,
      },
      b.reason,
    ),
  );
  return json({ id, version });
}, IDEMPOTENT);

/** Đổi quản lý dự án khi quản lý hiện tại đã nghỉ việc (S-WK-86). */
export const postProjectManager = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = ProjectManagerBody.parse(await readJson(ctx.req));
  const version = await withTx((tx) =>
    replaceProjectManager(tx, ctx.actor, id, {
      managerEmployeeId: b.manager_employee_id,
      version: b.version,
      reason: b.reason,
    }),
  );
  return json({ id, version });
}, IDEMPOTENT);

export const postMember = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = MemberBody.parse(await readJson(ctx.req));
  await withTx((tx) => addMember(tx, ctx.actor, id, b.employee_id));
  return json({ ok: true });
}, IDEMPOTENT);

export const postMemberRemove = withActor(async (ctx) => {
  const id = pathId(ctx.req, 3);
  const employeeId = pathId(ctx.req, 1);
  await withTx((tx) => removeMember(tx, ctx.actor, id, employeeId));
  return json({ ok: true });
}, IDEMPOTENT);

export const postWorkPackage = withActor(async (ctx) => {
  const projectId = pathId(ctx.req, 1);
  const b = WorkPackageBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    addWorkPackage(tx, ctx.actor, projectId, { code: b.code, name: b.name, parentId: b.parent_id }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postMilestone = withActor(async (ctx) => {
  const projectId = pathId(ctx.req, 1);
  const b = MilestoneBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) =>
    createMilestone(tx, ctx.actor, projectId, { name: b.name, dueDate: b.due_date }),
  );
  return json({ id }, 201);
}, IDEMPOTENT);

export const postMilestoneUpdate = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const b = MilestoneUpdateBody.parse(await readJson(ctx.req));
  const next = { name: b.name, dueDate: b.due_date, achieved: b.achieved };
  const version = await withTx((tx) => updateMilestone(tx, ctx.actor, id, b.version, next, b.reason));
  return json({ id, version });
}, IDEMPOTENT);

export const getProgress = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  await requireProjectRead(getPool(), ctx.actor, id);
  const p = await projectProgress(getPool(), id, localDate(new Date()));
  return json({
    baseline_version: p.baselineVersion,
    planned_pct: p.plannedPct,
    reported_pct: p.reportedPct,
    accepted_pct: p.acceptedPct,
    tasks_outside_baseline: p.tasksOutside,
    leaves: p.leaves.map((l) => ({
      work_package_id: l.workPackageId,
      weight: l.weight,
      planned_ratio: l.planned,
      reported_ratio: l.reported,
      accepted_ratio: l.accepted,
    })),
  });
});

export const postBaseline = withActor(async (ctx) => {
  const projectId = pathId(ctx.req, 1);
  const b = BaselineBody.parse(await readJson(ctx.req));
  const id = await withTx((tx) => proposeBaseline(tx, ctx.actor, projectId, b.weights, b.reason));
  return json({ id }, 201);
}, IDEMPOTENT);

export const postBaselineDecision = withActor(async (ctx) => {
  const id = pathId(ctx.req, 1);
  const decision = new URL(ctx.req.url).pathname.split("/").pop();
  if (decision !== "approve" && decision !== "reject")
    throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  const b = BaselineDecisionBody.parse(await readJson(ctx.req));
  await withTx((tx) => decideBaseline(tx, ctx.actor, id, decision, b.note));
  return json({ ok: true });
}, IDEMPOTENT);
