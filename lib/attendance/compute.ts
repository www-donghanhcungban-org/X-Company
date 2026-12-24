// Tính công một ca nghiệp vụ (SPEC-attendance C1–C5) — hàm THUẦN, không đọc DB/đồng hồ.
// Quyết định làm rõ (ghi ở SPEC): thời điểm cắt về phút nguyên (bỏ giây) để tổng và các đoạn theo ngày khớp tuyệt đối;
// nghỉ cố định (không ghi sự kiện nghỉ) tính vào ngày lịch chứa điểm giữa ca.
import { epochSeconds, secondsToMs } from "../nen/units.ts";
import { localDate, perZone } from "../nen/time.ts";

export type EventKind = "in" | "out" | "break_start" | "break_end";

export interface ShiftEvent {
  id: string;
  kind: EventKind;
  at: Date;
  /** Khoá thiết bị/phiên cài đặt; ghép cặp vào–ra theo từng thiết bị rồi hợp khoảng (C1). */
  device?: string | null;
}

export interface ShiftDefinition {
  businessDate: string; // YYYY-MM-DD — ngày bắt đầu ca
  start: string; // HH:MM giờ địa phương
  end: string; // HH:MM; end <= start → ca qua ngày
  breakMinutes: number;
  tz: string;
  earlyGraceMinutes?: number; // mặc định 60
  lateGraceMinutes?: number; // mặc định 240
}

export type ShiftException = "MISSING_CHECKOUT" | "DUPLICATE_IN" | "OUT_WITHOUT_IN" | "UNPAIRED_BREAK";

export interface Interval {
  from: Date;
  to: Date;
}

export interface ShiftResult {
  shiftStart: Date;
  shiftEnd: Date;
  status: "ok" | "incomplete" | "absent";
  /** null khi vắng (ABSENT) — không đồng nhất với 0 giờ có mặt. */
  presentMinutes: number | null;
  breakMinutesApplied: number;
  breakMode: "recorded" | "fixed" | "none";
  /** Khoảng làm việc, đã trừ nghỉ có chấm. */
  intervals: Interval[];
  /** Hai đầu khoảng có mặt CHƯA trừ nghỉ (mốc tính đi muộn, về sớm); null khi không có khoảng nào. */
  arrivedAt: Date | null;
  leftAt: Date | null;
  segments: { calendarDate: string; minutes: number }[];
  exceptions: { code: ShiftException; eventId?: string }[];
}

const MIN = 60_000;

// ---- Múi giờ -----------------------------------------------------------------------------------------------------

const clock = perZone(
  {
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  },
  "en-US",
);

/** Độ lệch (phút) của múi giờ `tz` tại instant `t`: local = UTC + offset. */
export function tzOffsetMinutes(t: Date, tz: string): number {
  const parts = clock(tz).formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - secondsToMs(epochSeconds(t))) / MIN);
}

/** Instant UTC của giờ địa phương `date` `time` ở múi giờ `tz` (giờ không tồn tại do DST → dời tới sau). */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const naive = Date.UTC(y, m - 1, d, hh, mm);
  let guess = naive - tzOffsetMinutes(new Date(naive), tz) * MIN;
  guess = naive - tzOffsetMinutes(new Date(guess), tz) * MIN;
  return new Date(guess);
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---- Khoảng thời gian ------------------------------------------------------------------------------------------

const truncMinute = (t: Date) => new Date(Math.floor(t.getTime() / MIN) * MIN);
const minutes = (i: Interval) => (i.to.getTime() - i.from.getTime()) / MIN;

/** Hợp các khoảng (chồng hoặc nối liền → gộp). */
export function union(intervals: Interval[]): Interval[] {
  const sorted = intervals.filter((i) => i.to > i.from).sort((a, b) => a.from.getTime() - b.from.getTime());
  const out: Interval[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last && i.from.getTime() <= last.to.getTime()) {
      if (i.to > last.to) last.to = i.to;
    } else out.push({ from: i.from, to: i.to });
  }
  return out;
}

/** a − b (b đã hợp). */
export function subtract(a: Interval[], b: Interval[]): Interval[] {
  let cur = a.map((i) => ({ ...i }));
  for (const cut of b) {
    const next: Interval[] = [];
    for (const i of cur) {
      if (cut.to <= i.from || cut.from >= i.to) next.push(i);
      else {
        if (cut.from > i.from) next.push({ from: i.from, to: cut.from });
        if (cut.to < i.to) next.push({ from: cut.to, to: i.to });
      }
    }
    cur = next;
  }
  return cur;
}

function clip(i: Interval, lo: Date, hi: Date): Interval {
  return { from: i.from < lo ? lo : i.from, to: i.to > hi ? hi : i.to };
}

interface Pair extends Interval {
  open: ShiftEvent;
  close: ShiftEvent;
}

/**
 * Ghép cặp mở/đóng theo từng thiết bị. `sameShift` (chỉ cho vào/ra): lần vào thứ hai khi lần trước còn mở — cùng ca thì là
 * bấm trùng (giữ lần đầu); đã sang ca khác thì lần trước THIẾU GIỜ RA (C3), không nối liền hai ca thay nhân viên.
 */
function pair(
  events: ShiftEvent[],
  open: EventKind,
  close: EventKind,
  onDangling: (e: ShiftEvent) => void,
  onCloseWithoutOpen: (e: ShiftEvent) => void,
  onDuplicateOpen: (e: ShiftEvent) => void,
  sameShift: (a: ShiftEvent, b: ShiftEvent) => boolean = () => true,
): Pair[] {
  const byDevice = new Map<string, ShiftEvent[]>();
  for (const e of events) {
    if (e.kind !== open && e.kind !== close) continue;
    const k = e.device ?? "";
    (byDevice.get(k) ?? byDevice.set(k, []).get(k)!).push(e);
  }
  const out: Pair[] = [];
  for (const list of byDevice.values()) {
    list.sort((a, b) => {
      const d = a.at.getTime() - b.at.getTime();
      return d !== 0 ? d : a.kind === open ? -1 : 1;
    });
    let cur: ShiftEvent | null = null;
    for (const e of list) {
      if (e.kind === open) {
        if (!cur) cur = e;
        else if (sameShift(cur, e)) onDuplicateOpen(e);
        else {
          onDangling(cur);
          cur = e;
        }
      } else if (cur) {
        out.push({ open: cur, close: e, from: truncMinute(cur.at), to: truncMinute(e.at) });
        cur = null;
      } else onCloseWithoutOpen(e);
    }
    if (cur) onDangling(cur);
  }
  return out;
}

/** Chia khoảng theo nửa đêm địa phương. */
function splitByDay(intervals: Interval[], tz: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of intervals) {
    let from = i.from;
    while (from < i.to) {
      const day = localDate(from, tz);
      const midnight = zonedToUtc(addDays(day, 1), "00:00", tz);
      const to = midnight < i.to ? midnight : i.to;
      out.set(day, (out.get(day) ?? 0) + minutes({ from, to }));
      from = to;
    }
  }
  return out;
}

export function shiftBounds(def: ShiftDefinition): { start: Date; end: Date } {
  const overnight = def.end <= def.start;
  return {
    start: zonedToUtc(def.businessDate, def.start, def.tz),
    end: zonedToUtc(overnight ? addDays(def.businessDate, 1) : def.businessDate, def.end, def.tz),
  };
}

// ---- Nhiều ca liền kề ------------------------------------------------------------------------------------------------

/** Hai ca cách nhau từ 12 giờ (nghỉ chuyển ca, S-AT-12) là hai lượt làm riêng: không ghép một cặp vào–ra vắt qua cả hai. */
const MAX_BRIDGED_GAP_MS = 12 * 60 * MIN;

export interface ShiftWindow {
  start: Date;
  end: Date;
  /** Cửa sổ nhận sự kiện của riêng ca: [start − early_grace, end + late_grace]. */
  lo: Date;
  hi: Date;
  /** Ranh giới với ca kế tiếp cùng nhóm = điểm giữa giờ hết ca này và giờ bắt đầu ca sau; null = ca cuối nhóm. */
  cutAfter: Date | null;
  /** Các ca có cửa sổ chạm/chồng nhau cùng nhóm: một khoảng có mặt có thể vắt qua nhiều ca trong nhóm. */
  group: number;
}

export function byStart(a: ShiftWindow, b: ShiftWindow): number {
  const d = a.start.getTime() - b.start.getTime();
  return d !== 0 ? d : a.end.getTime() - b.end.getTime();
}

/** Cửa sổ và ranh giới các ca của MỘT nhân viên; kết quả cùng thứ tự với `defs`. Dùng chung cho tính công và gán ca. */
export function shiftWindows(defs: readonly ShiftDefinition[]): ShiftWindow[] {
  const all = defs.map((def): ShiftWindow => {
    const { start, end } = shiftBounds(def);
    return {
      start,
      end,
      lo: new Date(start.getTime() - (def.earlyGraceMinutes ?? 60) * MIN),
      hi: new Date(end.getTime() + (def.lateGraceMinutes ?? 240) * MIN),
      cutAfter: null,
      group: 0,
    };
  });
  let prev: ShiftWindow | null = null;
  for (const w of [...all].sort(byStart)) {
    if (prev) {
      const joined = prev.hi >= w.lo && w.start.getTime() - prev.end.getTime() < MAX_BRIDGED_GAP_MS;
      w.group = joined ? prev.group : prev.group + 1;
      if (joined) {
        const mid = truncMinute(new Date((prev.end.getTime() + w.start.getTime()) / 2)).getTime();
        prev.cutAfter = new Date(Math.min(Math.max(mid, w.lo.getTime()), prev.hi.getTime()));
      }
    }
    prev = w;
  }
  return all;
}

/** Ra trong khoảng này sau giờ bắt đầu ca kế (hoặc nửa ca kế, nếu ca ngắn) vẫn là ra muộn của ca trước — chưa làm ca kế. */
const LATE_OUT_MS = 30 * MIN;

/**
 * Ca mà một lần ra khép lại, trong `shifts` (theo giờ bắt đầu, cửa sổ đều chứa `at`): đi dần từ ca đầu, sang ca kế khi người
 * đó đã ở lại qua giờ bắt đầu của nó quá `LATE_OUT_MS`; hai ca chồng giờ nhau → ca có giờ kết thúc gần hơn.
 */
function closedShift<W extends ShiftWindow>(shifts: readonly W[], at: Date): W | null {
  const late = (w: W) => Math.min(LATE_OUT_MS, (w.end.getTime() - w.start.getTime()) / 2);
  const dist = (w: W) => Math.abs(at.getTime() - w.end.getTime());
  return shifts.reduce<W | null>((cur, w) => {
    if (!cur) return w;
    const reached = w.start >= cur.end ? at.getTime() - w.start.getTime() > late(w) : dist(w) < dist(cur);
    return reached ? w : cur;
  }, null);
}

/**
 * Ca của một sự kiện; null khi không cửa sổ nào chứa nó. `windows` theo thứ tự giờ bắt đầu.
 * Lần vào → ca có giờ BẮT ĐẦU gần nhất. Lần ra → `closedShift`, tính từ ca của lần vào nó khép (`openedAt`) nên về sớm ở ca
 * sau không bị kéo về ca trước. Bắt đầu nghỉ → theo ranh giới giữa hai ca; hết nghỉ → ca của lần bắt đầu nghỉ nó khép.
 */
export function shiftAt<W extends ShiftWindow>(
  windows: readonly W[],
  at: Date,
  kind?: EventKind,
  openedAt: Date | null = null,
): W | null {
  const inside = windows.filter((w) => at >= w.lo && at <= w.hi);
  const nearest = (edge: "start" | "end") =>
    inside.reduce<W | null>((best, w) => {
      const dist = (x: W) => Math.abs(at.getTime() - x[edge].getTime());
      return best === null || dist(w) < dist(best) ? w : best;
    }, null);
  if (kind === "in") return nearest("start");
  if (kind === "out") {
    const group = nearest("end")?.group;
    if (group === undefined) return null;
    const opened = openedAt && shiftAt(windows, openedAt, "in");
    const from = opened?.group === group ? windows.indexOf(opened) : 0;
    const candidates = inside.filter((w) => w.group === group && windows.indexOf(w) >= from);
    return closedShift(candidates, at) ?? opened;
  }
  const byBoundary = inside.find((w) => !w.cutAfter || at <= w.cutAfter) ?? inside.at(-1) ?? null;
  const opened = kind === "break_end" && openedAt ? shiftAt(windows, openedAt, "break_start") : null;
  return opened && opened.group === byBoundary?.group ? opened : byBoundary;
}

/** Sự kiện còn hở mà một sự kiện `kind` lúc `at` ghép vào: ra → lần vào phía trước, vào → lần ra phía sau (nghỉ: tương tự). */
export function counterpart(events: readonly ShiftEvent[], kind: EventKind, at: Date): ShiftEvent | null {
  const isBreak = kind === "break_start" || kind === "break_end";
  const [open, close]: [EventKind, EventKind] = isBreak ? ["break_start", "break_end"] : ["in", "out"];
  const closing = kind === close;
  // Sự kiện sát `at` nhất của mỗi thiết bị, ở phía cần ghép.
  const nearest = new Map<string, ShiftEvent>();
  for (const e of events) {
    if ((e.kind !== open && e.kind !== close) || (closing ? e.at > at : e.at < at)) continue;
    const cur = nearest.get(e.device ?? "");
    if (!cur || (closing ? e.at > cur.at : e.at < cur.at)) nearest.set(e.device ?? "", e);
  }
  const gap = (e: ShiftEvent) => Math.abs(e.at.getTime() - at.getTime());
  return (
    [...nearest.values()]
      .filter((e) => e.kind === (closing ? open : close))
      .sort((a, b) => gap(a) - gap(b))[0] ?? null
  );
}

/** Thiết bị để gắn cho sự kiện thêm tay lúc duyệt sửa công (C1 ghép cặp theo thiết bị); không có gì để ghép → null. */
export function counterpartDevice(events: readonly ShiftEvent[], kind: EventKind, at: Date): string | null {
  return counterpart(events, kind, at)?.device ?? null;
}

export function computeShift(def: ShiftDefinition, events: readonly ShiftEvent[]): ShiftResult {
  return computeShifts([def], events)[0]!;
}

/**
 * Tính công mọi ca của MỘT nhân viên (kết quả cùng thứ tự với `defs`). Ghép cặp vào–ra trên toàn bộ sự kiện của nhóm ca liền
 * kề TRƯỚC, rồi mới chia khoảng có mặt cho từng ca: một phút không bao giờ tính cho hai ca.
 */
export function computeShifts(
  defs: readonly ShiftDefinition[],
  events: readonly ShiftEvent[],
): ShiftResult[] {
  const windows = shiftWindows(defs);
  const defOf = new Map(windows.map((w, i) => [w, defs[i]!]));
  const sorted = [...windows].sort(byStart);
  const groups = new Map<number, { shifts: ShiftWindow[]; events: ShiftEvent[] }>();
  for (const w of sorted) {
    const g = groups.get(w.group);
    if (g) g.shifts.push(w);
    else groups.set(w.group, { shifts: [w], events: [] });
  }
  for (const e of events) {
    const w = shiftAt(sorted, e.at, e.kind);
    if (w) groups.get(w.group)!.events.push(e);
  }
  const out = new Map<ShiftWindow, ShiftResult>();
  for (const g of groups.values()) {
    const results = computeGroup(g.shifts, g.events, (w) => defOf.get(w)!);
    g.shifts.forEach((w, i) => out.set(w, results[i]!));
  }
  return windows.map((w) => out.get(w)!);
}

/** Tính một nhóm ca liền kề; kết quả cùng thứ tự với `shifts` (theo giờ bắt đầu). */
function computeGroup(
  shifts: ShiftWindow[],
  events: ShiftEvent[],
  defOf: (w: ShiftWindow) => ShiftDefinition,
): ShiftResult[] {
  const slotOf = (e: ShiftEvent, openedAt?: Date) => shiftAt(shifts, e.at, e.kind, openedAt)!;
  const exceptions = new Map(shifts.map((w) => [w, [] as ShiftResult["exceptions"]]));
  const note = (code: ShiftException) => (e: ShiftEvent) =>
    exceptions.get(slotOf(e))!.push({ code, eventId: e.id });
  const pairs = pair(
    events,
    "in",
    "out",
    note("MISSING_CHECKOUT"), // C3: thiếu giờ ra → ngoại lệ, không tự điền
    note("OUT_WITHOUT_IN"),
    note("DUPLICATE_IN"),
    (a, b) => slotOf(a) === slotOf(b),
  );
  const unpaired = note("UNPAIRED_BREAK");
  const breaks = union(pair(events, "break_start", "break_end", unpaired, unpaired, unpaired));

  const presence = shifts.map(() => [] as Interval[]);
  for (const p of pairs) {
    const first = shifts.indexOf(slotOf(p.open));
    const last = shifts.indexOf(slotOf(p.close, p.open.at));
    // Khoảng vắt nhiều ca bị cắt ở ranh giới giữa các ca; hai đầu cắt theo cửa sổ của ca đầu/ca cuối.
    for (let i = first; i <= last; i++) {
      const lo = i === first ? shifts[i]!.lo : shifts[i - 1]!.cutAfter!;
      const hi = i === last ? shifts[i]!.hi : shifts[i]!.cutAfter!;
      presence[i]!.push(clip(p, lo, hi));
    }
  }

  let taken: Interval[] = [];
  return shifts.map((w, i) => {
    // Hai thiết bị có thể cho hai cặp chồng nhau ở hai ca khác nhau: phần đã tính cho ca trước không tính lại.
    const mine = subtract(union(presence[i]!), taken);
    taken = union([...taken, ...mine]);
    // Lần ra đã khép một lần vào chỉ kéo theo ca của lần vào đó; ca nó vắt tới tính bằng khoảng có mặt.
    const touched = events.some(
      (e) => (e.kind === "in" || e.kind === "out") && slotOf(e) === w && !pairs.some((p) => p.close === e),
    );
    const region = { from: i === 0 ? w.lo : shifts[i - 1]!.cutAfter!, to: w.cutAfter ?? w.hi };
    const myBreaks = breaks.filter((b) => [region, ...mine].some((x) => b.from < x.to && b.to > x.from));
    const absent = mine.length === 0 && !touched;
    return settle(w, defOf(w), absent ? null : mine, myBreaks, exceptions.get(w)!);
  });
}

/** Trừ nghỉ, chia theo ngày lịch và xếp trạng thái cho một ca từ các khoảng có mặt đã thuộc về nó (null = vắng). */
function settle(
  { start, end }: ShiftWindow,
  def: ShiftDefinition,
  presence: Interval[] | null,
  recordedBreaks: Interval[],
  exceptions: ShiftResult["exceptions"],
): ShiftResult {
  if (presence === null)
    return {
      shiftStart: start,
      shiftEnd: end,
      status: "absent",
      presentMinutes: null,
      breakMinutesApplied: 0,
      breakMode: "none",
      intervals: [],
      arrivedAt: null,
      leftAt: null,
      segments: [],
      exceptions: [],
    };
  const has = (code: ShiftException) => exceptions.some((e) => e.code === code);
  // Thiếu giờ ra (C3), hoặc chỉ có giờ ra mà không có khoảng có mặt nào (quên chấm vào) → không phải "đủ 0 phút".
  const incomplete = has("MISSING_CHECKOUT") || (has("OUT_WITHOUT_IN") && presence.length === 0);

  const presentTotal = presence.reduce((s, i) => s + minutes(i), 0);
  let worked = presence;
  let breakMode: ShiftResult["breakMode"] = "none";
  let breakApplied = 0;
  let fixedDeduct = 0;
  if (recordedBreaks.length > 0) {
    breakMode = "recorded";
    worked = subtract(presence, recordedBreaks);
    breakApplied = presentTotal - worked.reduce((s, i) => s + minutes(i), 0);
  } else if (def.breakMinutes > 0 && presentTotal > def.breakMinutes) {
    breakMode = "fixed";
    fixedDeduct = def.breakMinutes;
    breakApplied = fixedDeduct;
  }

  const byDay = splitByDay(worked, def.tz);
  if (fixedDeduct > 0) {
    // Trừ dần: ngày chứa điểm giữa ca trước, phần còn lại sang các ngày khác theo số phút giảm dần; không để âm.
    const mid = localDate(new Date((start.getTime() + end.getTime()) / 2), def.tz);
    const order = [...byDay.keys()].sort((a, b) =>
      a === mid ? -1 : b === mid ? 1 : byDay.get(b)! - byDay.get(a)!,
    );
    let left = fixedDeduct;
    for (const day of order) {
      const take = Math.min(left, byDay.get(day)!);
      byDay.set(day, byDay.get(day)! - take);
      left -= take;
      if (left === 0) break;
    }
  }
  const segments = [...byDay.entries()]
    .filter(([, m]) => m > 0)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([calendarDate, m]) => ({ calendarDate, minutes: m }));

  return {
    shiftStart: start,
    shiftEnd: end,
    status: incomplete ? "incomplete" : "ok",
    presentMinutes: segments.reduce((s, x) => s + x.minutes, 0),
    breakMinutesApplied: breakApplied,
    breakMode,
    intervals: worked,
    arrivedAt: presence[0]?.from ?? null,
    leftAt: presence.at(-1)?.to ?? null,
    segments,
    exceptions,
  };
}
