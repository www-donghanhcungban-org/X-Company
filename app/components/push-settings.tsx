"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { reportClientError } from "./client-log";
import { useRestoreFocus } from "./focus";
import { PUSH_CHANGED } from "./push-changed";
import { useSession } from "./session-context";

type State = "loading" | "unsupported" | "denied" | "off" | "on";

/** Chữ dịch ở server rồi truyền xuống (không nhúng vào JS dùng chung của khu nội bộ — FE-PERF-004). */
export type PushText = Record<State | "enable" | "disable" | "failed", string>;

const API = "/api/app/push-subscriptions";
const manager = async () => (await navigator.serviceWorker.ready).pushManager;
/** Trạng thái của trình duyệt này. Trình duyệt có PushManager thì có cả service worker và Notification. */
async function currentState(): Promise<State> {
  if (!("PushManager" in window)) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  return (await (await manager()).getSubscription()) ? "on" : "off";
}

/** Bật/tắt thông báo đẩy trên trình duyệt này. Chỉ xin quyền sau khi người dùng bấm; máy chủ không nhận thì huỷ đăng ký ở trình duyệt. */
export function PushSettings({ publicKey, text }: { publicKey: string; text: PushText }) {
  const { csrf } = useSession();
  const [state, setState] = useState<State>("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  useRestoreFocus(busy, button);

  useEffect(() => {
    const read = () => void currentState().then(setState, () => setState("unsupported"));
    read();
    window.addEventListener(PUSH_CHANGED, read);
    return () => window.removeEventListener(PUSH_CHANGED, read);
  }, []);

  /** Làm đúng ý của nút đang hiện: "Tắt" mà đăng ký đã mất từ trước thì chỉ cập nhật trạng thái. Trả lỗi để hiện, null = xong. */
  async function toggle(turnOff: boolean): Promise<string | null> {
    const push = await manager();
    if (turnOff) {
      const old = await push.getSubscription();
      if (old) {
        const r = await api("POST", `${API}/delete`, { csrf, body: { endpoint: old.endpoint } });
        if (!r.ok) return r.error ?? text.failed;
        await old.unsubscribe();
      }
    } else if ((await Notification.requestPermission()) === "granted") {
      const sub = await push.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      const r = await api("POST", API, { csrf, body: sub.toJSON() });
      if (!r.ok) {
        await sub.unsubscribe();
        return r.error ?? text.failed;
      }
    }
    setState(await currentState());
    return null;
  }

  async function run() {
    setBusy(true);
    setError(null);
    setError(
      await toggle(state === "on").catch((e: unknown) => {
        reportClientError("đổi thông báo đẩy thất bại", e);
        return text.failed;
      }),
    );
    setBusy(false);
  }

  return (
    <>
      <p role="status">{text[state]}</p>
      {(state === "off" || state === "on") && (
        <button ref={button} type="button" className="btn" disabled={busy} onClick={() => void run()}>
          {state === "on" ? text.disable : text.enable}
        </button>
      )}
      {error && (
        <p role="alert" className="err">
          {error}
        </p>
      )}
    </>
  );
}
