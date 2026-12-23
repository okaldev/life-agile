// Shared side-panel task list used by CalendarPage ("Haftanın görevleri") and TodayPage ("Alabileceğin görevler").
import type { Task } from "@shared/types.ts";
import { CalendarClock, Flag, GripVertical } from "lucide-react";
import type { ReactNode } from "react";
import { fmt, shortDate } from "@/lib/dates";
import { useStore } from "@/lib/store";
import { PRIORITY_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { Assignees, CategoryDot, EpicTag, SpBadge } from "../common";
import { usePanel } from "../DetailPanel";
import { useTaskDialog } from "../TaskDialog";

export function SideTaskList({
  tasks,
  today,
  draggable = true,
  showProgress = false,
  futureOnlyAfterToday = false,
  renderAction,
}: {
  tasks: Task[];
  today: string;
  draggable?: boolean;
  showProgress?: boolean;
  futureOnlyAfterToday?: boolean;
  renderAction?: (t: Task, hasNext: boolean) => ReactNode;
}) {
  const { state } = useStore();
  const { openTask } = useTaskDialog();
  const panel = usePanel();

  const dueOrLate = tasks.filter((t) => t.dueDate && t.dueDate <= today);
  const rest = tasks.filter((t) => !(t.dueDate && t.dueDate <= today));

  const renderRow = (t: Task) => {
    const next = t.blocks
      .filter((b) => b.status === "planned" && (futureOnlyAfterToday ? b.date > today : b.date >= today))
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    const late = !!t.dueDate && t.dueDate < today;
    const epic = t.epicId ? state.epics.find((e) => e.id === t.epicId) : undefined;
    return (
      <div
        key={t.id}
        draggable={draggable}
        onDragStart={(e) => e.dataTransfer.setData("text/task-id", String(t.id))}
        role="button"
        tabIndex={0}
        onClick={() => openTask(t.id)}
        onKeyDown={(e) => e.key === "Enter" && openTask(t.id)}
        className={cn(
          "flex cursor-pointer items-center gap-2 rounded-lg border bg-card px-2.5 py-2 hover:bg-accent/40",
          draggable && "cursor-grab active:cursor-grabbing",
          panel.current?.kind === "task" && panel.current.id === t.id && "ring-2 ring-primary/60",
        )}
      >
        {draggable && <GripVertical className="-ml-1 size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />}
        <CategoryDot category={state.categories.find((c) => c.id === t.categoryId)} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm">{t.title}</p>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            {epic && <EpicTag epic={epic} compact />}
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
            ) : showProgress && t.blocks.length > 0 ? (
              <span>{t.blocks.length} parça</span>
            ) : t.blocks.length === 0 ? (
              <span>takvimde yok</span>
            ) : null}
            {showProgress && t.progress > 0 && <span className="tabular-nums">%{t.progress}</span>}
          </div>
        </div>
        <SpBadge sp={t.sp} />
        <Assignees ids={t.assigneeIds} className={renderAction ? "hidden sm:flex" : undefined} />
        {renderAction?.(t, !!next)}
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {dueOrLate.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-red-500">Son tarihi bugün veya geçmiş ({dueOrLate.length})</p>
          {dueOrLate.map(renderRow)}
        </div>
      )}
      {rest.length > 0 && (
        <div className="space-y-1.5">
          {dueOrLate.length > 0 && <p className="text-xs font-medium text-muted-foreground">Diğerleri ({rest.length})</p>}
          {rest.map(renderRow)}
        </div>
      )}
    </div>
  );
}
