// Small shared pieces of the habit views (dashboard and the habit tabs). See openwiki/habits.md.
import type { HabitKind, HabitPeriod, HabitStats, HabitTargetUnit } from "@shared/types.ts";
import { Minus, Plus, Target } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { shortDate } from "@/lib/dates";
import { cn } from "@/lib/utils";

/** Compact Turkish duration string: "0", "30 dk", "1 sa", "1,5 sa". */
export function fmtMinutes(min: number, long = false): string {
  if (min <= 0) return "0";
  if (min < 60) return `${min} dk`;
  const h = Math.round((min / 60) * 10) / 10;
  return `${String(h).replace(".", ",")} ${long ? "saat" : "sa"}`;
}

/** Progress display: "2/3" for count goals, "1,5 sa/3 sa" for duration goals. */
export function progressText(done: number, target: number, unit: HabitTargetUnit = "count"): string {
  if (unit === "minutes") return `${fmtMinutes(done)}/${fmtMinutes(target)}`;
  return `${done}/${target}`;
}

/** Short Turkish label for a member's habit goal. */
export function targetLabel(kind: HabitKind, period: HabitPeriod, count: number, unit: HabitTargetUnit = "count"): string {
  if (unit === "minutes") {
    if (kind === "bad" && count === 0) return "Hiç";
    const dur = fmtMinutes(count, true);
    if (kind === "bad") return period === "day" ? `Günde ≤ ${dur}` : period === "week" ? `Haftada ≤ ${dur}` : `Ayda ≤ ${dur}`;
    return period === "day" ? `Günde ${dur}` : period === "week" ? `Haftada ${dur}` : `Ayda ${dur}`;
  }
  if (kind === "bad") {
    if (count === 0) return "Hiç";
    return period === "day" ? `Günde ≤ ${count}` : period === "week" ? `Haftada ≤ ${count}` : `Ayda ≤ ${count}`;
  }
  if (period === "day" && count === 1) return "Her gün";
  return period === "day" ? `Günde ${count}` : period === "week" ? `Haftada ${count}` : `Ayda ${count}`;
}

/** Short unit for streak/record values: days ("g"), weeks ("h"), or months ("ay"). */
export function streakUnit(period: HabitPeriod): string {
  return period === "day" ? "g" : period === "week" ? "h" : "ay";
}

/** Label of the current target period. */
export function periodLabel(period: HabitPeriod): string {
  return period === "day" ? "Bugün" : period === "week" ? "Bu hafta" : "Bu ay";
}

const GOOD_COUNT_PRESETS: { period: HabitPeriod; count: number; label: string }[] = [
  { period: "day", count: 1, label: "Her gün" },
  { period: "week", count: 3, label: "Haftada 3" },
  { period: "week", count: 2, label: "Haftada 2" },
  { period: "week", count: 1, label: "Haftada 1" },
  { period: "month", count: 2, label: "Ayda 2" },
  { period: "month", count: 1, label: "Ayda 1" },
];

const GOOD_MINUTE_PRESETS: { period: HabitPeriod; count: number; label: string }[] = [
  { period: "day", count: 30, label: "Günde 30 dk" },
  { period: "day", count: 60, label: "Günde 1 sa" },
  { period: "week", count: 120, label: "Haftada 2 sa" },
  { period: "week", count: 180, label: "Haftada 3 sa" },
  { period: "week", count: 300, label: "Haftada 5 sa" },
  { period: "month", count: 600, label: "Ayda 10 sa" },
];

const BAD_COUNT_PRESETS: { period: HabitPeriod; count: number; label: string }[] = [
  { period: "day", count: 0, label: "Hiç" },
  { period: "week", count: 1, label: "Haftada ≤ 1" },
  { period: "week", count: 2, label: "Haftada ≤ 2" },
  { period: "month", count: 1, label: "Ayda ≤ 1" },
  { period: "month", count: 2, label: "Ayda ≤ 2" },
];

const BAD_MINUTE_PRESETS: { period: HabitPeriod; count: number; label: string }[] = [
  { period: "day", count: 0, label: "Hiç" },
  { period: "day", count: 30, label: "Günde ≤ 30 dk" },
  { period: "day", count: 60, label: "Günde ≤ 1 sa" },
  { period: "week", count: 120, label: "Haftada ≤ 2 sa" },
  { period: "week", count: 300, label: "Haftada ≤ 5 sa" },
];

const PERIOD_OPT: { value: HabitPeriod; label: string }[] = [
  { value: "day", label: "Gün" },
  { value: "week", label: "Hafta" },
  { value: "month", label: "Ay" },
];

/** Popover picker for a user's personal habit target (unit: count/minutes, period, and amount). */
export function HabitTargetPicker({
  kind,
  period,
  count,
  unit = "count",
  onChange,
}: {
  kind: HabitKind;
  period: HabitPeriod;
  count: number;
  unit?: HabitTargetUnit;
  onChange: (period: HabitPeriod, count: number, unit: HabitTargetUnit) => void;
}) {
  const [open, setOpen] = useState(false);
  const presets =
    kind === "good"
      ? unit === "minutes"
        ? GOOD_MINUTE_PRESETS
        : GOOD_COUNT_PRESETS
      : unit === "minutes"
        ? BAD_MINUTE_PRESETS
        : BAD_COUNT_PRESETS;
  const min = kind === "good" ? (unit === "minutes" ? 15 : 1) : 0;
  const max = unit === "minutes" ? 43200 : 31;
  const step = unit === "minutes" ? 30 : 1;
  const pick = (p: HabitPeriod, c: number, u: HabitTargetUnit = unit) => {
    const lo = kind === "good" ? (u === "minutes" ? 15 : 1) : 0;
    const hi = u === "minutes" ? 43200 : 31;
    onChange(p, Math.max(lo, Math.min(hi, c)), u);
  };
  const switchUnit = (next: HabitTargetUnit) => {
    if (next === unit) return;
    if (next === "minutes") pick(period === "day" ? "week" : period, kind === "good" ? 120 : 60, "minutes");
    else pick(period, kind === "good" ? 1 : 0, "count");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title="Kişisel hedefini değiştir"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Target className="size-3" />
          <span>{targetLabel(kind, period, count, unit)}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-64 space-y-3 p-3">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-muted-foreground">{kind === "good" ? "Kişisel hedefin" : "Kişisel limitin"}</p>
          <div className="inline-flex rounded-md bg-muted p-0.5 text-[11px]">
            {(["count", "minutes"] as HabitTargetUnit[]).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => switchUnit(u)}
                className={cn(
                  "rounded px-2 py-0.5 transition-colors",
                  unit === u ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {u === "count" ? "Sayı" : "Saat"}
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-1">
          {presets.map((p) => {
            const active = p.period === period && p.count === count;
            return (
              <button
                key={`${p.period}-${p.count}`}
                type="button"
                onClick={() => {
                  pick(p.period, p.count);
                  setOpen(false);
                }}
                className={cn(
                  "rounded-md border px-2 py-1 text-xs",
                  active ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent",
                )}
              >
                {p.label}
              </button>
            );
          })}
        </div>
        <div className="space-y-2 border-t pt-2.5">
          <div className="grid grid-cols-3 gap-1">
            {PERIOD_OPT.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => pick(opt.value, count === 0 && kind === "good" ? min : count)}
                className={cn(
                  "rounded-md border py-1 text-xs",
                  period === opt.value ? "border-primary bg-primary/15 font-medium text-foreground" : "text-muted-foreground hover:bg-accent",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {unit === "minutes" ? (kind === "good" ? "Hedef süre" : "En fazla süre") : kind === "good" ? "Hedef sayı" : "En fazla"}
            </span>
            <div className="flex items-center gap-1">
              <Button type="button" variant="outline" size="icon" className="size-7" disabled={count <= min} onClick={() => pick(period, count - step)} aria-label="Azalt">
                <Minus className="size-3.5" />
              </Button>
              <span className="min-w-12 text-center text-sm font-medium tabular-nums">
                {unit === "minutes" ? fmtMinutes(count) : count}
              </span>
              <Button type="button" variant="outline" size="icon" className="size-7" disabled={count >= max} onClick={() => pick(period, count + step)} aria-label="Artır">
                <Plus className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Last 8 weeks as small bars; the current week is solid. */
export function WeekBars({ h }: { h: HabitStats }) {
  const max = Math.max(1, ...h.weekly.map((w) => w.count));
  return (
    <div className="flex h-9 items-end gap-0.5" aria-label="Son 8 hafta">
      {h.weekly.map((w, i) => (
        <div
          key={w.weekStart}
          title={`${shortDate(w.weekStart)} haftası: ${w.count}`}
          className="w-2 rounded-sm"
          style={{
            height: `${Math.max(8, (w.count / max) * 100)}%`,
            backgroundColor: w.count ? h.color : "var(--muted)",
            opacity: w.count ? (i === h.weekly.length - 1 ? 1 : 0.55) : 1,
          }}
        />
      ))}
    </div>
  );
}

