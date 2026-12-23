"use client";

import { useEffect, useRef, useState } from "react";
import { MS_PER_SECOND, secondsToMs } from "@/lib/nen/units";
import { api } from "./api";

type Svg = { size: number; d: string };

/**
 * Mã QR của màn hình đặt tại địa điểm, chạy không người trông: đổi mã ở nửa thời hạn. Không tải lại/chuyển trang
 * (router.refresh lỗi là trình duyệt sang trang ngoại tuyến/502 và kẹt ở đó): lỗi thì giữ trang, ẩn mã đã hết hạn, thử lại 5 giây/lần.
 */
export function QrScreen(p: { action: string; ttlSec: number; first: Svg; alt: string; retrying: string }) {
  const { action, ttlSec, retrying } = p;
  const [svg, setSvg] = useState<Svg | null>(p.first);
  const [err, setErr] = useState("");
  useEffect(() => {
    let ttl = secondsToMs(ttlSec);
    let got = Date.now() - ttl / 2; // không rõ mã dựng sẵn đã cấp bao lâu (Back dùng bản lưu) → đổi ngay nhịp đầu
    let tried = 0;
    let busy = false;
    const tick = async () => {
      const now = Date.now();
      const age = Math.abs(now - got); // abs: đồng hồ thiết bị bị chỉnh lùi vẫn đổi mã
      if (age >= ttl) setSvg(null);
      if (busy || age < ttl / 2 || Math.abs(now - tried) < 5 * MS_PER_SECOND) return;
      tried = now;
      busy = true;
      const { data, error } = await api<{ svg?: Svg; ttl_sec: number }>("GET", action);
      busy = false;
      if (data?.svg) {
        got = now;
        ttl = secondsToMs(data.ttl_sec);
        setSvg(data.svg);
        setErr("");
      } else setErr(error ? `${error}. ${retrying}` : retrying);
    };
    const id = setInterval(() => void tick(), MS_PER_SECOND);
    return () => clearInterval(id);
  }, [action, ttlSec, retrying]);
  return (
    <>
      {svg && (
        <svg className="qr-code" viewBox={`0 0 ${svg.size} ${svg.size}`} role="img" aria-label={p.alt}>
          <path d={svg.d} />
        </svg>
      )}
      <p role="status" className="err">
        {err}
      </p>
    </>
  );
}

/** Ô ẩn `qr` của ApiForm: token lấy từ fragment `#qr=…` của URL vừa quét (máy chủ không thấy fragment). */
export function QrField() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const read = () => {
      const { hash } = location;
      if (hash.startsWith("#qr=")) ref.current!.value = hash.slice(4);
    };
    read();
    addEventListener("hashchange", read); // quét lại mà trình duyệt mở mã mới trong chính tab này: trang không tải lại
    return () => removeEventListener("hashchange", read);
  }, []);
  return <input ref={ref} type="hidden" name="qr" />;
}
