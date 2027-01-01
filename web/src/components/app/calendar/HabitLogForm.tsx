// Create / edit a habit log. A bad habit log is a fact; a good habit log can be planned, then done or missed.
// See openwiki/habits.md.
import { filterHabits, rankHabits } from "@shared/habits.ts";
import { spFromDuration } from "@shared/sp.ts";
import type { BadHabit, HabitKind, HabitLog, MarkStatus } from "@shared/types.ts";
import { Check, CircleCheck, Minus, MoreHorizontal, Plus, Search, Trash2, TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { PanelDescription as DialogDescription, PanelFooter as DialogFooter, PanelHeader as DialogHeader, PanelTitle as DialogTitle } from "../DetailPanel";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { MarkBanner } from "./CalendarDialogs";
import { useConfirm } from "../ConfirmDialog";
import { MarkProp, PeopleProp, SpProp, WhenProp } from "../ItemFields";
import { WorkspacePill } from "../TaskView";

export interface HabitLogDraft {
  id?: number;
  habitId?: number;
  /** Kind for a new log; an existing log takes the kind of its habit. Default "bad". */
  kind?: HabitKind;
  userId?: number;
  date: string;
  endDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  note?: string;
  quantity?: number;
  status?: MarkStatus;
  sp?: number | null;
}

export const HABIT_COLORS: Record<HabitKind, string[]> = {
  bad: ["#ef4444", "#f97316", "#a855f7", "#64748b", "#0ea5e9", "#84cc16"],
  good: ["#10b981", "#0ea5e9", "#6366f1", "#f59e0b", "#14b8a6", "#84cc16"],
};

/** Texts and icon of each habit kind. */
export const HABIT_KIND = {
  bad: {
    label: "Kötü alışkanlık",
    icon: TriangleAlert,
    iconClass: "text-red-500",
    hint: "Olan bir şeyi kaydedin. Dashboard haftalık sayıyı ve temiz gün serisini gösterir.",
    example: "Örnek: Sigara, gece atıştırma, fazla ekran",
    note: "Ne tetikledi? (isteğe bağlı)",
  },
  good: {
    label: "İyi alışkanlık",
    icon: CircleCheck,
    iconClass: "text-emerald-600",
    hint: "Yaptığınız bir şeyi kaydedin. Dashboard haftalık sayıyı ve gün serisini gösterir.",
    example: "Örnek: Kitap okuma, yürüyüş, meditasyon",
    note: "Nasıl geçti? (isteğe bağlı)",
  },
} as const;

/** Small form to add a shared habit of one kind. */
function NewHabit({
  kind,
  initialName = "",
  onCreated,
  onCancel,
}: {
  kind: HabitKind;
  initialName?: string;
  onCreated: (h: BadHabit) => void;
  onCancel?: () => void;
}) {
  const { state } = useStore();
  const [name, setName] = useState(initialName);
  const [color, setColor] = useState(HABIT_COLORS[kind][0]);
  const [groupId, setGroupId] = useState<number | null>(state.activeGroupId ?? state.groups[0]?.id ?? null);
  const [masters, setMasters] = useState<{ id: number; name: string }[]>([]);
  useEffect(() => {
    let alive = true;
    setMasters([]);
    const t = setTimeout(() => {
      void api
        .get<{ id: number; name: string }[]>(`/api/masters?kind=habit_${kind}&q=${encodeURIComponent(name)}`, groupId)
        .then((list) => alive && setMasters(list))
        .catch(() => {});
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [kind, name, groupId]);
  const create = async () => {
    if (!name.trim()) return;
    onCreated(await api.post<BadHabit>("/api/habits", { name, color, kind, groupId }));
  };
  return (
    <div className="space-y-2 rounded-lg border p-2.5">
      <Input
        autoFocus
        placeholder={HABIT_KIND[kind].example}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void create();
          }
        }}
      />
      {masters.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-[11px] text-muted-foreground">Öneriler:</span>
          {masters.slice(0, 5).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setName(m.name)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs hover:bg-accent",
                name.trim().toLowerCase() === m.name.toLowerCase() && "border-primary bg-primary/10 font-medium",
              )}
            >
              {m.name}
            </button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        {HABIT_COLORS[kind].map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setColor(c)}
            className={cn("size-6 rounded-md ring-offset-2 ring-offset-background", color === c && "ring-2 ring-foreground")}
            style={{ backgroundColor: c }}
            aria-label={c}
          />
        ))}
        <WorkspacePill value={groupId} onSelect={(id) => setGroupId(id)} />
        <div className="ml-auto flex gap-1">
          {onCancel && (
            <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
              Vazgeç
            </Button>
          )}
          <Button type="button" size="sm" disabled={!name.trim()} onClick={() => void create()}>
            Ekle
          </Button>
        </div>
      </div>
    </div>
  );
}

export function HabitLogForm({ draft, onClose }: { draft: HabitLogDraft; onClose: () => void }) {
  const { state } = useStore();
  const ask = useConfirm();
  const me = state.me?.id;
  const kind: HabitKind = state.habits.find((h) => h.id === draft.habitId)?.kind ?? draft.kind ?? "bad";
  const K = HABIT_KIND[kind];
  const initialActive = useMemo(
    () =>
      rankHabits(
        state.habits.filter((h) => h.kind === kind && (!h.archived || h.id === draft.habitId)),
        draft.userId ?? me,
      ),
    [state.habits, kind, draft.habitId, draft.userId, me],
  );
  const initialAutoSp = spFromDuration(draft.startTime, draft.endTime, draft.date, draft.endDate);
  const [d, setD] = useState({
    habitId: draft.habitId ?? (initialActive.length === 1 ? initialActive[0].id : null),
    userId: draft.userId ?? me ?? null,
    date: draft.date,
    endDate: draft.endDate ?? null,
    startTime: draft.startTime ?? null,
    endTime: draft.endTime ?? null,
    note: draft.note ?? "",
    quantity: Math.max(1, draft.quantity ?? 1),
    status: draft.status ?? ("done" as MarkStatus),
    // Timed habits auto-fill SP from duration; user can still override it.
    sp: draft.sp !== undefined ? draft.sp : initialAutoSp,
  });
  const active = useMemo(
    () =>
      rankHabits(
        state.habits.filter((h) => h.kind === kind && (!h.archived || h.id === draft.habitId)),
        d.userId ?? me,
      ),
    [state.habits, kind, draft.habitId, d.userId, me],
  );
  const [spManual, setSpManual] = useState(() => !!draft.id && draft.sp != null && draft.sp !== initialAutoSp);
  const [adding, setAdding] = useState(initialActive.length === 0);
  const [newHabitName, setNewHabitName] = useState("");
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof d>) => setD((x) => ({ ...x, ...p }));
  const editing = !!draft.id;

  const top3 = useMemo(() => active.slice(0, 3), [active]);
  const selectedHabit = active.find((h) => h.id === d.habitId) ?? null;
  const visibleChips = useMemo(
    () => (selectedHabit && !top3.some((h) => h.id === selectedHabit.id) ? [selectedHabit, ...top3] : top3),
    [selectedHabit, top3],
  );
  const hasMore = active.length > 3;
  const matches = useMemo(() => {
    if (!query.trim()) return active.filter((h) => !top3.some((t) => t.id === h.id));
    return filterHabits(active, query);
  }, [active, top3, query]);

  const pickHabit = (id: number) => {
    set({ habitId: id });
    setSearching(false);
    setQuery("");
    setHighlight(0);
  };

  const quickMark = async (status: MarkStatus) => {
    set({ status });
    if (draft.id) await api.patch(`/api/habit-logs/${draft.id}`, { status });
  };


  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!d.habitId || !d.userId || busy) return;
    setBusy(true);
    try {
      const body = { habitId: d.habitId, userId: d.userId, date: d.date, endDate: d.endDate, startTime: d.startTime, endTime: d.startTime ? d.endTime : null, note: d.note, quantity: d.quantity, ...(kind === "good" ? { status: d.status } : {}), sp: d.sp };
      if (editing) await api.patch<HabitLog>(`/api/habit-logs/${draft.id}`, body);
      else await api.post<HabitLog>("/api/habit-logs", body);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!(await ask({ title: "Kayıt silinsin mi?", destructive: true, confirmText: "Sil" }))) return;
    await api.del(`/api/habit-logs/${draft.id}`);
    onClose();
  };

  return (
    <form onSubmit={save}>
      <DialogHeader className="border-b p-4">
        <DialogTitle className="flex items-center gap-2">
          <K.icon className={cn("size-4", K.iconClass)} /> {editing ? `${K.label} kaydı` : `${K.label} ekle`}
        </DialogTitle>
        <DialogDescription>{K.hint}</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 p-4">
        {editing && kind === "good" && d.status === "planned" && (
          <MarkBanner label="Bu kayıt" date={d.date} startTime={d.startTime} endTime={d.endTime} onMark={(s) => void quickMark(s)} />
        )}
        <div className="space-y-2">
          <Label>Alışkanlık</Label>
          <div className="flex flex-wrap gap-1.5">
            {visibleChips.map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => pickHabit(h.id)}
                className={cn(
                  "flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm",
                  d.habitId === h.id ? "border-foreground bg-accent font-medium" : "hover:bg-accent",
                )}
              >
                <span className="size-2 rounded-full" style={{ backgroundColor: h.color }} />
                {h.name}
              </button>
            ))}
            {hasMore && (
              <button
                type="button"
                onClick={() => {
                  setSearching((v) => !v);
                  setQuery("");
                  setHighlight(0);
                }}
                aria-label="Diğer alışkanlıkları ara"
                aria-expanded={searching}
                title="Diğer alışkanlıkları ara"
                className={cn(
                  "flex items-center justify-center rounded-md border px-2.5 py-1.5 text-sm",
                  searching ? "border-foreground bg-accent" : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <MoreHorizontal className="size-4" />
              </button>
            )}
          </div>
          {searching && (
            <div className="space-y-1.5 rounded-lg border bg-muted/20 p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
                <Input
                  autoFocus
                  placeholder="Alışkanlık ara…"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setHighlight(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setHighlight((i) => (matches.length ? Math.min(matches.length - 1, i + 1) : 0));
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setHighlight((i) => Math.max(0, i - 1));
                    } else if (e.key === "Enter") {
                      e.preventDefault();
                      const hit = matches[highlight] ?? matches[0];
                      if (hit) pickHabit(hit.id);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      setSearching(false);
                      setQuery("");
                    }
                  }}
                  className="h-9 bg-background pr-8 pl-8"
                />
                <button
                  type="button"
                  onClick={() => {
                    setSearching(false);
                    setQuery("");
                  }}
                  aria-label="Aramayı kapat"
                  className="absolute top-2 right-2 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <X className="size-4" />
                </button>
              </div>
              <div className="max-h-44 space-y-0.5 overflow-y-auto">
                {matches.map((h, idx) => (
                  <button
                    key={h.id}
                    type="button"
                    onMouseEnter={() => setHighlight(idx)}
                    onClick={() => pickHabit(h.id)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm",
                      idx === highlight ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                    )}
                  >
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: h.color }} />
                    <span className="flex-1 truncate">{h.name}</span>
                    {d.habitId === h.id && <Check className="size-3.5 text-muted-foreground" />}
                  </button>
                ))}
                {matches.length === 0 && (
                  <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                    <span>Eşleşen alışkanlık yok.</span>
                    {query.trim() && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-xs"
                        onClick={() => {
                          setNewHabitName(query.trim());
                          setSearching(false);
                          setQuery("");
                          setAdding(true);
                        }}
                      >
                        <Plus className="size-3" /> &ldquo;{query.trim()}&rdquo; ekle
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
          {adding ? (
            <NewHabit
              kind={kind}
              initialName={newHabitName}
              onCancel={
                active.length
                  ? () => {
                      setAdding(false);
                      setNewHabitName("");
                    }
                  : undefined
              }
              onCreated={(h) => {
                set({ habitId: h.id });
                setAdding(false);
                setNewHabitName("");
              }}
            />
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setNewHabitName("");
                setAdding(true);
              }}
            >
              <Plus className="size-3.5" /> Yeni alışkanlık
            </Button>
          )}
        </div>
        {/* Shared fields, the same as on tasks and events (ItemFields.tsx). */}
        <div className="flex flex-wrap gap-1.5">
          <PeopleProp single ids={d.userId ? [d.userId] : []} onChange={(ids) => set({ userId: ids[0] ?? null })} />
          <WhenProp
            value={{ date: d.date, endDate: d.endDate, startTime: d.startTime, endTime: d.endTime }}
            onChange={(p) => {
              const nextDate = p.date ?? d.date;
              const nextEndDate = "endDate" in p ? (p.endDate ?? null) : d.endDate;
              const startTime = "startTime" in p ? (p.startTime ?? null) : d.startTime;
              const endTime = "endTime" in p ? (p.endTime ?? null) : d.endTime;
              const nextSp = !spManual ? spFromDuration(startTime, endTime, nextDate, nextEndDate) : d.sp;
              set({
                date: nextDate,
                endDate: nextEndDate,
                startTime,
                endTime,
                sp: nextSp,
              });
            }}
          />
          {kind === "good" && <MarkProp status={d.status} onChange={(status) => (editing ? void quickMark(status) : set({ status }))} />}
          {d.habitId != null && (
            <WorkspacePill value={state.habits.find((h) => h.id === d.habitId)?.groupId} disabled />
          )}
          {(state.habits.find((h) => h.id === d.habitId)?.counter || d.quantity > 1) && (
            <div className="inline-flex h-7 items-center gap-1 rounded-full border px-1.5 text-xs">
              <span className="px-1 text-muted-foreground">Adet</span>
              <button
                type="button"
                disabled={d.quantity <= 1}
                onClick={() => set({ quantity: Math.max(1, d.quantity - 1) })}
                className="rounded p-0.5 hover:bg-accent disabled:opacity-40"
                aria-label="Azalt"
              >
                <Minus className="size-3" />
              </button>
              <span className="min-w-4 text-center font-medium tabular-nums">{d.quantity}</span>
              <button
                type="button"
                onClick={() => set({ quantity: Math.min(999, d.quantity + 1) })}
                className="rounded p-0.5 hover:bg-accent"
                aria-label="Artır"
              >
                <Plus className="size-3" />
              </button>
            </div>
          )}
          <SpProp
            value={d.sp}
            onChange={(sp) => {
              setSpManual(true);
              set({ sp });
            }}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="habit-note">Not</Label>
          <Textarea id="habit-note" rows={2} value={d.note} onChange={(e) => set({ note: e.target.value })} placeholder={K.note} />
        </div>
      </div>
      <DialogFooter className="flex-row border-t p-4">
        {editing && (
          <Button type="button" variant="ghost" size="icon" className="mr-auto" onClick={() => void remove()} aria-label="Sil">
            <Trash2 className="size-4" />
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button type="submit" disabled={!d.habitId || !d.userId || busy}>
          Kaydet
        </Button>
      </DialogFooter>
    </form>
  );
}
