// "Bugün" page (openwiki/today.md): list or time view of today.
// Shares CalendarGrid, SideTaskList, SlotDialog, and UnmarkedDialog with Takvim.
import type { BadHabit, MarkStatus, Task } from "@shared/types.ts";
import { AlertCircle, CalendarPlus, CircleCheck, Clock, GripVertical, List, Plus, Sun } from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { longDate } from "@/lib/dates";
import { onDay, useDayData } from "@/lib/day";
import { useHolidays } from "@/lib/holidays";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { SlotDialog, UnmarkedDialog, type Slot } from "../calendar/CalendarDialogs";
import { CalendarGrid, type GridItem, type MovePatch } from "../calendar/CalendarGrid";
import { SideTaskList } from "../calendar/SideTaskList";
import { computeUnmarked, useNowMinute, useOpenGridItem } from "../calendar/useCalendarPage";
import { EmptyState, fmtSp, PageToolbar, ViewTabs } from "../common";
import { MotivationBanner } from "../MotivationBanner";
import { ItemRow, useOpenItem } from "./DayTimeline";

type Mode = "list" | "time";
const MODE_KEY = "la.todayMode";

function useMode(): [Mode, (m: Mode) => void] {
  const [mode, setMode] = useState<Mode>(() => {
    try {
      return localStorage.getItem(MODE_KEY) === "list" ? "list" : "time";
    } catch {
      return "time";
    }
  });
  const set = (m: Mode) => {
    try {
      localStorage.setItem(MODE_KEY, m);
    } catch {}
    setMode(m);
  };
  return [mode, set];
}

function ModeTabs({ mode, onChange }: { mode: Mode; onChange: (m: Mode) => void }) {
  const item = (m: Mode, icon: React.ReactNode, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={mode === m}
      onClick={() => onChange(m)}
      className={cn(
        "flex h-7 items-center gap-1.5 rounded-md px-2.5 text-sm transition-colors",
        mode === m ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground",
      )}
    >
      {icon} {label}
    </button>
  );
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5" role="tablist" aria-label="Görünüm">
      {item("list", <List className="size-3.5" />, "Liste")}
      {item("time", <Clock className="size-3.5" />, "Zaman")}
    </div>
  );
}

export default function TodayPage() {
  const { state, dispatch } = useStore();
  const today = state.today;
  const [mode, setMode] = useMode();
  const [slot, setSlot] = useState<Slot | null>(null);
  const [showUnmarked, setShowUnmarked] = useState(false);
  const nowMin = useNowMinute();
  const openGridItem = useOpenGridItem();
  const day = useDayData(today);
  const { items, candidates, habitsToAdd } = day;
  const holidays = useHolidays(today, today);
  const openListItem = useOpenItem();

  const gridItems = useMemo<GridItem[]>(
    () =>
      day.timeItems.map((it) => {
        if (it.kind === "part") {
          return {
            key: it.key,
            kind: "block",
            date: today,
            endDate: it.start ? null : it.block.endDate,
            startTime: it.start,
            endTime: it.end,
            startMin: it.startMin,
            endMin: it.endMin,
            status: it.status,
            block: it.block,
            task: it.task,
            segment: it.clipped,
          };
        }
        if (it.kind === "event") {
          return {
            key: it.key,
            kind: "event",
            date: today,
            endDate: it.start ? null : it.event.endDate,
            startTime: it.start,
            endTime: it.end,
            startMin: it.startMin,
            endMin: it.endMin,
            status: it.status,
            event: it.event,
            segment: it.clipped,
          };
        }
        return {
          key: it.key,
          kind: "habit",
          date: today,
          endDate: it.start ? null : it.log.endDate,
          startTime: it.start,
          endTime: it.end,
          startMin: it.startMin,
          endMin: it.endMin,
          status: it.status,
          log: it.log,
          habit: it.habit,
          segment: it.clipped,
        };
      }),
    [day.timeItems, today],
  );

  const unmarked = useMemo(() => computeUnmarked(gridItems, state.today, nowMin), [gridItems, state.today, nowMin]);
  const unmarkedKeys = useMemo(() => new Set(unmarked.map((i) => i.key)), [unmarked]);

  const moveGridItem = (it: GridItem, patch: MovePatch) => {
    if (it.kind === "block") {
      const t = state.tasks[it.task.id];
      if (t) {
        const blocks = t.blocks.map((b) => (b.id === it.block.id ? { ...b, ...patch, endDate: patch.endDate ?? null } : b));
        dispatch({ type: "task", task: { ...t, blocks } });
      }
      void api.patch(`/api/blocks/${it.block.id}`, patch);
    } else if (it.kind === "habit") {
      day.moveHabit(it.log, patch);
    } else {
      day.moveEvent(it.event, patch);
    }
  };

  const markGridItem = (it: GridItem, status: MarkStatus) => {
    if (it.kind === "block") {
      const t = state.tasks[it.task.id];
      if (t) {
        const blocks = t.blocks.map((b) => (b.id === it.block.id ? { ...b, status } : b));
        dispatch({ type: "task", task: { ...t, blocks } });
      }
      void api.patch(`/api/blocks/${it.block.id}`, { status });
    } else if (it.kind === "habit") {
      day.mark({ key: it.key, kind: "habit", start: it.startTime, end: it.endTime, status: it.status, log: it.log, habit: it.habit }, status);
    } else {
      day.mark({ key: it.key, kind: "event", start: it.startTime, end: it.endTime, status: it.status, event: it.event }, status);
    }
  };

  const handleDropExternal = (kind: "task" | "habit", id: number, target: { date: string; endDate?: string | null; startTime: string | null; endTime: string | null }) => {
    if (kind === "task") {
      const t = state.tasks[id];
      if (t) void day.takeTask(t, target.startTime ? target : undefined);
    } else {
      const h = state.habits.find((x) => x.id === id);
      if (h) void day.planHabit(h, target.startTime ? target : undefined);
    }
  };

  const todayTasks = [...new Set(items.flatMap((i) => (i.kind === "part" ? [i.task.id] : [])))].map((id) => state.tasks[id]).filter((t): t is Task => !!t);
  const plannedSp = todayTasks.reduce((s, t) => s + (t.sp ?? 0), 0);
  const doneSp = todayTasks
    .filter((t) => t.status === "done" || t.blocks.filter((b) => onDay(b, today)).every((b) => b.status === "done"))
    .reduce((s, t) => s + (t.sp ?? 0), 0);
  const doneCount = items.filter((i) => i.status !== "planned").length;

  const habitRow = (h: BadHabit) => (
    <div
      key={h.id}
      draggable={mode === "time"}
      onDragStart={(e) => e.dataTransfer.setData("text/habit-id", String(h.id))}
      className={cn("flex items-center gap-2 rounded-lg border border-dashed bg-card px-2.5 py-1.5", mode === "time" && "cursor-grab active:cursor-grabbing")}
    >
      {mode === "time" && <GripVertical className="-ml-1 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />}
      <CircleCheck className="size-3.5 shrink-0" style={{ color: h.color }} />
      <span className="min-w-0 flex-1 truncate text-sm">{h.name}</span>
      <Button
        size="sm"
        variant="outline"
        className="h-7 shrink-0 px-2"
        aria-label="Bugün planla"
        title="Bugüne saatsiz planla"
        onClick={() => void day.planHabit(h)}
      >
        <CalendarPlus className="size-3.5" /> <span className="hidden sm:inline">Planla</span>
      </Button>
    </div>
  );

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <PageToolbar
        left={
          <>
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <Sun className="size-5 text-amber-500" /> {longDate(today)}
            </h2>
            <span className="text-sm text-muted-foreground">
              {items.length} iş · {doneCount} işaretli{plannedSp > 0 && ` · ${fmtSp(doneSp)}/${fmtSp(plannedSp)} Efor`}
            </span>
            {unmarked.length > 0 && (
              <Button variant="outline" size="sm" className="h-8 border-amber-500/60 text-amber-700 dark:text-amber-400" onClick={() => setShowUnmarked(true)}>
                <AlertCircle className="size-4" /> İşaretlenmemiş ({unmarked.length})
              </Button>
            )}
          </>
        }
        right={
          <>
            <ModeTabs mode={mode} onChange={setMode} />
            <ViewTabs />
            <Button variant="outline" size="sm" className="h-8" onClick={() => setSlot({ date: today, startTime: null, endTime: null })}>
              <Plus className="size-4" /> Ekle
            </Button>
          </>
        }
      />

      <MotivationBanner />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
        <section className="space-y-2">
          <h3 className="text-sm font-medium">Bugün</h3>
          {items.length === 0 && mode === "list" ? (
            <EmptyState title="Bugün için plan yok.">
              <p className="text-xs text-muted-foreground">Sağdaki listeden "Bugüne al" ile görev ekleyin.</p>
            </EmptyState>
          ) : mode === "time" ? (
            <CalendarGrid
              dates={[today]}
              items={gridItems}
              unmarkedKeys={unmarkedKeys}
              holidays={holidays}
              nowMin={nowMin}
              hourPx={52}
              showDayHeader={false}
              onOpenItem={openGridItem}
              onMoveItem={moveGridItem}
              onMarkItem={markGridItem}
              onCreateSlot={setSlot}
              onDropExternal={handleDropExternal}
              className="md:max-h-[calc(100dvh-14rem)]"
            />
          ) : (
            <div className="space-y-1.5">
              {items.map((it) => (
                <ItemRow key={it.key} it={it} open={openListItem} mark={day.mark} draggable={false} />
              ))}
            </div>
          )}
        </section>

        <section className="space-y-2">
          <h3 className="text-sm font-medium">Alabileceğin görevler</h3>
          {candidates.length === 0 ? (
            <EmptyState title="Açık görev yok." />
          ) : (
            <SideTaskList
              tasks={candidates}
              today={today}
              draggable={mode === "time"}
              futureOnlyAfterToday
              renderAction={(t, hasNext) => (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 shrink-0 px-2"
                  aria-label="Bugüne al"
                  onClick={(e) => {
                    e.stopPropagation();
                    void day.takeTask(t);
                  }}
                  title={hasNext ? "Planlı günü bugüne taşı" : "Bugüne tüm gün olarak ekle"}
                >
                  <CalendarPlus className="size-3.5" /> <span className="hidden sm:inline">Bugüne al</span>
                </Button>
              )}
            />
          )}
          {state.uiFeatures.habits && habitsToAdd.length > 0 && (
            <div className="space-y-1.5 pt-2">
              <h3 className="text-sm font-medium">Alışkanlıklar</h3>
              {habitsToAdd.map(habitRow)}
            </div>
          )}
        </section>
      </div>

      <SlotDialog slot={slot} sprintId={state.activeSprint?.id ?? null} onClose={() => setSlot(null)} />
      <UnmarkedDialog open={showUnmarked} items={unmarked} onClose={() => setShowUnmarked(false)} />
    </div>
  );
}
