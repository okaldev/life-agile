// Week calendar, 24 hours. Shows task parts (blocks) and general events. See openwiki/calendar.md.
// Desktop: drag on the grid to open the slot chooser, drag an item to move it, drag its bottom edge to resize,
// drag a sprint task from the side list onto the grid to add a part.
// Touch: tap an empty slot for the chooser, tap an item to open it, press an item for 300 ms and drag to move it.
// Phones: the week scrolls sideways; tap a slot to open the slot chooser, tap an item to open it.
import type { BadHabit, CalendarEvent, HabitLog, MarkStatus, Task, TaskBlock } from "@shared/types.ts";
import { AlertCircle, CalendarClock, Check, ChevronLeft, ChevronRight, Flag, GripVertical, PanelRight, Plus } from "lucide-react";
import { MotivationBanner } from "../MotivationBanner";
import {
  AllDayCard,
  bandClass,
  BandLabel,
  LONG_BAND_MINUTES,
  LookTitle,
  lookOf,
  PersonMarks,
  showOwnerStrip,
  timedClass,
  timedStyle,
  totalSpanMinutes,
} from "./ItemLook";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { useCalendarItems } from "@/lib/items";
import { addDays, fmt, minutesToTime, shortDate, timeToMinutes, weekDates, weekStart } from "@/lib/dates";
import { isActiveWork, matchesView, useStore, type ViewFilter } from "@/lib/store";
import { useHolidays } from "@/lib/holidays";
import { PRIORITY_LABEL, WEEKDAY_SHORT } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { Assignees, CategoryDot, PageToolbar, SpBadge, ViewTabs } from "../common";
import { hoverProps, markStyle, usePartnerMark } from "@/lib/hover";
import { compareTasks } from "../TaskCard";
import { useTaskDialog } from "../TaskDialog";
import { SlotPanel, UnmarkedPanel, type Slot, type UnmarkedItem } from "./CalendarDialogs";
import { usePanel } from "../DetailPanel";
import { FocusTrack } from "../focus/FocusTrack";
import { isUnmarked, nowMinutes } from "./eventMeta";

const START_H = 0;
const END_H = 24;
const HOUR_PX = 44;
const SNAP = 15;
const GRID_H = (END_H - START_H) * HOUR_PX;
const DAY_END = 24 * 60 - 1;

type Item =
  | { key: string; kind: "block"; date: string; endDate: string | null; startTime: string | null; endTime: string | null; status: TaskBlock["status"]; block: TaskBlock; task: Task; segment?: boolean }
  // `segment`: one day of a timed multi-day item (e.g. Fri 19:00 → Sat 23:30 is drawn as two day pieces).
  | { key: string; kind: "event"; date: string; endDate: string | null; startTime: string | null; endTime: string | null; status: CalendarEvent["status"]; event: CalendarEvent; segment?: boolean }
  // A habit log. Bad: a fact, never marked (status stays "planned", left out of the unmarked list).
  // Good: its own status (planned, done, missed), marked like a task part.
  | { key: string; kind: "habit"; date: string; endDate: null; startTime: string | null; endTime: string | null; status: MarkStatus; log: HabitLog; habit: BadHabit };

/** Bands and multi-day bars: only task parts and events (habit logs are never long or multi-day). */
type LongItem = Exclude<Item, { kind: "habit" }>;
const isLong = (i: Item): i is LongItem => i.kind !== "habit";

type Drag =
  /** day..toDay: a drag that crosses into later days creates a multi-day slot (from on `day`, to on `toDay`). */
  | { kind: "create"; day: number; from: number; toDay: number; to: number }
  /** touch: started by a long press on a touch screen (a release without a move does not open the item; the tap does). */
  | { kind: "move"; item: Item; day: number; start: number; dur: number; grab: number; moved: boolean; touch?: boolean }
  | { kind: "resize"; item: Item; day: number; start: number; end: number };

/** Small dialogs of the page. Task, event and habit details open in the detail panel. */
type Panel = { type: "slot"; slot: Slot } | { type: "unmarked" };

/**
 * Events and task parts of 8 hours or more (e.g. a work day) are drawn as a day background instead of
 * a column item, so shorter items keep the full column width.
 */
const PRESS_MS = 300; // touch: press this long to start moving an item
const isBackground = (i: Item) => {
  if (i.kind === "habit") return false;
  const whole = i.kind === "event" ? i.event : i.block;
  return totalSpanMinutes(whole) >= LONG_BAND_MINUTES;
};

const snap = (m: number) => Math.round(m / SNAP) * SNAP;
const clampMin = (m: number) => Math.max(START_H * 60, Math.min(END_H * 60, m));
const itemStart = (i: Item) => timeToMinutes(i.startTime!);
const itemEnd = (i: Item) => (i.endTime ? timeToMinutes(i.endTime) : itemStart(i) + 60);

function useIsMobile(): boolean {
  const [m, setM] = useState(() => window.matchMedia("(max-width: 767px)").matches);
  useEffect(() => {
    const q = window.matchMedia("(max-width: 767px)");
    const on = () => setM(q.matches);
    q.addEventListener("change", on);
    return () => q.removeEventListener("change", on);
  }, []);
  return m;
}

function eventMatchesView(e: CalendarEvent, view: ViewFilter): boolean {
  if (view === "all") return true;
  if (view === "shared") return e.attendeeIds.length > 1;
  return e.attendeeIds.includes(view);
}

/** Time text of an item; a day piece of a multi-day event shows the whole span ("Cum 19:00 → Cts 23:30"). */
function itemTime(i: Item): string {
  const whole = i.kind === "event" && i.segment ? i.event : i.kind === "block" && i.segment ? i.block : null;
  if (whole?.endDate)
    return `${fmt(whole.date, "EEE")} ${whole.startTime} → ${fmt(whole.endDate, "EEE")}${whole.endTime ? ` ${whole.endTime}` : ""}`;
  return i.startTime ? `${i.startTime}${i.endTime ? `–${i.endTime}` : ""}` : "";
}

/** Side-by-side columns for overlapping timed items of one day. */
function layoutDay(items: Item[]): Map<string, { col: number; cols: number }> {
  const sorted = [...items].sort((a, b) => itemStart(a) - itemStart(b) || itemEnd(b) - itemEnd(a));
  const out = new Map<string, { col: number; cols: number }>();
  let cluster: Item[] = [];
  let colEnds: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    for (const t of cluster) out.get(t.key)!.cols = colEnds.length;
    cluster = [];
    colEnds = [];
  };
  for (const t of sorted) {
    if (itemStart(t) >= clusterEnd) flush();
    let col = colEnds.findIndex((end) => end <= itemStart(t));
    if (col === -1) col = colEnds.push(0) - 1;
    colEnds[col] = itemEnd(t);
    clusterEnd = Math.max(clusterEnd, itemEnd(t));
    cluster.push(t);
    out.set(t.key, { col, cols: 1 });
  }
  flush();
  return out;
}

/** The one person an item belongs to, or null for shared items. */
const ownerOf = (i: Item): number | null => {
  if (i.kind === "habit") return i.log.userId;
  const ids = i.kind === "block" ? i.task.assigneeIds : i.event.attendeeIds;
  return ids.length === 1 ? ids[0] : null;
};
const overlaps = (a: Item, b: Item) => itemStart(a) < itemEnd(b) && itemStart(b) < itemEnd(a);

/**
 * Person lanes of a day with long bands (e.g. work days). When a band and another person's item share
 * hours, the column splits into one lane per person: a person's items may sit inside their own band,
 * never inside someone else's. Returns the people in lane order, or [] when no split is needed.
 */
function dayLanes(bands: Item[], timedItems: Item[]): number[] {
  if (bands.length === 0) return [];
  const people = new Set<number>();
  for (const b of bands) {
    const o = ownerOf(b);
    if (o != null) people.add(o);
  }
  for (const t of timedItems) {
    const o = ownerOf(t);
    if (o != null && bands.some((b) => overlaps(b, t))) people.add(o);
  }
  return people.size >= 2 ? [...people].sort((a, b) => a - b) : [];
}

/**
 * Assigns each timed item on a day to a person lane (0..lanes.length-1) or -1 (full column).
 * Items overlapping a band enter their owner's lane, and any remaining item that overlaps a laned
 * item also enters a lane so full-width and laned items never collide.
 */
function assignLanes(bands: Item[], list: Item[], lanes: number[]): Map<string, number> {
  const map = new Map<string, number>();
  if (lanes.length === 0) {
    for (const it of list) map.set(it.key, -1);
    return map;
  }
  const laned: Item[] = [];
  for (const it of list) {
    const li = lanes.indexOf(ownerOf(it) ?? -1);
    if (li >= 0 && bands.some((b) => overlaps(b, it))) {
      map.set(it.key, li);
      laned.push(it);
    } else {
      map.set(it.key, -1);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const it of list) {
      if (map.get(it.key) !== -1) continue;
      if (!laned.some((x) => overlaps(x, it))) continue;
      let target = lanes.indexOf(ownerOf(it) ?? -1);
      if (target < 0) {
        let best = 0;
        let bestCount = Infinity;
        for (let l = 0; l < lanes.length; l++) {
          const c = laned.filter((x) => map.get(x.key) === l && overlaps(x, it)).length;
          if (c < bestCount) {
            bestCount = c;
            best = l;
          }
        }
        target = best;
      }
      map.set(it.key, target);
      laned.push(it);
      changed = true;
    }
  }
  return map;
}

/** A timed item on the hour grid, or (compact) an all-day card. The look is shared with Bugün (ItemLook.tsx). */
function ItemBox({
  item,
  style,
  unmarked,
  ghost,
  onPointerDown,
  onResizeDown,
  onClick,
  compact,
}: {
  item: Item;
  style?: React.CSSProperties;
  unmarked: boolean;
  ghost?: boolean;
  onPointerDown?: (e: React.PointerEvent) => void;
  onResizeDown?: (e: React.PointerEvent) => void;
  onClick?: () => void;
  compact?: boolean;
}) {
  const { state } = useStore();
  const markKey = item.kind === "block" ? `task:${item.task.id}` : item.kind === "event" ? `event:${item.event.id}` : `habit:${item.log.id}`;
  const mark = usePartnerMark(markKey);
  const share = hoverProps(markKey);
  const l = lookOf(state, item);
  const strip = showOwnerStrip(state);
  const height = typeof style?.height === "number" ? style.height : 40;
  const common = {
    onPointerEnter: share.onPointerEnter,
    onPointerLeave: share.onPointerLeave,
    onPointerDown: (e: React.PointerEvent) => {
      share.onPointerDown(e);
      onPointerDown?.(e);
    },
    onClick,
    title: `${l.title} · ${l.people.map((u) => u.name).join(" + ")}`,
  };
  const states = cn(
    "select-none [-webkit-touch-callout:none]",
    unmarked && "outline-2 outline-offset-[-2px] outline-amber-500 outline-dashed",
    ghost ? "pointer-events-none opacity-70 shadow-lg" : "cursor-pointer",
    mark && "ring-2",
  );
  if (compact) return <AllDayCard {...common} l={l} strip={strip} className={states} style={{ ...markStyle(mark), ...style }} />;
  return (
    <div {...common} className={cn(timedClass(l), "absolute", states)} style={{ ...timedStyle(l), ...markStyle(mark), ...style }}>
      <LookTitle l={l} />
      {height >= 30 && <p className="truncate text-muted-foreground">{itemTime(item)}</p>}
      <PersonMarks people={l.people} strip={strip} />
      {mark && !ghost && (
        <span
          className="pointer-events-none absolute bottom-0.5 left-1.5 rounded px-1 text-[9px] leading-tight font-medium text-white"
          style={{ backgroundColor: mark.color }}
        >
          {mark.name}
        </span>
      )}
      {onResizeDown && <div onPointerDown={onResizeDown} className="absolute inset-x-0 bottom-0 h-1.5 cursor-ns-resize" aria-hidden />}
    </div>
  );
}

/** Height of a band label (title and hours) in minutes of the grid. */
const LABEL_MIN = (30 / HOUR_PX) * 60;

/** Space between a moved band label and the item above it, in minutes of the grid (6 px). */
const LABEL_GAP_MIN = (6 / HOUR_PX) * 60;

/** First minute inside the band where its label does not cover an item drawn over it (else the band start). */
function freeLabelMinute(band: Item, over: Item[]): number {
  let t = itemStart(band);
  for (;;) {
    // Drawn end: short items are at least 18 px tall on the grid.
    const drawnEnd = (x: Item) => Math.max(itemEnd(x), itemStart(x) + (18 / HOUR_PX) * 60);
    const hit = over.find((x) => itemStart(x) < t + LABEL_MIN && drawnEnd(x) > t);
    if (!hit) return t;
    // Below the covering item, with a small gap so the two titles do not touch.
    t = drawnEnd(hit) + LABEL_GAP_MIN;
    if (t + LABEL_MIN > itemEnd(band)) return itemStart(band);
  }
}

/** A long item (8 h or more, e.g. a work day) as a quiet dashed band behind its hours, with a small label (as on Bugün). */
function LongBand({
  item,
  lane,
  labelAt,
  unmarked,
  onClick,
}: {
  item: LongItem;
  lane: React.CSSProperties;
  /** Minute of the day where the label sits (moved down when an item covers the band start). */
  labelAt: number;
  unmarked: boolean;
  onClick: () => void;
}) {
  const { state } = useStore();
  const top = ((itemStart(item) - START_H * 60) / 60) * HOUR_PX;
  const height = ((itemEnd(item) - itemStart(item)) / 60) * HOUR_PX;
  const l = lookOf(state, item);
  const strip = showOwnerStrip(state);
  return (
    <>
      <div className={cn("pointer-events-none absolute", bandClass(item.status))} style={{ top, height, ...lane }}>
        <PersonMarks people={l.people} strip={strip} photos={false} />
      </div>
      <div className="pointer-events-none absolute" style={{ top: top + ((labelAt - itemStart(item)) / 60) * HOUR_PX, ...lane }}>
        <button
          type="button"
          onClick={onClick}
          title={`${l.title} · ${itemTime(item)}`}
          className={cn(
            "pointer-events-auto block w-full px-2 py-1 text-left",
            strip && l.people.length > 0 && "pr-2.5",
            unmarked && "outline-2 outline-offset-[-2px] outline-amber-500 outline-dashed",
          )}
        >
          <BandLabel l={l} time={itemTime(item)} />
        </button>
      </div>
    </>
  );
}

/** A multi-day task part or event as one bar across its days. */
function SpanBar({ item, style, cutStart, cutEnd, onClick }: { item: LongItem; style: React.CSSProperties; cutStart: boolean; cutEnd: boolean; onClick: () => void }) {
  const { state } = useStore();
  const l = lookOf(state, item);
  const strip = showOwnerStrip(state);
  const Icon = l.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      title={`${l.title} · ${fmt(item.date, "d MMM")} – ${fmt(item.endDate!, "d MMM")}`}
      className={cn(
        "relative flex h-5 min-w-0 items-center gap-1 overflow-hidden px-1.5 text-left text-[11px] font-medium",
        cutStart ? "rounded-l-none" : "rounded-l-md",
        cutEnd ? "rounded-r-none" : "rounded-r-md",
        l.routine && "border border-dashed bg-muted/40 text-muted-foreground",
        strip && l.people.length > 0 && "pr-2",
        item.status === "done" && "opacity-55",
        item.status === "missed" && "text-red-600 line-through opacity-60 dark:text-red-400",
      )}
      style={{ ...style, ...timedStyle(l) }}
    >
      {item.status === "done" && <Check className="size-3 shrink-0 text-emerald-600" />}
      {Icon && <Icon className="size-3 shrink-0" style={{ color: l.iconColor }} />}
      {l.category && <CategoryDot category={l.category} className="size-1.5" />}
      <span className="truncate">{l.title}</span>
      <span className="shrink-0 font-normal text-muted-foreground">
        {fmt(item.date, "d")}–{fmt(item.endDate!, "d MMM")}
      </span>
      <span className="ml-auto flex shrink-0 -space-x-1">
        {l.people.map((u) => (
          <span key={u.id} className="size-2 rounded-full ring-1 ring-background" style={{ background: u.color }} />
        ))}
      </span>
      <PersonMarks people={l.people} strip={strip} photos={false} />
    </button>
  );
}

export default function CalendarPage() {
  const { state, dispatch } = useStore();
  const { openTask, openNew } = useTaskDialog();
  const detail = usePanel();
  const mobile = useIsMobile();
  const baseWeek = state.activeSprint?.startDate ?? weekStart(state.today);
  const [week, setWeek] = useState(baseWeek);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [fetchedTasks, setFetchedTasks] = useState<Task[]>([]);
  const [nowMin, setNowMin] = useState(nowMinutes);
  const gridRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Height of the sticky day header, so the labels of background events stick just below it.
  const headerRef = useRef<HTMLDivElement>(null);
  const [headerH, setHeaderH] = useState(64);
  useEffect(() => {
    const el = headerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeaderH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const dates = weekDates(week);
  const { events, setEvents, habitLogs, setHabitLogs } = useCalendarItems(dates[0], dates[6]);
  const holidays = useHolidays(dates[0], dates[6]);
  const shownDays = [0, 1, 2, 3, 4, 5, 6];
  // "Sprint görevleri" side panel: default open on wide screens; the choice is remembered on this device.
  const [sidePanel, setSidePanel] = useState(() => {
    try {
      const saved = localStorage.getItem("la.calendarPanel");
      if (saved) return saved === "1";
    } catch {}
    return window.matchMedia("(min-width: 1280px)").matches;
  });
  const toggleSidePanel = () =>
    setSidePanel((open) => {
      try {
        localStorage.setItem("la.calendarPanel", open ? "0" : "1");
      } catch {}
      return !open;
    });
  // Arrows move one week. Bugün is the day view (openwiki/today.md).
  const step = (dir: 1 | -1) => setWeek(addDays(week, 7 * dir));
  const goNow = () => setWeek(baseWeek);
  const v = state.versions;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 7 * HOUR_PX });
    const t = setInterval(() => setNowMin(nowMinutes()), 60_000);
    return () => clearInterval(t);
  }, []);

  // Tasks of weeks outside the open sprints (closed sprints) come from the server.
  useEffect(() => {
    void api.get<Task[]>(`/api/calendar?from=${dates[0]}&to=${dates[6]}`).then(setFetchedTasks);
  }, [week, v["task.delete"], v["sprint.changed"]]);


  const tasksById = useMemo(() => {
    const m = new Map<number, Task>();
    for (const t of fetchedTasks) m.set(t.id, t);
    for (const t of Object.values(state.tasks)) m.set(t.id, t);
    return m;
  }, [fetchedTasks, state.tasks]);

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    for (const t of tasksById.values()) {
      if (!matchesView(t, state.view) || t.cancelledAt) continue;
      for (const b of t.blocks) {
        if (b.date > dates[6] || (b.endDate ?? b.date) < dates[0]) continue;
        if (b.endDate && b.startTime) {
          // Timed multi-day part: one piece per shown day, like a multi-day event.
          for (const day of dates) {
            if (day < b.date || day > b.endDate) continue;
            const start = day === b.date ? b.startTime : "00:00";
            const end = day === b.endDate ? (b.endTime ?? "23:59") : "23:59";
            if (end <= start) continue;
            out.push({ key: `b${b.id}@${day}`, kind: "block", date: day, endDate: null, startTime: start, endTime: end, status: b.status, block: b, task: t, segment: true });
          }
          continue;
        }
        out.push({ key: `b${b.id}`, kind: "block", date: b.date, endDate: b.endDate, startTime: b.startTime, endTime: b.endTime, status: b.status, block: b, task: t });
      }
    }
    for (const e of events) {
      if (!eventMatchesView(e, state.view)) continue;
      if (e.endDate && e.startTime) {
        // Timed multi-day event: one piece per shown day on the hour grid.
        for (const day of dates) {
          if (day < e.date || day > e.endDate) continue;
          const start = day === e.date ? e.startTime : "00:00";
          const end = day === e.endDate ? (e.endTime ?? "23:59") : "23:59";
          if (end <= start) continue; // e.g. ends at 00:00
          out.push({ key: `e${e.id}@${day}`, kind: "event", date: day, endDate: null, startTime: start, endTime: end, status: e.status, event: e, segment: true });
        }
        continue;
      }
      out.push({ key: `e${e.id}`, kind: "event", date: e.date, endDate: e.endDate, startTime: e.startTime, endTime: e.endTime, status: e.status, event: e });
    }
    const habits = new Map(state.habits.map((h) => [h.id, h]));
    for (const l of habitLogs) {
      const habit = habits.get(l.habitId);
      if (!habit || (typeof state.view === "number" ? l.userId !== state.view : state.view === "shared")) continue;
      out.push({ key: `h${l.id}`, kind: "habit", date: l.date, endDate: null, startTime: l.startTime, endTime: l.endTime, status: habit.kind === "good" ? l.status : "planned", log: l, habit });
    }
    return out;
  }, [tasksById, events, habitLogs, state.habits, state.view, week]);

  // A multi-day event counts once (its first shown piece), judged by the whole event.
  const unmarked = useMemo(
    () =>
      items.filter((i) => {
        if (i.kind === "habit") return i.habit.kind === "good" && isUnmarked(i, state.today, nowMin);
        if (i.kind === "event" && i.segment)
          return items.find((x) => x.kind === "event" && x.event.id === i.event.id) === i && isUnmarked(i.event, state.today, nowMin);
        if (i.kind === "block" && i.segment)
          return items.find((x) => x.kind === "block" && x.block.id === i.block.id) === i && isUnmarked(i.block, state.today, nowMin);
        return isUnmarked(i, state.today, nowMin);
      }),
    [items, state.today, nowMin],
  );
  const unmarkedKeys = useMemo(() => new Set(unmarked.map((i) => i.key)), [unmarked]);

  const sprintFor = (date: string): number | null => {
    for (const s of [state.activeSprint, state.plannedSprint]) if (s && date >= s.startDate && date <= s.endDate) return s.id;
    return null;
  };
  const weekSprint = sprintFor(dates[0]);
  const sideTasks = Object.values(state.tasks)
    .filter(
      (t) =>
        (weekSprint === state.activeSprint?.id ? isActiveWork(t, state) : t.sprintId !== null && t.sprintId === weekSprint) &&
        t.status !== "done" &&
        !t.cancelledAt &&
        // A missed recurring occurrence is over; a normal task with a missed part is still open work.
        !(t.recurringRuleId && t.missedAt) &&
        // Recurring occurrences have their day, except "N times a week" ones: the user picks it here.
        (!t.recurringRuleId || t.blocks.length === 0) &&
        matchesView(t, state.view),
    )
    .sort(compareTasks);

  /** Pointer position to (day index, minutes). */
  const locate = (e: { clientX: number; clientY: number }): { day: number; min: number } => {
    const r = gridRef.current!.getBoundingClientRect();
    const col = Math.floor(((e.clientX - r.left) / r.width) * shownDays.length);
    const dayIdx = shownDays[Math.max(0, Math.min(shownDays.length - 1, col))];
    const min = clampMin(snap(START_H * 60 + ((e.clientY - r.top) / HOUR_PX) * 60));
    return { day: dayIdx, min };
  };

  const openItem = (it: Item) => {
    if (it.kind === "block") openTask(it.task.id, { blockId: it.block.id });
    else if (it.kind === "habit") detail.open({ kind: "habit", draft: { ...it.log } });
    else detail.open({ kind: "event", draft: { ...it.event } });
  };

  // Local updates so a drag result shows at once; the server answer (SSE) follows.
  const moveLocal = (it: Item, patch: { date: string; startTime: string | null; endTime: string | null }) => {
    if (it.kind === "block") {
      const t = tasksById.get(it.task.id);
      if (!t) return;
      const blocks = t.blocks.map((b) => (b.id === it.block.id ? { ...b, ...patch } : b));
      if (state.tasks[t.id]) dispatch({ type: "task", task: { ...t, blocks } });
      else setFetchedTasks((list) => list.map((x) => (x.id === t.id ? { ...x, blocks } : x)));
      void api.patch(`/api/blocks/${it.block.id}`, patch);
    } else if (it.kind === "habit") {
      setHabitLogs((list) => list.map((l) => (l.id === it.log.id ? { ...l, ...patch } : l)));
      void api.patch(`/api/habit-logs/${it.log.id}`, patch);
    } else {
      setEvents((list) => list.map((e) => (e.id === it.event.id ? { ...e, ...patch } : e)));
      void api.patch(`/api/calendar-events/${it.event.id}`, patch);
    }
  };

  const onGridDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || e.target !== e.currentTarget || e.pointerType !== "mouse") return;
    const { day: d, min } = locate(e);
    gridRef.current!.setPointerCapture(e.pointerId);
    setDrag({ kind: "create", day: d, from: min, toDay: d, to: min + 60 });
  };

  const onGridClick = (e: React.MouseEvent) => {
    if (!mobile || e.target !== e.currentTarget) return;
    const { day: d, min } = locate(e);
    const start = Math.floor(min / 60) * 60;
    setPanel({ type: "slot", slot: { date: dates[d], startTime: minutesToTime(start), endTime: minutesToTime(Math.min(start + 60, DAY_END)) } });
  };

  const startMove = (it: Item, at: { clientX: number; clientY: number }, pointerId: number, touch: boolean) => {
    try {
      gridRef.current!.setPointerCapture(pointerId);
    } catch {}
    const { min } = locate(at);
    setDrag({ kind: "move", item: it, day: dates.indexOf(it.date), start: itemStart(it), dur: itemEnd(it) - itemStart(it), grab: min - itemStart(it), moved: false, touch });
  };

  // Touch: a press of PRESS_MS without moving starts a move, so a swipe still scrolls. A tap opens the item (onClick).
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const lastPointer = useRef<string>("mouse");
  const justMoved = useRef(false);
  const touchDragging = useRef(false);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => {
    // While a touch move runs, the page must not scroll (non-passive listener, so preventDefault works).
    const block = (ev: TouchEvent) => {
      if (touchDragging.current && ev.cancelable) ev.preventDefault();
    };
    document.addEventListener("touchmove", block, { passive: false });
    return () => document.removeEventListener("touchmove", block);
  }, []);

  const onItemDown = (it: Item) => (e: React.PointerEvent) => {
    e.stopPropagation();
    lastPointer.current = e.pointerType;
    // A day piece of a multi-day event cannot be dragged; a click opens the event.
    const fixed = it.kind !== "habit" && it.segment;
    if (e.pointerType === "mouse") {
      if (e.button !== 0) return;
      if (fixed) return void openItem(it);
      return startMove(it, e, e.pointerId, false);
    }
    if (fixed) return;
    cancelPress();
    const { clientX, clientY, pointerId } = e;
    press.current = {
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => {
        press.current = null;
        touchDragging.current = true;
        navigator.vibrate?.(15);
        startMove(it, { clientX, clientY }, pointerId, true);
      }, PRESS_MS),
    };
  };

  /** Click (tap) on an item: touch and pen open it here; a mouse opens it on release (onUp). */
  const onItemClick = (it: Item) => () => {
    if (lastPointer.current === "mouse" || justMoved.current) return;
    openItem(it);
  };

  const onResizeDown = (it: Item) => (e: React.PointerEvent) => {
    e.stopPropagation();
    if (e.pointerType !== "mouse") return;
    if (it.kind !== "habit" && it.segment) return;
    gridRef.current!.setPointerCapture(e.pointerId);
    setDrag({ kind: "resize", item: it, day: dates.indexOf(it.date), start: itemStart(it), end: itemEnd(it) });
  };

  const onMove = (e: React.PointerEvent) => {
    // Moving before the long press ends: it is a scroll, not a drag.
    if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 8) cancelPress();
    if (!drag) return;
    const { day: d, min } = locate(e);
    if (drag.kind === "create") {
      const d0 = shownDays.indexOf(drag.day);
      const d1 = shownDays.indexOf(d);
      if (d1 > d0) setDrag({ ...drag, toDay: d, to: Math.max(min, START_H * 60 + SNAP) });
      else setDrag({ ...drag, toDay: drag.day, to: Math.max(min, drag.from + SNAP) });
    }
    else if (drag.kind === "resize") setDrag({ ...drag, end: Math.max(min, drag.start + SNAP) });
    else {
      const start = clampMin(Math.min(min - drag.grab, END_H * 60 - drag.dur));
      if (start !== drag.start || d !== drag.day) setDrag({ ...drag, start, day: d, moved: true });
    }
  };

  const onUp = () => {
    cancelPress();
    touchDragging.current = false;
    if (!drag) return;
    const d = dates[drag.day];
    if (drag.kind === "create") {
      const endDate = drag.toDay !== drag.day ? dates[drag.toDay] : null;
      setPanel({ type: "slot", slot: { date: d, endDate, startTime: minutesToTime(drag.from), endTime: minutesToTime(Math.min(drag.to, DAY_END)) } });
    } else if (drag.kind === "resize") {
      moveLocal(drag.item, { date: drag.item.date, startTime: drag.item.startTime, endTime: minutesToTime(Math.min(drag.end, DAY_END)) });
    } else if (!drag.moved) {
      if (!drag.touch) openItem(drag.item);
    } else {
      // A tap may still fire a click after the move ends: ignore it once.
      justMoved.current = true;
      window.setTimeout(() => (justMoved.current = false), 400);
      moveLocal(drag.item, { date: d, startTime: minutesToTime(drag.start), endTime: minutesToTime(Math.min(drag.start + drag.dur, DAY_END)) });
    }
    setDrag(null);
  };

  // HTML5 drop of a sprint task from the side list: adds a new part.
  const onDrop = (e: React.DragEvent, allDayDate?: string) => {
    e.preventDefault();
    const id = Number(e.dataTransfer.getData("text/task-id"));
    if (!id) return;
    if (allDayDate) {
      void api.post(`/api/tasks/${id}/blocks`, { date: allDayDate });
      return;
    }
    const { day: d, min } = locate(e);
    void api.post(`/api/tasks/${id}/blocks`, { date: dates[d], startTime: minutesToTime(min), endTime: minutesToTime(Math.min(min + 60, DAY_END)) });
  };

  const colWidth = `${100 / shownDays.length}%`;
  const weekLabel = `${fmt(dates[0], "d MMM")} – ${fmt(dates[6], "d MMM yyyy")}`;
  const closePanel = () => setPanel(null);

  const holidayOf = (d: string) => holidays.get(d);
  // Multi-day items: one bar across their days (week view) or on each day (day view).
  const spans = items
    .filter(isLong)
    .filter((i) => i.endDate)
    .filter((i) => shownDays.some((k) => dates[k] >= i.date && dates[k] <= i.endDate!))
    .sort((a, b) => a.date.localeCompare(b.date) || b.endDate!.localeCompare(a.endDate!));
  const allDay = (d: string) =>
    items.filter((i) => i.date === d && !i.startTime && !i.endDate).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "event" ? -1 : 1));
  const timed = (d: string) => items.filter((i) => i.date === d && i.startTime && !isBackground(i));
  const backgrounds = (d: string) => items.filter(isLong).filter((i) => i.date === d && i.startTime && isBackground(i));

  return (
    // The page fits the screen; only the calendar body scrolls (day header stays on top).
    <div className="flex h-[calc(100dvh-10rem)] flex-col gap-3 md:h-[calc(100dvh-6rem-1px)]">
      <MotivationBanner className="shrink-0" />
      <PageToolbar
        left={
          <>
            <div className="flex items-center gap-1">
              <Button variant="outline" size="icon" className="size-8" onClick={() => step(-1)} aria-label="Önceki hafta">
                <ChevronLeft className="size-4" />
              </Button>
              <Button variant="outline" size="sm" className="h-8" onClick={goNow}>
                Bu sprint
              </Button>
              <Button variant="outline" size="icon" className="size-8" onClick={() => step(1)} aria-label="Sonraki hafta">
                <ChevronRight className="size-4" />
              </Button>
            </div>
            <span className="text-sm font-medium">{weekLabel}</span>
            {unmarked.length > 0 && (
              <Button variant="outline" size="sm" className="h-8 border-amber-500/60 text-amber-700 dark:text-amber-400" onClick={() => setPanel({ type: "unmarked" })}>
                <AlertCircle className="size-4" /> İşaretlenmemiş ({unmarked.length})
              </Button>
            )}
          </>
        }
        right={
          <>
            <ViewTabs />
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              onClick={() => setPanel({ type: "slot", slot: { date: dates.includes(state.today) ? state.today : dates[0], startTime: null, endTime: null } })}
            >
              <Plus className="size-4" /> Ekle
            </Button>
            {!mobile && (
              <Button
                variant={sidePanel ? "secondary" : "outline"}
                size="icon"
                className="hidden size-8 lg:inline-flex"
                onClick={() => toggleSidePanel()}
                aria-pressed={sidePanel}
                title={sidePanel ? "Sprint görevlerini gizle" : "Sprint görevlerini göster"}
              >
                <PanelRight className="size-4" />
              </Button>
            )}
          </>
        }
      />

      <div className="flex min-h-0 flex-1 gap-3">
        <div ref={scrollRef} className="thin-scroll min-w-0 flex-1 overflow-auto overscroll-contain rounded-lg border">
          {/* Phones: the 7 columns keep a minimum width and the week scrolls sideways (Bugün is the day view). */}
          <div className="min-w-[44rem] md:min-w-0">
          {/* Day headers + all-day row. The stable gutter keeps columns aligned with the scrolling grid. */}
          <div ref={headerRef} className={cn("sticky top-0 z-30 flex border-b bg-background/95 backdrop-blur", spans.length > 0 && "mb-[var(--spans-h)]")} style={{ ["--spans-h" as string]: `${spans.length * 24 + 8}px` }}>
            <div className="w-11 shrink-0 border-r text-[10px] text-muted-foreground" />
            {shownDays.map((i) => (
              <div key={i} className="min-w-0 flex-1 border-r last:border-r-0" style={{ width: colWidth }}>
                <div className={cn("px-1.5 py-1 text-center text-xs", dates[i] === state.today && "font-semibold text-primary")}>
                  {WEEKDAY_SHORT[i]}{" "}
                  <span className={cn(dates[i] === state.today && "rounded-full bg-primary px-1.5 text-primary-foreground")}>{fmt(dates[i], "d")}</span>
                </div>
                <div
                  className="thin-scroll max-h-24 min-h-10 space-y-1 overflow-y-auto p-1"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => onDrop(e, dates[i])}
                  onDoubleClick={(e) => e.target === e.currentTarget && setPanel({ type: "slot", slot: { date: dates[i], startTime: null, endTime: null } })}
                >
                  {holidayOf(dates[i])?.map((h) => (
                    <div
                      key={h.name}
                      title={h.half ? `${h.name} (13:00'dan sonra tatil)` : h.name}
                      className="truncate rounded bg-rose-500/10 px-1.5 py-0.5 text-[11px] text-rose-700 dark:text-rose-300"
                    >
                      {h.half ? "½ " : ""}
                      {h.name}
                    </div>
                  ))}
                  {allDay(dates[i]).map((it) => (
                    <ItemBox key={it.key} item={it} compact unmarked={unmarkedKeys.has(it.key)} onClick={() => openItem(it)} />
                  ))}
                </div>
              </div>
            ))}
            {spans.length > 0 && (
              <div className="absolute inset-x-0 top-full flex border-b bg-background/95 backdrop-blur">
                <div className="w-11 shrink-0 border-r" />
                <div className="grid flex-1 gap-y-1 px-0.5 py-1" style={{ gridTemplateColumns: `repeat(${shownDays.length}, minmax(0, 1fr))` }}>
                  {spans.map((it) => {
                    const from = shownDays.findIndex((k) => dates[k] >= it.date);
                    const lastIdx = shownDays.reduce((acc, k, idx) => (dates[k] <= it.endDate! ? idx : acc), from);
                    return (
                      <SpanBar
                        key={it.key}
                        item={it}
                        cutStart={it.date < dates[shownDays[0]]}
                        cutEnd={it.endDate! > dates[shownDays[shownDays.length - 1]]}
                        style={{ gridColumn: `${Math.max(0, from) + 1} / ${lastIdx + 2}` }}
                        onClick={() => openItem(it)}
                      />
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Hour grid */}
          <div>
            <div className="flex">
              <div className="relative w-11 shrink-0 border-r" style={{ height: GRID_H }}>
                {Array.from({ length: END_H - START_H }, (_, h) => (
                  <span key={h} className="absolute right-1 -translate-y-1/2 text-[10px] text-muted-foreground" style={{ top: h * HOUR_PX }}>
                    {h > 0 && `${String(START_H + h).padStart(2, "0")}:00`}
                  </span>
                ))}
              </div>
              <div
                ref={gridRef}
                className="relative flex-1 touch-pan-y"
                style={{ height: GRID_H, backgroundImage: `repeating-linear-gradient(to bottom, var(--border) 0 1px, transparent 1px ${HOUR_PX}px)` }}
                onPointerDown={onGridDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={() => {
                  cancelPress();
                  touchDragging.current = false;
                  setDrag(null);
                }}
                onClick={onGridClick}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => onDrop(e)}
              >
                {shownDays.map((_, idx) => (
                  <div key={idx} className="pointer-events-none absolute inset-y-0 border-r last:border-r-0" style={{ left: `calc(${colWidth} * ${idx})`, width: colWidth }} />
                ))}
                {shownDays.map((i, idx) =>
                  dates[i] === state.today ? <NowLine key="now" min={nowMin} left={`calc(${colWidth} * ${idx})`} width={colWidth} /> : null,
                )}
                <FocusTrack dates={dates} columns={shownDays} colWidth={colWidth} hourPx={HOUR_PX} />
                {/* Long items (8 h or more) are a background band with a label; the label moves down when an item covers its place. */}
                {shownDays.map((i, idx) => {
                  const bands = backgrounds(dates[i]);
                  const dayItems = timed(dates[i]);
                  const lanes = dayLanes(bands, dayItems);
                  const assigned = assignLanes(bands, dayItems, lanes);
                  return bands.map((it) => {
                    const li = lanes.indexOf(ownerOf(it) ?? -1);
                    const lane =
                      li >= 0
                        ? { left: `calc(${colWidth} * ${idx} + ${colWidth} * ${li / lanes.length})`, width: `calc(${colWidth} / ${lanes.length})` }
                        : { left: `calc(${colWidth} * ${idx})`, width: colWidth };
                    // Items drawn over this band: same lane, or full-column items (all items when the band is full width).
                    const over = dayItems.filter((x) => {
                      const xl = assigned.get(x.key) ?? -1;
                      return (li < 0 ? true : xl === li || xl === -1) && overlaps(it, x);
                    });
                    return (
                      <LongBand
                        key={it.key}
                        item={it}
                        lane={lane}
                        labelAt={freeLabelMinute(it, over)}
                        unmarked={unmarkedKeys.has(it.key)}
                        onClick={() => openItem(it)}
                      />
                    );
                  });
                })}
                {shownDays.map((i, idx) => {
                  // The dragged item stays in the DOM (faint): on a touch screen its touch events must keep reaching
                  // the document, else the page scrolls and the drag stops.
                  const list = timed(dates[i]);
                  const draggedKey = drag && drag.kind !== "create" ? drag.item.key : null;
                  const bands = backgrounds(dates[i]);
                  const lanes = dayLanes(bands, list);
                  const assigned = assignLanes(bands, list, lanes);
                  const groups = new Map<number, Item[]>();
                  for (const it of list) {
                    const lane = assigned.get(it.key) ?? -1;
                    groups.set(lane, [...(groups.get(lane) ?? []), it]);
                  }
                  const lay = new Map<string, { col: number; cols: number; lane: number }>();
                  for (const [lane, group] of groups) for (const [k, v] of layoutDay(group)) lay.set(k, { ...v, lane });
                  return list.map((it) => {
                    const l = lay.get(it.key)!;
                    const base = l.lane >= 0 ? `${colWidth} * ${idx} + ${colWidth} * ${l.lane / lanes.length}` : `${colWidth} * ${idx}`;
                    const span = l.lane >= 0 ? `${colWidth} / ${lanes.length}` : colWidth;
                    const top = ((itemStart(it) - START_H * 60) / 60) * HOUR_PX;
                    const height = Math.max(((itemEnd(it) - itemStart(it)) / 60) * HOUR_PX, 18);
                    return (
                      <ItemBox
                        key={it.key}
                        item={it}
                        unmarked={unmarkedKeys.has(it.key)}
                        style={{
                          top,
                          height,
                          left: `calc(${base} + (${span} - 4px) * ${l.col / l.cols} + 2px)`,
                          width: `calc((${span} - 4px) / ${l.cols} - 2px)`,
                          ...(it.key === draggedKey ? { opacity: 0.3 } : {}),
                        }}
                        onPointerDown={onItemDown(it)}
                        onResizeDown={mobile ? undefined : onResizeDown(it)}
                        onClick={onItemClick(it)}
                      />
                    );
                  });
                })}
                {drag &&
                  shownDays.includes(drag.day) &&
                  (() => {
                    const idx = shownDays.indexOf(drag.day);
                    const left = `calc(${colWidth} * ${idx} + 2px)`;
                    const width = `calc(${colWidth} - 4px)`;
                    if (drag.kind === "create") {
                      // One dashed box per day: first day from the start, middle days whole, last day to the end.
                      const last = Math.max(idx, shownDays.indexOf(drag.toDay));
                      const label =
                        drag.toDay !== drag.day
                          ? `${fmt(dates[drag.day], "EEE")} ${minutesToTime(drag.from)} → ${fmt(dates[drag.toDay], "EEE")} ${minutesToTime(Math.min(drag.to, DAY_END))}`
                          : `${minutesToTime(drag.from)}–${minutesToTime(Math.min(drag.to, DAY_END))}`;
                      return Array.from({ length: last - idx + 1 }, (_, k) => {
                        const from = k === 0 ? drag.from : START_H * 60;
                        const to = idx + k === last ? drag.to : END_H * 60;
                        return (
                          <div
                            key={k}
                            className="pointer-events-none absolute rounded-md border-2 border-dashed border-primary/60 bg-primary/10 px-1.5 text-[11px]"
                            style={{ top: ((from - START_H * 60) / 60) * HOUR_PX, height: ((to - from) / 60) * HOUR_PX, left: `calc(${colWidth} * ${idx + k} + 2px)`, width }}
                          >
                            {k === 0 && label}
                          </div>
                        );
                      });
                    }
                    const start = drag.start;
                    const end = drag.kind === "move" ? drag.start + drag.dur : drag.end;
                    const ghost = { ...drag.item, startTime: minutesToTime(start), endTime: minutesToTime(Math.min(end, DAY_END)) } as Item;
                    return (
                      <ItemBox
                        ghost
                        item={ghost}
                        unmarked={false}
                        style={{ top: ((start - START_H * 60) / 60) * HOUR_PX, height: ((end - start) / 60) * HOUR_PX, left, width }}
                      />
                    );
                  })()}
              </div>
            </div>
          </div>
          </div>
        </div>

        {/* Sprint tasks: same card design as Bugün's side list; drag onto the grid to add a part (desktop). */}
        {!mobile && sidePanel && !detail.current && (() => {
          const dueOrLate = sideTasks.filter((t) => t.dueDate && t.dueDate <= state.today);
          const rest = sideTasks.filter((t) => !(t.dueDate && t.dueDate <= state.today));
          const renderSideTask = (t: Task) => {
            const next = t.blocks.filter((b) => b.status === "planned" && b.date >= state.today).sort((a, b) => a.date.localeCompare(b.date))[0];
            const late = !!t.dueDate && t.dueDate < state.today;
            return (
              <div
                key={t.id}
                draggable
                role="button"
                tabIndex={0}
                onDragStart={(e) => e.dataTransfer.setData("text/task-id", String(t.id))}
                onClick={() => openTask(t.id)}
                onKeyDown={(e) => e.key === "Enter" && openTask(t.id)}
                className="flex cursor-grab items-center gap-2 rounded-lg border bg-card px-2.5 py-2 hover:bg-accent/40 active:cursor-grabbing"
              >
                <GripVertical className="-ml-1 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
                <CategoryDot category={state.categories.find((c) => c.id === t.categoryId)} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{t.title}</p>
                  <p className="flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
                    {t.priority >= 2 && (
                      <span className={cn("flex items-center gap-0.5", t.priority === 3 ? "text-red-500" : "text-amber-500")}>
                        <Flag className="size-3" /> {PRIORITY_LABEL[t.priority]}
                      </span>
                    )}
                    {t.dueDate && <span className={cn(late && "font-medium text-red-500")}>Son: {shortDate(t.dueDate)}</span>}
                    {next ? (
                      <span className="flex items-center gap-0.5">
                        <CalendarClock className="size-3" /> {fmt(next.date, "EEE")} planlı
                      </span>
                    ) : t.blocks.length > 0 ? (
                      <span>{t.blocks.length} parça</span>
                    ) : (
                      <span>takvimde yok</span>
                    )}
                    {t.progress > 0 && <span className="tabular-nums">%{t.progress}</span>}
                  </p>
                </div>
                <SpBadge sp={t.sp} />
                <Assignees ids={t.assigneeIds} />
              </div>
            );
          };
          return (
            <aside className="hidden min-h-0 w-72 shrink-0 flex-col gap-2 lg:flex">
              <h3 className="text-sm font-medium">Sprint görevleri</h3>
              {sideTasks.length === 0 && <p className="text-xs text-muted-foreground">Açık görev yok.</p>}
              <div className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
                {dueOrLate.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-red-500">Son tarihi bugün veya geçmiş ({dueOrLate.length})</p>
                    {dueOrLate.map(renderSideTask)}
                  </div>
                )}
                {rest.length > 0 && (
                  <div className="space-y-1.5">
                    {dueOrLate.length > 0 && <p className="text-xs font-medium text-muted-foreground">Diğerleri ({rest.length})</p>}
                    {rest.map(renderSideTask)}
                  </div>
                )}
              </div>
            </aside>
          );
        })()}
      </div>

      <Dialog open={!!panel} onOpenChange={(o) => !o && closePanel()}>
        <DialogContent
          className="thin-scroll max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-md"
          // Do not focus (and select) the first field on open; empty forms focus their title with autoFocus.
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          {panel?.type === "slot" && (
            <SlotPanel
              slot={panel.slot}
              onClose={closePanel}
              onNewTask={() => {
                const s = panel.slot;
                closePanel();
                openNew({ date: s.date, endDate: s.endDate ?? null, startTime: s.startTime, endTime: s.endTime, sprintId: sprintFor(s.date) });
              }}
              onNewEvent={() => {
                const s = panel.slot;
                closePanel();
                detail.open({ kind: "event", draft: { ...s } });
              }}
              onNewHabit={(kind) => {
                const s = panel.slot;
                closePanel();
                detail.open({ kind: "habit", draft: { kind, date: s.date, startTime: s.startTime, endTime: s.endTime } });
              }}
            />
          )}
          {panel?.type === "unmarked" && (
            <UnmarkedPanel items={unmarked as UnmarkedItem[]} onChanged={() => setNowMin(nowMinutes())} />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function NowLine({ min, left, width }: { min: number; left: string; width: string }) {
  if (min < START_H * 60) return null;
  return (
    <div className="pointer-events-none absolute z-10 h-0.5 bg-red-500" style={{ top: ((min - START_H * 60) / 60) * HOUR_PX, left, width }}>
      <span className="absolute -top-1 -left-1 size-2.5 rounded-full bg-red-500" />
    </div>
  );
}
