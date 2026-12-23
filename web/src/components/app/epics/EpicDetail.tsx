// Epic detail (shown in the detail panel), progress bar and the epic form. See openwiki/epics.md.
import type { Epic, EpicSummary, Task, TaskStatus } from "@shared/types.ts";
import { Check, Link2, Pencil, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { STATUS_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { CategoryDot, EmptyState, EpicMark, fmtSp, SpBadge } from "../common";
import { useConfirm } from "../ConfirmDialog";
import { compareTasks, TaskCard } from "../TaskCard";
import { useTaskDialog } from "../TaskDialog";
import { WorkspacePill } from "../TaskView";

export const COLORS = ["#6366f1", "#0ea5e9", "#10b981", "#f59e0b", "#ef4444", "#ec4899", "#8b5cf6", "#64748b"];
const GROUPS: TaskStatus[] = ["in_progress", "todo", "done"];

export type Draft = Pick<Epic, "title" | "description" | "color"> & { id?: number };

export function ProgressBar({ e }: { e: EpicSummary }) {
  // SP when the tasks are estimated, else the task count.
  const bySp = e.totalSp > 0;
  const done = bySp ? e.doneSp : e.doneCount;
  const total = bySp ? e.totalSp : e.taskCount;
  const pct = total ? Math.round((done / total) * 100) : 0;
  return (
    <div className="space-y-1">
      <div className="h-1.5 rounded-full bg-muted">
        <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: e.color }} />
      </div>
      <p className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
        <span>
          {e.doneCount}/{e.taskCount} görev{bySp && ` · ${fmtSp(e.doneSp)}/${fmtSp(e.totalSp)} Efor`}
        </span>
        <span>%{pct}</span>
      </p>
    </div>
  );
}

export function EpicForm({ draft, onClose }: { draft: Draft; onClose: (saved?: Epic) => void }) {
  const { state } = useStore();
  const [d, setD] = useState<Draft>(draft);
  const [groupId, setGroupId] = useState<number | null>(state.activeGroupId ?? state.groups[0]?.id ?? null);
  const [busy, setBusy] = useState(false);
  const save = async (ev: { preventDefault(): void }) => {
    ev.preventDefault();
    if (!d.title.trim() || busy) return;
    setBusy(true);
    try {
      const body = { title: d.title, description: d.description, color: d.color, ...(!d.id ? { groupId } : {}) };
      const epic = d.id ? await api.patch<Epic>(`/api/epics/${d.id}`, body) : await api.post<Epic>("/api/epics", body);
      onClose(epic);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save}>
      <DialogHeader className="border-b p-4">
        <DialogTitle>{d.id ? "Epiki düzenle" : "Yeni epik"}</DialogTitle>
        <DialogDescription>Epik, görevleri bir araya toplayan büyük bir hedeftir.</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 p-4">
        <div className="space-y-1.5">
          <Label htmlFor="epic-title">Başlık</Label>
          <Input id="epic-title" autoFocus={!d.id} value={d.title} onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="Örnek: Ev taşıma" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="epic-desc">Açıklama</Label>
          <Textarea id="epic-desc" rows={3} value={d.description} onChange={(e) => setD({ ...d, description: e.target.value })} />
        </div>
        <div className="space-y-1.5">
          <Label>Renk</Label>
          <div className="flex flex-wrap items-center gap-2">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setD({ ...d, color: c })}
                className={cn("size-7 rounded-md ring-offset-2 ring-offset-background", d.color === c && "ring-2 ring-foreground")}
                style={{ backgroundColor: c }}
                aria-label={c}
              />
            ))}
            <input type="color" value={d.color} onChange={(e) => setD({ ...d, color: e.target.value })} className="size-7 rounded border bg-transparent" aria-label="Özel renk" />
          </div>
        </div>
        {!d.id && state.groups.length > 1 && (
          <div className="space-y-1.5">
            <Label>Çalışma alanı</Label>
            <div>
              <WorkspacePill value={groupId} onSelect={(id) => setGroupId(id)} />
            </div>
          </div>
        )}
      </div>
      <DialogFooter className="border-t p-4">
        <Button type="button" variant="ghost" onClick={() => onClose()}>
          Vazgeç
        </Button>
        <Button type="submit" disabled={!d.title.trim() || busy}>
          Kaydet
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Loads one epic with its counts; reloads on epic and task changes. */
export function useEpicSummaries(): EpicSummary[] | null {
  const { state } = useStore();
  const [list, setList] = useState<EpicSummary[] | null>(null);
  const v = state.versions;
  const load = useCallback(() => {
    void api.get<EpicSummary[]>("/api/epics").then(setList);
  }, []);
  useEffect(load, [load, v["epic.upsert"], v["epic.delete"], v["task.upsert"], v["task.delete"]]);
  return list;
}

export function EpicDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const list = useEpicSummaries();
  const epic = list?.find((e) => e.id === id);
  if (!list) return <p className="p-4 text-sm text-muted-foreground">Yükleniyor…</p>;
  if (!epic) return <p className="p-4 text-sm text-muted-foreground">Epik bulunamadı.</p>;
  return <EpicBody epic={epic} onClose={onClose} />;
}

function EpicBody({ epic, onClose }: { epic: EpicSummary; onClose: () => void }) {
  const { state, patchTask } = useStore();
  const { openTask, openNew } = useTaskDialog();
  const ask = useConfirm();
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [query, setQuery] = useState("");
  const v = state.versions;

  const attachable = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("tr");
    return Object.values(state.tasks)
      .filter((t) => !t.cancelledAt && !t.recurringRuleId && t.epicId !== epic.id)
      .filter((t) => !q || t.title.toLocaleLowerCase("tr").includes(q))
      .sort((a, b) => (a.status === "done" ? 1 : 0) - (b.status === "done" ? 1 : 0) || b.id - a.id)
      .slice(0, 40);
  }, [state.tasks, epic.id, query]);

  // All tasks of the epic, closed sprints too (the store only holds open sprints and the backlog).
  // Skip fetching when the epic was just deleted (SSE task.upsert arrives while closing).
  const exists = state.epics.some((e) => e.id === epic.id);
  useEffect(() => {
    if (!exists) return;
    void api.get<Task[]>(`/api/epics/${epic.id}/tasks`).then(setTasks).catch(() => setTasks([]));
  }, [epic.id, exists, v["task.upsert"], v["task.delete"]]);

  const groups = useMemo(() => {
    const live = (tasks ?? []).map((t) => state.tasks[t.id] ?? t).filter((t) => t.epicId === epic.id);
    return {
      byStatus: GROUPS.map((s) => ({ status: s, list: live.filter((t) => t.status === s && !t.cancelledAt).sort(compareTasks) })),
      cancelled: live.filter((t) => t.cancelledAt),
    };
  }, [tasks, state.tasks, epic.id]);

  const setStatus = (status: Epic["status"]) => void api.patch(`/api/epics/${epic.id}`, { status });
  const remove = async () => {
    if (!(await ask({ title: `"${epic.title}" silinsin mi?`, description: "Görevler silinmez; sadece epikten çıkar.", destructive: true, confirmText: "Sil" })))
      return;
    onClose();
    await api.del(`/api/epics/${epic.id}`);
  };

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className={cn("flex items-center gap-2 text-lg font-semibold", epic.status === "done" && "text-muted-foreground")}>
            <EpicMark epic={epic} className="size-3" />
            <span className="truncate">{epic.title}</span>
            {epic.status === "done" && <span className="rounded bg-muted px-1.5 text-xs font-normal">Tamamlandı</span>}
          </h2>
          {epic.description && <p className="mt-1 text-sm whitespace-pre-wrap text-muted-foreground">{epic.description}</p>}
        </div>
        <Button variant="ghost" size="icon" className="size-8" onClick={() => setEditing(true)} aria-label="Düzenle">
          <Pencil className="size-4" />
        </Button>
        <Button variant="ghost" size="icon" className="size-8" onClick={() => void remove()} aria-label="Sil">
          <Trash2 className="size-4" />
        </Button>
      </div>
      <ProgressBar e={epic} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => openNew({ epicId: epic.id })}>
          <Plus className="size-4" /> Yeni görev
        </Button>
        <Popover
          open={attachOpen}
          onOpenChange={(o) => {
            setAttachOpen(o);
            if (!o) setQuery("");
          }}
        >
          <PopoverTrigger asChild>
            <Button size="sm" variant="outline">
              <Link2 className="size-4" /> Var olan görev ekle
            </Button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-80 space-y-2 p-2.5">
            <div className="relative">
              <Search className="absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
              <Input
                autoFocus
                placeholder="Görev ara…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-8 pl-8 text-sm"
              />
            </div>
            <div className="thin-scroll max-h-60 space-y-1 overflow-y-auto">
              {attachable.length === 0 && <p className="p-2 text-xs text-muted-foreground">Uygun görev bulunamadı.</p>}
              {attachable.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => void patchTask(t.id, { epicId: epic.id })}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                >
                  <CategoryDot category={state.categories.find((c) => c.id === t.categoryId)} />
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  <SpBadge sp={t.sp} />
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
        {epic.status === "open" ? (
          <Button size="sm" variant="outline" onClick={() => setStatus("done")}>
            <Check className="size-4" /> Epiki tamamla
          </Button>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setStatus("open")}>
            <RotateCcw className="size-4" /> Yeniden aç
          </Button>
        )}
      </div>
      {tasks === null ? (
        <p className="text-sm text-muted-foreground">Yükleniyor…</p>
      ) : groups.byStatus.every((g) => g.list.length === 0) && groups.cancelled.length === 0 ? (
        <EmptyState title="Bu epike bağlı görev yok.">
          <p className="text-xs text-muted-foreground">Görev açıp "Epik" alanından bu epiki seçin.</p>
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {groups.byStatus
            .filter((g) => g.list.length > 0)
            .map((g) => (
              <section key={g.status} className="space-y-1.5">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {STATUS_LABEL[g.status]} ({g.list.length})
                </h3>
                {g.list.map((t) => (
                  <TaskCard key={t.id} task={t} showEpic={false} onClick={() => openTask(t.id)} />
                ))}
              </section>
            ))}
          {groups.cancelled.length > 0 && (
            <section className="space-y-1.5">
              <h3 className="text-xs font-medium text-muted-foreground">İptal ({groups.cancelled.length})</h3>
              {groups.cancelled.map((t) => (
                <TaskCard key={t.id} task={t} showEpic={false} onClick={() => openTask(t.id)} />
              ))}
            </section>
          )}
        </div>
      )}
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent className="gap-0 p-0 sm:max-w-md" onOpenAutoFocus={(e) => e.preventDefault()}>
          {editing && (
            <EpicForm
              draft={{ id: epic.id, title: epic.title, description: epic.description, color: epic.color }}
              onClose={() => setEditing(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

