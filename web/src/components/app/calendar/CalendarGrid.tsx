// Shared calendar grid used by both Takvim (7 days) and Bugün (1 day).
// Supports: moving task parts / events / habits, bottom-edge resizing, all-day <-> timed drag,
// unmarked amber highlight with inline ✓ / ✕ quick-mark buttons, mobile horizontal scroll,
// and mobile long-press-and-drag range creation. See openwiki/calendar.md.
import type { BadHabit, CalendarEvent, HabitLog, MarkStatus, Task, TaskBlock } from "@shared/types.ts";
import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fmt } from "@/lib/dates";
import { hoverProps, markStyle, usePartnerMark } from "@/lib/hover";
import { useStore } from "@/lib/store";
import { WEEKDAY_SHORT } from "@/lib/strings";
import { cn } from "@/lib/utils";
import {
  formatVisualHour,
  MIDNIGHT_MIN,
  VISUAL_DAY_END_H,
  VISUAL_DAY_START_H,
  visualMinToClock,
  visualNow,
  visualSlotToReal,
  visualSpanToReal,
} from "@/lib/visualDay";
import { CategoryDot, EpicTag } from "../common";
import { FocusTrack } from "../focus/FocusTrack";
import type { Slot } from "./CalendarDialogs";
import {
  AllDayCard,
  bandClass,
  BandLabel,
  LONG_BAND_MINUTES,
  LookTitle,
  lookOf,
  PersonMarks,
  QuickMarkButtons,
  showOwnerStrip,
  timedClass,
  timedStyle,
  totalSpanMinutes,
} from "./ItemLook";

const START_H = VISUAL_DAY_START_H;
const END_H = VISUAL_DAY_END_H;
const SNAP = 15;
const PRESS_MS = 300; // touch long-press threshold for move or range create

export type GridItem =
  | {
      key: string;
      kind: "block";
      date: string;
      endDate: string | null;
      startTime: string | null;
      endTime: string | null;
      startMin?: number;
      endMin?: number;
      status: TaskBlock["status"];
      block: TaskBlock;
      task: Task;
      segment?: boolean;
    }
  | {
      key: string;
      kind: "event";
      date: string;
      endDate: string | null;
      startTime: string | null;
      endTime: string | null;
      startMin?: number;
      endMin?: number;
      status: CalendarEvent["status"];
      event: CalendarEvent;
      segment?: boolean;
    }
  | {
      key: string;
      kind: "habit";
      date: string;
      endDate: string | null;
      startTime: string | null;
      endTime: string | null;
      startMin?: number;
      endMin?: number;
      status: MarkStatus;
      log: HabitLog;
      habit: BadHabit;
      segment?: boolean;
    };

export type MovePatch = { date: string; endDate?: string | null; startTime: string | null; endTime: string | null };

type LongItem = Exclude<GridItem, { kind: "habit" }>;
const isLong = (i: GridItem): i is LongItem => i.kind !== "habit";
const isBackground = (i: GridItem) => {
  if (i.kind === "habit") return false;
  const whole = i.kind === "event" ? i.event : i.block;
  return totalSpanMinutes(whole) >= LONG_BAND_MINUTES;
};

type Drag =
  | { kind: "create"; anchorDay: number; anchorMin: number; curDay: number; curMin: number; moved: boolean; touch?: boolean }
  | { kind: "move"; item: GridItem; day: number; start: number; dur: number; grab: number; moved: boolean; toAllDay?: boolean; touch?: boolean }
  | { kind: "resize"; item: GridItem; day: number; start: number; end: number };

/** Normalize a create drag in any direction (up/down, left/right) into ordered start..end. */
function createBounds(drag: Extract<Drag, { kind: "create" }>): { startDay: number; from: number; endDay: number; to: number } {
  if (!drag.moved) {
    return { startDay: drag.anchorDay, from: drag.anchorMin, endDay: drag.anchorDay, to: Math.min(drag.anchorMin + 60, END_H * 60) };
  }
  const forward = drag.curDay > drag.anchorDay || (drag.curDay === drag.anchorDay && drag.curMin >= drag.anchorMin);
  if (forward) {
    const to = drag.curDay === drag.anchorDay ? Math.max(drag.curMin, drag.anchorMin + SNAP) : Math.max(drag.curMin, START_H * 60 + SNAP);
    return { startDay: drag.anchorDay, from: drag.anchorMin, endDay: drag.curDay, to: Math.min(to, END_H * 60) };
  }
  const to = drag.curDay === drag.anchorDay ? Math.max(drag.anchorMin, drag.curMin + SNAP) : Math.max(drag.anchorMin, START_H * 60 + SNAP);
  return { startDay: drag.curDay, from: drag.curMin, endDay: drag.anchorDay, to: Math.min(to, END_H * 60) };
}

const snap = (m: number) => Math.round(m / SNAP) * SNAP;
const clampMin = (m: number) => Math.max(START_H * 60, Math.min(END_H * 60, m));
const itemStart = (i: GridItem) => i.startMin!;
const itemEnd = (i: GridItem) => i.endMin!;

function itemTime(i: GridItem): string {
  const whole = i.kind === "event" && i.segment ? i.event : i.kind === "block" && i.segment ? i.block : null;
  if (whole?.endDate)
    return `${fmt(whole.date, "EEE")} ${whole.startTime} → ${fmt(whole.endDate, "EEE")}${whole.endTime ? ` ${whole.endTime}` : ""}`;
  return i.startTime ? `${i.startTime}${i.endTime ? `–${i.endTime}` : ""}` : "";
}

function layoutDay(items: GridItem[]): Map<string, { col: number; cols: number }> {
  const sorted = [...items].sort((a, b) => itemStart(a) - itemStart(b) || itemEnd(b) - itemEnd(a));
  const out = new Map<string, { col: number; cols: number }>();
  let cluster: GridItem[] = [];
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

const ownerOf = (i: GridItem): number | null => {
  if (i.kind === "habit") return i.log.userId;
  const ids = i.kind === "block" ? i.task.assigneeIds : i.event.attendeeIds;
  return ids.length === 1 ? ids[0] : null;
};
const overlaps = (a: GridItem, b: GridItem) => itemStart(a) < itemEnd(b) && itemStart(b) < itemEnd(a);

function dayLanes(bands: GridItem[], timedItems: GridItem[]): number[] {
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

function assignLanes(bands: GridItem[], list: GridItem[], lanes: number[]): Map<string, number> {
  const map = new Map<string, number>();
  if (lanes.length === 0) {
    for (const it of list) map.set(it.key, -1);
    return map;
  }
  const laned: GridItem[] = [];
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

function freeLabelMinute(band: GridItem, over: GridItem[], hourPx: number): number {
  const labelMin = (30 / hourPx) * 60;
  const gapMin = (6 / hourPx) * 60;
  let t = itemStart(band);
  for (;;) {
    const drawnEnd = (x: GridItem) => Math.max(itemEnd(x), itemStart(x) + (18 / hourPx) * 60);
    const hit = over.find((x) => itemStart(x) < t + labelMin && drawnEnd(x) > t);
    if (!hit) return t;
    t = drawnEnd(hit) + gapMin;
    if (t + labelMin > itemEnd(band)) return itemStart(band);
  }
}

function ItemBox({
  item,
  style,
  unmarked,
  ghost,
  onPointerDown,
  onResizeDown,
  onClick,
  onMark,
  compact,
}: {
  item: GridItem;
  style?: React.CSSProperties;
  unmarked: boolean;
  ghost?: boolean;
  onPointerDown?: (e: React.PointerEvent) => void;
  onResizeDown?: (e: React.PointerEvent) => void;
  onClick?: () => void;
  onMark?: (s: MarkStatus) => void;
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
  if (compact)
    return <AllDayCard {...common} l={l} strip={strip} unmarked={unmarked && !ghost} onMark={onMark} className={states} style={{ ...markStyle(mark), ...style }} />;
  return (
    <div {...common} className={cn(timedClass(l), "absolute", states)} style={{ ...timedStyle(l), ...markStyle(mark), ...style }}>
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <LookTitle l={l} />
          {(height >= 30 || l.epic) && (
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
              {height >= 30 && <span className="truncate text-muted-foreground">{itemTime(item)}</span>}
              {l.epic && <EpicTag epic={l.epic} compact />}
            </div>
          )}
        </div>
        {unmarked && !ghost && onMark && <QuickMarkButtons onMark={onMark} className="relative z-10 mt-0.5" />}
      </div>
      <PersonMarks people={l.people} strip={strip} photos={!unmarked} />
      {mark && !ghost && (
        <span
          className="pointer-events-none absolute bottom-0.5 left-1.5 rounded px-1 text-[9px] leading-tight font-medium text-white"
          style={{ backgroundColor: mark.color }}
        >
          {mark.name}
        </span>
      )}
      {onResizeDown && <div onPointerDown={onResizeDown} className="absolute inset-x-0 bottom-0 h-2 cursor-ns-resize" aria-hidden />}
    </div>
  );
}

function LongBand({
  item,
  lane,
  labelAt,
  hourPx,
  unmarked,
  onClick,
  onMark,
}: {
  item: LongItem;
  lane: React.CSSProperties;
  labelAt: number;
  hourPx: number;
  unmarked: boolean;
  onClick: () => void;
  onMark?: (s: MarkStatus) => void;
}) {
  const { state } = useStore();
  const top = ((itemStart(item) - START_H * 60) / 60) * hourPx;
  const height = ((itemEnd(item) - itemStart(item)) / 60) * hourPx;
  const l = lookOf(state, item);
  const strip = showOwnerStrip(state);
  return (
    <>
      <div className={cn("pointer-events-none absolute", bandClass(item.status))} style={{ top, height, ...lane }}>
        <PersonMarks people={l.people} strip={strip} photos={false} />
      </div>
      <div className="pointer-events-none absolute flex items-center gap-1" style={{ top: top + ((labelAt - itemStart(item)) / 60) * hourPx, ...lane }}>
        <button
          type="button"
          onClick={onClick}
          title={`${l.title} · ${itemTime(item)}`}
          className={cn(
            "pointer-events-auto block min-w-0 flex-1 px-2 py-1 text-left",
            strip && l.people.length > 0 && "pr-2.5",
            unmarked && "outline-2 outline-offset-[-2px] outline-amber-500 outline-dashed",
          )}
        >
          <BandLabel l={l} time={itemTime(item)} />
        </button>
        {unmarked && onMark && <QuickMarkButtons onMark={onMark} className="pointer-events-auto pr-1.5" />}
      </div>
    </>
  );
}

function SpanBar({ item, style, cutStart, cutEnd, onClick }: { item: LongItem; style: React.CSSProperties; cutStart: boolean; cutEnd: boolean; onClick: () => void }) {
  const { state } = useStore();
  const l = lookOf(state, item);
  const strip = showOwnerStrip(state);
  const Icon = l.icon;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => e.key === "Enter" && onClick()}
      title={`${l.title} · ${fmt(item.date, "d MMM")} – ${fmt(item.endDate!, "d MMM")}`}
      className={cn(
        "relative flex h-5 min-w-0 cursor-pointer items-center gap-1 overflow-hidden px-1.5 text-left text-[11px] font-medium",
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
      {l.epic && <EpicTag epic={l.epic} compact />}
      <span className="shrink-0 font-normal text-muted-foreground">
        {fmt(item.date, "d")}–{fmt(item.endDate!, "d MMM")}
      </span>
      <span className="ml-auto flex shrink-0 -space-x-1">
        {l.people.map((u) => (
          <span key={u.id} className="size-2 rounded-full ring-1 ring-background" style={{ background: u.color }} />
        ))}
      </span>
      <PersonMarks people={l.people} strip={strip} photos={false} />
    </div>
  );
}

export interface CalendarGridProps {
  dates: string[];
  items: GridItem[];
  unmarkedKeys: Set<string>;
  holidays?: Map<string, { name: string; half?: boolean }[]>;
  nowMin: number;
  hourPx?: number;
  showFocusTrack?: boolean;
  showDayHeader?: boolean;
  mobile?: boolean;
  onOpenItem: (it: GridItem) => void;
  onMoveItem: (it: GridItem, patch: MovePatch) => void;
  onMarkItem: (it: GridItem, status: MarkStatus) => void;
  onCreateSlot: (slot: Slot) => void;
  onDropExternal?: (kind: "task" | "habit", id: number, target: { date: string; endDate?: string | null; startTime: string | null; endTime: string | null }) => void;
  className?: string;
}

export function CalendarGrid({
  dates,
  items,
  unmarkedKeys,
  holidays,
  nowMin,
  hourPx = 44,
  showFocusTrack = true,
  showDayHeader = true,
  mobile = false,
  onOpenItem,
  onMoveItem,
  onMarkItem,
  onCreateSlot,
  onDropExternal,
  className,
}: CalendarGridProps) {
  const { state } = useStore();
  const [drag, setDrag] = useState<Drag | null>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const allDayRowRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const shownDays = dates.map((_, i) => i);
  const gridH = (END_H - START_H) * hourPx;
  const colWidth = `${100 / shownDays.length}%`;
  const multiDay = dates.length > 1;

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: (7 - START_H) * hourPx });
  }, [hourPx]);

  // Touch long-press state: shared by item moves and empty-slot range creation.
  const press = useRef<{ timer: number; x: number; y: number } | null>(null);
  const lastPointer = useRef<string>("mouse");
  const justMoved = useRef(false);
  const touchDragging = useRef(false);
  const cancelPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(() => {
    const block = (ev: TouchEvent) => {
      if (touchDragging.current && ev.cancelable) ev.preventDefault();
    };
    document.addEventListener("touchmove", block, { passive: false });
    return () => document.removeEventListener("touchmove", block);
  }, []);

  const locate = (e: { clientX: number; clientY: number }): { day: number; min: number; overAllDay: boolean } => {
    const r = gridRef.current!.getBoundingClientRect();
    const col = Math.floor(((e.clientX - r.left) / r.width) * shownDays.length);
    const dayIdx = shownDays[Math.max(0, Math.min(shownDays.length - 1, col))];
    const min = clampMin(snap(START_H * 60 + ((e.clientY - r.top) / hourPx) * 60));
    const ar = allDayRowRef.current?.getBoundingClientRect();
    const overAllDay = !!ar && e.clientY >= ar.top && e.clientY <= ar.bottom;
    return { day: dayIdx, min, overAllDay };
  };

  // Start moving a timed item or an all-day card.
  const startMove = (it: GridItem, at: { clientX: number; clientY: number }, pointerId: number, touch: boolean, fromAllDay = false) => {
    try {
      gridRef.current?.setPointerCapture(pointerId);
    } catch {}
    const { day, min, overAllDay } = locate(at);
    const start = fromAllDay ? min : itemStart(it);
    const dur = fromAllDay ? 60 : Math.max(SNAP, itemEnd(it) - itemStart(it));
    setDrag({
      kind: "move",
      item: it,
      day: fromAllDay ? day : Math.max(0, dates.indexOf(it.date)),
      start,
      dur,
      grab: fromAllDay ? 0 : min - itemStart(it),
      moved: false,
      toAllDay: fromAllDay ? overAllDay : false,
      touch,
    });
  };

  const onGridDown = (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget) return;
    lastPointer.current = e.pointerType;
    if (e.pointerType === "mouse") {
      if (e.button !== 0) return;
      const { day: d, min } = locate(e);
      gridRef.current!.setPointerCapture(e.pointerId);
      setDrag({ kind: "create", anchorDay: d, anchorMin: min, curDay: d, curMin: Math.min(min + 60, END_H * 60), moved: false });
      return;
    }
    // Touch: long-press (300 ms) starts range creation so normal swipe still scrolls horizontally and vertically.
    cancelPress();
    const { clientX, clientY, pointerId } = e;
    press.current = {
      x: clientX,
      y: clientY,
      timer: window.setTimeout(() => {
        press.current = null;
        touchDragging.current = true;
        navigator.vibrate?.(15);
        try {
          gridRef.current?.setPointerCapture(pointerId);
        } catch {}
        const { day: d, min } = locate({ clientX, clientY });
        setDrag({ kind: "create", anchorDay: d, anchorMin: min, curDay: d, curMin: Math.min(min + 60, END_H * 60), moved: false, touch: true });
      }, PRESS_MS),
    };
  };

  const onGridClick = (e: React.MouseEvent) => {
    if (e.target !== e.currentTarget || lastPointer.current === "mouse" || justMoved.current) return;
    const { day: d, min } = locate(e);
    const start = Math.floor(min / 60) * 60;
    onCreateSlot(visualSlotToReal(dates[d], start, Math.min(start + 60, END_H * 60), true));
  };

  const onItemDown = (it: GridItem, fromAllDay = false) => (e: React.PointerEvent) => {
    e.stopPropagation();
    lastPointer.current = e.pointerType;
    const fixed = !!it.segment;
    if (e.pointerType === "mouse") {
      if (e.button !== 0) return;
      if (fixed) return void onOpenItem(it);
      return startMove(it, e, e.pointerId, false, fromAllDay);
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
        startMove(it, { clientX, clientY }, pointerId, true, fromAllDay);
      }, PRESS_MS),
    };
  };

  const onItemClick = (it: GridItem) => () => {
    if (lastPointer.current === "mouse" || justMoved.current) return;
    onOpenItem(it);
  };

  const onResizeDown = (it: GridItem) => (e: React.PointerEvent) => {
    e.stopPropagation();
    if (e.pointerType !== "mouse" || it.segment) return;
    gridRef.current!.setPointerCapture(e.pointerId);
    setDrag({ kind: "resize", item: it, day: Math.max(0, dates.indexOf(it.date)), start: itemStart(it), end: itemEnd(it) });
  };

  const handlePointerMove = (e: { clientX: number; clientY: number }) => {
    if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 8) cancelPress();
    if (!drag) return;
    const { day: d, min, overAllDay } = locate(e);
    if (drag.kind === "create") {
      if (d !== drag.curDay || min !== drag.curMin || !drag.moved) {
        setDrag({ ...drag, curDay: d, curMin: min, moved: true });
      }
    } else if (drag.kind === "resize") {
      setDrag({ ...drag, end: Math.max(min, drag.start + SNAP) });
    } else {
      const start = clampMin(Math.min(min - drag.grab, END_H * 60 - drag.dur));
      const changed = start !== drag.start || d !== drag.day || overAllDay !== !!drag.toAllDay;
      if (changed) setDrag({ ...drag, start, day: d, toAllDay: overAllDay, moved: true });
    }
  };

  const finishDrag = () => {
    cancelPress();
    touchDragging.current = false;
    if (!drag) return;
    if (drag.kind === "create") {
      if (drag.touch) {
        justMoved.current = true;
        window.setTimeout(() => (justMoved.current = false), 400);
      }
      const b = createBounds(drag);
      onCreateSlot(visualSpanToReal(dates[b.startDay], b.from, dates[b.endDay], b.to));
    } else if (drag.kind === "resize") {
      onMoveItem(drag.item, visualSlotToReal(dates[drag.day], drag.start, drag.end, true));
    } else if (!drag.moved) {
      if (!drag.touch) onOpenItem(drag.item);
    } else {
      const d = dates[drag.day];
      justMoved.current = true;
      window.setTimeout(() => (justMoved.current = false), 400);
      if (drag.toAllDay) {
        onMoveItem(drag.item, { date: d, endDate: null, startTime: null, endTime: null });
      } else {
        onMoveItem(drag.item, visualSlotToReal(d, drag.start, drag.start + drag.dur, true));
      }
    }
    setDrag(null);
  };

  // Stable ref for window drag listeners so we attach/detach only when a drag starts or ends.
  const dragHandlersRef = useRef({ move: handlePointerMove, up: finishDrag });
  dragHandlersRef.current = { move: handlePointerMove, up: finishDrag };
  const isDragging = drag !== null;
  useEffect(() => {
    if (!isDragging) return;
    const onMoveWin = (e: PointerEvent) => dragHandlersRef.current.move(e);
    const onUpWin = () => dragHandlersRef.current.up();
    window.addEventListener("pointermove", onMoveWin);
    window.addEventListener("pointerup", onUpWin);
    window.addEventListener("pointercancel", onUpWin);
    return () => {
      window.removeEventListener("pointermove", onMoveWin);
      window.removeEventListener("pointerup", onUpWin);
      window.removeEventListener("pointercancel", onUpWin);
    };
  }, [isDragging]);

  const onDrop = (e: React.DragEvent, allDayDate?: string) => {
    e.preventDefault();
    if (!onDropExternal) return;
    const taskId = Number(e.dataTransfer.getData("text/task-id"));
    const habitId = Number(e.dataTransfer.getData("text/habit-id"));
    const kind = taskId ? "task" : habitId ? "habit" : null;
    const id = taskId || habitId;
    if (!kind || !id) return;
    if (allDayDate) {
      onDropExternal(kind, id, { date: allDayDate, endDate: null, startTime: null, endTime: null });
      return;
    }
    const { day: d, min } = locate(e);
    onDropExternal(kind, id, visualSlotToReal(dates[d], min, Math.min(min + 60, END_H * 60), true));
  };

  const holidayOf = (d: string) => holidays?.get(d);
  const birthdaysOf = (d: string) => {
    const m = Number(d.slice(5, 7));
    const day = Number(d.slice(8, 10));
    return state.birthdays.filter((b) => b.month === m && b.day === day);
  };
  const spans = items
    .filter(isLong)
    .filter((i) => i.endDate && !i.startTime)
    .filter((i) => shownDays.some((k) => dates[k] >= i.date && dates[k] <= i.endDate!))
    .sort((a, b) => a.date.localeCompare(b.date) || b.endDate!.localeCompare(a.endDate!));
  const allDay = (d: string) =>
    items.filter((i) => i.date === d && !i.startTime && !i.endDate).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "event" ? -1 : 1));
  const timed = (d: string) => items.filter((i) => i.date === d && i.startTime && !isBackground(i));
  const backgrounds = (d: string) => items.filter(isLong).filter((i) => i.date === d && i.startTime && isBackground(i));
  const draggedKey = drag && drag.kind !== "create" ? drag.item.key : null;

  return (
    <div ref={scrollRef} className={cn("thin-scroll min-w-0 flex-1 overflow-auto rounded-lg border md:overscroll-contain", className)}>
      <div className={cn(multiDay && "min-w-[44rem] md:min-w-0")}>
        {/* Day headers + all-day row (drop target for converting timed items to all-day). */}
        <div
          ref={allDayRowRef}
          className={cn(
            "sticky top-0 z-30 flex border-b bg-background/95 backdrop-blur",
            spans.length > 0 && "mb-[var(--spans-h)]",
            drag?.kind === "move" && drag.toAllDay && "bg-primary/5 ring-1 ring-inset ring-primary/40",
          )}
          style={{ ["--spans-h" as string]: `${spans.length * 24 + 8}px` }}
        >
          <div className="flex w-11 shrink-0 items-center justify-center border-r text-[10px] text-muted-foreground">
            {!showDayHeader && "Gün"}
          </div>
          {shownDays.map((i) => {
            const weekday = (new Date(`${dates[i]}T00:00:00Z`).getUTCDay() + 6) % 7;
            return (
              <div key={i} className="min-w-0 flex-1 border-r last:border-r-0" style={{ width: colWidth }}>
                {showDayHeader && (
                  <div className={cn("px-1.5 py-1 text-center text-xs", dates[i] === state.today && "font-semibold text-primary")}>
                    {WEEKDAY_SHORT[weekday]}{" "}
                    <span className={cn(dates[i] === state.today && "rounded-full bg-primary px-1.5 text-primary-foreground")}>{fmt(dates[i], "d")}</span>
                  </div>
                )}
                <div
                  className="thin-scroll max-h-24 min-h-10 space-y-1 overflow-y-auto p-1"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => onDrop(e, dates[i])}
                  onDoubleClick={(e) => e.target === e.currentTarget && onCreateSlot({ date: dates[i], startTime: null, endTime: null })}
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
                  {birthdaysOf(dates[i]).map((b) => (
                    <div
                      key={`bday-${b.id}`}
                      title={`${b.name} doğum günü`}
                      className="truncate rounded bg-pink-500/10 px-1.5 py-0.5 text-[11px] font-medium text-pink-700 dark:text-pink-300"
                    >
                      🎂 {b.name}
                    </div>
                  ))}
                  {allDay(dates[i]).map((it) => (
                    <ItemBox
                      key={it.key}
                      item={it}
                      compact
                      unmarked={unmarkedKeys.has(it.key)}
                      style={it.key === draggedKey ? { opacity: 0.3 } : undefined}
                      onPointerDown={onItemDown(it, true)}
                      onClick={onItemClick(it)}
                      onMark={(s) => onMarkItem(it, s)}
                    />
                  ))}
                  {drag?.kind === "move" && drag.toAllDay && drag.day === i && (
                    <div className="rounded-md border border-dashed border-primary bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                      Tüm gün · bırak
                    </div>
                  )}
                </div>
              </div>
            );
          })}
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
                      onClick={() => onOpenItem(it)}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Hour grid — no touch-pan-y so horizontal swipe works on phones when 7 days overflow. */}
        <div className="flex pt-1.5">
          <div className="relative w-11 shrink-0 border-r" style={{ height: gridH }}>
            {Array.from({ length: END_H - START_H }, (_, h) => {
              const hour = START_H + h;
              return (
                <span
                  key={h}
                  className={cn(
                    "absolute right-1 text-[10px] tabular-nums",
                    h === 0 ? "translate-y-0" : "-translate-y-1/2",
                    hour === 24 ? "font-medium text-foreground/80" : "text-muted-foreground",
                  )}
                  style={{ top: h * hourPx }}
                >
                  {h > 0 && formatVisualHour(hour)}
                </span>
              );
            })}
          </div>
          <div
            ref={gridRef}
            className="relative flex-1"
            style={{ height: gridH, backgroundImage: `repeating-linear-gradient(to bottom, var(--border) 0 1px, transparent 1px ${hourPx}px)` }}
            onPointerDown={onGridDown}
            onPointerMove={(e) => handlePointerMove(e)}
            onPointerUp={finishDrag}
            onPointerCancel={() => {
              cancelPress();
              touchDragging.current = false;
              setDrag(null);
            }}
            onClick={onGridClick}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => onDrop(e)}
          >
            {/* Late-night spillover zone (00:00–03:00). */}
            <div
              className="pointer-events-none absolute inset-x-0 border-t border-dashed border-muted-foreground/35 bg-muted/20"
              style={{ top: ((MIDNIGHT_MIN - START_H * 60) / 60) * hourPx, height: (END_H - 24) * hourPx }}
              aria-hidden
            />
            {shownDays.map((_, idx) => (
              <div key={idx} className="pointer-events-none absolute inset-y-0 border-r last:border-r-0" style={{ left: `calc(${colWidth} * ${idx})`, width: colWidth }} />
            ))}
            {(() => {
              const vNow = visualNow(state.today, nowMin);
              return shownDays.map((i, idx) =>
                dates[i] === vNow.visualDate && vNow.min >= START_H * 60 ? (
                  <div
                    key="now"
                    className="pointer-events-none absolute z-10 h-0.5 bg-red-500"
                    style={{ top: ((vNow.min - START_H * 60) / 60) * hourPx, left: `calc(${colWidth} * ${idx})`, width: colWidth }}
                  >
                    <span className="absolute -top-1 -left-1 size-2.5 rounded-full bg-red-500" />
                  </div>
                ) : null,
              );
            })()}
            {showFocusTrack && <FocusTrack dates={dates} columns={shownDays} colWidth={colWidth} hourPx={hourPx} />}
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
                const over = dayItems.filter((x) => {
                  const xl = assigned.get(x.key) ?? -1;
                  return (li < 0 ? true : xl === li || xl === -1) && overlaps(it, x);
                });
                return (
                  <LongBand
                    key={it.key}
                    item={it}
                    lane={lane}
                    labelAt={freeLabelMinute(it, over, hourPx)}
                    hourPx={hourPx}
                    unmarked={unmarkedKeys.has(it.key)}
                    onClick={() => onOpenItem(it)}
                    onMark={(s) => onMarkItem(it, s)}
                  />
                );
              });
            })}
            {shownDays.map((i, idx) => {
              const list = timed(dates[i]);
              const bands = backgrounds(dates[i]);
              const lanes = dayLanes(bands, list);
              const assigned = assignLanes(bands, list, lanes);
              const groups = new Map<number, GridItem[]>();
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
                const top = ((itemStart(it) - START_H * 60) / 60) * hourPx;
                const height = Math.max(((itemEnd(it) - itemStart(it)) / 60) * hourPx, 22);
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
                    onMark={(s) => onMarkItem(it, s)}
                  />
                );
              });
            })}
            {drag &&
              !(drag.kind === "move" && drag.toAllDay) &&
              (() => {
                if (drag.kind === "create") {
                  const b = createBounds(drag);
                  if (!shownDays.includes(b.startDay)) return null;
                  const idx = shownDays.indexOf(b.startDay);
                  const last = Math.max(idx, shownDays.indexOf(b.endDay));
                  const width = `calc(${colWidth} - 4px)`;
                  const real = visualSpanToReal(dates[b.startDay], b.from, dates[b.endDay], b.to);
                  const label =
                    b.endDay !== b.startDay
                      ? `${fmt(real.date, "EEE")} ${real.startTime} → ${fmt(real.endDate ?? real.date, "EEE")} ${real.endTime}`
                      : `${real.startTime}–${real.endTime}`;
                  return Array.from({ length: last - idx + 1 }, (_, k) => {
                    const from = k === 0 ? b.from : START_H * 60;
                    const to = idx + k === last ? b.to : END_H * 60;
                    return (
                      <div
                        key={k}
                        className="pointer-events-none absolute z-20 rounded-md border-2 border-dashed border-primary/60 bg-primary/10 px-1.5 text-[11px] font-medium text-primary"
                        style={{ top: ((from - START_H * 60) / 60) * hourPx, height: Math.max(20, ((to - from) / 60) * hourPx), left: `calc(${colWidth} * ${idx + k} + 2px)`, width }}
                      >
                        {k === 0 && label}
                      </div>
                    );
                  });
                }
                if (!shownDays.includes(drag.day)) return null;
                const idx = shownDays.indexOf(drag.day);
                const left = `calc(${colWidth} * ${idx} + 2px)`;
                const width = `calc(${colWidth} - 4px)`;
                const start = drag.start;
                const end = drag.kind === "move" ? drag.start + drag.dur : drag.end;
                const ghost = {
                  ...drag.item,
                  startMin: start,
                  endMin: end,
                  startTime: visualMinToClock(start),
                  endTime: visualMinToClock(end === MIDNIGHT_MIN ? MIDNIGHT_MIN - 1 : end),
                  segment: false,
                } as GridItem;
                return (
                  <ItemBox
                    ghost
                    item={ghost}
                    unmarked={false}
                    style={{ top: ((start - START_H * 60) / 60) * hourPx, height: Math.max(22, ((end - start) / 60) * hourPx), left, width }}
                  />
                );
              })()}
          </div>
        </div>
      </div>
    </div>
  );
}
