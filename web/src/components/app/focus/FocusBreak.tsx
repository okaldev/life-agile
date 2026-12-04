import type { BreakActivity, BreakCategory, FocusPlanRound, FocusSession } from "@shared/types.ts";
import { Archive, Link2, Plus, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { durationLabel, localClock, planLabel } from "@/lib/focus";
import { useStore } from "@/lib/store";
import { BREAK_CATEGORY_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";

const CATEGORIES = Object.keys(BREAK_CATEGORY_LABEL) as BreakCategory[];

export function useActivities(): [BreakActivity[], () => void] {
  const { state } = useStore();
  const [list, setList] = useState<BreakActivity[]>([]);
  const version = state.versions["focus.changed"] ?? 0;
  const load = useCallback(() => void api.get<BreakActivity[]>("/api/focus/activities").then(setList), []);
  useEffect(load, [load, version]);
  return [list, load];
}

export function suggestions(list: BreakActivity[], n = 3): BreakActivity[] {
  return list
    .filter((a) => !a.archived)
    .sort((a, b) => (b.lastUsedAt ?? "").localeCompare(a.lastUsedAt ?? ""))
    .slice(0, n);
}

const num = (s: string, min: number, max: number) => {
  const n = Math.round(Number(s));
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
};

const QUICK: FocusPlanRound[][] = [
  [
    { workMin: 25, breakMin: 5 },
    { workMin: 25, breakMin: 5 },
    { workMin: 25, breakMin: 5 },
    { workMin: 25, breakMin: null },
  ],
  [
    { workMin: 50, breakMin: 10 },
    { workMin: 50, breakMin: 10 },
    { workMin: 50, breakMin: null },
  ],
  [{ workMin: 90, breakMin: null }],
];

export function RhythmEditor({
  rounds,
  onChange,
  fixed = 0,
  showQuick = true,
}: {
  rounds: FocusPlanRound[];
  onChange: (r: FocusPlanRound[]) => void;
  fixed?: number;
  showQuick?: boolean;
}) {
  const [recent, setRecent] = useState<FocusPlanRound[][]>([]);
  const [count, setCount] = useState("3");
  const [work, setWork] = useState("50");
  const [brk, setBrk] = useState("10");
  useEffect(() => {
    if (showQuick) void api.get<FocusPlanRound[][]>("/api/focus/recent-plans").then(setRecent);
  }, [showQuick]);
  const chips = [...recent, ...QUICK.filter((q) => !recent.some((r) => JSON.stringify(r) === JSON.stringify(q)))].slice(0, 6);
  const set = (i: number, patch: Partial<FocusPlanRound>) => onChange(rounds.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => {
    const next = rounds.filter((_, j) => j !== i);
    if (next.length) next[next.length - 1] = { ...next[next.length - 1], breakMin: null };
    onChange(next);
  };
  const add = () => {
    const last = rounds[rounds.length - 1] ?? { workMin: 50, breakMin: null };
    const prev = rounds.slice(0, -1);
    onChange([...prev, { ...last, breakMin: last.breakMin ?? 10 }, { workMin: last.workMin, breakMin: null }]);
  };
  const build = () => {
    const c = num(count, 1, 12);
    const w = num(work, 1, 600);
    const b = num(brk, 1, 240);
    if (!c || !w || !b) return;
    onChange(Array.from({ length: c }, (_, i) => ({ workMin: w, breakMin: i === c - 1 ? null : b })));
  };
  return (
    <div className="space-y-3">
      {showQuick && (
        <div className="flex flex-wrap gap-1.5">
          {chips.map((p) => (
            <Button key={JSON.stringify(p)} type="button" size="sm" variant={JSON.stringify(p) === JSON.stringify(rounds) ? "default" : "outline"} onClick={() => onChange(p)}>
              {planLabel(p)}
            </Button>
          ))}
        </div>
      )}
      <div className="space-y-1.5">
        {rounds.map((r, i) => (
          <div key={i} className={cn("flex flex-wrap items-center gap-1.5 text-sm", i < fixed && "opacity-60")}>
            <span className="w-12 shrink-0 text-muted-foreground">Tur {i + 1}</span>
            <Input
              type="number"
              min={1}
              max={600}
              disabled={i < fixed}
              value={r.workMin}
              onChange={(e) => set(i, { workMin: Number(e.target.value) })}
              className="h-8 w-16"
              aria-label={`Tur ${i + 1} çalışma`}
            />
            <span className="text-muted-foreground">dk çalış</span>
            {i < rounds.length - 1 ? (
              <>
                <Input
                  type="number"
                  min={1}
                  max={240}
                  disabled={i < fixed - 1}
                  value={r.breakMin ?? ""}
                  onChange={(e) => set(i, { breakMin: Number(e.target.value) })}
                  className="h-8 w-16"
                  aria-label={`Tur ${i + 1} ara`}
                />
                <span className="text-muted-foreground">dk ara</span>
              </>
            ) : null}
            {i >= fixed && rounds.length > 1 && (
              <button type="button" className="ml-auto rounded p-1 text-muted-foreground hover:bg-accent" onClick={() => remove(i)} aria-label="Turu sil">
                <X className="size-3.5" />
              </button>
            )}
          </div>
        ))}
        <Button type="button" variant="ghost" size="sm" className="-ml-2" onClick={add} disabled={rounds.length >= 12}>
          <Plus className="size-4" /> Tur ekle
        </Button>
      </div>
      {showQuick && (
        <div className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          <Input type="number" min={1} max={12} value={count} onChange={(e) => setCount(e.target.value)} className="h-8 w-14" aria-label="Tur sayısı" />
          tur ×
          <Input type="number" min={1} max={600} value={work} onChange={(e) => setWork(e.target.value)} className="h-8 w-16" aria-label="Çalışma" />
          /
          <Input type="number" min={1} max={240} value={brk} onChange={(e) => setBrk(e.target.value)} className="h-8 w-16" aria-label="Ara" />
          dk
          <Button type="button" size="sm" variant="outline" onClick={build}>
            Uygula
          </Button>
        </div>
      )}
    </div>
  );
}

export function validRounds(rounds: FocusPlanRound[]): boolean {
  return (
    rounds.length > 0 &&
    rounds.every(
      (r, i) =>
        Number.isInteger(r.workMin) &&
        r.workMin >= 1 &&
        r.workMin <= 600 &&
        (i === rounds.length - 1 || (Number.isInteger(r.breakMin) && r.breakMin! >= 1 && r.breakMin! <= 240)),
    )
  );
}

function CategoryGrid({ value, onChange }: { value: BreakCategory | ""; onChange: (c: BreakCategory) => void }) {
  return (
    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
      {CATEGORIES.map((c) => (
        <Button key={c} type="button" size="sm" variant={value === c ? "default" : "outline"} onClick={() => onChange(c)}>
          {BREAK_CATEGORY_LABEL[c]}
        </Button>
      ))}
    </div>
  );
}

function ActivityAdd({ category, onAdded }: { category: BreakCategory; onAdded: (a: BreakActivity) => void }) {
  const { state } = useStore();
  const [name, setName] = useState("");
  const [habitId, setHabitId] = useState("");
  const habits = state.habits.filter((h) => !h.archived);
  const add = async () => {
    const a = await api.post<BreakActivity>("/api/focus/activities", { category, name: name.trim(), habitId: habitId ? Number(habitId) : null });
    setName("");
    setHabitId("");
    onAdded(a);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Input placeholder={`Yeni: ${BREAK_CATEGORY_LABEL[category].toLowerCase()} türü`} value={name} onChange={(e) => setName(e.target.value)} className="h-8 min-w-0 flex-1" />
      {habits.length > 0 && (
        <select
          value={habitId}
          onChange={(e) => setHabitId(e.target.value)}
          className="h-8 rounded-md border bg-background px-2 text-sm"
          aria-label="Alışkanlığa bağla"
        >
          <option value="">Alışkanlık yok</option>
          {habits.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
            </option>
          ))}
        </select>
      )}
      <Button type="button" size="sm" variant="outline" disabled={!name.trim()} onClick={() => void add()}>
        Ekle
      </Button>
    </div>
  );
}

async function logHabit(a: BreakActivity, start: string, end: string, today: string, note: string) {
  if (!a.habitId) return;
  try {
    await api.post("/api/habit-logs", { habitId: a.habitId, date: today, startTime: localClock(start), endTime: localClock(end), note });
    toast.success("Alışkanlığa da yazıldı");
  } catch {
    toast.error("Alışkanlık kaydı eklenemedi");
  }
}

export function NextDialog({ onClose }: { onClose: () => void }) {
  const { state } = useStore();
  const [session, setSession] = useState<FocusSession | null>(null);
  const [list, reload] = useActivities();
  const [category, setCategory] = useState<BreakCategory | "">("");
  const [activityId, setActivityId] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const live = state.me ? state.focus[state.me.id] : undefined;
  useEffect(() => {
    void api.get<FocusSession | null>("/api/focus/current").then(setSession);
  }, []);
  const open = session?.segments.find((s) => s.endedAt === null && s.kind === "break");
  const mine = list.filter((a) => !a.archived && a.category === category);
  const hasNext = !!live && live.roundIdx < live.roundCount - 1;
  const go = async (finish: boolean) => {
    if (!category) return;
    setBusy(true);
    try {
      const payload = { breakCategory: category, breakActivityId: activityId, note: note.trim() || undefined };
      await api.post(finish ? "/api/focus/current/finish" : "/api/focus/current/next", payload);
      const a = list.find((x) => x.id === activityId);
      if (a && open) await logHabit(a, open.startedAt, new Date().toISOString(), state.today, note.trim());
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Arada ne yaptın?</DialogTitle>
        <DialogDescription>
          {open ? `${durationLabel(Date.now() - Date.parse(open.startedAt))} ara verdin. ` : ""}
          Sonraki tura geçmeden önce seç.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <CategoryGrid
          value={category}
          onChange={(c) => {
            setCategory(c);
            setActivityId(null);
          }}
        />
        {category && (
          <div className="space-y-2">
            {mine.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {mine.map((a) => (
                  <Button key={a.id} type="button" size="sm" variant={activityId === a.id ? "default" : "outline"} onClick={() => setActivityId(activityId === a.id ? null : a.id)}>
                    {a.name}
                    {a.habitId && <Link2 className="size-3" />}
                  </Button>
                ))}
              </div>
            )}
            <ActivityAdd
              category={category}
              onAdded={(a) => {
                reload();
                setActivityId(a.id);
              }}
            />
          </div>
        )}
        <Input placeholder="Not (isteğe bağlı)" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <DialogFooter className="flex-wrap gap-2">
        <Button variant="outline" disabled={!category || busy} onClick={() => void go(true)}>
          Oturumu bitir
        </Button>
        <Button disabled={!category || busy} onClick={() => void go(false)}>
          {hasNext ? `Tur ${live!.roundIdx + 2}'ye başla` : "Yeni tura başla"}
        </Button>
      </DialogFooter>
    </>
  );
}

export function PlanDialog({ onClose }: { onClose: () => void }) {
  const [session, setSession] = useState<FocusSession | null>(null);
  const [rounds, setRounds] = useState<FocusPlanRound[]>([]);
  const [fixed, setFixed] = useState(0);
  useEffect(() => {
    void api.get<FocusSession | null>("/api/focus/current").then((s) => {
      if (!s) return;
      setSession(s);
      const last = s.segments[s.segments.length - 1];
      const cur = s.rounds.find((r) => r.id === last?.roundId) ?? s.rounds[0];
      setFixed(cur.idx + 1);
      setRounds(s.rounds.map((r) => ({ workMin: r.workMin ?? 0, breakMin: r.breakMin })));
    });
  }, []);
  if (!session) return <p className="p-2 text-sm text-muted-foreground">Yükleniyor…</p>;
  const save = async () => {
    const cur = rounds[fixed - 1];
    const later = rounds.slice(fixed);
    await api.put("/api/focus/current/plan", { breakMin: later.length ? (cur.breakMin ?? 10) : cur.breakMin, rounds: later });
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Ritmi düzenle</DialogTitle>
        <DialogDescription>Geçmiş turlar değişmez. Bu turun arasını ve sonraki turları değiştirebilirsin.</DialogDescription>
      </DialogHeader>
      <RhythmEditor rounds={rounds} onChange={setRounds} fixed={fixed} showQuick={false} />
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button disabled={!validRounds(rounds.slice(fixed - 1).map((r, i, a) => (i === a.length - 1 ? r : { ...r, breakMin: r.breakMin ?? 10 })))} onClick={() => void save()}>
          Kaydet
        </Button>
      </DialogFooter>
    </>
  );
}

const REMIND = [10, 15, 30, 45, 60, 90];

export function RemindDialog({ onClose }: { onClose: () => void }) {
  const [session, setSession] = useState<FocusSession | null>(null);
  const [minutes, setMinutes] = useState("30");
  const [note, setNote] = useState("");
  const load = () => void api.get<FocusSession | null>("/api/focus/current").then(setSession);
  useEffect(load, []);
  const m = num(minutes, 1, 720);
  const add = async () => {
    await api.post("/api/focus/current/reminders", { minutes: m, note: note.trim() || undefined });
    toast.success(`${localClock(new Date(Date.now() + m! * 60_000).toISOString())} için hatırlatma kuruldu`);
    onClose();
  };
  const pending = session?.reminders.filter((r) => !r.sentAt) ?? [];
  return (
    <>
      <DialogHeader>
        <DialogTitle>Beni uyar</DialogTitle>
        <DialogDescription>Bildirim gelir. Oturum bitince kalan hatırlatmalar silinir.</DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {REMIND.map((r) => (
            <Button key={r} type="button" size="sm" variant={m === r ? "default" : "outline"} onClick={() => setMinutes(String(r))}>
              {r} dk
            </Button>
          ))}
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">
          <Input type="number" min={1} max={720} value={minutes} onChange={(e) => setMinutes(e.target.value)} className="h-8 w-20" />
          dk sonra{m ? ` (${localClock(new Date(Date.now() + m * 60_000).toISOString())})` : ""}
        </label>
        <Input placeholder="Ne için? (isteğe bağlı)" value={note} onChange={(e) => setNote(e.target.value)} />
        {pending.length > 0 && (
          <div className="space-y-1">
            {pending.map((r) => (
              <div key={r.id} className="flex items-center gap-2 text-sm">
                <span className="font-medium">{localClock(r.remindAt)}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.note}</span>
                <button
                  type="button"
                  className="rounded p-1 text-muted-foreground hover:bg-accent"
                  aria-label="Hatırlatmayı sil"
                  onClick={() => void api.del(`/api/focus/reminders/${r.id}`).then(load)}
                >
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Kapat
        </Button>
        <Button disabled={!m} onClick={() => void add()}>
          Kur
        </Button>
      </DialogFooter>
    </>
  );
}

export interface Stopped {
  session: FocusSession;
  limitAt: string | null;
}

export function StoppedDialog({ stopped, onClose }: { stopped: Stopped; onClose: () => void }) {
  const { session, limitAt } = stopped;
  const [pick, setPick] = useState<number>(0);
  const [note, setNote] = useState("");
  const base = Date.parse(session.endedAt ?? session.startedAt);
  const limit = limitAt ? Date.parse(limitAt) : base;
  const options = [0, 15, 30, 45, 60, 90, 120].filter((m) => base + m * 60_000 <= limit);
  if (limit > base && !options.includes(Math.round((limit - base) / 60_000))) options.push(Math.round((limit - base) / 60_000));
  const save = async () => {
    await api.post(`/api/focus/sessions/${session.id}/resolve`, {
      endedAt: new Date(base + pick * 60_000).toISOString(),
      note: note.trim() || undefined,
    });
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Oturum kendiliğinden kapandı</DialogTitle>
        <DialogDescription>
          {localClock(session.startedAt)} başlayan oturumun son onayı {localClock(new Date(base).toISOString())}. Ne zaman bitirdin?
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {options.map((m) => (
            <Button key={m} type="button" size="sm" variant={pick === m ? "default" : "outline"} onClick={() => setPick(m)}>
              {localClock(new Date(base + m * 60_000).toISOString())}
            </Button>
          ))}
        </div>
        <Input placeholder="Ne yaptın? (isteğe bağlı)" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <DialogFooter>
        <Button onClick={() => void save()}>Kaydet</Button>
      </DialogFooter>
    </>
  );
}

export function ActivityManager() {
  const { state } = useStore();
  const [list, reload] = useActivities();
  const [category, setCategory] = useState<BreakCategory>("move");
  const habits = state.habits;
  const active = list.filter((a) => !a.archived);
  const remove = async (a: BreakActivity) => {
    await api.del(`/api/focus/activities/${a.id}`);
    reload();
  };
  return (
    <div className="space-y-3">
      <div className="space-y-2">
        {CATEGORIES.map((c) => {
          const items = active.filter((a) => a.category === c);
          if (!items.length) return null;
          return (
            <div key={c} className="flex flex-wrap items-center gap-1.5 text-sm">
              <span className="w-28 shrink-0 text-muted-foreground">{BREAK_CATEGORY_LABEL[c]}</span>
              {items.map((a) => (
                <span key={a.id} className="inline-flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5">
                  {a.name}
                  {a.habitId && (
                    <span className="inline-flex items-center gap-0.5 text-xs text-muted-foreground" title="Alışkanlığa bağlı">
                      <Link2 className="size-3" />
                      {habits.find((h) => h.id === a.habitId)?.name}
                    </span>
                  )}
                  <button type="button" className="rounded-full p-0.5 text-muted-foreground hover:bg-accent" onClick={() => void remove(a)} aria-label="Kaldır">
                    {a.lastUsedAt ? <Archive className="size-3.5" /> : <X className="size-3.5" />}
                  </button>
                </span>
              ))}
            </div>
          );
        })}
        {active.length === 0 && <p className="text-sm text-muted-foreground">Henüz kendi ara türün yok. Aşağıdan ekleyebilir ya da aradan dönerken ekleyebilirsin.</p>}
      </div>
      <div className="space-y-2 rounded-md border p-2.5">
        <select value={category} onChange={(e) => setCategory(e.target.value as BreakCategory)} className="h-8 rounded-md border bg-background px-2 text-sm" aria-label="Kategori">
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {BREAK_CATEGORY_LABEL[c]}
            </option>
          ))}
        </select>
        <ActivityAdd category={category} onAdded={() => reload()} />
      </div>
    </div>
  );
}
