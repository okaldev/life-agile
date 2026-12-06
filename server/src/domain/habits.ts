// Habit stats and motivation messages (pure). Definitions: openwiki/habits.md.
import type { BadHabit, HabitPeriod, HabitStats, HabitTargetUnit, MotivationMessage } from "../../../shared/types.ts";
import { addDays, daysBetween, weekStart, weekdayIndex } from "./time.ts";

const WEEKS = 8;
const WINDOW = 90;

/** One log: its local date, its length in minutes (0 without start and end time), and its quantity (default 1). */
export interface HabitLogLite {
  date: string;
  minutes: number;
  quantity?: number;
}

/** Per-person goal and start date when computing stats for one member. */
export interface HabitTargetOptions {
  targetPeriod?: HabitPeriod;
  targetCount?: number;
  targetUnit?: HabitTargetUnit;
  joinedDate?: string;
}

/** Log length in minutes: end - start when both are set, else 0. */
export function logMinutes(startTime: string | null, endTime: string | null): number {
  if (!startTime || !endTime) return 0;
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  return Math.max(0, m(endTime) - m(startTime));
}

/** Previous calendar month as "YYYY-MM". */
function prevMonth(ym: string): string {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** Stats of one habit from its logs (or only their dates). Logs after today are ignored. */
export function habitStats(
  habit: BadHabit,
  logs: (string | HabitLogLite)[],
  todayDate: string,
  opts?: HabitTargetOptions,
): HabitStats {
  const targetPeriod: HabitPeriod = opts?.targetPeriod ?? "day";
  const targetUnit: HabitTargetUnit = opts?.targetUnit ?? "count";
  const targetCount = opts?.targetCount ?? (habit.kind === "good" ? (targetUnit === "minutes" ? 60 : 1) : 0);
  const baseDate = opts?.joinedDate ?? habit.createdDate;
  const items = logs
    .map((l) => (typeof l === "string" ? { date: l, minutes: 0, quantity: 1 } : { ...l, quantity: Math.max(1, l.quantity ?? 1) }))
    .filter((l) => l.date <= todayDate);
  const dates = items.map((l) => l.date).sort();
  const thisWeekStart = weekStart(todayDate);
  const lastWeekStart = addDays(thisWeekStart, -7);
  const lastWeekToDateEnd = addDays(lastWeekStart, weekdayIndex(todayDate));
  const count = (from: string, to: string) => items.filter((l) => l.date >= from && l.date <= to).reduce((s, l) => s + l.quantity, 0);
  const minutes = (from: string, to: string) => items.filter((l) => l.date >= from && l.date <= to).reduce((s, l) => s + l.minutes, 0);

  const weekly = Array.from({ length: WEEKS }, (_, i) => {
    const start = addDays(thisWeekStart, -7 * (WEEKS - 1 - i));
    return { weekStart: start, count: count(start, addDays(start, 6)) };
  });

  const last = dates.at(-1);
  // Without logs the count starts on the day the member joined (or the habit was added).
  const cleanDays = last ? daysBetween(last, todayDate) : Math.max(0, daysBetween(baseDate, todayDate) + 1);

  // Window of the 90-day clean run, starting not before baseDate (or an earlier backfilled log).
  const startDay = dates[0] && dates[0] < baseDate ? dates[0] : baseDate;
  let from = addDays(todayDate, -(WINDOW - 1));
  if (startDay > from) from = startDay;
  const days = [...new Set(dates)];
  let longestClean90 = 0;
  if (from <= todayDate) {
    const inWindow = days.filter((d) => d >= from);
    let prev = addDays(from, -1);
    for (const d of [...inWindow, addDays(todayDate, 1)]) {
      longestClean90 = Math.max(longestClean90, daysBetween(prev, d) - 1);
      prev = d;
    }
  }

  const dayTotals = new Map<string, number>();
  const dayLogCounts = new Map<string, number>();
  for (const it of items) {
    dayLogCounts.set(it.date, (dayLogCounts.get(it.date) ?? 0) + it.quantity);
    const val = targetUnit === "minutes" ? it.minutes : it.quantity;
    dayTotals.set(it.date, (dayTotals.get(it.date) ?? 0) + val);
  }
  const loggedToday = (dayLogCounts.get(todayDate) ?? 0) > 0;
  const thisWeek = count(thisWeekStart, todayDate);
  const thisWeekMinutes = minutes(thisWeekStart, todayDate);
  const curMonth = todayDate.slice(0, 7);
  const periodDone =
    targetPeriod === "day"
      ? (dayTotals.get(todayDate) ?? 0)
      : targetPeriod === "week"
        ? targetUnit === "minutes"
          ? thisWeekMinutes
          : thisWeek
        : items
            .filter((it) => it.date.slice(0, 7) === curMonth)
            .reduce((s, it) => s + (targetUnit === "minutes" ? it.minutes : it.quantity), 0);
  const goal = Math.max(1, targetCount);
  const periodMet = habit.kind === "good" ? periodDone >= goal : periodDone <= targetCount;

  // Streak and record in units of targetPeriod (days, weeks, or months).
  let streak = 0;
  let longestStreak90 = 0;
  if (targetPeriod === "day") {
    const met = (d: string) => (dayTotals.get(d) ?? 0) >= goal;
    for (let d = met(todayDate) ? todayDate : addDays(todayDate, -1); met(d); d = addDays(d, -1)) streak++;
    if (from <= todayDate) {
      let run = 0;
      let before = "";
      for (const d of days.filter((x) => x >= from && met(x))) {
        run = before && daysBetween(before, d) === 1 ? run + 1 : 1;
        longestStreak90 = Math.max(longestStreak90, run);
        before = d;
      }
    }
  } else if (targetPeriod === "week") {
    const weekTotals = new Map<string, number>();
    for (const it of items) {
      const ws = weekStart(it.date);
      weekTotals.set(ws, (weekTotals.get(ws) ?? 0) + (targetUnit === "minutes" ? it.minutes : it.quantity));
    }
    const met = (ws: string) => (weekTotals.get(ws) ?? 0) >= goal;
    for (let ws = met(thisWeekStart) ? thisWeekStart : lastWeekStart; met(ws); ws = addDays(ws, -7)) streak++;
    let run = 0;
    for (let i = 12; i >= 0; i--) {
      const ws = addDays(thisWeekStart, -7 * i);
      run = met(ws) ? run + 1 : 0;
      longestStreak90 = Math.max(longestStreak90, run);
    }
  } else {
    const monthTotals = new Map<string, number>();
    for (const it of items) {
      const ym = it.date.slice(0, 7);
      monthTotals.set(ym, (monthTotals.get(ym) ?? 0) + (targetUnit === "minutes" ? it.minutes : it.quantity));
    }
    const met = (ym: string) => (monthTotals.get(ym) ?? 0) >= goal;
    for (let ym = met(curMonth) ? curMonth : prevMonth(curMonth); met(ym); ym = prevMonth(ym)) streak++;
    const recent: string[] = [];
    for (let ym = curMonth, i = 0; i < 12; i++, ym = prevMonth(ym)) recent.push(ym);
    let run = 0;
    for (const ym of recent.reverse()) {
      run = met(ym) ? run + 1 : 0;
      longestStreak90 = Math.max(longestStreak90, run);
    }
  }

  return {
    habitId: habit.id,
    name: habit.name,
    color: habit.color,
    kind: habit.kind,
    thisWeek,
    lastWeek: count(lastWeekStart, addDays(thisWeekStart, -1)),
    lastWeekToDate: count(lastWeekStart, lastWeekToDateEnd),
    thisWeekMinutes,
    lastWeekToDateMinutes: minutes(lastWeekStart, lastWeekToDateEnd),
    last30: count(addDays(todayDate, -29), todayDate),
    weekly,
    cleanDays,
    longestClean90,
    everLogged: !!last,
    activeDays30: days.filter((d) => d >= addDays(todayDate, -29)).length,
    targetPeriod,
    targetCount,
    targetUnit,
    periodDone,
    periodMet,
    streak,
    loggedToday,
    longestStreak90,
  };
}

const hours = (min: number) => {
  if (min > 0 && min < 60) return `${min} dk`;
  const h = Math.round((min / 60) * 10) / 10;
  return `${String(h).replace(".", ",")} saat`;
};

const fmtVal = (v: number, unit: HabitTargetUnit) => (unit === "minutes" ? hours(v) : String(v));

/**
 * Motivation lines from one person's habit stats, best first. Only good news: a streak, a clean run,
 * or fewer bad logs (or hours) than last week to the same weekday. Empty when there is nothing good to say.
 */
export function motivationMessages(stats: HabitStats[]): MotivationMessage[] {
  const out: (MotivationMessage & { score: number })[] = [];
  for (const s of stats) {
    const base = { habitId: s.habitId, kind: s.kind };
    if (s.kind === "good") {
      if (s.targetPeriod === "day") {
        if (s.streak >= 2 && s.periodMet) {
          const record = s.streak >= 3 && s.streak >= s.longestStreak90;
          out.push({
            ...base,
            id: `good-streak:${s.habitId}:${s.streak}`,
            text: `İyi gidiyorsun! ${s.streak} gündür ${s.name} hiç bırakmadın.${record ? " Bu senin en uzun serin." : ""}`,
            score: 100 + s.streak,
          });
        } else if (s.streak >= 2) {
          out.push({
            ...base,
            id: `good-keep:${s.habitId}:${s.streak}`,
            text: `${s.name} serin ${s.streak} gün. Bugün de yap, seriyi bozma.`,
            score: 90 + s.streak,
          });
        } else if (s.thisWeek > s.lastWeekToDate && s.thisWeek >= 2) {
          out.push({
            ...base,
            id: `good-week:${s.habitId}:${s.thisWeek}`,
            text: `Bu hafta ${s.thisWeek} kez ${s.name}. Geçen haftanın bu gününe göre ${s.thisWeek - s.lastWeekToDate} fazla.`,
            score: 60 + s.thisWeek,
          });
        }
      } else {
        const unit = s.targetPeriod === "week" ? "hafta" : "ay";
        const suffix = s.targetPeriod === "week" ? "haftadır" : "aydır";
        const thisLabel = s.targetPeriod === "week" ? "Bu haftaki" : "Bu ayki";
        const inLabel = s.targetPeriod === "week" ? "Bu hafta" : "Bu ay";
        if (s.streak >= 2 && s.periodMet) {
          out.push({
            ...base,
            id: `good-period-streak:${s.habitId}:${s.streak}`,
            text: `İyi gidiyorsun! ${s.streak} ${suffix} ${s.name} hedefini tutturuyorsun.`,
            score: 100 + s.streak,
          });
        } else if (s.periodMet) {
          out.push({
            ...base,
            id: `good-period-met:${s.habitId}:${s.periodDone}`,
            text: `${thisLabel} ${s.name} hedefini tamamladın (${fmtVal(s.periodDone, s.targetUnit)}/${fmtVal(s.targetCount, s.targetUnit)})!`,
            score: 85 + s.periodDone,
          });
        } else if (s.streak >= 2) {
          const left = Math.max(1, s.targetCount - s.periodDone);
          const leftText = s.targetUnit === "minutes" ? `${hours(left)} daha` : `${left} kez daha`;
          out.push({
            ...base,
            id: `good-period-keep:${s.habitId}:${s.streak}:${left}`,
            text: `${s.name} serin ${s.streak} ${unit}. ${inLabel} ${leftText} yap, seriyi bozma.`,
            score: 80 + s.streak,
          });
        }
      }
      continue;
    }
    // Bad habit: a clean run (only after at least one log, so a new habit does not brag), or less than last week.
    if (s.cleanDays >= 2 && s.everLogged) {
      out.push({
        ...base,
        id: `bad-clean:${s.habitId}:${s.cleanDays}`,
        text: `${s.cleanDays} gündür ${s.name} yok. Harika gidiyorsun!`,
        score: 95 + s.cleanDays,
      });
    } else if (s.lastWeekToDateMinutes > 0 && s.thisWeekMinutes < s.lastWeekToDateMinutes) {
      const less = Math.round((1 - s.thisWeekMinutes / s.lastWeekToDateMinutes) * 100);
      out.push({
        ...base,
        id: `bad-hours:${s.habitId}:${s.thisWeekMinutes}`,
        text: `Bu hafta ${s.name} için sadece ${hours(s.thisWeekMinutes)}. Geçen haftanın bu gününe göre %${less} daha az.`,
        score: 70 + less / 10,
      });
    } else if (s.lastWeekToDate > 0 && s.thisWeek < s.lastWeekToDate) {
      out.push({
        ...base,
        id: `bad-week:${s.habitId}:${s.thisWeek}`,
        text: `Bu hafta ${s.name} ${s.thisWeek} kez. Geçen haftanın bu gününe göre ${s.lastWeekToDate - s.thisWeek} daha az.`,
        score: 65 + (s.lastWeekToDate - s.thisWeek),
      });
    }
  }
  return out.sort((a, b) => b.score - a.score).map(({ score: _score, ...m }) => m);
}
