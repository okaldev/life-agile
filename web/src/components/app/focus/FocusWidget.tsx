import type { FocusLive, TaskBlock } from "@shared/types.ts";
import { ArrowLeftRight, Bell, ClipboardCheck, Coffee, Pause, Play, Square, Timer } from "lucide-react";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api";
import { breakLeftMs, checkDue, clockLabel, durationLabel, liveWorkMs, localClock, openFocusStart, openFocusUi, partMinutes, partStart, phaseElapsedMs, remainingMs, useNow } from "@/lib/focus";
import { useStore } from "@/lib/store";
import { FOCUS_PHASE_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { useConfirm } from "../ConfirmDialog";
import { suggestions, useActivities } from "./FocusBreak";

const DOT: Record<string, string> = {
  work: "bg-emerald-500",
  break: "bg-sky-500",
  interrupted: "bg-amber-500",
  review: "bg-violet-500",
};

function useMyLive(): FocusLive | undefined {
  const { state } = useStore();
  return state.me ? state.focus[state.me.id] : undefined;
}

function useResume() {
  const ask = useConfirm();
  return async (live: FocusLive) => {
    let extend = false;
    const elapsed = phaseElapsedMs(live, Date.now());
    if (live.mode === "timed" && elapsed >= 60_000) {
      const lost = durationLabel(elapsed);
      extend = await ask({
        title: `Kesinti ${lost} sürdü`,
        description: "Bu süreyi bloğa ekleyelim mi? Eklersen blok o kadar uzar.",
        confirmText: "Ekle",
        cancelText: "Ekleme",
        destructive: false,
      });
    }
    await api.post("/api/focus/current/resume", { extend });
  };
}

function Clock({ live, className }: { live: FocusLive; className?: string }) {
  const now = useNow(1000);
  const left = remainingMs(live, now);
  const ended = left !== null && left <= 0;
  useEffect(() => {
    if (ended) void api.get("/api/focus/current");
  }, [ended]);
  if (live.phase === "work")
    return (
      <span className={cn("font-mono tabular-nums", className)}>
        {left !== null ? clockLabel(left) : clockLabel(liveWorkMs(live, now))}
      </span>
    );
  if (live.phase === "break") {
    const left = breakLeftMs(live, now);
    if (left === null) return <span className={cn("font-mono tabular-nums", className)}>{clockLabel(phaseElapsedMs(live, now))}</span>;
    return (
      <span className={cn("font-mono tabular-nums", left < 0 && "text-amber-600 dark:text-amber-400", className)}>
        {left < 0 ? `+${clockLabel(-left)}` : clockLabel(left)}
      </span>
    );
  }
  if (live.phase === "interrupted") return <span className={cn("font-mono tabular-nums", className)}>{clockLabel(phaseElapsedMs(live, now))}</span>;
  return <span className={cn("font-mono tabular-nums", className)}>{clockLabel(live.workMs)}</span>;
}

function Actions({ live, compact }: { live: FocusLive; compact?: boolean }) {
  const resume = useResume();
  const size = compact ? "icon" : "sm";
  const cls = compact ? "size-8" : "flex-1";
  if (live.phase === "review")
    return (
      <Button size="sm" className="w-full" onClick={() => openFocusUi({ kind: "review" })}>
        <ClipboardCheck className="size-4" /> Değerlendir
      </Button>
    );
  if (live.phase === "break")
    return (
      <Button size="sm" variant={compact ? "default" : "outline"} className={compact ? "" : "w-full"} onClick={() => openFocusUi({ kind: "next" })}>
        <Coffee className="size-4" /> Arayı bitir
      </Button>
    );
  return (
    <div className={cn("flex gap-1.5", !compact && "w-full")}>
      {live.phase === "work" ? (
        <Button size={size} variant="outline" className={cls} onClick={() => openFocusUi({ kind: "interrupt" })} aria-label="Kesinti">
          <Pause className="size-4" />
          {!compact && "Kesinti"}
        </Button>
      ) : (
        <Button size={size} variant="outline" className={cls} onClick={() => void resume(live)} aria-label="Devam et">
          <Play className="size-4" />
          {!compact && "Devam"}
        </Button>
      )}
      <Button size={size} variant="outline" className={cls} onClick={() => void api.post("/api/focus/current/stop")} aria-label="Bitir">
        <Square className="size-4" />
        {!compact && "Bitir"}
      </Button>
      {compact && live.phase === "work" && (
        <Button size="icon" variant="ghost" className="size-8 shrink-0" onClick={() => openFocusUi({ kind: "switch" })} aria-label="Göreve geç" title="Göreve geç">
          <ArrowLeftRight className="size-4" />
        </Button>
      )}
    </div>
  );
}

function CheckPrompt({ live }: { live: FocusLive }) {
  const now = useNow(15_000);
  if (!checkDue(live, now)) return null;
  return (
    <div className="space-y-1.5 rounded-md bg-amber-500/15 p-2 text-xs">
      <p>{live.phase === "interrupted" ? "Kesinti uzun sürdü. Hâlâ burada mısın?" : "Hâlâ çalışıyor musun?"}</p>
      <Button size="sm" className="h-7 w-full" onClick={() => void api.post("/api/focus/current/confirm")}>
        Evet, buradayım
      </Button>
    </div>
  );
}

function BreakIdeas() {
  const [list] = useActivities();
  const top = suggestions(list);
  if (!top.length) return null;
  return <p className="truncate text-xs text-muted-foreground">Öneri: {top.map((a) => a.name).join(", ")}</p>;
}

function Card({ live }: { live: FocusLive }) {
  const { state } = useStore();
  const now = useNow(1000);
  const task = live.taskId ? state.tasks[live.taskId] : null;
  const left = remainingMs(live, now);
  const brk = breakLeftMs(live, now);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
        <span className={cn("size-2 shrink-0 rounded-full", DOT[live.phase])} />
        <span className="truncate">{FOCUS_PHASE_LABEL[live.phase]}</span>
        {live.mode === "timed" && (
          <button type="button" className="shrink-0 rounded px-1 hover:bg-accent hover:text-foreground" onClick={() => openFocusUi({ kind: "plan" })} title="Ritmi düzenle">
            Tur {live.roundIdx + 1}/{live.roundCount}
          </button>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="-mr-1 inline-flex items-center gap-0.5 rounded p-0.5 hover:bg-accent hover:text-foreground"
            onClick={() => openFocusUi({ kind: "remind" })}
            aria-label="Beni uyar"
            title={live.nextReminderAt ? `Hatırlatma: ${localClock(live.nextReminderAt)}` : "Beni uyar"}
          >
            <Bell className="size-3.5" />
            {live.nextReminderAt && localClock(live.nextReminderAt)}
          </button>
        </span>
      </div>
      <Clock live={live} className="block text-2xl font-semibold" />
      {live.phase === "break" && brk !== null && (
        <p className="-mt-1 text-xs text-muted-foreground">{brk < 0 ? "ara süresi aşıldı" : "aradan kalan süre"}</p>
      )}
      {live.mode === "timed" && live.phase === "work" && left !== null && <p className="-mt-1 text-xs text-muted-foreground">blokta kalan süre</p>}
      <div className={cn("flex items-center gap-1", live.phase === "break" && "hidden")}>
        <p className="min-w-0 flex-1 truncate text-sm" title={task?.title}>
          {task ? task.title : <span className="text-muted-foreground">Görevsiz çalışma</span>}
        </p>
        {live.phase === "work" && (
          <Button size="icon" variant="ghost" className="-my-1 size-7 shrink-0" onClick={() => openFocusUi({ kind: "switch" })} aria-label="Göreve geç" title="Göreve geç">
            <ArrowLeftRight className="size-3.5" />
          </Button>
        )}
      </div>
      {live.mode === "timed" && live.phase === "work" && (
        <p className="text-xs text-muted-foreground">Çalışılan: {durationLabel(liveWorkMs(live, now))}</p>
      )}
      {live.phase === "break" && <BreakIdeas />}
      <CheckPrompt live={live} />
      <Actions live={live} />
    </div>
  );
}

export function FocusSidebar({ collapsed }: { collapsed: boolean }) {
  const live = useMyLive();
  if (collapsed)
    return (
      <Popover>
        <PopoverTrigger asChild>
          <button
            className="relative mt-3 flex size-9 items-center justify-center rounded-md text-muted-foreground hover:text-foreground"
            aria-label="Odak"
            onClick={(e) => {
              if (!live) {
                e.preventDefault();
                openFocusStart();
              }
            }}
          >
            <Timer className="size-4" />
            {live && <span className={cn("absolute top-1.5 right-1.5 size-2 rounded-full", DOT[live.phase])} />}
          </button>
        </PopoverTrigger>
        {live && (
          <PopoverContent side="right" align="start" className="w-60">
            <Card live={live} />
          </PopoverContent>
        )}
      </Popover>
    );
  return (
    <div className="mt-4 rounded-md border p-2.5">
      {live ? (
        <Card live={live} />
      ) : (
        <Button variant="outline" size="sm" className="w-full" onClick={() => openFocusStart()}>
          <Play className="size-4" /> Odak başlat
        </Button>
      )}
    </div>
  );
}

export function FocusMobileBar() {
  const live = useMyLive();
  const { state } = useStore();
  if (!live) return null;
  const task = live.taskId ? state.tasks[live.taskId] : null;
  return (
    <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-30 flex items-center gap-2 border-t bg-background/95 px-3 py-1.5 backdrop-blur md:hidden">
      <span className={cn("size-2 shrink-0 rounded-full", DOT[live.phase])} />
      <Clock live={live} className="text-sm font-semibold" />
      <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
        {live.phase === "break" ? FOCUS_PHASE_LABEL.break : (task?.title ?? FOCUS_PHASE_LABEL[live.phase])}
      </span>
      {checkDue(live, Date.now()) && (
        <Button size="sm" variant="outline" className="border-amber-500" onClick={() => void api.post("/api/focus/current/confirm")}>
          Buradayım
        </Button>
      )}
      {live.phase === "review" ? (
        <Button size="sm" onClick={() => openFocusUi({ kind: "review" })}>
          Değerlendir
        </Button>
      ) : (
        <Actions live={live} compact />
      )}
    </div>
  );
}

export function TaskFocusButton({ taskId, block }: { taskId: number; block?: TaskBlock }) {
  const live = useMyLive();
  if (!live) {
    const part = block && block.status === "planned" ? block : undefined;
    const min = part ? partMinutes(part) : null;
    return (
      <Button variant="outline" size="sm" className="h-7 gap-1.5" onClick={() => openFocusStart(part ? partStart(taskId, part) : { taskIds: [taskId] })}>
        <Play className="size-3.5" /> {part ? `Bu parçayla odaklan${min ? ` · ${durationLabel(min * 60_000)}` : ""}` : "Odaklan"}
      </Button>
    );
  }
  if (live.taskId === taskId && live.phase !== "review")
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs text-emerald-700 dark:text-emerald-400">
        <span className={cn("size-1.5 rounded-full", DOT[live.phase])} />
        {live.phase === "work" ? "Şu an bunun üzerinde" : FOCUS_PHASE_LABEL[live.phase]} · <Clock live={live} />
      </span>
    );
  if (live.phase === "work")
    return (
      <Button variant="outline" size="sm" className="h-7 gap-1.5" onClick={() => void api.post("/api/focus/current/switch", { taskId })}>
        <ArrowLeftRight className="size-3.5" /> Bu göreve geç
      </Button>
    );
  return null;
}

export function PartnerFocus({ userId }: { userId: number }) {
  const { state } = useStore();
  const live = state.focus[userId];
  const now = useNow(30_000, !!live);
  if (!live) return null;
  const task = live.taskId ? state.tasks[live.taskId] : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className={cn("size-1.5 shrink-0 rounded-full", DOT[live.phase])} />
      {FOCUS_PHASE_LABEL[live.phase]}
      {live.phase === "work" && task && <span className="truncate text-foreground">· {task.title}</span>}
      {live.phase === "work" && <span>· {durationLabel(liveWorkMs(live, now))}</span>}
    </span>
  );
}
