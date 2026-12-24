// Chấm công trên trang ngoại tuyến (/offline.html, SPEC-pwa S-PWA-05). Tệp tĩnh, SW precache, không nằm trong bundle React.
// Ghi vào ĐÚNG hàng chờ IndexedDB của người đang đăng nhập (lib/offline/queue.ts); gửi là việc của ứng dụng: có mạng thì trang
// này tự mở lại và SyncProvider đồng bộ. Hằng số và hình dạng bản ghi chép lại từ lib/offline — tests/unit/offline-page.test.ts
// chạy tệp này cạnh mã thật và đỏ khi hai bên lệch. Đổi tệp này thì phải tăng VERSION ở sw.js.
(() => {
  const KEY = "xc-device"; // DEVICE_KEY
  const CLOCK_WINDOW_MS = 20 * 3600 * 1000; // CLOCK_WINDOW_MS của nextClockKind
  const REPEAT_MS = 60 * 1000; // bấm lại cùng loại trong khoảng này coi là bấm nhầm hai lần
  const PROBE_MS = [5000, 60000]; // thăm dò máy chủ: lần đầu sau 5 giây, lùi gấp đôi tới 1 phút
  const LABEL = { in: "Vào ca", out: "Ra ca" };

  /** Dấu "đang đăng nhập" còn hạn; không có (đã đăng xuất, thiết bị dùng chung, quá hạn, hỏng) → null, không nhận chấm công. */
  function readMarker(raw, now) {
    try {
      const m = JSON.parse(raw || "null");
      if (!m || !/^[0-9a-f-]{36}$/i.test(m.userId) || !(Date.parse(m.until) > now)) return null;
      return m;
    } catch {
      return null;
    }
  }

  const newItem = (userId, kind, id, now) => ({
    id,
    userId,
    kind: "attendance",
    payload: { kind, source: "gps", device_time: new Date(now).toISOString() },
    createdAt: new Date(now).toISOString(),
    attempts: 0,
    nextAttemptAt: now,
    state: "pending",
    lastError: null,
    reviewReason: null,
    serverId: null,
  });

  /** Các lần vào/ra còn hiệu lực trên thiết bị, cũ → mới (bản bị từ chối không tính). */
  const clocks = (items) =>
    items
      .filter((i) => i.kind === "attendance" && i.state !== "rejected" && LABEL[i.payload.kind])
      .map((i) => ({ kind: i.payload.kind, at: Date.parse(i.payload.device_time) }))
      .sort((a, b) => a.at - b.at);

  const lastClock = (items, now) =>
    clocks(items)
      .filter((c) => c.at >= now - CLOCK_WINDOW_MS)
      .pop();

  /** Như `noteQueue`: còn bản chờ lần trước mà kho trống trơn = trình duyệt đã thu hồi dữ liệu. */
  const note = (m, items) => ({
    ...m,
    lost: m.lost + (items.length === 0 ? m.pending : 0),
    pending: items.filter((i) => i.state === "pending").length,
  });

  self.__xcOffline = { KEY, readMarker, newItem, lastClock, note };
  if (typeof document === "undefined") return;

  const $ = (id) => document.getElementById(id);
  const time = new Intl.DateTimeFormat("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    timeZone: "Asia/Ho_Chi_Minh",
  });
  const marker = () => {
    try {
      return readMarker(localStorage.getItem(KEY), Date.now());
    } catch {
      return null; // trình duyệt chặn lưu trữ
    }
  };

  function open(m) {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(`xc-${m.userId}`, m.v);
      r.onupgradeneeded = (e) => {
        // Chỉ dựng database còn trống; chuyển đổi lược đồ cũ là việc của ứng dụng (không được đoán ở đây).
        if (e.oldVersion === 0) r.result.createObjectStore("queue", { keyPath: "id" });
        else r.transaction.abort();
      };
      r.onsuccess = () => {
        r.result.onversionchange = () => r.result.close();
        resolve(r.result);
      };
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error("blocked"));
    });
  }
  /** Chỉ xong khi giao dịch COMMIT: bộ nhớ đầy có thể lộ sau `onsuccess` của request. */
  async function transact(m, mode, work) {
    const db = await open(m);
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("queue", mode);
        const r = work(tx.objectStore("queue"));
        tx.oncomplete = () => resolve(r.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  const readAll = (m) => transact(m, "readonly", (s) => s.getAll());

  /** Ghi số bản chờ vào dấu — chỉ khi dấu của chính người này còn đó (tab khác vừa đăng xuất thì không dựng lại). */
  function save(m, items) {
    const cur = marker();
    if (!cur || cur.userId !== m.userId) return 0;
    const next = note(cur, items);
    localStorage.setItem(KEY, JSON.stringify(next));
    return next.lost;
  }

  const buttons = { in: $("vao-ca"), out: $("ra-ca") };
  let working = Promise.resolve();

  function say(text, cls) {
    $("ket-qua").textContent = text;
    $("ket-qua").className = cls;
  }

  function render(m, items) {
    const now = Date.now();
    const last = lastClock(items, now);
    const suggested = last && last.kind === "in" ? "out" : "in";
    for (const k of ["in", "out"]) buttons[k].className = k === suggested ? "primary" : "";
    $("nguoi").textContent = m.who;
    $("gan-nhat").textContent = last
      ? `Lần chấm gần nhất trên thiết bị này: ${LABEL[last.kind]} lúc ${time.format(last.at)}.`
      : "Chưa có lần chấm nào gần đây trên thiết bị này.";
    const pending = items.filter((i) => i.state === "pending").length;
    $("cho-gui").textContent = pending > 0 ? `${pending} thao tác đang chờ gửi.` : "";
    const lost = save(m, items);
    $("mat").hidden = lost === 0;
    $("mat").textContent =
      `Trình duyệt đã xoá dữ liệu trên thiết bị khi còn ${lost} thao tác chưa gửi. Khi có mạng, hãy kiểm tra lịch sử chấm công rồi gửi đề nghị sửa công.`;
  }

  function show() {
    const m = marker();
    $("cham-cong").hidden = !m;
    $("chua-dang-nhap").hidden = !!m;
    return m;
  }

  async function clock(kind) {
    const m = show(); // đọc lại dấu ở từng lần bấm: tab khác có thể vừa đăng xuất
    if (!m) return;
    for (const b of Object.values(buttons)) b.disabled = true;
    try {
      const items = await readAll(m);
      save(m, items); // so với số bản chờ cũ trước khi thêm bản mới, nếu không sẽ che mất cảnh báo thu hồi
      const now = Date.now();
      const last = lastClock(items, now);
      if (last && last.kind === kind && Math.abs(now - last.at) < REPEAT_MS) {
        say(`${LABEL[kind]} lúc ${time.format(last.at)} đã được lưu, không lưu thêm lần nữa.`, "warn");
      } else {
        const item = newItem(m.userId, kind, crypto.randomUUID(), now);
        await transact(m, "readwrite", (s) => s.put(item));
        items.push(item);
        say(`${LABEL[kind]} lúc ${time.format(now)}: đã lưu trên thiết bị, sẽ gửi khi có mạng.`, "ok");
      }
      render(m, items);
    } catch (e) {
      say(
        e && e.name === "QuotaExceededError"
          ? "Chưa lưu được: bộ nhớ thiết bị đã đầy. Hãy giải phóng dung lượng rồi bấm lại."
          : "Chưa lưu được trên thiết bị. Hãy tải lại trang rồi bấm lại.",
        "err",
      );
    }
    for (const b of Object.values(buttons)) b.disabled = false;
    buttons[kind].focus();
  }

  for (const k of ["in", "out"]) buttons[k].addEventListener("click", () => (working = clock(k)));
  // Có mạng lại: chờ lần ghi đang dở rồi mở lại đúng trang đang xem; ứng dụng tự đồng bộ khi mở.
  const isFallback = location.pathname.startsWith("/app/"); // service worker trả thay cho trang nội bộ
  // reload chứ không replace(location.href): URL có fragment (/app/cham-qr#qr=…) thì replace chỉ nhảy trong trang, không tải lại.
  const reopen = () =>
    void working.then(() => (isFallback ? location.reload() : location.replace("/app/today")));

  // Wifi không có Internet hay máy chủ gián đoạn: thiết bị vẫn báo có mạng nên không có sự kiện `online` → tự hỏi máy chủ.
  // readyz (có kiểm CSDL) chứ không healthz: mở lại sớm chỉ gặp trang lỗi, mất luôn nút chấm công.
  let wait = PROBE_MS[0];
  let timer = 0;
  let seeking = isFallback; // mở thẳng /offline.html thì chỉ rời trang sau khi có sự kiện `online`
  async function probe(evenHidden) {
    clearTimeout(timer);
    if (evenHidden !== true && document.visibilityState !== "visible") return; // hiện lại thì visibilitychange hỏi tiếp
    try {
      const r = await fetch("/api/readyz", { cache: "no-store", signal: AbortSignal.timeout(10000) });
      if (r.ok) return reopen();
    } catch {
      // chưa có kết nối
    }
    clearTimeout(timer);
    timer = setTimeout(probe, wait);
    wait = Math.min(wait * 2, PROBE_MS[1]);
  }
  if (seeking) timer = setTimeout(probe, wait);
  document.addEventListener("visibilitychange", () => void (seeking && probe()));
  // `online` chỉ báo có đường mạng, thường tới trước khi máy chủ với tới được: tải lại ngay sẽ rơi về chính trang này.
  addEventListener("online", () => {
    seeking = true;
    wait = 1000;
    void probe(true); // tab đang ẩn cũng hỏi, để bản chờ được gửi sớm
  });

  const first = show();
  if (first)
    readAll(first).then(
      (items) => render(first, items),
      () => say("Không đọc được dữ liệu trên thiết bị. Hãy tải lại trang.", "err"),
    );
})();
