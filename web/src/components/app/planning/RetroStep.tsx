import type { RetroItem, RetroKind, SprintStats } from "@shared/types.ts";
import { ArrowRight, Check, ChevronDown, ListPlus, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { hoverProps, markStyle, PartnerTag, usePartnerMark } from "@/lib/hover";
import { useStore } from "@/lib/store";
import { RETRO_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { fmtSp, UserAvatar } from "../common";
import { useTaskDialog } from "../TaskDialog";
import { goStep } from "./PlanningPage";
import { SprintReport, useSprintReport } from "../dashboard/SprintReport";

const KINDS: RetroKind[] = ["good", "bad", "try"];
const KIND_STYLE: Record<RetroKind, string> = {
  good: "border-t-emerald-500",
  bad: "border-t-red-500",
  try: "border-t-sky-500",
};

/** Live retro items of a sprint. Reloads on retro events. */
export function useRetro(sprintId: number | undefined): RetroItem[] {
  const { state } = useStore();
  const [items, setItems] = useState<RetroItem[]>([]);
  const { versions } = state;
  useEffect(() => {
    if (!sprintId) return;
    void api.get<RetroItem[]>(`/api/retro/${sprintId}`).then(setItems);
  }, [sprintId, versions["retro.upsert"], versions["retro.delete"]]);
  return items;
}

export function useSprintStats(): SprintStats[] {
  const { state } = useStore();
  const [stats, setStats] = useState<SprintStats[]>([]);
  useEffect(() => {
    void api.get<SprintStats[]>("/api/sprints").then(setStats);
    // Event and habit-log SP count in the sprint numbers, so their changes reload them too.
  }, [
    state.activeSprint?.id,
    state.plannedSprint?.id,
    state.versions["calendarEvent.upsert"],
    state.versions["calendarEvent.delete"],
    state.versions["habitLog.upsert"],
    state.versions["habitLog.delete"],
  ]);
  return stats;
}

const STATUS_TEXT = { todo: "yapılacak", in_progress: "devam ediyor", done: "yapıldı" } as const;

/** An action turned into a backlog task: shows the task state; a click opens it. */
function ActionTask({ item }: { item: RetroItem }) {
  const { state } = useStore();
  const { openTask } = useTaskDialog();
  const task = item.taskId ? state.tasks[item.taskId] : undefined;
  if (!item.taskId) return null;
  return (
    <button
      type="button"
      onClick={() => openTask(item.taskId!)}
      className={cn(
        "mt-1 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px]",
        task?.status === "done" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-sky-500/15 text-sky-700 dark:text-sky-300",
      )}
    >
      <Check className="size-3" /> Görev{task ? ` · ${task.cancelledAt ? "iptal" : STATUS_TEXT[task.status]}` : ""}
    </button>
  );
}

function RetroCard({ item }: { item: RetroItem }) {
  const { state } = useStore();
  const mark = usePartnerMark(`retro:${item.id}`);
  const toTask = async () => {
    const task = await api.post<{ id: number }>("/api/tasks", { title: item.text.slice(0, 200), assigneeIds: [item.userId] });
    await api.patch(`/api/retro/items/${item.id}`, { taskId: task.id });
    toast.success("Aksiyon backloga görev olarak eklendi.");
  };
  return (
    <div
      {...hoverProps(`retro:${item.id}`)}
      className={cn("group relative flex items-start gap-2 rounded-md bg-muted/60 p-2 text-sm", mark && "ring-2")}
      style={markStyle(mark)}
    >
      <PartnerTag mark={mark} />
      <UserAvatar user={state.users.find((u) => u.id === item.userId)} className="size-5" />
      <div className="min-w-0 flex-1">
        <p className="break-words whitespace-pre-wrap">{item.text}</p>
        {item.kind === "try" && <ActionTask item={item} />}
      </div>
      {item.kind === "try" && !item.taskId && (
        <button
          className="text-muted-foreground opacity-70 hover:opacity-100"
          onClick={() => void toTask()}
          title="Göreve çevir (backloga eklenir)"
          aria-label="Göreve çevir"
        >
          <ListPlus className="size-4" />
        </button>
      )}
      <button
        className="text-muted-foreground opacity-60 hover:opacity-100"
        onClick={() => void api.del(`/api/retro/items/${item.id}`)}
        aria-label="Sil"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

const PLACEHOLDER: Record<RetroKind, string> = { good: "İyi giden bir şey…", bad: "Kötü giden bir şey…", try: "Ne yapacağız? (görev olabilir)" };

/** Text box that grows with its text. Enter sends (Shift+Enter: new line); the send button helps on phones. */
function AddItem({ kind, sprintId }: { kind: RetroKind; sprintId: number }) {
  const [text, setText] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const full = el.scrollHeight + el.offsetHeight - el.clientHeight; // content + borders
    el.style.height = `${Math.min(full, 160)}px`;
    el.style.overflowY = full > 160 ? "auto" : "hidden";
  }, [text]);
  const add = async () => {
    if (!text.trim()) return;
    const value = text;
    setText("");
    await api.post(`/api/retro/${sprintId}`, { kind, text: value });
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
      className="flex items-end gap-1.5"
    >
      <textarea
        ref={ref}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void add();
          }
        }}
        placeholder={PLACEHOLDER[kind]}
        className="thin-scroll min-h-9 w-full resize-none rounded-md border border-input bg-transparent px-3 py-2 text-base leading-snug shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm"
      />
      <Button type="submit" size="icon" className="size-9 shrink-0 md:hidden" disabled={!text.trim()} aria-label="Ekle">
        <Send className="size-4" />
      </Button>
    </form>
  );
}

function Column({ kind, sprintId, items }: { kind: RetroKind; sprintId: number; items: RetroItem[] }) {
  return (
    <section className={cn("flex flex-col gap-2 rounded-lg border border-t-4 p-3", KIND_STYLE[kind])}>
      <h3 className="text-sm font-medium">{RETRO_LABEL[kind]}</h3>
      {kind === "try" && <p className="-mt-1 text-xs text-muted-foreground">İyi ve kötü gidenlere göre ne yapacağız? Bir aksiyonu tek tıkla göreve çevirin.</p>}
      {items.map((i) => (
        <RetroCard key={i.id} item={i} />
      ))}
      <AddItem kind={kind} sprintId={sprintId} />
    </section>
  );
}

function PrevActionCard({ item }: { item: RetroItem }) {
  const { state } = useStore();
  const mark = usePartnerMark(`retro:${item.id}`);
  return (
    <div
      {...hoverProps(`retro:${item.id}`)}
      className={cn("relative flex items-start gap-2 rounded-md bg-muted/60 p-2 text-sm", mark && "ring-2")}
      style={markStyle(mark)}
    >
      <PartnerTag mark={mark} />
      <UserAvatar user={state.users.find((u) => u.id === item.userId)} className="size-5" />
      <div className="min-w-0 flex-1">
        <p className="break-words whitespace-pre-wrap">{item.text}</p>
        {item.taskId ? <ActionTask item={item} /> : <span className="text-[11px] text-muted-foreground">göreve çevrilmedi</span>}
      </div>
    </div>
  );
}

/** Three live retro columns (İyi giden, Kötü giden, Aksiyonlar) with add, delete, and action-to-task. */
export function RetroColumns({ sprintId, person = null }: { sprintId: number; person?: number | null }) {
  const allItems = useRetro(sprintId);
  const items = person == null ? allItems : allItems.filter((i) => i.userId === person);
  return (
    <div className="grid gap-3 md:grid-cols-3">
      {KINDS.map((k) => (
        <Column key={k} kind={k} sprintId={sprintId} items={items.filter((i) => i.kind === k)} />
      ))}
    </div>
  );
}

export function RetroStep() {
  const { state } = useStore();
  const active = state.activeSprint!;
  const [person, setPerson] = useState<number | null>(null);
  const all = useSprintStats();
  const report = useSprintReport(active.id, person);
  const [showData, setShowData] = useState(true);
  // The actions of the previous retro, to check them now.
  const prev = all.filter((s) => s.sprint.status === "closed").at(-1);
  const allPrevActions = useRetro(prev?.sprint.id).filter((i) => i.kind === "try");
  const prevActions = person == null ? allPrevActions : allPrevActions.filter((i) => i.userId === person);
  return (
    <div className="space-y-5">
      {state.users.length > 1 && (
        <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setPerson(null)}
            className={cn(
              "h-7 rounded-md px-3 transition-colors",
              person === null ? "bg-background font-medium shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            Tümü
          </button>
          {state.users.map((u) => (
            <button
              key={u.id}
              type="button"
              onClick={() => setPerson(u.id)}
              className={cn(
                "flex h-7 items-center gap-1.5 rounded-md px-2.5 transition-colors",
                person === u.id ? "bg-background font-medium shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              <UserAvatar user={u} className="size-4" />
              {u.name}
            </button>
          ))}
        </div>
      )}
      {/* The closing sprint's data, so the talk is based on numbers. It folds away to give room to the notes. */}
      <section className="rounded-lg border">
        <button
          type="button"
          onClick={() => setShowData((x) => !x)}
          className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm font-medium hover:bg-accent/50"
          aria-expanded={showData}
        >
          <ChevronDown className={cn("size-4 transition-transform", !showData && "-rotate-90")} />
          Sprint verisi · Sprint {active.number}
          {report && (
            <span className="ml-auto text-xs font-normal text-muted-foreground">
              {fmtSp(report.stats.totalDoneSp)} / {fmtSp(report.stats.totalPlannedSp)} Efor · {report.open.count} açık iş · {report.missed.length} kaçan
            </span>
          )}
        </button>
        {showData && (report ? <SprintReport report={report} className="border-t p-3" /> : <p className="border-t p-3 text-sm text-muted-foreground">Yükleniyor…</p>)}
      </section>
      {prev && prevActions.length > 0 && (
        <section className="space-y-2 rounded-lg border p-3">
          <h3 className="text-sm font-medium">Geçen retronun aksiyonları · Sprint {prev.sprint.number}</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {prevActions.map((i) => (
              <PrevActionCard key={i.id} item={i} />
            ))}
          </div>
        </section>
      )}
      <RetroColumns sprintId={active.id} person={person} />
      <div className="flex justify-end">
        <Button onClick={() => void goStep("grooming")}>
          Grooming'e geç <ArrowRight className="size-4" />
        </Button>
      </div>
    </div>
  );
}
