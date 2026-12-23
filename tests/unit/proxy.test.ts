import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";
import { NextRequest } from "next/server";
import { config, proxy, securityHeaders } from "../../proxy.ts";
import { setTestEnv } from "../helpers/fixtures.ts";

// Bộ khớp matcher của chính Next. Nạp bằng require: khai báo kiểu của mô-đun này trỏ tới kiểu Next không còn xuất (tsc đỏ).
const { unstable_doesMiddlewareMatch } = createRequire(import.meta.url)(
  "next/experimental/testing/server",
) as { unstable_doesMiddlewareMatch: (o: { config: unknown; url: string; nextConfig: object }) => boolean };

setTestEnv(); // proxy đọc APP_ORIGIN qua module env (thiếu = lỗi cấu hình, không im lặng)

describe("proxy: header bảo mật + chuyển hướng /app", () => {
  test("CSP có nonce, không unsafe-inline cho script, chặn nhúng khung; HSTS chỉ khi https", () => {
    const h = securityHeaders("abc", { dev: false, https: true });
    assert.match(h["content-security-policy"]!, /script-src 'self' 'nonce-abc' 'strict-dynamic'(;|$)/);
    assert.match(h["content-security-policy"]!, /frame-ancestors 'none'/);
    assert.match(h["content-security-policy"]!, /object-src 'none'/);
    assert.match(h["content-security-policy"]!, /base-uri 'none'(;|$)/);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(h["content-security-policy"]!));
    // ZAP 10055: style cũng không 'unsafe-inline' — <style> của Next mang nonce.
    assert.match(h["content-security-policy"]!, /style-src 'self' 'nonce-abc'(;|$)/);
    assert.ok(!/unsafe-inline/.test(h["content-security-policy"]!));
    assert.equal(h["x-content-type-options"], "nosniff");
    assert.ok(h["strict-transport-security"]);
    assert.equal(securityHeaders("x", { dev: false, https: false })["strict-transport-security"], undefined);
    assert.match(
      securityHeaders("x", { dev: true, https: false })["content-security-policy"]!,
      /'unsafe-eval'/,
    );
  });

  test("/app chưa có cookie phiên → chuyển /app/login; /app/login và trang công khai đi tiếp kèm header", () => {
    const r = proxy(new NextRequest("http://xc.test/app/today?x=1"));
    assert.equal(r.status, 307);
    assert.equal(r.headers.get("location"), "http://xc.test/app/login");
    const login = proxy(new NextRequest("http://xc.test/app/login"));
    assert.equal(login.status, 200);
    assert.match(login.headers.get("content-security-policy") ?? "", /nonce-/);
    const withCookie = proxy(
      new NextRequest("http://xc.test/app/today", { headers: { cookie: "xc_session=abc" } }),
    );
    assert.equal(withCookie.status, 200);
    const pub = proxy(new NextRequest("http://xc.test/dich-vu"));
    assert.equal(pub.headers.get("x-frame-options"), "DENY");
  });

  test("trang ngoại tuyến tĩnh: script chỉ từ tệp cùng nguồn, không inline; đường dẫn khác vẫn đòi nonce", () => {
    const csp = (p: string) =>
      proxy(new NextRequest(`http://xc.test${p}`)).headers.get("content-security-policy") ?? "";
    assert.match(csp("/offline.html"), /(^|; )script-src 'self'(;|$)/);
    assert.match(csp("/offline.html"), /default-src 'self'/);
    for (const p of ["/offline.html/x", "/offline", "/dich-vu"]) assert.match(csp(p), /strict-dynamic/, p);
  });

  test("HTML /app/* (kể cả chuyển hướng đăng nhập) là private, no-store; trang công khai không bị ép", () => {
    const withCookie = proxy(
      new NextRequest("http://xc.test/app/today", { headers: { cookie: "xc_session=abc" } }),
    );
    assert.equal(withCookie.headers.get("cache-control"), "private, no-store");
    assert.equal(
      proxy(new NextRequest("http://xc.test/app/today")).headers.get("cache-control"),
      "private, no-store",
    );
    assert.equal(
      proxy(new NextRequest("http://xc.test/app/login")).headers.get("cache-control"),
      "private, no-store",
    );
    assert.equal(proxy(new NextRequest("http://xc.test/dich-vu")).headers.get("cache-control"), null);
  });
});

describe("proxy: so khớp theo ĐOẠN đường dẫn, không theo tiền tố (bao-mat-4)", () => {
  test("trang công khai /app-…, /application-… không bị chuyển tới đăng nhập, không bị ép no-store", () => {
    for (const p of ["/app-cham-cong", "/application-dien", "/apple", "/.well-known/security.txt"]) {
      const r = proxy(new NextRequest(`http://xc.test${p}`));
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("cache-control"), null, p);
      assert.equal(r.headers.get("x-frame-options"), "DENY", p);
    }
    for (const p of ["/app", "/app/", "/app/today"])
      assert.equal(proxy(new NextRequest(`http://xc.test${p}`)).status, 307, p);
  });

  test("matcher: trang trùng tiền tố api/sw.js/… vẫn qua proxy; API và tài nguyên tĩnh thì không", () => {
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url, nextConfig: {} });
    for (const p of ["/", "/dich-vu", "/api-gateway", "/apiary", "/app/today", "/favicon.icon", "/sw.jsx"])
      assert.equal(matches(p), true, p);
    for (const p of [
      "/api",
      "/api/public/inquiries",
      "/_next/static/a.js",
      "/_next/image",
      "/favicon.ico",
      "/icons/icon-192.png",
      "/sw.js",
      "/manifest.webmanifest",
    ])
      assert.equal(matches(p), false, p);
  });
});

describe("next.config: CSP cho /api (ZAP 10038, 10055)", () => {
  test("/api/:path* có CSP chặt kèm các directive không rơi về default-src", async () => {
    const { default: cfg } = await import("../../next.config.ts");
    const rules = await cfg.headers!();
    const api = rules.find((r) => r.source === "/api/:path*");
    const csp = api?.headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    for (const d of ["default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"])
      assert.ok(csp.includes(d), `thiếu ${d}`);
  });
});
