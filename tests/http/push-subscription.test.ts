// Bật/tắt Web Push (D-005): chỉ của chính mình, gắn phiên (đăng xuất là mất), chặn endpoint nội bộ, không bật trên máy dùng chung hay khi
// máy chủ chưa cấu hình khoá; mở lại ứng dụng không bao giờ tự bật hộ.
import assert from "node:assert/strict";
import { createECDH, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { loginHandler, logoutHandler } from "../../lib/identity/routes.ts";
import { MAX_SUBSCRIPTIONS } from "../../lib/notify/push.ts";
import { postPushSubscription, postPushUnsubscribe } from "../../lib/notify/routes.ts";
import { freshDb, type TestDb } from "../helpers/db.ts";
import { cookieFrom, PASSWORD, req, seedCompany, seedUser, setTestEnv } from "../helpers/fixtures.ts";

setTestEnv();

interface S {
  cookie: string;
  csrf: string;
}

describe("API đăng ký Web Push", () => {
  let db: TestDb;
  let a: { userId: string; email: string }, b: { userId: string; email: string };
  let sa: S, sb: S;

  const login = async (email: string, shared = false): Promise<S> => {
    const r = await loginHandler(
      req("POST", "/api/app/auth/login", { body: { email, password: PASSWORD, shared } }),
    );
    assert.equal(r.status, 200);
    return { cookie: cookieFrom(r), csrf: (await r.json()).csrf_token };
  };
  const browser = (endpoint = `https://push.example.com/${randomUUID()}`) => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    return {
      endpoint,
      expirationTime: null,
      keys: { p256dh: e.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") },
    };
  };
  const on = (s: S | null, body: unknown) =>
    postPushSubscription(
      req("POST", "/api/app/push-subscriptions", { cookie: s?.cookie, csrf: s?.csrf, body }),
    );
  const off = (s: S | null, endpoint: string) =>
    postPushUnsubscribe(
      req("POST", "/api/app/push-subscriptions/delete", {
        cookie: s?.cookie,
        csrf: s?.csrf,
        body: { endpoint },
      }),
    );
  const owners = async () =>
    (
      await db.admin.query<{ user_id: string }>("SELECT user_id FROM push_subscription ORDER BY created_at")
    ).rows.map((r) => r.user_id);
  const code = async (r: Response) => [r.status, (await r.json()).code];

  before(async () => {
    db = await freshDb();
    const { companyId } = await seedCompany();
    a = await seedUser(companyId);
    b = await seedUser(companyId);
    sa = await login(a.email);
    sb = await login(b.email);
  });
  after(async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    await db.close();
  });
  beforeEach(async () => {
    const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
    process.env.VAPID_PUBLIC_KEY = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x!, "base64url"),
      Buffer.from(jwk.y!, "base64url"),
    ]).toString("base64url");
    process.env.VAPID_PRIVATE_KEY = jwk.d;
    await db.admin.query("DELETE FROM push_subscription");
    await db.admin.query("DELETE FROM api_rate_window"); // mỗi ca một hạn mức
  });

  test("api1-bola: POST /api/app/push-subscriptions, POST /api/app/push-subscriptions/delete chỉ đụng đăng ký của mình; chưa đăng nhập → 401", async () => {
    const s = browser();
    assert.equal((await on(null, s)).status, 401);
    assert.equal((await off(null, s.endpoint)).status, 401);
    const r = await on(sa, s);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { subscribed: true });
    assert.deepEqual(await owners(), [a.userId]);
    // Người khác tắt hộ: 200 như không có gì, đăng ký vẫn còn.
    assert.equal((await off(sb, s.endpoint)).status, 200);
    assert.deepEqual(await owners(), [a.userId]);
    assert.equal((await off(sa, s.endpoint)).status, 200);
    assert.deepEqual(await owners(), []);
    const audit = await db.admin.query(
      "SELECT action, actor_user_id, before, after FROM audit_event WHERE object_type = 'push_subscription' ORDER BY occurred_at",
    );
    assert.deepEqual(
      audit.rows.map((x) => [x.action, x.actor_user_id]),
      [
        ["push.subscribe", a.userId],
        ["push.unsubscribe", a.userId],
      ],
    );
    assert.ok(!JSON.stringify(audit.rows).includes(new URL(s.endpoint).host), "audit không chép endpoint");
  });

  test("endpoint nội bộ/không https, khoá hỏng → 422 và không lưu; thân thiếu trường → 400", async () => {
    for (const endpoint of [
      "http://push.example.com/x",
      "https://127.0.0.1/x",
      "https://169.254.169.254/latest",
      "https://db.internal/x",
      "https://localhost/x",
      "HTTPS://push.example.com/a",
      " https://push.example.com/a",
      "https:push.example.com/a",
    ])
      assert.deepEqual(await code(await on(sa, browser(endpoint))), [422, "VALIDATION"], endpoint);
    const s = browser();
    assert.equal((await on(sa, { ...s, keys: { ...s.keys, p256dh: "A".repeat(87) } })).status, 422);
    assert.equal((await on(sa, { endpoint: s.endpoint })).status, 400);
    assert.deepEqual(await owners(), []);
  });

  test("S-PWA-09: đăng xuất → đăng ký của phiên đó mất, phiên khác còn", async () => {
    const other = await login(a.email);
    await on(sa, browser());
    await on(other, browser());
    assert.equal((await owners()).length, 2);
    const r = await logoutHandler(
      req("POST", "/api/app/auth/logout", { cookie: other.cookie, csrf: other.csrf, body: {} }),
    );
    assert.equal(r.status, 200);
    assert.equal((await owners()).length, 1);
  });

  test("S-PWA-09: bấm Đăng xuất khi phiên đã hết hạn trượt → vẫn 401 nhưng đăng ký mất; thiếu mã CSRF thì không đụng tới phiên", async () => {
    const s = await login(a.email);
    await on(s, browser());
    await db.admin.query(
      "UPDATE session SET idle_expires_at = now() - interval '1 minute' WHERE id IN (SELECT session_id FROM push_subscription)",
    );
    const out = (csrf?: string) =>
      logoutHandler(req("POST", "/api/app/auth/logout", { cookie: s.cookie, csrf, body: {} }));
    assert.equal((await out()).status, 401);
    assert.equal((await owners()).length, 1);
    assert.equal((await out(s.csrf)).status, 401);
    assert.deepEqual(await owners(), []);
    const { rows } = await db.admin.query(
      "SELECT actor_user_id FROM audit_event WHERE action = 'auth.logout' ORDER BY occurred_at DESC LIMIT 1",
    );
    assert.equal(rows[0]?.actor_user_id, a.userId);
    assert.equal((await out(s.csrf)).status, 401, "bấm lần nữa không lỗi");
  });

  test("mở lại ứng dụng (refresh): của mình → chuyển sang phiên mới; chưa có → không tự bật; của người trước → gỡ", async () => {
    const s = browser();
    assert.deepEqual(await (await on(sa, { ...s, refresh: true })).json(), { subscribed: false });
    assert.deepEqual(await owners(), []);
    await on(sa, s);
    const again = await login(a.email);
    assert.deepEqual(await (await on(again, { ...s, refresh: true })).json(), { subscribed: true });
    const { rows } = await db.admin.query(
      "SELECT s.id FROM push_subscription p JOIN session s ON s.id = p.session_id WHERE s.user_id = $1 ORDER BY s.created_at DESC",
      [a.userId],
    );
    assert.equal(rows.length, 1);
    await logoutHandler(
      req("POST", "/api/app/auth/logout", { cookie: again.cookie, csrf: again.csrf, body: {} }),
    );
    assert.deepEqual(await owners(), [], "đăng ký đi theo phiên mới");
    await on(sa, s);
    assert.deepEqual(await (await on(sb, { ...s, refresh: true })).json(), { subscribed: false });
    assert.deepEqual(await owners(), [], "người trước không còn nhận trên máy này");
  });

  test("người khác bấm bật trên cùng trình duyệt → chuyển hẳn sang người đó", async () => {
    const s = browser();
    await on(sa, s);
    assert.equal((await on(sb, s)).status, 200);
    assert.deepEqual(await owners(), [b.userId]);
  });

  test("máy dùng chung và máy chủ chưa cấu hình → 409, refresh thì gỡ", async () => {
    const shared = await login(a.email, true);
    const s = browser();
    assert.deepEqual(await code(await on(shared, s)), [409, "SHARED_DEVICE"]);
    await on(sa, s);
    assert.deepEqual(await (await on(shared, { ...s, refresh: true })).json(), { subscribed: false });
    assert.deepEqual(await owners(), []);
    // Người trước là người khác: đăng ký của họ trên máy này cũng phải gỡ.
    await on(sb, s);
    assert.deepEqual(await (await on(shared, { ...s, refresh: true })).json(), { subscribed: false });
    assert.deepEqual(await owners(), []);
    await on(sb, s);
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    assert.deepEqual(await code(await on(sa, s)), [409, "PUSH_DISABLED"]);
    assert.deepEqual(await (await on(sa, { ...s, refresh: true })).json(), { subscribed: false });
    assert.deepEqual(await owners(), []);
  });

  test("quá số trình duyệt tối đa → bỏ cái cũ nhất", async () => {
    const all = Array.from({ length: MAX_SUBSCRIPTIONS + 1 }, () => browser());
    for (const s of all) assert.equal((await on(sa, s)).status, 200);
    const { rows } = await db.admin.query("SELECT endpoint FROM push_subscription");
    assert.equal(rows.length, MAX_SUBSCRIPTIONS);
    assert.ok(!rows.some((r) => r.endpoint === all[0]!.endpoint));
  });
});
