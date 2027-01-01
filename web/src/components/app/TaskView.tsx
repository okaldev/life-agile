// Read-first task view: values are shown as text; a click on a value opens a small editor (popover or inline).
// Each value appears once. See openwiki/requirements.md (Task dialog).
import type { Comment, Epic, MarkStatus, Task, TaskDetail, TaskStatus } from "@shared/types.ts";
import { ArrowRightLeft, ArrowUpRight, Ban, CalendarDays, Check, CheckCheck, ChevronDown, Flag, MoreHorizontal, Pencil, Plus, Repeat, Send, Trash2, Undo2, X, Zap } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { PanelDescription as DialogDescription, PanelHeader as DialogHeader, PanelTitle as DialogTitle, usePanel } from "./DetailPanel";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { ApiError, api } from "@/lib/api";
import { addDays, relativeTime, shortDate, todayLocal, weekLabel, weekStart } from "@/lib/dates";
import { useStore } from "@/lib/store";
import { PRIORITY_LABEL, STATUS_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { MarkBanner } from "./calendar/CalendarDialogs";
import { CategoryDot, EpicMark, UserAvatar } from "./common";
import { COLORS as EPIC_COLORS } from "./epics/EpicDetail";
import { TaskFocusButton } from "./focus/FocusWidget";
import { DueProp, PeopleProp, SpProp } from "./ItemFields";
import { useConfirm } from "./ConfirmDialog";
import { RuleForm, type RuleDraft } from "./recurring/RecurringPage";
import { TaskHistory } from "./TaskHistory";
import { createCategory, spLabel, SuggestLine, useSuggestion, type Chip } from "./Suggest";
import { whenLabel } from "./When";
import { PartsSection, ProgressControl } from "./TaskParts";
import { WorkspaceIcon } from "./WorkspaceSwitcher";

export type Patch = Partial<Task> & { assigneeIds?: number[]; unplanned?: boolean; cancelled?: boolean; weekStart?: string | null };

export interface WeekChoice {
  key: string;
  sprintId: number | null;
  weekStart: string | null;
  label: string;
}

/** Builds Backlog + current week + existing future weeks + next 8 upcoming Mondays. */
export function buildWeekOptions(state: StoreState, sameGroup: boolean): WeekChoice[] {
  const out: WeekChoice[] = [{ key: "backlog", sprintId: null, weekStart: null, label: "Backlog" }];
  const base = state.activeSprint ? weekStart(state.activeSprint.startDate) : weekStart(state.today || todayLocal());
  if (sameGroup && state.activeSprint) {
    out.push({
      key: `s:${state.activeSprint.id}`,
      sprintId: state.activeSprint.id,
      weekStart: state.activeSprint.startDate,
      label: `${weekLabel(state.activeSprint, "short")} · bu hafta`,
    });
  } else {
    out.push({
      key: `w:${base}`,
      sprintId: null,
      weekStart: base,
      label: `${weekLabel({ startDate: base }, "short")} · bu hafta`,
    });
  }
  const existingByStart = new Map(
    sameGroup
      ? state.weeks
          .filter((w) => w.startDate > base && w.id !== state.activeSprint?.id)
          .map((w) => [w.startDate, w] as const)
      : [],
  );
  const futureStarts = new Set<string>(existingByStart.keys());
  for (let i = 1; i <= 8; i++) futureStarts.add(addDays(base, i * 7));
  for (const start of [...futureStarts].sort()) {
    const existing = existingByStart.get(start);
    const end = existing ? existing.endDate : addDays(start, 6);
    const isPlannedSession =
      existing &&
      state.plannedSprint?.id === existing.id &&
      !!(state.plannedSprint.planningStep || state.plannedSprint.scheduledAt);
    const label = `${weekLabel({ startDate: start }, "short")} · ${shortDate(start)}–${shortDate(end)}${isPlannedSession ? " (planlanan)" : ""}`;
    if (existing) {
      out.push({ key: `s:${existing.id}`, sprintId: existing.id, weekStart: start, label });
    } else {
      out.push({ key: `w:${start}`, sprintId: null, weekStart: start, label });
    }
  }
  return out;
}

const STATUS_DOT: Record<TaskStatus, string> = { todo: "bg-muted-foreground/50", in_progress: "bg-blue-500", done: "bg-emerald-500" };
const PRIORITY_COLOR = ["", "text-muted-foreground", "text-amber-500", "text-red-500"];

// Calendar parts: done green, missed red, in the same soft tones as the rest of the UI.
const PART_PILL: Record<MarkStatus, string> = {
  planned: "",
  done: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  missed: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
};
const PART_DOT: Record<MarkStatus, string> = { planned: "bg-muted-foreground/40", done: "bg-emerald-500", missed: "bg-red-500" };

type Look = "pill" | "inline";
const LOOK: Record<Look, string> = {
  pill: "h-7 gap-1.5 rounded-full border px-2.5 text-xs",
  inline: "gap-1 rounded px-1 py-0.5 text-sm text-muted-foreground hover:text-foreground",
};

/** The clickable value: a badge, or plain text ("inline"); shows a hover background. */
function ValueButton({ children, className, disabled, look = "pill", ...rest }: React.ComponentProps<"button"> & { look?: Look }) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={cn(
        "inline-flex max-w-full items-center text-left whitespace-nowrap",
        LOOK[look],
        disabled ? "cursor-default" : "hover:bg-accent",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export const Muted = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground">{children}</span>;

/** Workspace badge pill: shows and optionally switches which workspace an item belongs to. */
export function WorkspacePill({
  value,
  onSelect,
  disabled,
}: {
  value: number | null | undefined;
  onSelect?: (groupId: number) => void;
  disabled?: boolean;
}) {
  const { state } = useStore();
  if (state.groups.length <= 1) return null;
  const selected = state.groups.find((g) => g.id === (value ?? state.activeGroupId)) ?? state.groups[0];
  if (!selected) return null;
  return (
    <Choice
      look="pill"
      disabled={disabled || !onSelect}
      value={selected.id}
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
      onSelect={(groupId) => onSelect?.(groupId)}
      display={
        <>
          <WorkspaceIcon group={selected} size="xs" />
          <span className="truncate">{selected.name}</span>
        </>
      }
    />
  );
}

/** A value with a list of choices in a popover. */
export function Choice<T>({
  display,
  options,
  value,
  onSelect,
  disabled,
  look,
  className,
}: {
  look?: Look;
  className?: string;
  display: ReactNode;
  options: { value: T; label: ReactNode; key: string }[];
  value: T;
  onSelect: (v: T) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  if (disabled) return <ValueButton disabled look={look} className={className}>{display}</ValueButton>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ValueButton look={look} className={className}>{display}</ValueButton>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-72 w-56 overflow-y-auto p-1">
        {options.map((o) => {
          const selected = JSON.stringify(o.value) === JSON.stringify(value);
          return (
            <button
              key={o.key}
              type="button"
              onClick={() => {
                if (!selected) onSelect(o.value);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">{o.label}</span>
              {selected && <Check className="size-4 text-muted-foreground" />}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}

/** A value whose editor is free content inside a popover. */
export function PopoverValue({
  display,
  children,
  width = "w-72",
  look,
  className,
}: {
  display: ReactNode;
  children: (close: () => void) => ReactNode;
  width?: string;
  look?: Look;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <ValueButton look={look} className={className}>{display}</ValueButton>
      </PopoverTrigger>
      <PopoverContent align="start" className={cn("p-3", width)}>
        {children(() => setOpen(false))}
      </PopoverContent>
    </Popover>
  );
}

function EpicProp({ value, look, onSelect }: { value: number | null; look: Look; onSelect: (epicId: number | null) => void }) {
  const { state, dispatch } = useStore();
  const detail = usePanel();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [color, setColor] = useState(EPIC_COLORS[0]);
  const [busy, setBusy] = useState(false);

  const epics = state.epics.filter((e) => e.status === "open" || e.id === value);
  const current = state.epics.find((e) => e.id === value);

  const reset = () => {
    setCreating(false);
    setTitle("");
    setColor(EPIC_COLORS[0]);
  };

  const create = async () => {
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const created = await api.post<Epic>("/api/epics", { title: trimmed, description: "", color });
      dispatch({ type: "epic", epic: created });
      onSelect(created.id);
      reset();
      setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      {current && look === "pill" ? (
        <div className="inline-flex h-7 max-w-full items-center overflow-hidden rounded-full border text-xs">
          <button
            type="button"
            onClick={() => detail.open({ kind: "epic", id: current.id })}
            title="Epiki aç"
            className="inline-flex h-full min-w-0 items-center gap-1.5 pr-1.5 pl-2.5 hover:bg-accent"
          >
            <EpicMark epic={current} />
            <span className="truncate">{current.title}</span>
            <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" />
          </button>
          <PopoverTrigger asChild>
            <button
              type="button"
              title="Epiki değiştir"
              aria-label="Epiki değiştir"
              className="inline-flex h-full items-center border-l px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronDown className="size-3" />
            </button>
          </PopoverTrigger>
        </div>
      ) : (
        <PopoverTrigger asChild>
          <ValueButton look={look}>
            {current ? (
              <>
                <EpicMark epic={current} /> {current.title}
              </>
            ) : (
              <Muted>Epik yok</Muted>
            )}
          </ValueButton>
        </PopoverTrigger>
      )}
      <PopoverContent align="start" className="w-60 p-1">
        <button
          type="button"
          onClick={() => {
            if (value !== null) onSelect(null);
            setOpen(false);
          }}
          className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <Muted>Yok</Muted>
          </span>
          {value === null && <Check className="size-4 text-muted-foreground" />}
        </button>
        {epics.map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => {
              if (value !== e.id) onSelect(e.id);
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent"
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <EpicMark epic={e} />
              <span className="truncate">{e.title}</span>
            </span>
            {value === e.id && <Check className="size-4 text-muted-foreground" />}
          </button>
        ))}
        <div className="my-1 border-t" />
        {creating || epics.length === 0 ? (
          <div className="space-y-2 p-1.5">
            <Input
              autoFocus={creating}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
              placeholder="Yeni epik adı"
              className="h-8 text-sm"
            />
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1">
                {EPIC_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setColor(c)}
                    className={cn("size-4 rounded-sm transition-transform", color === c && "scale-110 ring-2 ring-foreground ring-offset-1")}
                    style={{ backgroundColor: c }}
                    aria-label={c}
                  />
                ))}
              </div>
              <Button type="button" size="sm" className="h-7 px-2 text-xs" disabled={!title.trim() || busy} onClick={() => void create()}>
                Ekle
              </Button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm text-primary hover:bg-accent"
          >
            <Plus className="size-3.5" /> Yeni epik oluştur
          </button>
        )}
      </PopoverContent>
    </Popover>
  );
}

function ProgressRow({ task, onComplete }: { task: Task; onComplete: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="-mx-2 block w-[calc(100%+1rem)] space-y-1.5 rounded-md px-2 py-1.5 text-left hover:bg-accent">
          <span className="flex items-center justify-between text-xs text-muted-foreground">
            İlerleme
            <span className="tabular-nums">
              %{task.progress}
              {task.progressManual != null && " · elle"}
            </span>
          </span>
          <span className="block h-1.5 w-full rounded-full bg-muted">
            <span className="block h-full rounded-full bg-primary" style={{ width: `${task.progress}%` }} />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        <div className="space-y-3">
          <ProgressControl key={`${task.progress}-${task.progressManual}-${task.status}`} task={task} />
          {task.blocks.length > 1 && task.status !== "done" && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                onComplete();
                setOpen(false);
              }}
            >
              <CheckCheck className="size-4" /> Görevi tamamla
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function toRuleDraft(t: Task): RuleDraft {
  return {
    title: t.title,
    description: t.description,
    categoryId: t.categoryId,
    freq: "weekly",
    weekdaysMask: t.date ? 1 << ((new Date(`${t.date}T00:00:00Z`).getUTCDay() + 6) % 7) : 0,
    startTime: t.startTime,
    endTime: t.endTime,
    defaultSp: t.sp,
    active: true,
    assigneeIds: t.assigneeIds,
    timesPerWeek: null,
    dayOfMonth: null,
  };
}

export type FieldTask = Pick<Task, "assigneeIds" | "status" | "sp" | "categoryId" | "priority" | "dueDate"> & { epicId?: number | null };
export type StoreState = ReturnType<typeof useStore>["state"];

/**
 * Property editors shared by the task view and the new-task form. Each renders as a badge ("pill")
 * or plain text ("inline"); a click opens a small picker, and `update` gets the change.
 */
export function taskFields(t: FieldTask, update: (patch: Patch) => void, state: StoreState) {
  const category = state.categories.find((c) => c.id === t.categoryId);
  const overdue = t.dueDate && t.status !== "done" && t.dueDate < state.today;

  return {
    owner: (look: Look) => <PeopleProp look={look} ids={t.assigneeIds} onChange={(assigneeIds) => update({ assigneeIds })} />,
    status: (look: Look, className?: string) => (
      <Choice
        look={look}
        className={className}
        value={t.status}
        options={(Object.keys(STATUS_LABEL) as TaskStatus[]).map((s) => ({
          key: s,
          value: s,
          label: (<><span className={cn("size-2 rounded-full", STATUS_DOT[s])} /> {STATUS_LABEL[s]}</>),
        }))}
        onSelect={(status) => update({ status })}
        display={<><span className={cn("size-2 rounded-full", STATUS_DOT[t.status])} /> {STATUS_LABEL[t.status]}</>}
      />
    ),
    sp: (look: Look) => <SpProp look={look} value={t.sp} onChange={(sp) => update({ sp })} />,
    category: (look: Look) => (
      <Choice
        look={look}
        value={t.categoryId}
        options={[
          { key: "none", value: null as number | null, label: <Muted>Yok</Muted> },
          ...state.categories
            .filter((c) => !c.archived || c.id === t.categoryId)
            .map((c) => ({ key: String(c.id), value: c.id as number | null, label: (<><CategoryDot category={c} /> {c.name}</>) })),
        ]}
        onSelect={(categoryId) => update({ categoryId })}
        display={category ? <><CategoryDot category={category} /> {category.name}</> : <Muted>Kategori yok</Muted>}
      />
    ),
    epic: (look: Look) => <EpicProp look={look} value={t.epicId ?? null} onSelect={(epicId) => update({ epicId })} />,
    priority: (look: Look) => (
      <Choice
        look={look}
        value={t.priority}
        options={PRIORITY_LABEL.map((l, i) => ({
          key: String(i),
          value: i,
          label: i === 0 ? <Muted>Yok</Muted> : (<><Flag className={cn("size-3.5", PRIORITY_COLOR[i])} /> {l}</>),
        }))}
        onSelect={(priority) => update({ priority })}
        display={
          t.priority === 0 ? <Muted>Öncelik yok</Muted> : (<><Flag className={cn("size-3.5", PRIORITY_COLOR[t.priority])} /> {PRIORITY_LABEL[t.priority]}</>)
        }
      />
    ),
    due: (look: Look) => <DueProp look={look} value={t.dueDate} overdue={!!overdue} onChange={(dueDate) => update({ dueDate })} />,
  };
}

export function TaskView({ id, blockId, onClose }: { id: number; blockId?: number; onClose: () => void }) {
  const { state, patchTask, deleteTask } = useStore();
  const ask = useConfirm();
  const task = state.tasks[id];
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [editTitle, setEditTitle] = useState(false);
  const [editDesc, setEditDesc] = useState(false);
  const [showChecklist, setShowChecklist] = useState(false);
  const [newItem, setNewItem] = useState("");
  const [comment, setComment] = useState("");
  const [editingCommentId, setEditingCommentId] = useState<number | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState("");
  const [savingComment, setSavingComment] = useState(false);
  const [convert, setConvert] = useState(false);

  const load = useCallback(() => {
    void api.get<TaskDetail>(`/api/tasks/${id}`).then(setDetail).catch(() => {});
  }, [id]);
  useEffect(load, [load, task?.updatedAt]);
  useEffect(() => {
    setEditingCommentId(null);
    setEditingCommentBody("");
  }, [id]);

  const t: Task | undefined = task ?? detail ?? undefined;
  if (!t) return <div className="p-6 text-sm text-muted-foreground">Yükleniyor…</div>;

  const update = (patch: Patch) => void patchTask(id, patch).then(load);
  const users = state.users;
  const rule = t.recurringRuleId ? state.rules.find((r) => r.id === t.recurringRuleId) : null;
  const inActive = t.sprintId !== null && t.sprintId === state.activeSprint?.id;
  const block = blockId ? t.blocks.find((b) => b.id === blockId) : undefined;
  const sprintName = (sid: number | null) => {
    if (sid === null) return "Backlog";
    if (sid === state.activeSprint?.id) return weekLabel(state.activeSprint, "short");
    if (sid === state.plannedSprint?.id) {
      const hasSession = !!(state.plannedSprint.planningStep || state.plannedSprint.scheduledAt);
      return hasSession ? `${weekLabel(state.plannedSprint, "short")} (planlanan)` : weekLabel(state.plannedSprint, "short");
    }
    const w = state.weeks.find((x) => x.id === sid);
    if (w) return weekLabel(w, "short");
    return "Geçmiş hafta";
  };
  const weekChoices = buildWeekOptions(state, t.groupId == null || t.groupId === state.activeGroupId);

  const mark = (status: MarkStatus) => block && void api.patch(`/api/blocks/${block.id}`, { status });
  const addItem = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!newItem.trim()) return;
    await api.post(`/api/tasks/${id}/checklist`, { text: newItem });
    setNewItem("");
    load();
  };
  const addComment = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!comment.trim()) return;
    await api.post<Comment>(`/api/tasks/${id}/comments`, { body: comment });
    setComment("");
    load();
  };
  const saveComment = async (commentId: number) => {
    const trimmed = editingCommentBody.trim();
    if (!trimmed || savingComment) return;
    setSavingComment(true);
    try {
      await api.patch<Comment>(`/api/comments/${commentId}`, { body: trimmed });
      setEditingCommentId(null);
      setEditingCommentBody("");
      load();
    } catch (err) {
      // ApiError responses already trigger a toast inside api.ts; surface network/unexpected errors here.
      if (!(err instanceof ApiError)) {
        const msg = err instanceof Error && err.message ? err.message : "Bağlantı hatası";
        toast.error(`Yorum kaydedilemedi: ${msg}`);
      }
    } finally {
      setSavingComment(false);
    }
  };
  const removeComment = async (commentId: number) => {
    if (!(await ask({ title: "Yorum silinsin mi?", description: "Bu işlem geri alınamaz." }))) return;
    await api.del(`/api/comments/${commentId}`);
    load();
  };
  const remove = async () => {
    if (!(await ask({ title: "Görev silinsin mi?", description: "Takvim parçaları, kontrol listesi ve yorumlar da silinir." }))) return;
    await deleteTask(id);
    onClose();
  };

  // Property editors. Each one renders as a badge ("pill") or as plain text ("inline").
  const f = {
    ...taskFields(t, update, state),
    calendar: (look: Look) => (
      <PopoverValue
        look={look}
        className={t.blocks.length === 1 ? PART_PILL[t.blocks[0].status] : undefined}
        width="w-[min(34rem,94vw)]"
        display={
          <>
            <CalendarDays className="size-3.5 text-muted-foreground" />
            {t.blocks.length === 0 ? (
              <Muted>Takvimde yok</Muted>
            ) : t.blocks.length === 1 ? (
              <>
                {t.blocks[0].status === "done" && <Check className="size-3.5" />}
                {t.blocks[0].status === "missed" && <X className="size-3.5" />}
                {whenLabel(t.blocks[0])}
              </>
            ) : (
              <>
                <span className="flex gap-0.5">
                  {t.blocks.map((b) => (
                    <span key={b.id} className={cn("size-1.5 rounded-full", PART_DOT[b.status])} />
                  ))}
                </span>
                {t.blocks.length} parça
              </>
            )}
          </>
        }
      >
        {() => <PartsSection task={t} />}
      </PopoverValue>
    ),
  };

  return (
    <div>
      {/* Header: title (click to edit) and the more menu. */}
      <DialogHeader className="border-b p-4 pr-12">
        <DialogTitle className="sr-only">{t.title}</DialogTitle>
        <DialogDescription className="sr-only">Görev ayrıntıları</DialogDescription>
        {editTitle ? (
          <Input
            autoFocus
            defaultValue={t.title}
            onBlur={(e) => {
              if (e.target.value.trim() && e.target.value !== t.title) update({ title: e.target.value });
              setEditTitle(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                e.stopPropagation();
                setEditTitle(false);
              }
            }}
            className="-mx-2 h-9 px-2 text-lg font-semibold"
          />
        ) : (
          <button
            type="button"
            onClick={() => setEditTitle(true)}
            className={cn("-mx-2 rounded-md px-2 py-1 text-left text-lg leading-snug font-semibold hover:bg-accent", (t.status === "done" || t.cancelledAt) && "line-through opacity-70")}
          >
            {t.title}
          </button>
        )}
        {/* Who, status and points as one plain line under the title. */}
        <div className="-ml-1 flex flex-wrap items-center text-sm text-muted-foreground">
          {f.owner("inline")}
          <span className="px-0.5">·</span>
          {f.status("inline")}
          <span className="px-0.5">·</span>
          {f.sp("inline")}
        </div>
        {!t.cancelledAt && t.status !== "done" && (
          <div className="pt-1">
            <TaskFocusButton taskId={t.id} block={block} />
          </div>
        )}
        {(t.unplannedAt || rule || (t.carriedFromSprintId && !t.recurringRuleId) || !inActive || t.cancelledAt) && (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {t.cancelledAt && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                <Ban className="size-3" /> İptal edildi · sayılmaz, devretmez
              </span>
            )}
            {!inActive && (
              <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{sprintName(t.sprintId)}</span>
            )}
            {t.unplannedAt && (
              <span className="inline-flex items-center gap-1 rounded-full bg-orange-500/15 px-2 py-0.5 text-xs text-orange-600 dark:text-orange-400">
                <Zap className="size-3" /> Plan dışı
              </span>
            )}
            {rule && (
              <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                <Repeat className="size-3" /> Tekrarlayan: {rule.title}
              </span>
            )}
            {t.carriedFromSprintId && !t.recurringRuleId && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">
                <Undo2 className="size-3" /> Devreden
              </span>
            )}
          </div>
        )}
      </DialogHeader>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="absolute top-3 right-3 size-8" aria-label="Diğer seçenekler">
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          {inActive && (
            <DropdownMenuItem onSelect={() => update({ unplanned: !t.unplannedAt })}>
              <Zap className="text-orange-500" /> {t.unplannedAt ? "Plan dışı işaretini kaldır" : "Plan dışı işaretle"}
            </DropdownMenuItem>
          )}
          {!t.recurringRuleId && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <ArrowRightLeft /> Haftayı değiştir
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
                {weekChoices.map((opt) => {
                  const isCurrent =
                    opt.key === "backlog"
                      ? t.sprintId === null
                      : opt.sprintId != null && opt.sprintId === t.sprintId;
                  return (
                    <DropdownMenuItem
                      key={opt.key}
                      disabled={isCurrent}
                      onSelect={() => {
                        if (opt.key === "backlog") update({ sprintId: null });
                        else if (opt.sprintId != null) update({ sprintId: opt.sprintId });
                        else if (opt.weekStart != null) update({ weekStart: opt.weekStart });
                      }}
                    >
                      {opt.label}
                      {isCurrent && <Check className="ml-auto" />}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {t.sprintId !== null && t.status !== "done" && (
            <DropdownMenuItem onSelect={() => update({ cancelled: !t.cancelledAt })}>
              <Ban /> {t.cancelledAt ? "İptali geri al" : "Görevi iptal et"}
            </DropdownMenuItem>
          )}
          {!t.recurringRuleId && (
            <DropdownMenuItem onSelect={() => setConvert(true)}>
              <Repeat /> Tekrarlayana çevir
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
            <Trash2 /> Görevi sil
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <div className="space-y-5 p-4">
        {/* The calendar part this view was opened from: asks done / not done while it is still planned.
            After marking, the line goes away; the Takvim badge shows the result in color. */}
        {block && block.status === "planned" && (
          <MarkBanner label="Bu parça" date={block.date} startTime={block.startTime} endTime={block.endTime} onMark={mark} />
        )}

        {/* Other properties as badges, edited on click. */}
        <div className="flex flex-wrap gap-1.5">
          {f.category("pill")}
          {f.epic("pill")}
          {f.priority("pill")}
          {f.due("pill")}
          {f.calendar("pill")}
          <WorkspacePill value={t.groupId} onSelect={(groupId) => update({ groupId })} />
        </div>
        <ViewSuggestion task={t} onApply={update} />

        {/* Progress: full-width bar; a click opens the editor. */}
        <ProgressRow task={t} onComplete={() => update({ status: "done" })} />

        {/* Description: text, or a muted placeholder; a click turns it into a textbox. */}
        <section className="space-y-1">
          <h3 className="text-xs text-muted-foreground">Açıklama</h3>
          {editDesc ? (
            <Textarea
              autoFocus
              rows={4}
              defaultValue={t.description}
              placeholder="Detay, kabul kriteri…"
              onBlur={(e) => {
                if (e.target.value !== t.description) update({ description: e.target.value });
                setEditDesc(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setEditDesc(false);
                }
              }}
            />
          ) : (
            <button
              type="button"
              onClick={() => setEditDesc(true)}
              className="-mx-2 block w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left text-sm whitespace-pre-wrap hover:bg-accent"
            >
              {t.description ? t.description : <Muted>Açıklama ekle…</Muted>}
            </button>
          )}
        </section>

        {/* Checklist: only a small link until it has items. */}
        {t.checklistTotal > 0 || showChecklist ? (
          <section className="space-y-1.5">
            <h3 className="text-xs text-muted-foreground">
              Kontrol listesi {t.checklistTotal > 0 && `· ${t.checklistDone}/${t.checklistTotal}`}
            </h3>
            {detail?.checklist.map((item) => (
              <div key={item.id} className="group flex items-center gap-2">
                <Checkbox checked={item.done} onCheckedChange={(v) => void api.patch(`/api/checklist/${item.id}`, { done: !!v }).then(load)} />
                <span className={cn("flex-1 text-sm", item.done && "text-muted-foreground line-through")}>{item.text}</span>
                <button
                  className="text-muted-foreground opacity-0 group-hover:opacity-100"
                  onClick={() => void api.del(`/api/checklist/${item.id}`).then(load)}
                  aria-label="Maddeyi sil"
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
            <form onSubmit={addItem}>
              <Input
                autoFocus={showChecklist && t.checklistTotal === 0}
                placeholder="Madde ekle…"
                value={newItem}
                onChange={(e) => setNewItem(e.target.value)}
                className="h-8"
              />
            </form>
          </section>
        ) : (
          <button type="button" onClick={() => setShowChecklist(true)} className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <Plus className="size-3.5" /> Kontrol listesi
          </button>
        )}

        {/* Comments */}
        <section className="space-y-2 border-t pt-4">
          {detail?.comments.map((c) => {
            const u = users.find((x) => x.id === c.userId);
            const isEditing = editingCommentId === c.id;
            return (
              <div key={c.id} className="group flex gap-2 text-sm">
                <UserAvatar user={u} className="mt-0.5" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{u?.name}</span> · {relativeTime(c.createdAt)}
                    {c.editedAt && <span className="text-muted-foreground"> · düzenlendi</span>}
                  </p>
                  {isEditing ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveComment(c.id);
                      }}
                      className="mt-1 space-y-1.5"
                    >
                      <Textarea
                        autoFocus
                        rows={2}
                        value={editingCommentBody}
                        onChange={(e) => setEditingCommentBody(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            setEditingCommentId(null);
                          }
                        }}
                        className="min-h-0 text-sm"
                      />
                      <div className="flex gap-1.5">
                        <Button type="submit" size="sm" className="h-7 px-2 text-xs" disabled={!editingCommentBody.trim() || savingComment}>
                          Kaydet
                        </Button>
                        <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={savingComment} onClick={() => setEditingCommentId(null)}>
                          İptal
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <p className="whitespace-pre-wrap">{c.body}</p>
                  )}
                </div>
                {c.userId === state.me?.id && !isEditing && (
                  <div className="flex items-start gap-1 self-start opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setEditingCommentId(c.id);
                        setEditingCommentBody(c.body);
                      }}
                      aria-label="Yorumu düzenle"
                    >
                      <Pencil className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={() => void removeComment(c.id)}
                      aria-label="Yorumu sil"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
          <form onSubmit={addComment} className="flex gap-2">
            <Input placeholder="Yorum yaz…" value={comment} onChange={(e) => setComment(e.target.value)} className="h-8" />
            <Button type="submit" size="icon" variant="ghost" className="size-8 shrink-0" aria-label="Gönder" disabled={!comment.trim()}>
              <Send className="size-4" />
            </Button>
          </form>
        </section>

        <TaskHistory taskId={t.id} version={t.updatedAt} />
      </div>

      <Dialog open={convert} onOpenChange={setConvert}>
        <DialogContent className="thin-scroll max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-lg" onOpenAutoFocus={(e) => e.preventDefault()}>
          {convert && (
            <RuleForm
              title="Tekrarlayana çevir"
              hint="Bu görevden bir tekrarlayan kural oluşur. Görevin günü kurala uyarsa o günün tekrarı olur."
              draft={toRuleDraft(t)}
              onClose={() => setConvert(false)}
              submit={async (body) => {
                const r = await api.post<{ linked: boolean }>(`/api/tasks/${t.id}/to-recurring`, body);
                toast.success(r.linked ? "Görev tekrarlayana çevrildi." : "Kural oluşturuldu. Bu görev normal görev olarak kaldı.");
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Task view: a task without a category or SP gets a suggestion as chips; a click applies it (openwiki/suggest.md).
 * Nothing changes by itself on a saved task.
 */
function ViewSuggestion({ task, onApply }: { task: Task; onApply: (patch: Patch) => void }) {
  const { state } = useStore();
  const open = (task.categoryId == null || task.sp == null || task.epicId == null) && !task.cancelledAt;
  const s = useSuggestion(task.title, task.description, task.id, open);
  if (!open || !s) return null;
  const chips: Chip[] = [];
  if (task.categoryId == null && s.categoryId != null) {
    const c = state.categories.find((x) => x.id === s.categoryId);
    if (c) chips.push({ key: "cat", label: c.name, onClick: () => onApply({ categoryId: c.id }) });
  }
  if (task.categoryId == null && s.newCategory) {
    const name = s.newCategory;
    chips.push({
      key: "new",
      label: name,
      isNew: true,
      onClick: async () => {
        const id = await createCategory(name);
        if (id) onApply({ categoryId: id });
      },
    });
  }
  if (task.sp == null && s.sp != null) chips.push({ key: "sp", label: spLabel(s.sp), onClick: () => onApply({ sp: s.sp }) });
  if (task.epicId == null && s.epicId != null) {
    const ep = state.epics.find((x) => x.id === s.epicId);
    if (ep) chips.push({ key: "epic", label: `Epik: ${ep.title}`, onClick: () => onApply({ epicId: ep.id }) });
  }
  return <SuggestLine chips={chips} basedOn={chips.length ? s.basedOn : []} />;
}
