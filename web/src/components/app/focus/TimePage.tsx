import type { FocusRange, FocusSegment, FocusSession } from "@shared/types.ts";
import { Check, ChevronLeft, ChevronRight, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { addDays, fmt, longDate, shortDate, todayLocal, weekStart } from "@/lib/dates";
import { durationLabel, liveWorkMs, localClock, localDate, openFocusStart, sessionTaskIds, useNow } from "@/lib/focus";
import { useStore } from "@/lib/store";
import { BREAK_CATEGORY_LABEL, INTERRUPT_LABEL, OUTCOME_LABEL, WEEKDAY_SHORT } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { useConfirm } from "../ConfirmDialog";
import { WhenFields, type When } from "../When";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { FocusAnalysis } from "./FocusAnalysis";
import { ActivityManager, useActivities } from "./FocusBreak";
import { TaskPicker } from "./TaskPicker";

const MIN = 60_000;
const KIND_LABEL: Record<string, string> = { work: "Çalışma", break: "Ara", interruption: "Kesinti" };

function spanOf(seg: Pick<FocusSegment, "startedAt" | "endedAt">): When {
  const end = seg.endedAt ?? new Date().toISOString();
  const date = localDate(seg.startedAt);
  const endDate = localDate(end);
  return { date, endDate: endDate > date ? endDate : null, startTime: localClock(seg.startedAt), endTime: localClock(end) };
}

function WeekBars({ data, onPick }: { data: FocusRange; onPick: (d: string) => void }) {
  const max = Math.max(60 * 60_000, ...data.days.map((d) => d.workMs));
  const today = todayLocal();
  return (
    <div className="grid grid-cols-7 gap-1.5">
      {data.days.map((d, i) => (
        <button key={d.date} type="button" onClick={() => onPick(d.date)} className="group flex flex-col items-center gap-1">
          <div className="flex h-24 w-full items-end rounded-md bg-muted/50">
            <div
              className="w-full rounded-md bg-emerald-500/70 transition-colors group-hover:bg-emerald-500"
              style={{ height: `${Math.round((d.workMs / max) * 100)}%` }}
            />
          </div>
          <span className={cn("text-xs", d.date === today ? "font-semibold text-foreground" : "text-muted-foreground")}>{WEEKDAY_SHORT[i]}</span>
          <span className="text-[11px] text-muted-foreground tabular-nums">{d.workMs ? durationLabel(d.workMs) : "–"}</span>
        </button>
      ))}
    </div>
  );
}

function SegmentRow({ seg, canDelete, onSaved, names }: { seg: FocusSegment; canDelete: boolean; onSaved: () => void; names: Record<number, string> }) {
  const { state } = useStore();
  const ask = useConfirm();
  const [editing, setEditing] = useState(false);
  const [when, setWhen] = useState<When>(() => spanOf(seg));
  const [picking, setPicking] = useState(false);
  const task = seg.taskId ? state.tasks[seg.taskId] : null;
  const save = async () => {
    await api.patch(`/api/focus/segments/${seg.id}`, { date: when.date, startTime: when.startTime, endTime: when.endTime });
    setEditing(false);
    onSaved();
  };
  const remove = async () => {
    if (!(await ask({ title: "Bu dilim silinsin mi?", description: "Süresi toplamdan düşer." }))) return;
    await api.del(`/api/focus/segments/${seg.id}`);
    onSaved();
  };
  const setTask = async (taskId: number | null) => {
    await api.patch(`/api/focus/segments/${seg.id}`, { taskId });
    setPicking(false);
    onSaved();
  };
  return (
    <div className="space-y-2 rounded-md border p-2 text-sm">
      <div className="flex items-center gap-2">
        <span className="w-16 shrink-0 text-xs text-muted-foreground">{KIND_LABEL[seg.kind]}</span>
        <span className="tabular-nums">
          {localClock(seg.startedAt)}–{seg.endedAt ? localClock(seg.endedAt) : "…"}
        </span>
        {seg.kind === "work" && (
          <button type="button" className="min-w-0 flex-1 truncate text-left text-muted-foreground hover:text-foreground" onClick={() => setPicking(!picking)}>
            {task?.title ?? "görevsiz"}
          </button>
        )}
        {seg.kind === "interruption" && seg.reason && <span className="flex-1 text-muted-foreground">{INTERRUPT_LABEL[seg.reason]}</span>}
        {seg.kind === "break" && seg.breakCategory && (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            {BREAK_CATEGORY_LABEL[seg.breakCategory]}
            {seg.breakActivityId && names[seg.breakActivityId] ? `: ${names[seg.breakActivityId]}` : ""}
          </span>
        )}
        <span className="ml-auto flex shrink-0 gap-0.5">
          <Button variant="ghost" size="icon" className="size-7" onClick={() => setEditing(!editing)} aria-label="Saati düzenle">
            <Pencil className="size-3.5" />
          </Button>
          {canDelete && (
            <Button variant="ghost" size="icon" className="size-7" onClick={() => void remove()} aria-label="Dilimi sil">
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </span>
      </div>
      {picking && (
        <div className="space-y-2">
          <TaskPicker onPick={(t) => void setTask(t.id)} />
          {seg.taskId && (
            <Button size="sm" variant="ghost" onClick={() => void setTask(null)}>
              Görevi kaldır
            </Button>
          )}
        </div>
      )}
      {editing && (
        <div className="space-y-2">
          <WhenFields value={when} onChange={(p) => setWhen({ ...when, ...p })} />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Vazgeç
            </Button>
            <Button size="sm" disabled={!when.date || !when.startTime || !when.endTime} onClick={() => void save()}>
              Kaydet
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function SessionItem({ s, onChanged, names }: { s: FocusSession; onChanged: () => void; names: Record<number, string> }) {
  const { state } = useStore();
  const ask = useConfirm();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const running = s.status === "active";
  const now = useNow(30_000, running);
  const live = state.focus[s.userId];
  const work = running && live?.sessionId === s.id ? liveWorkMs(live, now) : s.workMs;
  const results = s.rounds.flatMap((r) => r.results);
  const notes = s.rounds.map((r) => r.note).filter(Boolean) as string[];
  const interruptions = s.segments.filter((x) => x.kind === "interruption");
  const round = s.rounds[0];
  const breaks = s.segments.filter((x) => x.kind === "break" && x.breakCategory);
  const breakKinds = [
    ...new Set(breaks.map((x) => (x.breakActivityId && names[x.breakActivityId] ? names[x.breakActivityId] : BREAK_CATEGORY_LABEL[x.breakCategory!]))),
  ];
  const removeSession = async () => {
    if (!(await ask({ title: "Bu kayıt silinsin mi?", description: "Oturumun bütün süreleri silinir. Bu işlem geri alınamaz." }))) return;
    await api.del(`/api/focus/sessions/${s.id}`);
    onChanged();
  };
  const saveNote = async () => {
    await api.patch(`/api/focus/rounds/${s.rounds[s.rounds.length - 1].id}`, { note: note ?? "" });
    setNote(null);
    onChanged();
  };
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-medium tabular-nums">
          {localClock(s.startedAt)}–{s.endedAt ? localClock(s.endedAt) : "şimdi"}
        </span>
        <span className="text-xs text-muted-foreground">
          {s.mode === "timed" && round?.workMin
            ? s.rounds.length > 1
              ? `Ritim · ${s.rounds.length} tur`
              : `Süreli · ${round.workMin + round.extraMin} dk`
            : "Açık uçlu"}
        </span>
        {s.status === "auto_stopped" && <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700 dark:text-amber-400">Kendiliğinden kapandı</span>}
        {running && <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs text-emerald-700 dark:text-emerald-400">Sürüyor</span>}
        {s.status === "cancelled" && (
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground" title={s.cancelReason ?? undefined}>
            İptal · {s.cancelReason}
          </span>
        )}
        <span className="ml-auto font-semibold tabular-nums">{durationLabel(work)}</span>
      </div>
      {sessionTaskIds(s).length > 0 && (
        <ul className="space-y-0.5 text-sm">
          {sessionTaskIds(s).map((id) => {
            const r = results.find((x) => x.taskId === id);
            const ms = s.segments.filter((x) => x.kind === "work" && x.taskId === id).reduce((sum, x) => sum + (Date.parse(x.endedAt ?? new Date().toISOString()) - Date.parse(x.startedAt)), 0);
            return (
              <li key={id} className="flex items-center gap-2">
                {r?.outcome === "done" ? <Check className="size-3.5 text-emerald-600" /> : <span className="size-3.5" />}
                <span className="min-w-0 flex-1 truncate">{state.tasks[id]?.title ?? "Silinmiş görev"}</span>
                {r && <span className="text-xs text-muted-foreground">{OUTCOME_LABEL[r.outcome]}</span>}
                {ms > 0 && <span className="text-xs text-muted-foreground tabular-nums">{durationLabel(ms)}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {notes.map((n, i) => (
        <p key={i} className="text-sm whitespace-pre-wrap text-muted-foreground">
          {n}
        </p>
      ))}
      {(interruptions.length > 0 || s.breakMs > 0) && (
        <p className="text-xs text-muted-foreground">
          {interruptions.length > 0 &&
            `${interruptions.length} kesinti${s.interruptionMs >= MIN ? ` · ${durationLabel(s.interruptionMs)}` : ""} (${[...new Set(interruptions.map((x) => INTERRUPT_LABEL[x.reason ?? "other"]))].join(", ")})`}
          {interruptions.length > 0 && s.breakMs >= MIN && " · "}
          {s.breakMs >= MIN && `ara ${durationLabel(s.breakMs)}`}
          {breakKinds.length > 0 && ` (${breakKinds.join(", ")})`}
        </p>
      )}
      {!running && (
        <div className="flex gap-1">
          <Button variant="ghost" size="sm" className="-ml-2 h-7 text-muted-foreground" onClick={() => setOpen(!open)}>
            <Pencil className="size-3.5" /> {open ? "Kapat" : "Düzenle"}
          </Button>
        </div>
      )}
      {open && (
        <div className="space-y-2 border-t pt-2">
          {s.segments.map((seg) => (
            <SegmentRow key={`${seg.id}-${seg.startedAt}-${seg.endedAt}`} seg={seg} canDelete={s.segments.length > 1} onSaved={onChanged} names={names} />
          ))}
          {note === null ? (
            <Button variant="ghost" size="sm" className="-ml-2 h-7" onClick={() => setNote(notes.join("\n"))}>
              Notu düzenle
            </Button>
          ) : (
            <div className="space-y-2">
              <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="ghost" onClick={() => setNote(null)}>
                  Vazgeç
                </Button>
                <Button size="sm" onClick={() => void saveNote()}>
                  Kaydet
                </Button>
              </div>
            </div>
          )}
          <Button variant="ghost" size="sm" className="-ml-2 h-7 text-destructive" onClick={() => void removeSession()}>
            <Trash2 className="size-3.5" /> Kaydı sil
          </Button>
        </div>
      )}
    </div>
  );
}

function ManualDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { state } = useStore();
  const [when, setWhen] = useState<When>({ date: todayLocal(), endDate: null, startTime: null, endTime: null });
  const [taskId, setTaskId] = useState<number | null>(null);
  const [picking, setPicking] = useState(false);
  const [note, setNote] = useState("");
  const save = async () => {
    await api.post("/api/focus/sessions", { date: when.date, startTime: when.startTime, endTime: when.endTime, taskId, note: note.trim() || undefined });
    onSaved();
    onClose();
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>Çalışma süresi ekle</DialogTitle>
        <DialogDescription>Sayaç açmayı unuttuğun bir çalışmayı sonradan ekle.</DialogDescription>
      </DialogHeader>
      <div className="min-w-0 space-y-3">
        <WhenFields value={when} onChange={(p) => setWhen({ ...when, ...p })} />
        <div className="space-y-2">
          {taskId ? (
            <div className="flex items-center gap-2 text-sm">
              <span className="flex-1 truncate">{state.tasks[taskId]?.title}</span>
              <Button size="sm" variant="ghost" onClick={() => setTaskId(null)}>
                Kaldır
              </Button>
            </div>
          ) : picking ? (
            <TaskPicker
              onPick={(t) => {
                setTaskId(t.id);
                setPicking(false);
              }}
            />
          ) : (
            <Button variant="ghost" size="sm" className="-ml-2" onClick={() => setPicking(true)}>
              <Plus className="size-4" /> Görev seç (isteğe bağlı)
            </Button>
          )}
        </div>
        <Input placeholder="Not (isteğe bağlı)" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button disabled={!when.date || !when.startTime || !when.endTime} onClick={() => void save()}>
          Ekle
        </Button>
      </DialogFooter>
    </>
  );
}

function CheckSetting() {
  const [value, setValue] = useState("");
  useEffect(() => {
    void api.get<{ checkMin: number }>("/api/focus/prefs").then((p) => setValue(String(p.checkMin)));
  }, []);
  const save = async () => {
    const n = Math.round(Number(value));
    if (!Number.isInteger(n) || n < 30 || n > 480) return;
    await api.patch("/api/focus/prefs", { checkMin: n });
  };
  return (
    <label className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
      Açık uçlu oturumda ilk "Hâlâ çalışıyor musun?" sorusu
      <Input type="number" min={30} max={480} value={value} onChange={(e) => setValue(e.target.value)} onBlur={() => void save()} className="h-8 w-20" />
      dk sonra, sonra saatte bir.
    </label>
  );
}

function Records() {
  const { state } = useStore();
  const [week, setWeek] = useState(() => weekStart(todayLocal()));
  const [data, setData] = useState<FocusRange | null>(null);
  const [manual, setManual] = useState(false);
  const [activities] = useActivities();
  const names = useMemo(() => Object.fromEntries(activities.map((a) => [a.id, a.name])), [activities]);
  const version = state.versions["focus.changed"] ?? 0;
  const live = state.me ? state.focus[state.me.id] : undefined;

  const load = useCallback(() => {
    void api.get<FocusRange>(`/api/focus/range?from=${week}&to=${addDays(week, 6)}`).then(setData);
  }, [week]);
  useEffect(load, [load, version]);

  const byDay = useMemo(() => {
    const m = new Map<string, FocusSession[]>();
    for (const s of data?.sessions ?? []) {
      const d = localDate(s.startedAt);
      m.set(d, [...(m.get(d) ?? []), s]);
    }
    return m;
  }, [data]);

  const total = data?.days.reduce((s, d) => s + d.workMs, 0) ?? 0;
  const today = todayLocal();
  const days = (data?.days ?? []).map((d) => d.date).filter((d) => byDay.has(d) || d === today).reverse();
  const scrollTo = (d: string) => document.getElementById(`gun-${d}`)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        {!live && (
          <Button onClick={() => openFocusStart()}>
            <Play className="size-4" /> Odak başlat
          </Button>
        )}
        <Button variant="outline" onClick={() => setManual(true)}>
          <Plus className="size-4" /> Elle ekle
        </Button>
      </div>

      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" className="size-8" onClick={() => setWeek(addDays(week, -7))} aria-label="Önceki hafta">
            <ChevronLeft className="size-4" />
          </Button>
          <span className="text-sm font-medium">
            {shortDate(week)} – {shortDate(addDays(week, 6))}
          </span>
          <Button variant="ghost" size="icon" className="size-8" onClick={() => setWeek(addDays(week, 7))} aria-label="Sonraki hafta">
            <ChevronRight className="size-4" />
          </Button>
          {week !== weekStart(today) && (
            <Button variant="ghost" size="sm" onClick={() => setWeek(weekStart(today))}>
              Bu hafta
            </Button>
          )}
          <span className="ml-auto text-sm">
            Toplam <b className="tabular-nums">{durationLabel(total)}</b>
          </span>
        </div>
        {data && <WeekBars data={data} onPick={scrollTo} />}
      </section>

      <section className="space-y-5">
        {data && days.length === 0 && <p className="text-sm text-muted-foreground">Bu hafta kayıt yok.</p>}
        {days.map((d) => {
          const t = data!.days.find((x) => x.date === d)!;
          const list = byDay.get(d) ?? [];
          return (
            <div key={d} id={`gun-${d}`} className="scroll-mt-16 space-y-2">
              <div className="flex items-baseline gap-2">
                <h2 className="font-semibold">{d === today ? "Bugün" : longDate(d)}</h2>
                {d === today && <span className="text-xs text-muted-foreground">{fmt(d, "d MMMM EEEE")}</span>}
                <span className="ml-auto text-sm tabular-nums">{durationLabel(t.workMs)}</span>
              </div>
              {(t.breakMs >= MIN || t.interruptionMs >= MIN) && (
                <p className="-mt-1 text-right text-xs text-muted-foreground">
                  {t.breakMs >= MIN && `ara ${durationLabel(t.breakMs)}`}
                  {t.breakMs >= MIN && t.interruptionMs >= MIN && " · "}
                  {t.interruptionMs >= MIN && `kesinti ${durationLabel(t.interruptionMs)}`}
                </p>
              )}
              {list.length === 0 && <p className="text-sm text-muted-foreground">Henüz kayıt yok.</p>}
              {list.map((s) => (
                <SessionItem key={s.id} s={s} onChanged={load} names={names} />
              ))}
            </div>
          );
        })}
      </section>

      <section className="space-y-3 border-t pt-5">
        <div>
          <h2 className="font-semibold">Ara önerilerim</h2>
          <p className="text-sm text-muted-foreground">Kendi ara türlerin. Aradan dönerken seçersin; bir alışkanlığa bağlıysa oraya da yazılır.</p>
        </div>
        <ActivityManager />
        <CheckSetting />
      </section>

      <Dialog open={manual} onOpenChange={setManual}>
        <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-lg" onOpenAutoFocus={(e) => e.preventDefault()}>
          {manual && <ManualDialog onClose={() => setManual(false)} onSaved={load} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function TimePage() {
  const [tab, setTab] = useState(() => {
    try {
      return localStorage.getItem("la.timeTab") ?? "records";
    } catch {
      return "records";
    }
  });
  const change = (t: string) => {
    setTab(t);
    try {
      localStorage.setItem("la.timeTab", t);
    } catch {}
  };
  return (
    <Tabs value={tab} onValueChange={change} className="mx-auto max-w-4xl">
      <TabsList className="mx-auto">
        <TabsTrigger value="records">Kayıtlar</TabsTrigger>
        <TabsTrigger value="analysis">Analiz</TabsTrigger>
      </TabsList>
      <TabsContent value="records" className="pt-2">
        <Records />
      </TabsContent>
      <TabsContent value="analysis" className="pt-2">
        <FocusAnalysis />
      </TabsContent>
    </Tabs>
  );
}
