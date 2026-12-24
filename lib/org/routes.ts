// Route quản lý tổ chức (F-001): chi nhánh, phòng ban (tạo, chuyển), địa điểm, nhân viên (tạo kèm phân công đầu tiên, phân công
// tiếp). Quyền kiểm ở đây bằng authorize()/requireOn() với chi nhánh/phòng ban cụ thể — `./index.ts` không tự kiểm (`check:lib-writes`).
import { z } from "zod";
import { requireOn } from "../attendance/scope.ts";
import { lockEmployees } from "../attendance/shifts.ts";
import { lockSysadminChanges, noticeOutdatedGrants } from "../authz/grants.ts";
import { withTx, type Queryable } from "../db/index.ts";
import { authorize, json, readJson, withActor, type ActorRequestContext } from "../http/index.ts";
import { AppError } from "../nen/app-error.ts";
import { kb } from "../nen/units.ts";
import { t } from "../i18n/index.ts";
import { dateField } from "../nen/date-field.ts";
import { departmentResource, employeeIdByCode, employeeScope } from "./directory.ts";
import {
  type Actor,
  assignEmployment,
  cancelAssignment,
  createBranch,
  createDepartment,
  createEmployee,
  createWorksite,
  lockDepartmentTree,
  moveDepartment,
  requireActiveDepartment,
  updateBranch,
  updateDepartment,
  updateEmployee,
  updateWorksite,
} from "./index.ts";
import { parseUuid, uuidField } from "../nen/uuid.ts";

const requiredText = (max: number, missing: string) =>
  z.string({ error: missing }).trim().min(1, missing).max(max, t("validation.admin.tooLong", { max }));
const optionalText = (max: number) =>
  z
    .string({ error: t("validation.admin.text") })
    .trim()
    .max(max, t("validation.admin.tooLong", { max }))
    .nullish()
    .transform((v) => (v === undefined || v === "" ? null : v));
const code = requiredText(50, t("validation.admin.code"));
const name = requiredText(200, t("validation.admin.name"));
const date = dateField(t("validation.admin.date"));
const id = (error: string) => uuidField(error);

/** Độ thập phân: biểu mẫu gửi chuỗi ("21.0285" hoặc "21,0285"), client khác gửi số. Bỏ trống = không có toạ độ (không phải 0). */
const degrees = (max: number) => {
  const error = t("validation.admin.degrees", { max });
  return z
    .union([z.number({ error }), z.string({ error }).regex(/^\s*-?\d{1,3}([.,]\d{1,15})?\s*$/, error)], {
      error,
    })
    .transform((v) => (typeof v === "number" ? v : Number(v.trim().replace(",", "."))))
    .refine((v) => Math.abs(v) <= max, error)
    .nullish();
};

export const BranchBody = z.object({ code, name });
export const DepartmentBody = z
  .object({
    code,
    name,
    /** Phòng ban cha; có → chi nhánh lấy theo cha. */
    parent_id: id(t("validation.admin.department")).nullish(),
    branch_id: id(t("validation.admin.branch")).nullish(),
  })
  .refine((v) => Boolean(v.parent_id) || Boolean(v.branch_id), {
    path: ["branch_id"],
    message: t("validation.admin.branchOrParent"),
  });
export const DepartmentMoveBody = z.object({
  /** null = đưa lên cấp cao nhất của chi nhánh. */
  parent_id: id(t("validation.admin.department")).nullable(),
  /** Phòng ban cha mà người dùng đang thấy; đã đổi → 409, không ghi đè lần chuyển của người khác. */
  expected_parent_id: id(t("validation.admin.department")).nullable(),
});
/** Sửa chi nhánh, phòng ban. Mã không đổi được nên gửi kèm mã là lỗi. */
export const UnitUpdateBody = z.strictObject({
  name,
  /** false = ngừng dùng: ẩn khỏi ô chọn, giữ trong lịch sử. */
  active: z.boolean({ error: t("validation.admin.active") }),
  /** Phiên bản màn hình đang thấy; đã đổi → 409. */
  version: z.int({ error: t("validation.admin.version") }).positive(t("validation.admin.version")),
});
const place = {
  branch_id: id(t("validation.admin.branch")).nullish(),
  address: optionalText(500),
  lat: degrees(90),
  lng: degrees(180),
  radius_m: z
    .number({ error: t("validation.admin.radius") })
    .int(t("validation.admin.radius"))
    .min(1, t("validation.admin.radius"))
    .max(100_000, t("validation.admin.radius"))
    .nullish(),
};
type Coordinates = { lat?: number | null; lng?: number | null };
const hasLat = (v: Coordinates) => (v.lat ?? null) !== null || (v.lng ?? null) === null;
const hasLng = (v: Coordinates) => (v.lng ?? null) !== null || (v.lat ?? null) === null;
export const WorksiteBody = z
  .object({
    code,
    name,
    ...place,
  })
  .refine(hasLat, { path: ["lat"], message: t("validation.admin.latLng") })
  .refine(hasLng, { path: ["lng"], message: t("validation.admin.latLng") });
export const WorksiteUpdateBody = UnitUpdateBody.extend(place)
  .refine(hasLat, { path: ["lat"], message: t("validation.admin.latLng") })
  .refine(hasLng, { path: ["lng"], message: t("validation.admin.latLng") });
const placement = {
  department_id: id(t("validation.admin.department")),
  title: optionalText(200),
  manager_code: optionalText(50),
};
const contact = {
  full_name: requiredText(200, t("validation.admin.fullName")),
  work_email: z
    .email({ error: t("validation.admin.email") })
    .max(254, t("validation.admin.tooLong", { max: 254 }))
    .nullish(),
  phone: optionalText(30),
};
export const EmployeeBody = z.object({
  code,
  ...contact,
  /** Ngày vào làm, cũng là ngày hiệu lực của phân công đầu tiên. */
  hired_on: date,
  ...placement,
});
export const EmployeeUpdateBody = z.strictObject({
  ...contact,
  hired_on: date.nullable(),
  /** Phiên bản hồ sơ màn hình đang thấy; đã đổi → 409. */
  version: z.int({ error: t("validation.admin.version") }).positive(t("validation.admin.version")),
});
export const AssignmentBody = z.object({
  ...placement,
  valid_from: date,
  /** Phân công đang mở mà người dùng đang thấy (null = chưa có); đã đổi → 409. */
  current_id: id(t("validation.admin.assignment")).nullable(),
});

export const AssignmentCancelBody = z.strictObject({
  /** Phân công người dùng đang thấy; đã đổi → 409. */
  current_id: id(t("validation.admin.assignment")),
  reason: requiredText(500, t("validation.admin.reason")),
});

const actorOf = (ctx: ActorRequestContext): Actor => ({
  userId: ctx.actor.userId,
  requestId: ctx.requestId,
});
const conflict = () => new AppError("VERSION_CONFLICT", 409, t("err.org.duLieuDaDoi"));

/** `/…/:id/<hành động>` → id; không phải uuid → 404. */
function idFromPath(req: Request): string {
  const v = parseUuid(new URL(req.url).pathname.split("/").at(-2));
  if (v === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
  return v;
}

export const postBranch = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    await authorize(ctx, "org.manage", { companyId }, { type: "branch" });
    const body = BranchBody.parse(await readJson(ctx.req, kb(4)));
    return json({ id: await withTx((tx) => createBranch(tx, actorOf(ctx), companyId, body)) }, 201);
  },
  { idempotent: true },
);

export const postDepartment = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const body = DepartmentBody.parse(await readJson(ctx.req, kb(4)));
    const newId = await withTx(async (tx) => {
      await lockDepartmentTree(tx, companyId);
      const parent = body.parent_id ? await departmentResource(tx, companyId, body.parent_id) : null;
      const branchId = parent?.branchId ?? body.branch_id!;
      await requireOn(tx, ctx.actor, "org.manage", parent ?? { companyId, branchId }, {
        type: "department",
        id: body.parent_id ?? branchId,
      });
      if (body.branch_id && body.branch_id !== branchId)
        throw new AppError("BRANCH_MISMATCH", 422, t("err.org.khacChiNhanh"));
      return createDepartment(tx, actorOf(ctx), companyId, {
        code: body.code,
        name: body.name,
        branchId,
        parentId: body.parent_id ?? null,
      });
    });
    return json({ id: newId }, 201);
  },
  { idempotent: true },
);

/** Chuyển phòng ban: cần quyền trên phòng ban đó VÀ trên nơi đến; chỉ trong cùng chi nhánh (phạm vi chi nhánh giữ nghĩa). */
export const postDepartmentMove = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const departmentId = idFromPath(ctx.req);
    const body = DepartmentMoveBody.parse(await readJson(ctx.req, kb(4)));
    await withTx(async (tx) => {
      await lockDepartmentTree(tx, companyId);
      const { rows } = await tx.query<{ parent_id: string | null; branch_id: string }>(
        "SELECT parent_id, branch_id FROM department WHERE company_id = $1 AND id = $2",
        [companyId, departmentId],
      );
      const cur = rows[0];
      if (!cur) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayPhongBan"));
      const object = { type: "department", id: departmentId };
      await requireOn(
        tx,
        ctx.actor,
        "org.manage",
        { companyId, branchId: cur.branch_id, departmentId },
        object,
      );
      const to = body.parent_id ? await departmentResource(tx, companyId, body.parent_id) : null;
      await requireOn(tx, ctx.actor, "org.manage", to ?? { companyId, branchId: cur.branch_id }, object);
      if (cur.parent_id !== body.expected_parent_id) throw conflict();
      if (to && to.branchId !== cur.branch_id)
        throw new AppError("BRANCH_MISMATCH", 422, t("err.org.khacChiNhanh"));
      await moveDepartment(tx, actorOf(ctx), companyId, departmentId, body.parent_id);
    });
    return json({ ok: true });
  },
  { idempotent: true },
);

export const postWorksite = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const b = WorksiteBody.parse(await readJson(ctx.req, kb(4)));
    await authorize(ctx, "org.manage", { companyId, branchId: b.branch_id ?? null }, { type: "worksite" });
    const newId = await withTx((tx) =>
      createWorksite(tx, actorOf(ctx), companyId, {
        code: b.code,
        name: b.name,
        branchId: b.branch_id ?? null,
        address: b.address,
        lat: b.lat ?? null,
        lng: b.lng ?? null,
        radiusM: b.radius_m ?? null,
      }),
    );
    return json({ id: newId }, 201);
  },
  { idempotent: true },
);

export const postBranchUpdate = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const branchId = idFromPath(ctx.req);
    await authorize(ctx, "org.manage", { companyId }, { type: "branch", id: branchId });
    const b = UnitUpdateBody.parse(await readJson(ctx.req, kb(4)));
    await withTx((tx) =>
      updateBranch(tx, actorOf(ctx), companyId, branchId, b.version, { name: b.name, active: b.active }),
    );
    return json({ ok: true });
  },
  { idempotent: true },
);

/** Quyền như lúc tạo: tại phòng ban cha, hoặc tại chi nhánh khi ở cấp cao nhất — người chỉ có quyền trong phòng ban không tự ngừng nó. */
export const postDepartmentUpdate = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const departmentId = idFromPath(ctx.req);
    const b = UnitUpdateBody.parse(await readJson(ctx.req, kb(4)));
    await withTx(async (tx) => {
      await lockDepartmentTree(tx, companyId);
      const { rows } = await tx.query<{ parent_id: string | null; branch_id: string }>(
        "SELECT parent_id, branch_id FROM department WHERE company_id = $1 AND id = $2",
        [companyId, departmentId],
      );
      const cur = rows[0];
      if (!cur) throw new AppError("NOT_FOUND", 404, t("err.org.khongTimThayPhongBan"));
      await requireOn(
        tx,
        ctx.actor,
        "org.manage",
        { companyId, branchId: cur.branch_id, departmentId: cur.parent_id },
        { type: "department", id: departmentId },
      );
      await updateDepartment(tx, actorOf(ctx), companyId, departmentId, b.version, {
        name: b.name,
        active: b.active,
      });
    });
    return json({ ok: true });
  },
  { idempotent: true },
);

/** Quyền tại chi nhánh hiện tại VÀ chi nhánh mới của địa điểm. */
export const postWorksiteUpdate = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const worksiteId = idFromPath(ctx.req);
    const b = WorksiteUpdateBody.parse(await readJson(ctx.req, kb(4)));
    const branchId = b.branch_id ?? null;
    await withTx(async (tx) => {
      const allowed = (at: string | null) =>
        requireOn(
          tx,
          ctx.actor,
          "org.manage",
          { companyId, branchId: at },
          { type: "worksite", id: worksiteId },
        );
      await updateWorksite(
        tx,
        actorOf(ctx),
        companyId,
        worksiteId,
        b.version,
        {
          name: b.name,
          active: b.active,
          branch_id: branchId,
          address: b.address,
          lat: b.lat ?? null,
          lng: b.lng ?? null,
          radius_m: b.radius_m ?? null,
        },
        async (current) => {
          await allowed(current);
          await allowed(branchId);
        },
      );
    });
    return json({ ok: true });
  },
  { idempotent: true },
);

const managerOf = (tx: Queryable, companyId: string, managerCode: string | null) =>
  managerCode === null ? Promise.resolve(null) : employeeIdByCode(tx, companyId, managerCode);

/** Tạo nhân viên luôn kèm phân công đầu tiên: hồ sơ không phòng ban sẽ nằm ngoài phạm vi của HR chi nhánh. */
export const postEmployee = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const b = EmployeeBody.parse(await readJson(ctx.req, kb(8)));
    const newId = await withTx(async (tx) => {
      const to = await departmentResource(tx, companyId, b.department_id);
      await requireOn(tx, ctx.actor, "employee.manage", to, { type: "department", id: b.department_id });
      const managerEmployeeId = await managerOf(tx, companyId, b.manager_code);
      // Khoá người quản lý trước audit của createEmployee: khoá ngoại của phân công sau đó mới xin dòng này là khoá chéo với đổi
      // phân công/tạo tài khoản của chính người quản lý.
      if (managerEmployeeId !== null)
        await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR KEY SHARE", [
          companyId,
          managerEmployeeId,
        ]);
      // Dòng phòng ban cũng vậy: sửa phòng ban khoá nó trước rồi mới chờ audit.
      await requireActiveDepartment(tx, companyId, b.department_id);
      const employeeId = await createEmployee(tx, actorOf(ctx), companyId, {
        code: b.code,
        fullName: b.full_name,
        workEmail: b.work_email ?? null,
        phone: b.phone,
        hiredOn: b.hired_on,
      });
      await assignEmployment(tx, actorOf(ctx), companyId, employeeId, {
        departmentId: b.department_id,
        title: b.title,
        managerEmployeeId,
        validFrom: b.hired_on,
      });
      return employeeId;
    });
    return json({ id: newId }, 201);
  },
  { idempotent: true },
);

/** Phân công mới từ ngày hiệu lực: cần quyền trên nhân viên (nơi hiện tại), phòng ban đến VÀ phòng ban của bản sẽ đóng. */
export const postAssignment = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const employeeId = idFromPath(ctx.req);
    const b = AssignmentBody.parse(await readJson(ctx.req, kb(4)));
    const newId = await withTx(async (tx) => {
      // Khoá dòng nhân viên trước khi đọc phân công đang mở: hai HR cùng lưu thì người sau nhận 409, không đóng nhầm bản mới.
      await tx.query("SELECT 1 FROM employee WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE", [
        companyId,
        employeeId,
      ]);
      const object = { type: "employee", id: employeeId };
      await requireOn(
        tx,
        ctx.actor,
        "employee.manage",
        await employeeScope(tx, companyId, employeeId),
        object,
      );
      await requireOn(
        tx,
        ctx.actor,
        "employee.manage",
        await departmentResource(tx, companyId, b.department_id),
        object,
      );
      const open = await tx.query<{ id: string; department_id: string }>(
        "SELECT id, department_id FROM employment_history WHERE company_id = $1 AND employee_id = $2 AND valid_to IS NULL",
        [companyId, employeeId],
      );
      const cur = open.rows[0];
      // Bản đang mở có thể là lịch chuyển tương lai sang nơi khác: đóng nó là thao tác trên nơi đó.
      if (cur)
        await requireOn(
          tx,
          ctx.actor,
          "employee.manage",
          await departmentResource(tx, companyId, cur.department_id),
          object,
        );
      if ((cur?.id ?? null) !== b.current_id) throw conflict();
      const managerEmployeeId = await managerOf(tx, companyId, b.manager_code);
      if (managerEmployeeId === employeeId)
        throw new AppError("INVALID_REFERENCE", 422, t("err.org.tuQuanLyMinh"));
      const assigned = await assignEmployment(tx, actorOf(ctx), companyId, employeeId, {
        departmentId: b.department_id,
        title: b.title,
        managerEmployeeId,
        validFrom: b.valid_from,
      });
      if (cur && cur.department_id !== b.department_id) await noticeOutdatedGrants(tx, companyId, employeeId);
      return assigned;
    });
    return json({ id: newId }, 201);
  },
  { idempotent: true },
);

/** Huỷ phân công chưa tới ngày hiệu lực: quyền như lúc tạo (nhân viên ở nơi hiện tại, phòng ban sẽ bỏ và phòng ban mở lại). */
export const postAssignmentCancel = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const employeeId = parseUuid(new URL(ctx.req.url).pathname.split("/").at(-3));
    if (employeeId === null) throw new AppError("NOT_FOUND", 404, t("err.shared.khongTimThay"));
    const b = AssignmentCancelBody.parse(await readJson(ctx.req, kb(4)));
    await withTx(async (tx) => {
      const object = { type: "employee", id: employeeId };
      const { validFrom } = await cancelAssignment(
        tx,
        actorOf(ctx),
        companyId,
        employeeId,
        b.current_id,
        b.reason,
        async (departments) => {
          const at = [await employeeScope(tx, companyId, employeeId)];
          for (const d of departments) at.push(await departmentResource(tx, companyId, d));
          for (const r of at) await requireOn(tx, ctx.actor, "employee.manage", r, object);
        },
      );
      await noticeOutdatedGrants(tx, companyId, employeeId, validFrom);
    });
    return json({ ok: true });
  },
  { idempotent: true },
);

/** Sửa hồ sơ: quyền trên nhân viên (nơi hiện tại). Không tự sửa ngày vào làm của mình (tính phép, thâm niên). */
export const postEmployeeUpdate = withActor(
  async (ctx) => {
    const { companyId } = ctx.actor;
    const employeeId = idFromPath(ctx.req);
    const b = EmployeeUpdateBody.parse(await readJson(ctx.req, kb(8)));
    await withTx(async (tx) => {
      // Đổi họ tên ghi cả app_user, đổi ngày vào làm đọc ca: lấy khoá sysadmin rồi khoá chấm công TRƯỚC dòng nhân viên, đúng thứ tự
      // của tự xoá tài khoản và cho nghỉ việc (không khoá chéo) và của giao ca (ca đang ghi dở không lọt qua lần kiểm). Lấy vô điều
      // kiện: biết trường nào đổi thì phải đọc, mà đọc trước khi khoá là số liệu cũ.
      await lockSysadminChanges(tx, companyId);
      await lockEmployees(tx, [employeeId]);
      // Khoá trước khi xét phạm vi: phân công khoá cùng dòng nên phạm vi không đổi giữa lúc kiểm và lúc ghi.
      const { rows } = await tx.query<{ hired_on: string | null }>(
        "SELECT hired_on FROM employee WHERE company_id = $1 AND id = $2 FOR NO KEY UPDATE",
        [companyId, employeeId],
      );
      const scope = await employeeScope(tx, companyId, employeeId);
      await requireOn(tx, ctx.actor, "employee.manage", scope, { type: "employee", id: employeeId });
      if (employeeId === ctx.actor.employeeId && rows[0]!.hired_on !== b.hired_on)
        throw new AppError("SELF_APPROVAL", 409, t("err.org.khongTuSuaNgayVaoLam"));
      await updateEmployee(tx, actorOf(ctx), companyId, employeeId, b.version, {
        fullName: b.full_name,
        workEmail: b.work_email ?? null,
        phone: b.phone,
        hiredOn: b.hired_on,
      });
    });
    return json({ ok: true });
  },
  { idempotent: true },
);
