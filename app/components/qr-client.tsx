"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { secondsToMs } from "@/lib/nen/units";

/** Màn hình QR: lấy mã mới mỗi `sec` giây bằng cách dựng lại trang ở server (token không đi qua API riêng cho client). */
export function AutoRefresh({ sec }: { sec: number }) {
  const router = useRouter();
  useEffect(() => {
    const id = setInterval(() => router.refresh(), secondsToMs(sec));
    return () => clearInterval(id);
  }, [router, sec]);
  return null;
}

/** Ô ẩn `qr` của ApiForm: token lấy từ fragment `#qr=…` của URL vừa quét (máy chủ không thấy fragment). */
export function QrField() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const { hash } = location;
    if (hash.startsWith("#qr=")) ref.current!.value = hash.slice(4);
  }, []);
  return <input ref={ref} type="hidden" name="qr" />;
}
