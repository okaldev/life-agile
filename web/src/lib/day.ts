// Items of one day for the Bugün page and the day wizards: task parts, events and good-habit logs, the tasks and
// habits you can still add, and the actions on them. See openwiki/today.md.
import type { BadHabit, CalendarEvent, HabitLog, MarkStatus, Task, TaskBlock } from "@shared/types.ts";
import { useMemo } from "react";
import { api } from "@/lib/api";
import { useCalendarItems } from "@/lib/items";
import { isActiveWork, matchesView, useStore } from "@/lib/store";

export type DayItem =
  | { key: string; kind: "part"; start: string | null; end: string | null; status: MarkStatus; task: Task; block: TaskBlock }
  | { key: string; kind: "event"; start: string | null; end: string | null; status: MarkStatus; event: CalendarEvent }
  | { key: string; kind: "habit"; start: string | null; end: string | null; status: MarkStatus; log: HabitLog; habit: BadHabit };

export const onDay = (b: { date: string; endDate: string | null }, day: string) => b.date <= day && (b.endDate ?? b.date) >= day;

export function itemTitle(it: DayItem): string {
  return it.kind === "part" ? it.task.title : it.kind === "event" ? it.event.title : it.habit.name;
}

/** Sort: open tasks first by priority, then due date, then tasks without a calendar part. */
function byUrgency(a: Task, b: Task): number {
  return (
    b.priority - a.priority ||
    (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") ||
    (a.blocks.length ? 1 : 0) - (b.blocks.length ? 1 : 0) ||
    a.id - b.id
  );
}

export function useDayData(date: string) {
  const { state } = useStore();
  const { events, setEvents, habitLogs: logs, setHabitLogs: setLogs } = useCalendarItems(date, date);

  const tasks = useMemo(() => Object.values(state.tasks).filter((t) => !t.cancelledAt && matchesView(t, state.view)), [state.tasks, state.view]);
  const habitsById = useMemo(() => new Map(state.habits.map((h) => [h.id, h])), [state.habits]);
  // Habit logs follow the person filter like the calendar: a person sees their own; "Ortak" hides them.
  const viewLogs = useMemo(
    () => logs.filter((l) => (typeof state.view === "number" ? l.userId === state.view : state.view !== "shared")),
    [logs, state.view],
  );

  const items = useMemo<DayItem[]>(() => {
    const out: DayItem[] = [];
    for (const t of tasks)
      for (const b of t.blocks)
        if (onDay(b, date)) {
          // A timed multi-day part shows this day's hours of it.
          const multi = !!b.endDate && !!b.startTime;
          const start = multi && date !== b.date ? "00:00" : b.startTime;
          const end = multi && date !== b.endDate ? "23:59" : b.endTime;
          out.push({ key: `b${b.id}`, kind: "part", start, end, status: b.status, task: t, block: b });
        }
    for (const e of events) {
      const view = state.view;
      const mine = view === "all" || (view === "shared" ? e.attendeeIds.length > 1 : e.attendeeIds.includes(view));
      if (!mine || !onDay(e, date)) continue;
      const multi = !!e.endDate && !!e.startTime;
      const start = multi && date !== e.date ? "00:00" : e.startTime;
      const end = multi && date !== e.endDate ? "23:59" : e.endTime;
      out.push({ key: `e${e.id}`, kind: "event", start, end, status: e.status, event: e });
    }
    // Both good and bad habit logs of the day (bad habits stay unmarked facts on the grid/list).
    for (const l of viewLogs) {
      const habit = habitsById.get(l.habitId);
      if (!habit || l.date !== date) continue;
      out.push({ key: `h${l.id}`, kind: "habit", start: l.startTime, end: l.endTime, status: habit.kind === "good" ? l.status : "planned", log: l, habit });
    }
    return out.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? "") || a.key.localeCompare(b.key));
  }, [tasks, events, viewLogs, habitsById, date, state.view]);

  // Tasks you can take: open tasks of the running week without a part on this day, most urgent first.
  const candidates = useMemo(
    () =>
      tasks
        .filter((t) => isActiveWork(t, state) && t.status !== "done" && !(t.recurringRuleId && t.missedAt) && !t.blocks.some((b) => onDay(b, date)))
        .sort(byUrgency),
    [tasks, state.activeSprint, state.plannedSprint, date],
  );

  // Good habits I track without a log (planned or done) on this day.
  const me = state.me?.id;
  const isMine = (h: BadHabit) => me != null && h.members.some((m) => m.userId === me);
  const habitsToAdd = useMemo(
    () => state.habits.filter((h) => h.kind === "good" && !h.archived && isMine(h) && !logs.some((l) => l.habitId === h.id && l.userId === me && l.date === date)),
    [state.habits, logs, me, date],
  );
  const badHabits = useMemo(() => state.habits.filter((h) => h.kind === "bad" && !h.archived && isMine(h)), [state.habits, me]);
  /** My logs of this day (all kinds), for the reflect wizard. */
  const myLogs = useMemo(() => logs.filter((l) => l.userId === me && l.date === date), [logs, me, date]);

  const markPart = (b: TaskBlock, status: MarkStatus) => void api.patch(`/api/blocks/${b.id}`, { status });
  const markEvent = (e: CalendarEvent, status: MarkStatus) => {
    setEvents((list) => list.map((x) => (x.id === e.id ? { ...x, status } : x)));
    void api.patch(`/api/calendar-events/${e.id}`, { status });
  };
  const markHabit = (l: HabitLog, status: MarkStatus) => {
    setLogs((list) => list.map((x) => (x.id === l.id ? { ...x, status } : x)));
    void api.patch(`/api/habit-logs/${l.id}`, { status });
  };
  const mark = (it: DayItem, s: MarkStatus) =>
    it.kind === "part" ? markPart(it.block, s) : it.kind === "event" ? markEvent(it.event, s) : markHabit(it.log, s);

  /** Puts a task on this day: moves its single later planned part (times kept), else adds a part (all-day or timed). */
  const takeTask = async (t: Task, times?: { startTime: string | null; endTime: string | null }) => {
    const only = t.blocks.length === 1 ? t.blocks[0] : null;
    if (only && only.status === "planned" && only.date > date && !only.endDate)
      await api.patch(`/api/blocks/${only.id}`, { date, ...(times ?? { startTime: only.startTime, endTime: only.endTime }) });
    else await api.post(`/api/tasks/${t.id}/blocks`, { date, ...(times ?? {}) });
  };
  /** Plans a good habit on this day for me (no time, or the given time). */
  const planHabit = async (h: BadHabit, times?: { startTime: string | null; endTime: string | null }) => {
    const log = await api.post<HabitLog>("/api/habit-logs", { habitId: h.id, date, status: "planned", ...(times ?? {}) });
    setLogs((list) => [...list.filter((l) => l.id !== log.id), log]);
    return log;
  };
  /** Adds a done log (a good habit done, or a bad habit that happened), with an optional time and quantity. */
  const logHabit = async (h: BadHabit, times?: { startTime: string | null; endTime: string | null; quantity?: number }) => {
    const log = await api.post<HabitLog>("/api/habit-logs", { habitId: h.id, date, ...(times ?? {}) });
    setLogs((list) => [...list.filter((l) => l.id !== log.id), log]);
    return log;
  };
  const deleteLog = async (l: HabitLog) => {
    setLogs((list) => list.filter((x) => x.id !== l.id));
    await api.del(`/api/habit-logs/${l.id}`);
  };
  const moveHabit = (l: HabitLog, times: { startTime: string | null; endTime: string | null }) => {
    setLogs((list) => list.map((x) => (x.id === l.id ? { ...x, ...times } : x)));
    void api.patch(`/api/habit-logs/${l.id}`, { date, ...times });
  };

  return { items, candidates, habitsToAdd, badHabits, myLogs, mark, takeTask, planHabit, logHabit, deleteLog, moveHabit };
}

export type DayData = ReturnType<typeof useDayData>;
