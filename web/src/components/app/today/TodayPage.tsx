// "Bugün" page (openwiki/today.md): list or time view of today. Client only (the motivation line is shared with Takvim).
// Day items, the hour grid and its drag and drop are shared with the day wizards (lib/day.ts, DayTimeline.tsx).
import { DndContext } from "@dnd-kit/core";
import type { BadHabit, Task } from "@shared/types.ts";
import { CalendarClock, CalendarPlus, CircleCheck, Clock, Flag, GripVertical, List, Plus, Sun } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { fmt, longDate, shortDate } from "@/lib/dates";
import { onDay, useDayData } from "@/lib/day";
import { useStore } from "@/lib/store";
import { PRIORITY_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { SlotPanel, type Slot } from "../calendar/CalendarDialogs";
import { Assignees, CategoryDot, EmptyState, fmtSp, PageToolbar, SpBadge, ViewTabs } from "../common";
import { usePanel } from "../DetailPanel";
import { MotivationBanner } from "../MotivationBanner";
import { useTaskDialog } from "../TaskDialog";
import { DragBox, DragCard, ItemRow, TimeView, useDayDnd, useOpenItem } from "./DayTimeline";

type Mode = "list" | "time";
const MODE_KEY = "la.todayMode";

/** Time view (default) or list view; remembered on this device. */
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
  const { state } = useStore();
  const { openTask, openNew } = useTaskDialog();
  const panel = usePanel();
  const today = state.today;
  const [mode, setMode] = useMode();
  const [slot, setSlot] = useState<Slot | null>(null);
  const day = useDayData(today);
  const { items, candidates, habitsToAdd } = day;
  const dnd = useDayDnd(today, day);
  const open = useOpenItem();

  const dueOrLate = candidates.filter((t) => t.dueDate && t.dueDate <= today);
  const rest = candidates.filter((t) => !(t.dueDate && t.dueDate <= today));

  // Today's SP: each task once.
  const todayTasks = [...new Set(items.flatMap((i) => (i.kind === "part" ? [i.task.id] : [])))].map((id) => state.tasks[id]).filter((t): t is Task => !!t);
  const plannedSp = todayTasks.reduce((s, t) => s + (t.sp ?? 0), 0);
  const doneSp = todayTasks
    .filter((t) => t.status === "done" || t.blocks.filter((b) => onDay(b, today)).every((b) => b.status === "done"))
    .reduce((s, t) => s + (t.sp ?? 0), 0);
  const doneCount = items.filter((i) => i.status !== "planned").length;

  const candidateRow = (t: Task) => {
    const next = t.blocks.filter((b) => b.status === "planned" && b.date > today).sort((a, b) => a.date.localeCompare(b.date))[0];
    const late = t.dueDate && t.dueDate < today;
    return (
      <DragBox
        key={t.id}
        id={`task:${t.id}`}
        disabled={mode !== "time"}
        role="button"
        tabIndex={0}
        onClick={() => openTask(t.id)}
        onKeyDown={(e) => e.key === "Enter" && openTask(t.id)}
        className={cn(
          "flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-2.5 py-2 hover:bg-accent/40",
          panel.current?.kind === "task" && panel.current.id === t.id && "ring-2 ring-primary/60",
        )}
      >
        {mode === "time" && <GripVertical className="-ml-1 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />}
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
            {next && (
              <span className="flex items-center gap-0.5">
                <CalendarClock className="size-3" /> {fmt(next.date, "EEE")} planlı
              </span>
            )}
            {!next && t.blocks.length === 0 && <span>takvimde yok</span>}
          </p>
        </div>
        <SpBadge sp={t.sp} />
        <Assignees ids={t.assigneeIds} className="hidden sm:flex" />
        <Button
          size="sm"
          variant="outline"
          className="h-7 shrink-0 px-2"
          aria-label="Bugüne al"
          onClick={(e) => {
            e.stopPropagation();
            void day.takeTask(t);
          }}
          title={next ? "Planlı günü bugüne taşı" : "Bugüne tüm gün olarak ekle"}
        >
          <CalendarPlus className="size-3.5" /> <span className="hidden sm:inline">Bugüne al</span>
        </Button>
      </DragBox>
    );
  };

  const habitRow = (h: BadHabit) => (
    <DragBox
      key={h.id}
      id={`goodhabit:${h.id}`}
      disabled={mode !== "time"}
      className="flex items-center gap-2 rounded-lg border border-dashed bg-card px-2.5 py-1.5"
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
    </DragBox>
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
              {items.length} iş · {doneCount} işaretli{plannedSp > 0 && ` · ${fmtSp(doneSp)}/${fmtSp(plannedSp)} SP`}
            </span>
          </>
        }
        right={
          <>
            <ModeTabs mode={mode} onChange={setMode} />
            <ViewTabs />
            <Button variant="outline" size="sm" className="h-8" onClick={() => openNew({ date: today, sprintId: state.activeSprint?.id ?? null })}>
              <Plus className="size-4" /> Ekle
            </Button>
          </>
        }
      />

      <MotivationBanner />

      <DndContext sensors={dnd.sensors} onDragStart={dnd.onDragStart} onDragMove={dnd.onDragMove} onDragEnd={dnd.onDragEnd} onDragCancel={dnd.onDragCancel}>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]">
          <section className="space-y-2">
            <h3 className="text-sm font-medium">Bugün</h3>
            {items.length === 0 && mode === "list" ? (
              <EmptyState title="Bugün için plan yok.">
                <p className="text-xs text-muted-foreground">Sağdaki listeden "Bugüne al" ile görev ekleyin.</p>
              </EmptyState>
            ) : mode === "time" ? (
              <TimeView
                items={items}
                date={today}
                open={open}
                mark={day.mark}
                gridRef={dnd.gridRef}
                fromRef={dnd.fromRef}
                drag={dnd.drag}
                onSlot={(s) => setSlot({ date: today, ...s })}
              />
            ) : (
              <div className="space-y-1.5">
                {items.map((it) => (
                  <ItemRow key={it.key} it={it} open={open} mark={day.mark} draggable={false} />
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-sm font-medium">Alabileceğin görevler</h3>
            {candidates.length === 0 ? (
              <EmptyState title="Açık görev yok." />
            ) : (
              <div className="space-y-3">
                {dueOrLate.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-red-500">Son tarihi bugün veya geçmiş ({dueOrLate.length})</p>
                    {dueOrLate.map(candidateRow)}
                  </div>
                )}
                {rest.length > 0 && (
                  <div className="space-y-1.5">
                    {dueOrLate.length > 0 && <p className="text-xs font-medium text-muted-foreground">Diğerleri ({rest.length})</p>}
                    {rest.map(candidateRow)}
                  </div>
                )}
              </div>
            )}
            {habitsToAdd.length > 0 && (
              <div className="space-y-1.5 pt-2">
                <h3 className="text-sm font-medium">Alışkanlıklar</h3>
                {habitsToAdd.map(habitRow)}
              </div>
            )}
          </section>
        </div>
        <DragCard drag={dnd.drag} />
      </DndContext>

      <Dialog open={!!slot} onOpenChange={(o) => !o && setSlot(null)}>
        <DialogContent className="thin-scroll max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          {slot && (
            <SlotPanel
              slot={slot}
              onClose={() => setSlot(null)}
              onNewTask={() => {
                const s = slot;
                setSlot(null);
                openNew({ date: s.date, startTime: s.startTime, endTime: s.endTime, sprintId: state.activeSprint?.id ?? null });
              }}
              onNewEvent={() => {
                const s = slot;
                setSlot(null);
                panel.open({ kind: "event", draft: { ...s } });
              }}
              onNewHabit={(kind) => {
                const s = slot;
                setSlot(null);
                panel.open({ kind: "habit", draft: { kind, date: s.date, startTime: s.startTime, endTime: s.endTime } });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
