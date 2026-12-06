// The date and time pickers of the app (one family, see openwiki/calendar.md "Date and time pickers"):
// - WhenFields: day strip + ruler for a span (task part, new task, event, habit log).
// - TimeRangeFields: ruler of one day without dates (repeating rule times, a log on a fixed day).
// - DayFields: day strip + month popup, no time (due date).
// Span rules (same as the server, cleanSpan in server/src/domain/blocks.ts):
// - no time: one day ("some time that day", all-day row); multi-day always has times;
// - times: from start day + time to end day + time; on one day an end before the start means the next day.
import { ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { addDays, daysBetween, fmt, minutesToTime, shortDate, timeToMinutes, weekStart } from "@/lib/dates";
import { useStore } from "@/lib/store";
import { WEEKDAY_SHORT } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { DatePicker } from "./DatePicker";
import { TimePicker } from "./TimePicker";

export interface When {
  date: string | null;
  endDate: string | null;
  startTime: string | null;
  endTime: string | null;
}

/** Short text: "4 Ara Cum", "4 Ara Cum 19:00–20:00", "4 Ara Cum 19:00 → 5 Ara Cts 23:30", "4 Ara – 6 Ara". */
export function whenLabel(w: When): string | null {
  if (!w.date) return null;
  const multi = !!w.endDate && w.endDate > w.date;
  if (!w.startTime) return multi ? `${shortDate(w.date)} – ${shortDate(w.endDate!)}` : `${fmt(w.date, "d MMM EEE")} · gün içinde`;
  if (multi) {
    // An overnight item on the next day reads better as one range ("21:00–01:00 (ertesi gün)").
    if (w.endDate === addDays(w.date, 1) && w.endTime && w.endTime <= w.startTime)
      return `${fmt(w.date, "d MMM EEE")} ${w.startTime}–${w.endTime} (ertesi gün)`;
    return `${fmt(w.date, "d MMM EEE")} ${w.startTime} → ${fmt(w.endDate!, "d MMM EEE")}${w.endTime ? ` ${w.endTime}` : ""}`;
  }
  return `${fmt(w.date, "d MMM EEE")} ${w.startTime}${w.endTime ? `–${w.endTime}` : ""}`;
}

const DAY = 1440;
const STEP = 15;
const PX_H = 36; // ruler: pixels per hour
const snap = (m: number) => Math.round(m / STEP) * STEP;

/** "1 sa 30 dk", "45 dk", "2 gün 3 sa". */
export function durationText(min: number): string {
  const d = Math.floor(min / DAY);
  const h = Math.floor((min % DAY) / 60);
  const m = min % 60;
  return [d && `${d} gün`, h && `${h} sa`, m && `${m} dk`].filter(Boolean).join(" ") || "0 dk";
}

/** A timed span as minutes from the start of `from` (start, end). */
function toAbs(w: When, from: string): [number, number] | null {
  if (!w.date || !w.startTime) return null;
  const s = daysBetween(from, w.date) * DAY + timeToMinutes(w.startTime);
  let e: number;
  if (w.endDate && w.endDate > w.date) e = daysBetween(from, w.endDate) * DAY + (w.endTime ? timeToMinutes(w.endTime) : DAY - 1);
  else {
    e = daysBetween(from, w.date) * DAY + (w.endTime ? timeToMinutes(w.endTime) : timeToMinutes(w.startTime) + 60);
    if (e <= s) e += DAY; // overnight
  }
  return [s, e];
}

/** Minutes from the start of `from` back to a span. An end at midnight is 23:59 of the day before. */
function fromAbs(s: number, e: number, from: string): When {
  const sDay = Math.floor(s / DAY);
  let eDay = Math.floor(e / DAY);
  let eMin = e % DAY;
  if (eMin === 0) {
    eDay -= 1;
    eMin = DAY - 1;
  }
  return {
    date: addDays(from, sDay),
    startTime: minutesToTime(s % DAY),
    endDate: eDay > sDay ? addDays(from, eDay) : null,
    endTime: minutesToTime(eMin),
  };
}

/**
 * A horizontal time ruler over `days` days from `from`. The range is a box: drag it to move, drag an edge to stretch
 * (15-minute steps; past midnight into the next day). A tap on an empty place moves the start there.
 * Changes are sent on release, so a part is saved once per drag.
 */
function Ruler({
  from,
  days,
  value,
  onChange,
  limit,
  focusMin = 8 * 60,
}: {
  from: string;
  days: number;
  value: [number, number] | null;
  onChange: (s: number, e: number) => void;
  /** [min, max] minutes the range must stay in (one day for repeating events). */
  limit?: [number, number];
  /** Scroll position in minutes when value is null. */
  focusMin?: number;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<[number, number] | null>(null);
  // The drag keeps its own range, so a fast move before the next render is not lost.
  const drag = useRef<{ mode: "move" | "start" | "end"; grab: number; moved: boolean; range: [number, number] } | null>(null);
  const total = days * DAY;
  const [lo, hi] = limit ?? [0, total];
  const range = live ?? value;
  const px = (m: number) => (m / 60) * PX_H;

  // Open centered on the range (or focusMin when untimed).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const at = value ? value[0] : focusMin;
    el.scrollLeft = Math.max(0, px(at) - el.clientWidth / 3);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, days, focusMin]);

  const minuteAt = (clientX: number) => {
    const r = track.current!.getBoundingClientRect();
    return ((clientX - r.left) / PX_H) * 60;
  };
  const autoScroll = (clientX: number) => {
    const el = scroller.current!;
    const r = el.getBoundingClientRect();
    if (clientX < r.left + 24) el.scrollLeft -= 12;
    else if (clientX > r.right - 24) el.scrollLeft += 12;
  };
  const down = (mode: "move" | "start" | "end") => (e: React.PointerEvent) => {
    if (!range) return;
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { mode, grab: minuteAt(e.clientX) - range[0], moved: false, range };
    setLive(range);
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    autoScroll(e.clientX);
    const m = minuteAt(e.clientX);
    const [s, en] = d.range;
    let next: [number, number];
    if (d.mode === "move") {
      const ns = Math.max(lo, Math.min(snap(m - d.grab), hi - (en - s)));
      next = [ns, ns + (en - s)];
    } else if (d.mode === "start") next = [Math.max(lo, Math.min(snap(m), en - STEP)), en];
    else next = [s, Math.min(hi, Math.max(snap(m), s + STEP))];
    if (next[0] !== s || next[1] !== en) {
      d.moved = true;
      d.range = next;
      setLive(next);
    }
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved) onChange(d.range[0], d.range[1]);
    setLive(null);
  };
  const tap = (e: React.MouseEvent) => {
    if (drag.current) return;
    const len = range ? range[1] - range[0] : 60;
    const s = Math.max(lo, Math.min(snap(minuteAt(e.clientX)), hi - len));
    onChange(s, s + len);
  };

  return (
    <div ref={scroller} className="thin-scroll overflow-x-auto overscroll-x-contain rounded-md border bg-muted/30">
      <div ref={track} className="relative h-16 select-none" style={{ width: px(total) }} onClick={tap}>
        {Array.from({ length: days * 24 }, (_, h) => {
          const dayStart = h % 24 === 0;
          return (
            <div
              key={h}
              className={cn("absolute top-0 bottom-0 border-l", dayStart ? "border-foreground/30" : "border-border/50")}
              style={{ left: px(h * 60) }}
            >
              <span className="absolute bottom-0.5 left-0.5 text-[9px] text-muted-foreground tabular-nums">{String(h % 24).padStart(2, "0")}</span>
              {dayStart && days > 1 && (
                <span className="absolute top-0.5 left-1 text-[10px] font-medium whitespace-nowrap">{fmt(addDays(from, h / 24), "EEE d")}</span>
              )}
            </div>
          );
        })}
        {limit && (
          <>
            <div className="pointer-events-none absolute inset-y-0 left-0 bg-background/60" style={{ width: px(lo) }} />
            <div className="pointer-events-none absolute inset-y-0 right-0 bg-background/60" style={{ left: px(hi) }} />
          </>
        )}
        {range && (
          <div
            role="slider"
            aria-label="Zaman aralığı"
            aria-valuetext={`${minutesToTime(range[0] % DAY)}–${minutesToTime(range[1] % DAY)}`}
            aria-valuenow={range[0]}
            className="absolute top-4 bottom-4 cursor-grab touch-none rounded-md border-2 border-primary bg-primary/20 active:cursor-grabbing"
            style={{ left: px(range[0]), width: Math.max(px(range[1] - range[0]), 6) }}
            onPointerDown={down("move")}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={up}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Edges: wide touch areas around a thin grip. */}
            {(["start", "end"] as const).map((edge) => (
              <span
                key={edge}
                className={cn(
                  // Mostly outside the box, so a short box can still be moved by its body.
                  "absolute inset-y-[-6px] flex w-5 cursor-ew-resize touch-none items-center",
                  edge === "start" ? "-left-[18px] justify-end" : "-right-[18px] justify-start",
                )}
                onPointerDown={down(edge)}
                onPointerMove={move}
                onPointerUp={up}
                onPointerCancel={up}
              >
                <span className="h-5 w-1.5 rounded-full bg-primary" />
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/** The 7 days of a week as buttons, with ‹ › and a month popup. */
function DayStrip({
  week,
  setWeek,
  selected,
  onPick,
  clearable,
  onClear,
}: {
  week: string;
  setWeek: (w: string) => void;
  selected: (date: string) => boolean;
  onPick: (date: string) => void;
  clearable?: boolean;
  onClear?: () => void;
}) {
  const { state } = useStore();
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <button type="button" className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Önceki hafta" onClick={() => setWeek(addDays(week, -7))}>
          <ChevronLeft className="size-4" />
        </button>
        <span className="flex-1 text-center text-xs text-muted-foreground">
          {fmt(week, "d MMM")} – {fmt(addDays(week, 6), "d MMM")}
        </span>
        <button type="button" className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Sonraki hafta" onClick={() => setWeek(addDays(week, 7))}>
          <ChevronRight className="size-4" />
        </button>
        <DatePicker
          icon
          value={null}
          onChange={(d) => {
            if (!d) return;
            setWeek(weekStart(d));
            onPick(d);
          }}
        />
      </div>
      <div className="grid grid-cols-7 gap-1">
        {Array.from({ length: 7 }, (_, i) => {
          const d = addDays(week, i);
          const on = selected(d);
          return (
            <button
              key={d}
              type="button"
              onClick={() => onPick(d)}
              className={cn(
                "flex flex-col items-center rounded-md border py-1 text-[11px] leading-tight",
                on ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent",
                !on && d === state.today && "border-primary/60 text-primary",
              )}
            >
              {WEEKDAY_SHORT[i]}
              <span className="text-sm font-medium">{fmt(d, "d")}</span>
            </button>
          );
        })}
      </div>
      {clearable && onClear && (
        <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline" onClick={onClear}>
          Kaldır
        </button>
      )}
    </div>
  );
}

/** Start and end time fields under a ruler, for exact input and keyboard use. Clearing start removes the time. */
function TimeInputs({
  start,
  end,
  clearable = true,
  onChange,
}: {
  start: string | null;
  end: string | null;
  clearable?: boolean;
  onChange: (start: string | null, end: string | null) => void;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <TimePicker
        size="sm"
        className="w-28"
        clearable={clearable}
        value={start}
        onChange={(t) => {
          if (!t) return onChange(null, null);
          if (!start || !end) return onChange(t, minutesToTime(Math.min(timeToMinutes(t) + 60, DAY - 1)));
          // If the new start moves at or past the old end, shift end by the previous duration.
          if (t >= end) {
            const dur = Math.max(STEP, timeToMinutes(end) - timeToMinutes(start));
            return onChange(t, minutesToTime(Math.min(timeToMinutes(t) + dur, DAY - 1)));
          }
          onChange(t, end);
        }}
      />
      <span className="text-muted-foreground">–</span>
      <TimePicker size="sm" className="w-28" disabled={!start} value={end} near={start} onChange={(t) => start && onChange(start, t)} />
    </div>
  );
}

/**
 * Day and time of a calendar item: day strip, then ruler and time inputs directly below.
 * Without a time it is a single-day all-day item; multi-day items always have times (stretch on the ruler).
 * `clearable`: the item may have no day (a task not on the calendar). `oneDay`: the end stays on the start day
 * (a repeating event). `dateDisabled`: only the time can change.
 */
export function WhenFields({
  value,
  onChange,
  clearable = false,
  oneDay = false,
  dateDisabled = false,
}: {
  value: When;
  onChange: (patch: Partial<When>) => void;
  clearable?: boolean;
  oneDay?: boolean;
  dateDisabled?: boolean;
}) {
  const { state } = useStore();
  const { date, startTime, endTime } = value;
  const timed = !!startTime;
  const endDate = timed && value.endDate && date && value.endDate > date ? value.endDate : null;
  const [week, setWeek] = useState(() => weekStart(date ?? state.today));
  useEffect(() => {
    if (date && (date < week || date > addDays(week, 6))) setWeek(weekStart(date));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  // Picking a day keeps the times and the length of a timed multi-day item.
  const pick = (d: string) => {
    const len = timed && endDate && date ? daysBetween(date, endDate) : 0;
    onChange({ date: d, endDate: len > 0 ? addDays(d, len) : null });
  };
  const abs = toAbs({ ...value, endDate }, week);
  const startDay = date ? daysBetween(week, date) : 0;
  const total = abs ? abs[1] - abs[0] : 0;

  return (
    <div className="space-y-3">
      {!dateDisabled && (
        <DayStrip
          week={week}
          setWeek={setWeek}
          selected={(d) => d === date}
          onPick={pick}
          clearable={clearable && !!date}
          onClear={() => onChange({ date: null, endDate: null, startTime: null, endTime: null })}
        />
      )}
      {date && (
        <>
          <Ruler
            from={week}
            days={7}
            value={abs}
            focusMin={startDay * DAY + 8 * 60}
            limit={oneDay ? [startDay * DAY, startDay * DAY + DAY - 1] : undefined}
            onChange={(s, e) => onChange(fromAbs(s, e, week))}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="text-sm font-medium">{whenLabel({ date, endDate, startTime, endTime })}</span>
              {timed && <span className="ml-1.5 text-xs text-muted-foreground">· {durationText(total)}</span>}
            </div>
            <TimeInputs
              start={startTime}
              end={endTime}
              onChange={(s, e) => onChange(s ? { startTime: s, endTime: e } : { startTime: null, endTime: null, endDate: null })}
            />
          </div>
        </>
      )}
      {!date && <p className="text-sm text-muted-foreground">Takvimde yok. Bir gün seçin.</p>}
    </div>
  );
}

/** Start and end time of one day without a date (repeating rule, a log on a fixed day). Empty start = no time. */
export function TimeRangeFields({
  startTime,
  endTime,
  onChange,
  allowNone = true,
}: {
  startTime: string | null;
  endTime: string | null;
  onChange: (startTime: string | null, endTime: string | null) => void;
  allowNone?: boolean;
}) {
  const BASE = "2000-01-03"; // any Monday: the ruler only needs one day
  const abs = startTime ? toAbs({ date: BASE, endDate: null, startTime, endTime }, BASE) : null;
  return (
    <div className="space-y-3">
      <Ruler
        from={BASE}
        days={1}
        value={abs ?? (allowNone ? null : [9 * 60, 10 * 60])}
        limit={[0, DAY - 1]}
        onChange={(s, e) => onChange(minutesToTime(s), minutesToTime(Math.min(e, DAY - 1)))}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-sm font-medium">
          <Clock className="size-3.5 text-muted-foreground" />
          {startTime ? (
            <>
              {startTime}
              {endTime ? `–${endTime}` : ""}
              {abs && <span className="text-xs font-normal text-muted-foreground">· {durationText(abs[1] - abs[0])}</span>}
            </>
          ) : (
            <span className="font-normal text-muted-foreground">Saat yok</span>
          )}
        </span>
        <TimeInputs clearable={allowNone} start={startTime} end={endTime} onChange={(s, e) => onChange(s, e)} />
      </div>
    </div>
  );
}

/** One day without a time (due date): day strip and month popup. */
export function DayFields({ value, onChange, clearable = true }: { value: string | null; onChange: (d: string | null) => void; clearable?: boolean }) {
  const { state } = useStore();
  const [week, setWeek] = useState(() => weekStart(value ?? state.today));
  return (
    <div className="w-72 space-y-2">
      <DayStrip week={week} setWeek={setWeek} selected={(d) => d === value} onPick={onChange} clearable={clearable && !!value} onClear={() => onChange(null)} />
      {value && <p className="text-sm font-medium">{fmt(value, "d MMMM yyyy, EEEE")}</p>}
    </div>
  );
}
