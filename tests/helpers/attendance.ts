// Dàn cảnh chung cho test chính sách, huỷ nghỉ, làm thêm, cảnh báo nghỉ: hai công ty, các vai trò đã đăng nhập, gọi route thật.
import assert from "node:assert/strict";
import { loadActor } from "../../lib/authz/load.ts";
import type { ActorContext, Role, ScopeType } from "../../lib/authz/index.ts";
import { withTx } from "../../lib/db/index.ts";
import { assignEmployment } from "../../lib/org/index.ts";
import { freshDb } from "./db.ts";
import { cookieFrom, loginThrough, req, seedCompany, seedUser } from "./fixtures.ts";

export type Handler = (r: Request) => Promise<Response>;
export interface Session {
  cookie: string;
  csrf: string;
  employeeId: string;
  userId: string;
}
export interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- thân JSON tuỳ route, test tự kiểm từng trường
  body: any;
}

export async function attendanceWorld() {
  const db = await freshDb();
  const org = await seedCompany();
  const other = await seedCompany("Công ty khác");
  const self = { role: "employee" as const, scopeType: "self" as const };
  const mk = async (
    companyId: string,
    deptId: string,
    grants: { role: Role; scopeType: ScopeType; scopeId?: string }[],
  ): Promise<Session> => {
    const u = await seedUser(companyId, { grants: [self, ...grants] });
    await withTx((tx) =>
      assignEmployment(tx, { userId: null }, companyId, u.employeeId!, {
        departmentId: deptId,
        validFrom: "2026-01-01",
      }),
    );
    const r = await loginThrough(u.email);
    assert.equal(r.status, 200);
    const { csrf_token: csrf } = (await r.json()) as { csrf_token: string };
    return { cookie: cookieFrom(r), csrf, employeeId: u.employeeId!, userId: u.userId };
  };
  const emp = await mk(org.companyId, org.subDeptId, []);
  const colleague = await mk(org.companyId, org.deptId, []);
  const outsider = await mk(org.companyId, org.otherDeptId, []);
  const lead = await mk(org.companyId, org.deptId, [
    { role: "team_lead", scopeType: "department", scopeId: org.deptId },
  ]);
  const hr = await mk(org.companyId, org.otherDeptId, [{ role: "hr", scopeType: "company" }]);
  const hrOther = await mk(other.companyId, other.deptId, [{ role: "hr", scopeType: "company" }]);

  const send = async (
    h: Handler,
    method: string,
    url: string,
    s: Session,
    body?: unknown,
  ): Promise<Reply> => {
    const r = await h(req(method, `/api/app${url}`, { cookie: s.cookie, csrf: s.csrf, body }));
    return { status: r.status, body: await r.json() };
  };
  return {
    db,
    /** Thêm người của công ty chính (phòng Hành chính) đã đăng nhập. */
    member: (grants: { role: Role; scopeType: ScopeType; scopeId?: string }[]) =>
      mk(org.companyId, org.otherDeptId, grants),
    org,
    other,
    emp,
    colleague,
    outsider,
    lead,
    hr,
    hrOther,
    actor: async (s: Session): Promise<ActorContext> => (await loadActor(db.app, s.userId))!,
    post: (h: Handler, url: string, s: Session, body: unknown = {}) => send(h, "POST", url, s, body),
    get: (h: Handler, url: string, s: Session) => send(h, "GET", url, s),
    lockedPeriod: (start: string, end: string) =>
      db.admin.query(
        `INSERT INTO attendance_period (company_id, code, start_date, end_date, status, locked_at)
         VALUES ($1, $2::text, $2::text::date, $3, 'locked', now())`,
        [org.companyId, start, end],
      ),
  };
}
export type World = Awaited<ReturnType<typeof attendanceWorld>>;

export const expectError = (r: Reply, status: number, code: string) =>
  assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(r.body));
