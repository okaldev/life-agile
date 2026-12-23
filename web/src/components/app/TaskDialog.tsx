// Task dialog: new-task form and the read-first task view (TaskView.tsx).
import type { Task } from "@shared/types.ts";
import { Layers3 } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createCategory, spLabel, SuggestLine, useSuggestion } from "./Suggest";
import { WhenProp } from "./ItemFields";
import { Button } from "@/components/ui/button";
import { EventForm, type EventDraft } from "./calendar/EventDialog";
import { HabitLogForm, type HabitLogDraft } from "./calendar/HabitLogForm";
import { OrdinaryForm, type OrdinaryDraft } from "./calendar/OrdinaryForm";
import { PanelProvider, PanelDescription as DialogDescription, PanelFooter as DialogFooter, PanelHeader as DialogHeader, PanelTitle as DialogTitle, usePanel, type PanelContent } from "./DetailPanel";
import { EpicDetail } from "./epics/EpicDetail";
import { Textarea } from "@/components/ui/textarea";
import { focusTask, useStore } from "@/lib/store";
import { Choice, taskFields, TaskView } from "./TaskView";
import { WorkspaceIcon } from "./WorkspaceSwitcher";

export type TaskDraft = Partial<Task> & { assigneeIds?: number[]; unplanned?: boolean; endDate?: string | null };

interface DialogApi {
  /** Opens a task. blockId: the calendar part it was opened from (shows the part line with done/missed). */
  openTask: (id: number, ctx?: { blockId?: number }) => void;
  openNew: (defaults?: TaskDraft) => void;
}

const Ctx = createContext<DialogApi | null>(null);

export function useTaskDialog(): DialogApi {
  const v = useContext(Ctx);
  if (!v) throw new Error("useTaskDialog outside provider");
  return v;
}

export function TaskDialogProvider({ page, children }: { page: string; children: ReactNode }) {
  // Presence: the partner sees which task is open.
  const onChange = useCallback((c: PanelContent | null) => focusTask(page, c?.kind === "task" ? c.id : null), [page]);
  return (
    <PanelProvider onChange={onChange}>
      <TaskApi>{children}</TaskApi>
    </PanelProvider>
  );
}

/** openTask / openNew on top of the detail panel. From an epic, a task opens on top of it (back arrow returns). */
function TaskApi({ children }: { children: ReactNode }) {
  const panel = usePanel();
  const fromEpic = panel.current?.kind === "epic";
  const show = fromEpic ? panel.push : panel.open;
  const openTask = useCallback((id: number, ctx?: { blockId?: number }) => show({ kind: "task", id, blockId: ctx?.blockId }), [show]);
  const openNew = useCallback((draft: TaskDraft = {}) => show({ kind: "newTask", draft }), [show]);
  return <Ctx.Provider value={{ openTask, openNew }}>{children}</Ctx.Provider>;
}

/** Content of the detail panel for each kind. */
export function renderPanelContent(c: PanelContent, close: () => void): ReactNode {
  switch (c.kind) {
    case "task":
      return <TaskView id={c.id} blockId={c.blockId} onClose={close} />;
    case "newTask":
      return <NewTask draft={c.draft as TaskDraft} onClose={close} />;
    case "event":
      if ((c.draft as { ordinary?: boolean }).ordinary) return <OrdinaryForm draft={c.draft as OrdinaryDraft} onClose={close} />;
      return <EventForm draft={c.draft as EventDraft} onClose={close} />;
    case "ordinary":
      return <OrdinaryForm draft={c.draft as OrdinaryDraft} onClose={close} />;
    case "habit":
      return <HabitLogForm draft={c.draft as HabitLogDraft} onClose={close} />;
    case "epic":
      return <EpicDetail id={c.id} onClose={close} />;
  }
}

/** New task: the same layout as the task view (title, owner · status · points, badges), filled before it exists. */
function NewTask({ draft, onClose }: { draft: TaskDraft; onClose: () => void }) {
  const { state, createTask } = useStore();
  const [task, setTask] = useState<TaskDraft>({
    status: "todo",
    priority: 1, // default "Düşük"
    sprintId: null,
    sp: null,
    categoryId: null,
    dueDate: null,
    groupId: state.activeGroupId ?? state.groups[0]?.id ?? null,
    assigneeIds: state.me ? [state.me.id] : [],
    ...draft,
  });
  const [title, setTitle] = useState(draft.title ?? "");
  const [busy, setBusy] = useState(false);
  const set = (p: TaskDraft) => setTask((t) => ({ ...t, ...p }));
  const sug = useAutoFill(title, task, set, draft);
  const f = taskFields(
    {
      assigneeIds: task.assigneeIds ?? [],
      status: task.status ?? "todo",
      sp: task.sp ?? null,
      categoryId: task.categoryId ?? null,
      epicId: task.epicId ?? null,
      priority: task.priority ?? 1,
      dueDate: task.dueDate ?? null,
    },
    (p) => {
      sug.touch(p);
      set(p as TaskDraft);
    },
    state,
  );
  const selectedGroup = state.groups.find((g) => g.id === (task.groupId ?? state.activeGroupId)) ?? state.groups[0] ?? null;
  const sameGroup = !selectedGroup || selectedGroup.id === state.activeGroupId;
  const sprintOptions = [
    { key: "backlog", value: null as number | null, label: <>Backlog</> },
    ...(sameGroup && state.activeSprint
      ? [{ key: "a", value: state.activeSprint.id as number | null, label: <>Sprint {state.activeSprint.number} · aktif</> }]
      : []),
    ...(sameGroup && state.plannedSprint
      ? [{ key: "p", value: state.plannedSprint.id as number | null, label: <>Sprint {state.plannedSprint.number} · planlanan</> }]
      : []),
  ];
  const sprintLabel = sprintOptions.find((o) => o.value === (task.sprintId ?? null))?.label ?? <>Backlog</>;
  const submit = async (e?: { preventDefault(): void }) => {
    e?.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      await createTask({ ...task, title: title.trim(), assigneeIds: task.assigneeIds ?? [] });
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit}>
      <DialogHeader className="space-y-1 border-b p-4 pr-12">
        <DialogTitle className="sr-only">Yeni görev</DialogTitle>
        <DialogDescription className="sr-only">Görev bilgilerini girin.</DialogDescription>
        <input
          autoFocus
          placeholder="Görev başlığı"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          className="-mx-2 w-[calc(100%+1rem)] rounded-md bg-transparent px-2 py-1 text-lg font-semibold outline-none placeholder:text-muted-foreground/60 focus:bg-accent/40"
        />
        <div className="-ml-1 flex flex-wrap items-center text-sm text-muted-foreground">
          {f.owner("inline")}
          <span className="px-0.5">·</span>
          {f.status("inline")}
          <span className="px-0.5">·</span>
          {f.sp("inline")}
        </div>
      </DialogHeader>
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap gap-1.5">
          {f.category("pill")}
          {f.epic("pill")}
          {f.priority("pill")}
          {f.due("pill")}
          <ScheduleBadge task={task} onChange={set} />
          <Choice
            look="pill"
            value={task.sprintId ?? null}
            options={sprintOptions}
            onSelect={(sprintId) => set({ sprintId })}
            display={
              <>
                <Layers3 className="size-3.5 text-muted-foreground" />
                {sprintLabel}
              </>
            }
          />
          {state.groups.length > 1 && selectedGroup && (
            <Choice
              look="pill"
              value={selectedGroup.id}
              options={state.groups.map((g) => ({
                key: String(g.id),
                value: g.id,
                label: (
                  <>
                    <WorkspaceIcon group={g} size="xs" />
                    <span className="truncate">{g.name}</span>
                  </>
                ),
              }))}
              onSelect={(groupId) => set({ groupId, ...(groupId !== state.activeGroupId ? { sprintId: null } : {}) })}
              display={
                <>
                  <WorkspaceIcon group={selectedGroup} size="xs" />
                  <span className="truncate">{selectedGroup.name}</span>
                </>
              }
            />
          )}
        </div>
        <SuggestLine
          applied={[
            ...(sug.filled.categoryId ? [state.categories.find((c) => c.id === task.categoryId)?.name ?? ""] : []),
            ...(sug.filled.sp && task.sp != null ? [spLabel(task.sp)] : []),
          ].filter(Boolean)}
          chips={
            sug.newCategory
              ? [
                  {
                    key: "new",
                    label: sug.newCategory,
                    isNew: true,
                    onClick: async () => {
                      const id = await createCategory(sug.newCategory!);
                      if (id) {
                        sug.touch({ categoryId: id });
                        set({ categoryId: id });
                      }
                    },
                  },
                ]
              : []
          }
          basedOn={sug.basedOn}
        />
        <Textarea
          placeholder="Açıklama ekle…"
          rows={2}
          value={task.description ?? ""}
          onChange={(e) => set({ description: e.target.value })}
          className="resize-none border-dashed shadow-none"
        />
      </div>
      <DialogFooter className="border-t p-4">
        <Button type="button" variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button type="submit" disabled={!title.trim() || busy}>
          Oluştur
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Day and time of the new task (its first calendar part). */
function ScheduleBadge({ task, onChange }: { task: TaskDraft; onChange: (patch: TaskDraft) => void }) {
  const value = { date: task.date ?? null, endDate: task.endDate ?? null, startTime: task.startTime ?? null, endTime: task.endTime ?? null };
  return <WhenProp value={value} onChange={(p) => onChange(p)} clearable />;
}

/**
 * New-task form: the suggestion fills a field only when it is empty and the user has not picked a value in this form;
 * a later suggestion may replace an earlier one (openwiki/suggest.md).
 */
function useAutoFill(title: string, task: TaskDraft, set: (p: TaskDraft) => void, draft: TaskDraft) {
  const touched = useRef(new Set<string>([...(draft.categoryId != null ? ["categoryId"] : []), ...(draft.sp != null ? ["sp"] : [])]));
  const [filled, setFilled] = useState<{ categoryId: boolean; sp: boolean }>({ categoryId: false, sp: false });
  const s = useSuggestion(title, task.description ?? "", null);
  const taskRef = useRef(task);
  taskRef.current = task;
  const filledRef = useRef(filled);
  filledRef.current = filled;

  useEffect(() => {
    if (!s) return;
    const t = taskRef.current;
    const was = filledRef.current;
    const patch: TaskDraft = {};
    const next = { ...was };
    if (!touched.current.has("categoryId") && (t.categoryId == null || was.categoryId)) {
      patch.categoryId = s.categoryId;
      next.categoryId = s.categoryId != null;
    }
    if (!touched.current.has("sp") && (t.sp == null || was.sp)) {
      patch.sp = s.sp;
      next.sp = s.sp != null;
    }
    setFilled(next);
    if (Object.keys(patch).length) set(patch);
  }, [s]);

  /** The user picked a value: never overwrite it, and drop its ✨ mark. */
  const touch = (p: TaskDraft) => {
    for (const k of ["categoryId", "sp"] as const) {
      if (k in p) {
        touched.current.add(k);
        setFilled((f) => ({ ...f, [k]: false }));
      }
    }
  };
  // A new category is offered only while the category is free for the suggestion.
  const newCategory = s?.newCategory && !touched.current.has("categoryId") && !filled.categoryId ? s.newCategory : null;
  return { filled, basedOn: s?.basedOn ?? [], newCategory, touch };
}
