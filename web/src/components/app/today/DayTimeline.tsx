// Day view pieces shared by the Bugün page and the day wizards: item rows, the hour grid (time view) and its
// drag and drop. See openwiki/today.md.
import {
  DragOverlay,
  MouseSensor,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import type { MarkStatus } from "@shared/types.ts";
import { Check, CircleCheck, Clock, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState, type HTMLAttributes, type RefObject } from "react";
import { createPortal } from "react-dom";
import { api } from "@/lib/api";
import { minutesToTime, shortDate } from "@/lib/dates";
import { itemTitle, type DayData, type DayItem } from "@/lib/day";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { kindMeta } from "../calendar/eventMeta";
import { Assignees, CategoryDot, SpBadge, UserAvatar } from "../common";
import {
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
} from "../calendar/ItemLook";
import { usePanel } from "../DetailPanel";
import { useTaskDialog } from "../TaskDialog";

/** Done / missed toggles; a click on the active one sets the item back to planned. */
export function Marks({ status, onChange }: { status: MarkStatus; onChange: (s: MarkStatus) => void }) {
  const btn = (s: MarkStatus, active: string, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onChange(status === s ? "planned" : s);
      }}
      className={cn("flex size-7 items-center justify-center rounded-md border text-muted-foreground hover:bg-accent", status === s && active)}
      aria-label={label}
      title={label}
    >
      {icon}
    </button>
  );
  return (
    <div className="flex shrink-0 gap-1">
      {btn("done", "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-600", <Check className="size-4" />, "Yapıldı")}
      {btn("missed", "border-red-500 bg-red-500 text-white hover:bg-red-500", <X className="size-4" />, "Yapılmadı")}
    </div>
  );
}

export function timeText(start: string | null, end: string | null): string {
  if (!start) return "Tüm gün";
  return end ? `${start}–${end}` : start;
}

/**
 * A box that can be dragged (dnd-kit: mouse after 4 px, touch after a 250 ms press).
 * Ids: "part:<blockId>", "habit:<logId>" (items of the day), "task:<taskId>", "goodhabit:<habitId>" (things to add).
 */
export function DragBox({ id, disabled, className, ...rest }: { id: string; disabled?: boolean } & HTMLAttributes<HTMLDivElement>) {
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({ id, disabled });
  return (
    <div
      ref={setNodeRef}
      {...rest}
      {...(disabled ? {} : { ...attributes, ...listeners })}
      className={cn(className, !disabled && "touch-manipulation [-webkit-touch-callout:none]", isDragging && "opacity-30")}
    />
  );
}

/** Drag id of a day item, or null when it cannot be dragged (events, multi-day parts). */
export function dragIdOf(it: DayItem): string | null {
  if (it.kind === "part") return it.block.endDate ? null : `part:${it.block.id}`;
  if (it.kind === "habit") return `habit:${it.log.id}`;
  return null;
}

/** One row of the list view (also the all-day row of the time view). */
export function ItemRow({ it, open, mark, draggable }: { it: DayItem; open: (it: DayItem) => void; mark: (it: DayItem, s: MarkStatus) => void; draggable: boolean }) {
  const { state } = useStore();
  const meta = it.kind === "event" ? kindMeta(it.event.kind) : null;
  const isBadHabit = it.kind === "habit" && it.habit.kind === "bad";
  const Icon = it.kind === "habit" ? (isBadHabit ? TriangleAlert : CircleCheck) : meta?.icon;
  const iconColor = it.kind === "habit" ? it.habit.color : meta?.color;
  const parts = it.kind === "part" && it.task.blocks.length > 1 ? `${it.task.blocks.findIndex((b) => b.id === it.block.id) + 1}/${it.task.blocks.length}` : null;
  const id = dragIdOf(it);
  return (
    <DragBox
      id={id ?? `fixed:${it.key}`}
      disabled={!draggable || !id}
      role="button"
      tabIndex={0}
      onClick={() => open(it)}
      onKeyDown={(e) => e.key === "Enter" && open(it)}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-2.5 py-2 hover:bg-accent/40 sm:gap-3 sm:px-3",
        it.status !== "planned" && "opacity-60",
        it.kind === "habit" && "border-dashed",
      )}
    >
      <span className="flex w-12 shrink-0 items-center gap-1 text-[11px] leading-tight text-muted-foreground tabular-nums sm:w-20 sm:text-xs">
        <Clock className="hidden size-3 sm:block" /> {timeText(it.start, it.end)}
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn("flex items-center gap-1.5 truncate text-sm", it.status === "missed" && "line-through")}>
          {Icon && <Icon className="size-3.5 shrink-0" style={{ color: iconColor }} />}
          {it.kind === "part" && <CategoryDot category={state.categories.find((c) => c.id === it.task.categoryId)} />}
          <span className="truncate">
            {itemTitle(it)}
            {it.kind === "habit" && it.log.quantity > 1 && ` ×${it.log.quantity}`}
          </span>
          {parts && <span className="shrink-0 text-xs text-muted-foreground">{parts}</span>}
        </p>
        {it.kind === "part" && it.block.endDate && (
          <p className="text-[11px] text-muted-foreground">
            {shortDate(it.block.date)} – {shortDate(it.block.endDate)}
          </p>
        )}
      </div>
      {it.kind === "part" && <SpBadge sp={it.task.sp} />}
      {it.kind === "habit" ? (
        <UserAvatar user={state.users.find((u) => u.id === it.log.userId)} className="hidden size-6 sm:flex" />
      ) : (
        <Assignees ids={it.kind === "part" ? it.task.assigneeIds : it.event.attendeeIds} className="hidden sm:flex" />
      )}
      {!isBadHabit && <Marks status={it.status} onChange={(s) => mark(it, s)} />}
    </DragBox>
  );
}

/** Drag state: what is dragged, its length, and where it would land (zone and snapped start minute). */
export interface DragInfo {
  id: string;
  title: string;
  dur: number;
  zone: "grid" | "allday" | null;
  min: number | null;
}

export const SNAP = 15;
const HOUR_PX = 56;
const DAY_END = 24 * 60 - 1;
const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const nowMin = () => {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
};

/** Timed items in lanes: overlapping items share the width of their group. */
function layout(list: { it: DayItem; s: number; e: number }[]) {
  const out: { it: DayItem; s: number; e: number; lane: number; lanes: number }[] = [];
  let group: typeof out = [];
  let groupEnd = -1;
  const flush = () => {
    const lanes = Math.max(1, ...group.map((g) => g.lane + 1));
    for (const g of group) out.push({ ...g, lanes });
    group = [];
  };
  for (const x of [...list].sort((a, b) => a.s - b.s || b.e - a.e)) {
    if (x.s >= groupEnd && group.length) flush();
    const used = new Set(group.filter((g) => g.e > x.s).map((g) => g.lane));
    let lane = 0;
    while (used.has(lane)) lane++;
    group.push({ ...x, lane, lanes: 1 });
    groupEnd = Math.max(groupEnd, x.e);
  }
  if (group.length) flush();
  return out;
}

/**
 * Drag and drop of one day: a part, a planned habit, a task or a good habit onto the hour grid gets that start time
 * on `date` (snapped to 15 min; items keep their length, new ones get 1 hour). Onto "Tüm gün" the time goes away.
 */
export function useDayDnd(date: string, data: DayData) {
  const { state } = useStore();
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  );
  const gridRef = useRef<HTMLDivElement | null>(null);
  const fromRef = useRef(7);
  const [drag, setDrag] = useState<DragInfo | null>(null);

  const lengthOf = (s: string | null, e: string | null) => (s && e && e > s ? toMin(e) - toMin(s) : 60);
  const dragged = (id: string) => {
    const [kind, raw] = id.split(":");
    const n = Number(raw);
    if (kind === "part" || kind === "habit") {
      const it = data.items.find((i) => (kind === "part" ? i.kind === "part" && i.block.id === n : i.kind === "habit" && i.log.id === n));
      return it ? { kind, it, title: itemTitle(it), dur: lengthOf(it.start, it.end) } : null;
    }
    if (kind === "task") {
      const t = state.tasks[n];
      return t ? { kind, task: t, title: t.title, dur: 60 } : null;
    }
    if (kind === "goodhabit") {
      const h = state.habits.find((x) => x.id === n);
      return h ? { kind, habit: h, title: h.name, dur: 60 } : null;
    }
    return null;
  };
  /** Snapped start minute from the dragged box's top edge on the grid. */
  const where = (e: DragMoveEvent | DragEndEvent, dur: number): Pick<DragInfo, "zone" | "min"> => {
    if (e.over?.id === "allday") return { zone: "allday", min: null };
    if (e.over?.id !== "grid") return { zone: null, min: null };
    const rect = e.active.rect.current.translated;
    const g = gridRef.current?.getBoundingClientRect();
    if (!rect || !g) return { zone: null, min: null };
    const raw = fromRef.current * 60 + ((rect.top - g.top) / HOUR_PX) * 60;
    return { zone: "grid", min: Math.max(0, Math.min(Math.round(raw / SNAP) * SNAP, DAY_END + 1 - Math.max(dur, SNAP))) };
  };

  const onDragStart = (e: DragStartEvent) => {
    const d = dragged(String(e.active.id));
    if (d) setDrag({ id: String(e.active.id), title: d.title, dur: d.dur, zone: null, min: null });
  };
  const onDragMove = (e: DragMoveEvent) => {
    setDrag((x) => {
      if (!x) return x;
      const w = where(e, x.dur);
      return w.zone === x.zone && w.min === x.min ? x : { ...x, ...w };
    });
  };
  const onDragEnd = (e: DragEndEvent) => {
    setDrag(null);
    const d = dragged(String(e.active.id));
    if (!d) return;
    const w = where(e, d.dur);
    if (!w.zone) return;
    const times =
      w.zone === "grid" && w.min !== null
        ? { startTime: minutesToTime(w.min), endTime: minutesToTime(Math.min(w.min + d.dur, DAY_END)) }
        : { startTime: null, endTime: null };
    if (d.kind === "part" && d.it?.kind === "part") {
      if (w.zone === "allday" && !d.it.block.startTime) return;
      void api.patch(`/api/blocks/${d.it.block.id}`, { date, ...times });
    } else if (d.kind === "habit" && d.it?.kind === "habit") {
      if (w.zone === "allday" && !d.it.log.startTime) return;
      data.moveHabit(d.it.log, times);
    } else if (d.kind === "task" && d.task) void data.takeTask(d.task, w.zone === "grid" ? times : undefined);
    else if (d.kind === "goodhabit" && d.habit) void data.planHabit(d.habit, w.zone === "grid" ? times : undefined);
  };

  return { sensors, gridRef, fromRef, drag, onDragStart, onDragMove, onDragEnd, onDragCancel: () => setDrag(null) };
}

/**
 * The card under the pointer while dragging. Over the hour grid it is invisible: the snapped ghost on the grid shows instead.
 * It is rendered in document.body, because a transformed parent (a dialog) breaks its fixed position.
 */
export function DragCard({ drag }: { drag: DragInfo | null }) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <DragOverlay dropAnimation={null} zIndex={100}>
      {/* Kept in the DOM (only invisible) over the grid: its size is the drag rectangle that finds the drop zone. */}
      {drag && (
        <div
          className={cn(
            "flex w-64 max-w-[80vw] items-center gap-2 rounded-lg border bg-card px-3 py-2 text-sm shadow-lg",
            drag.zone === "grid" && "opacity-0",
          )}
        >
          <span className="min-w-0 flex-1 truncate font-medium">{drag.title}</span>
          {drag.zone === "allday" && <span className="shrink-0 text-xs text-primary">Tüm gün</span>}
        </div>
      )}
    </DragOverlay>,
    document.body,
  );
}

/** Time view of one day: all-day items on top, then an hour grid with the timed items and a "now" line. */
export function TimeView({
  items,
  date,
  open,
  mark,
  gridRef,
  fromRef,
  drag,
  onSlot,
}: {
  items: DayItem[];
  date: string;
  open: (it: DayItem) => void;
  mark: (it: DayItem, s: MarkStatus) => void;
  /** The hour grid and its first hour, so a drop can be turned into a time. */
  gridRef: RefObject<HTMLDivElement | null>;
  fromRef: RefObject<number>;
  drag: DragInfo | null;
  /** Optional: click or drag on an empty hour slot opens the slot chooser. */
  onSlot?: (slot: { startTime: string; endTime: string }) => void;
}) {
  const grid = useDroppable({ id: "grid" });
  const allDayZone = useDroppable({ id: "allday" });
  const { state } = useStore();
  const [now, setNow] = useState(nowMin);
  const [creating, setCreating] = useState<{ from: number; to: number } | null>(null);
  const slotAreaRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(nowMin()), 60_000);
    return () => clearInterval(t);
  }, []);
  const isToday = state.today === date;
  const strip = showOwnerStrip(state);

  const allDay = items.filter((i) => !i.start);
  const timed = items
    .filter((i) => i.start)
    .map((it) => {
      const s = toMin(it.start!);
      const e = it.end && toMin(it.end) > s ? toMin(it.end) : s + 30;
      return { it, s, e };
    });
  const isLong = (x: { it: DayItem; s: number; e: number }) =>
    x.it.kind !== "habit" && totalSpanMinutes(x.it.kind === "event" ? x.it.event : x.it.block) >= LONG_BAND_MINUTES;
  const bands = timed.filter(isLong);
  const placed = layout(timed.filter((x) => !isLong(x)));

  // Hours shown: 07–23 at least, wider when an item (or the drag ghost) is outside.
  const ghost = drag?.zone === "grid" && drag.min !== null ? { s: drag.min, e: Math.min(drag.min + drag.dur, DAY_END) } : null;
  const fromH = Math.min(7, ...timed.map((x) => Math.floor(x.s / 60)), ...(isToday ? [Math.floor(now / 60)] : []));
  const toH = Math.max(23, ...timed.map((x) => Math.ceil(x.e / 60)), ...(isToday ? [Math.ceil((now + 1) / 60)] : []));
  const end = Math.min(24, toH);
  const top = (m: number) => ((m - fromH * 60) / 60) * HOUR_PX;
  fromRef.current = fromH;

  return (
    <div className="space-y-2">
      {(allDay.length > 0 || drag) && (
        <div
          ref={allDayZone.setNodeRef}
          className={cn("space-y-1.5 rounded-lg", drag && "min-h-12 border border-dashed p-1.5", allDayZone.isOver && "border-primary bg-primary/5")}
        >
          <p className="text-xs font-medium text-muted-foreground">Tüm gün{drag && " · saatsiz yapmak için buraya bırak"}</p>
          {allDay.map((it) => (
            <ItemRow key={it.key} it={it} open={open} mark={mark} draggable />
          ))}
        </div>
      )}
      <div
        ref={(el) => {
          grid.setNodeRef(el);
          gridRef.current = el;
        }}
        className={cn("relative rounded-lg border bg-card", grid.isOver && "border-primary")}
        style={{ height: (end - fromH) * HOUR_PX }}
      >
        {Array.from({ length: end - fromH }, (_, i) => (
          <div key={i} className="absolute inset-x-0 border-t border-border/60 first:border-t-0" style={{ top: i * HOUR_PX }}>
            <span className="absolute top-0.5 left-1.5 text-[10px] text-muted-foreground tabular-nums">{String(fromH + i).padStart(2, "0")}:00</span>
            {/* Quarter-hour ticks show the snap steps while dragging. */}
            {drag && [1, 2, 3].map((q) => <span key={q} className="absolute left-12 right-1 border-t border-dashed border-border/40" style={{ top: (q * HOUR_PX) / 4 }} />)}
          </div>
        ))}
        <div
          ref={slotAreaRef}
          className="absolute inset-y-0 right-1 left-12"
          onPointerDown={(e) => {
            if (!onSlot || e.button !== 0 || e.target !== e.currentTarget) return;
            const r = slotAreaRef.current!.getBoundingClientRect();
            const raw = fromH * 60 + ((e.clientY - r.top) / HOUR_PX) * 60;
            const snapped = Math.max(fromH * 60, Math.min(Math.round(raw / SNAP) * SNAP, end * 60 - SNAP));
            e.currentTarget.setPointerCapture(e.pointerId);
            setCreating({ from: snapped, to: Math.min(snapped + 60, end * 60) });
          }}
          onPointerMove={(e) => {
            if (!creating) return;
            const r = slotAreaRef.current!.getBoundingClientRect();
            const raw = fromH * 60 + ((e.clientY - r.top) / HOUR_PX) * 60;
            const snapped = Math.max(creating.from + SNAP, Math.min(Math.round(raw / SNAP) * SNAP, end * 60));
            if (snapped !== creating.to) setCreating({ ...creating, to: snapped });
          }}
          onPointerUp={() => {
            if (!creating || !onSlot) return;
            const { from, to } = creating;
            setCreating(null);
            onSlot({ startTime: minutesToTime(from), endTime: minutesToTime(Math.min(to, DAY_END)) });
          }}
          onPointerCancel={() => setCreating(null)}
        >
          {creating && (
            <div
              className="pointer-events-none absolute inset-x-0 z-10 rounded-md border-2 border-dashed border-primary/60 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary tabular-nums"
              style={{ top: top(creating.from), height: Math.max(20, top(creating.to) - top(creating.from)) }}
            >
              {minutesToTime(creating.from)}–{minutesToTime(Math.min(creating.to, DAY_END))}
            </div>
          )}
          {bands.map(({ it, s, e }) => {
            const l = lookOf(state, it);
            return (
              <div key={it.key}>
                <div className={cn("pointer-events-none absolute inset-x-0", bandClass(it.status))} style={{ top: top(s), height: top(e) - top(s) }}>
                  <PersonMarks people={l.people} strip={strip} photos={false} />
                </div>
                <button
                  type="button"
                  onClick={() => open(it)}
                  className={cn("absolute inset-x-0 block px-2 py-1 text-left", strip && l.people.length > 0 && "pr-2.5")}
                  style={{ top: top(s) }}
                  title={`${l.title} · ${timeText(it.start, it.end)}`}
                >
                  <BandLabel l={l} time={timeText(it.start, it.end)} />
                </button>
              </div>
            );
          })}
          {placed.map(({ it, s, e, lane, lanes }) => {
            const l = lookOf(state, it);
            const h = Math.max(22, top(e) - top(s) - 2);
            const id = dragIdOf(it);
            const marks = h >= 34 && lanes <= 2;
            return (
              <DragBox
                key={it.key}
                id={id ?? `fixed:${it.key}`}
                disabled={!id}
                role="button"
                tabIndex={0}
                onClick={() => open(it)}
                onKeyDown={(ev) => ev.key === "Enter" && open(it)}
                className={cn(timedClass(l), "absolute flex cursor-pointer gap-1.5 pr-2", h < 40 ? "items-center" : "items-start")}
                style={{
                  ...timedStyle(l),
                  top: top(s) + 1,
                  height: h,
                  left: `calc(${(lane / lanes) * 100}% + 2px)`,
                  width: `calc(${100 / lanes}% - 4px)`,
                }}
              >
                <div className="min-w-0 flex-1">
                  <LookTitle l={l} />
                  {h >= 40 && <p className="truncate text-muted-foreground tabular-nums">{timeText(it.start, it.end)}</p>}
                </div>
                {/* Whose it is: photos in the row (the mark buttons take the corner) and the person-color strip. */}
                <span className="hidden shrink-0 -space-x-1 @[120px]:flex">
                  {l.people.map((u) => (
                    <UserAvatar key={u.id} user={u} className="size-4 text-[8px] ring-1 ring-background" />
                  ))}
                </span>
                <PersonMarks people={l.people} strip={strip} photos={false} />
                {marks && !(it.kind === "habit" && it.habit.kind === "bad") && <Marks status={it.status} onChange={(st) => mark(it, st)} />}
              </DragBox>
            );
          })}
          {ghost && (
            <div
              className="pointer-events-none absolute inset-x-0 z-20 flex items-start gap-2 rounded-md border-2 border-primary bg-primary/15 px-2 py-0.5 text-xs shadow-md"
              style={{ top: top(ghost.s) + 1, height: Math.max(22, top(ghost.e) - top(ghost.s) - 2) }}
            >
              <span className="truncate font-medium">{drag!.title}</span>
              <span className="ml-auto shrink-0 font-semibold text-primary tabular-nums">
                {minutesToTime(ghost.s)}–{minutesToTime(ghost.e)}
              </span>
            </div>
          )}
          {isToday && now >= fromH * 60 && now < end * 60 && (
            <div className="pointer-events-none absolute inset-x-0 z-10 h-0.5 bg-red-500" style={{ top: top(now) }}>
              <span className="absolute -top-1 -left-1 size-2.5 rounded-full bg-red-500" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** Opens a day item in the detail panel (task, event or habit log). */
export function useOpenItem() {
  const { openTask } = useTaskDialog();
  const panel = usePanel();
  return (it: DayItem) =>
    it.kind === "part"
      ? openTask(it.task.id, { blockId: it.block.id })
      : it.kind === "event"
        ? panel.open({ kind: "event", draft: { ...it.event } })
        : panel.open({ kind: "habit", draft: { ...it.log } });
}
