// "Günü planla" and "Günü değerlendir" wizards (openwiki/today.md). Step by step: the day, tasks, good habits, then
// times (plan) or bad habits (reflect), and a summary. Every step saves at once; the wizard only guides.
import { DndContext } from "@dnd-kit/core";
import type { BadHabit, HabitLog, Task } from "@shared/types.ts";
import { CalendarPlus, Check, CircleCheck, MoonStar, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { addDays, longDate } from "@/lib/dates";
import { itemTitle, useDayData, type DayData, type DayItem } from "@/lib/day";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { CategoryDot, fmtSp, SpBadge } from "../common";
import { TimeProp } from "../ItemFields";
import { TimeRangeFields } from "../When";
import { DragCard, Marks, TimeView, timeText, useDayDnd } from "./DayTimeline";

export type WizardMode = "plan" | "reflect";

/** After 18:00 "plan" means tomorrow. */
export const isEvening = () => new Date().getHours() >= 18;

const PLAN_STEPS = ["Gün", "Görevler", "İyi alışkanlıklar", "Yerleştir", "Bitti"];
const REFLECT_STEPS = ["Gün", "Görevler", "İyi alışkanlıklar", "Kötü alışkanlıklar", "Özet"];

type Times = { startTime: string | null; endTime: string | null };

/** Optional time range (ruler) with a save button (used for "yaptım" logs). */
function TimesRow({ onSave, onCancel, saveText }: { onSave: (t?: Times) => void; onCancel: () => void; saveText: string }) {
  const [start, setStart] = useState<string | null>(null);
  const [end, setEnd] = useState<string | null>(null);
  return (
    <div className="space-y-2 pt-2">
      <TimeRangeFields
        startTime={start}
        endTime={end}
        onChange={(s, e) => {
          setStart(s);
          setEnd(e);
        }}
      />
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" className="h-7" onClick={onCancel}>
          Vazgeç
        </Button>
        <Button type="button" size="sm" className="h-7" onClick={() => onSave(start ? { startTime: start, endTime: end } : undefined)}>
          {start ? saveText : `${saveText} (saatsiz)`}
        </Button>
      </div>
    </div>
  );
}

/** Quick add of a new task on the day: in the sprint of that day; done at once in the reflect wizard. */
function QuickAdd({ date, done, placeholder }: { date: string; done: boolean; placeholder: string }) {
  const { state } = useStore();
  const [title, setTitle] = useState("");
  const [sp, setSp] = useState("");
  const [busy, setBusy] = useState(false);
  const sprint = [state.activeSprint, state.plannedSprint].find((s) => s && date >= s.startDate && date <= s.endDate) ?? state.activeSprint;
  const add = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    try {
      const task = await api.post<Task>("/api/tasks", {
        title: title.trim(),
        assigneeIds: state.me ? [state.me.id] : [],
        ...(sprint ? { sprintId: sprint.id } : {}),
        ...(sp ? { sp: Number(sp) } : {}),
        ...(done ? { status: "done" } : {}),
        date,
      });
      if (done && task.blocks[0]) await api.patch(`/api/blocks/${task.blocks[0].id}`, { status: "done" });
      setTitle("");
      setSp("");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex gap-1.5">
      <Input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        placeholder={placeholder}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void add();
          }
        }}
      />
      <Input className="w-16" inputMode="decimal" value={sp} onChange={(e) => setSp(e.target.value.replace(/[^0-9.]/g, ""))} placeholder="SP" aria-label="SP" />
      <Button type="button" disabled={!title.trim() || busy} onClick={() => void add()}>
        <Plus className="size-4" /> Ekle
      </Button>
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <div>
        <h3 className="text-sm font-medium">{title}</h3>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

const rowCls = "flex items-center gap-2 rounded-lg border bg-card px-2.5 py-2 text-sm";

/** Tasks step of the plan wizard: parts already on the day, and sprint tasks to add. */
function PlanTasks({ date, day }: { date: string; day: DayData }) {
  const { state } = useStore();
  const parts = day.items.filter((i) => i.kind === "part" || i.kind === "event");
  return (
    <div className="space-y-5">
      <Section title={`O gün (${parts.length})`} hint="Bu güne konmuş görevler ve etkinlikler.">
        {parts.length === 0 && <p className="text-sm text-muted-foreground">Henüz bir şey yok.</p>}
        {parts.map((it) => (
          <div key={it.key} className={rowCls}>
            <Check className="size-4 shrink-0 text-emerald-600" />
            {it.kind === "part" && <CategoryDot category={state.categories.find((c) => c.id === it.task.categoryId)} />}
            <span className="min-w-0 flex-1 truncate">{itemTitle(it)}</span>
            {it.kind === "part" && !it.block.endDate ? (
              <TimeProp
                startTime={it.start}
                endTime={it.end}
                onChange={(startTime, endTime) => void api.patch(`/api/blocks/${it.block.id}`, { date, startTime, endTime })}
              />
            ) : (
              <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{timeText(it.start, it.end)}</span>
            )}
            {it.kind === "part" && <SpBadge sp={it.task.sp} />}
            {it.kind === "part" && it.status === "planned" && !it.block.endDate && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-7"
                title="Bu günden çıkar"
                aria-label="Bu günden çıkar"
                onClick={() => void api.del(`/api/blocks/${it.block.id}`)}
              >
                <X className="size-4" />
              </Button>
            )}
          </div>
        ))}
      </Section>
      <Section title="Sprintten ekle" hint="Açık görevler. Önce öncelik ve son tarih. Eklenen görev o güne saatsiz konur.">
        {day.candidates.length === 0 && <p className="text-sm text-muted-foreground">Eklenecek açık görev yok.</p>}
        <div className="max-h-64 space-y-1.5 overflow-y-auto">
          {day.candidates.map((t) => (
            <button key={t.id} type="button" onClick={() => void day.takeTask(t)} className={cn(rowCls, "w-full text-left hover:bg-accent/40")}>
              <span className="flex size-4 shrink-0 items-center justify-center rounded border" />
              <CategoryDot category={state.categories.find((c) => c.id === t.categoryId)} />
              <span className="min-w-0 flex-1 truncate">{t.title}</span>
              {t.dueDate && t.dueDate <= date && <span className="shrink-0 text-xs font-medium text-red-500">son tarih</span>}
              <SpBadge sp={t.sp} />
            </button>
          ))}
        </div>
      </Section>
      <Section title="Yeni görev" hint="Sprintte yeni bir iş açar ve o güne koyar.">
        <QuickAdd date={date} done={false} placeholder="Yapmak istediğin yeni bir iş" />
      </Section>
    </div>
  );
}

/** Good habits step: planned or done logs of the day, and habits to plan (plan) or log as done (reflect). */
function GoodHabits({ day, mode }: { day: DayData; mode: WizardMode }) {
  const { state } = useStore();
  const [open, setOpen] = useState<number | null>(null);
  const mine = day.items.filter((i) => i.kind === "habit" && i.habit.kind === "good" && i.log.userId === state.me?.id);
  return (
    <div className="space-y-5">
      <Section
        title={mode === "plan" ? "Planlı alışkanlıklar" : "Planladıkların"}
        hint={mode === "plan" ? "Saatlerini buradan ya da sonraki adımda ayarlayabilirsin." : "Yaptın mı? ✓ yapıldı, ✕ yapılmadı."}
      >
        {mine.length === 0 && <p className="text-sm text-muted-foreground">Bu gün için alışkanlık yok.</p>}
        {mine.map(
          (it) =>
            it.kind === "habit" && (
              <div key={it.key} className={rowCls}>
                <CircleCheck className="size-4 shrink-0" style={{ color: it.habit.color }} />
                <span className={cn("min-w-0 flex-1 truncate", it.status === "missed" && "line-through")}>{it.habit.name}</span>
                {mode === "plan" ? (
                  <TimeProp
                    startTime={it.start}
                    endTime={it.end}
                    onChange={(startTime, endTime) => day.moveHabit(it.log, { startTime, endTime })}
                  />
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{timeText(it.start, it.end)}</span>
                )}
                {mode === "reflect" ? (
                  <Marks status={it.status} onChange={(s) => day.mark(it, s)} />
                ) : (
                  <Button type="button" size="icon" variant="ghost" className="size-7" aria-label="Kaldır" onClick={() => void day.deleteLog(it.log)}>
                    <X className="size-4" />
                  </Button>
                )}
              </div>
            ),
        )}
      </Section>
      <Section
        title={mode === "plan" ? "Eklemek istediklerin" : "Planlamadan yaptıkların"}
        hint={mode === "plan" ? "Bir alışkanlığa dokun: o güne planlanır." : "Yaptıysan \"Yaptım\" de; saat isteğe bağlı."}
      >
        {day.habitsToAdd.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {state.habits.some((h) => h.kind === "good") ? "Hepsi eklendi." : "Henüz iyi alışkanlık yok. Tekrarlayanlar → İyi alışkanlıklar'dan ekleyebilirsin."}
          </p>
        )}
        {day.habitsToAdd.map((h) => (
          <div key={h.id} className="rounded-lg border bg-card px-2.5 py-2">
            <div className="flex items-center gap-2 text-sm">
              <CircleCheck className="size-4 shrink-0" style={{ color: h.color }} />
              <span className="min-w-0 flex-1 truncate">{h.name}</span>
              {mode === "plan" ? (
                <Button type="button" size="sm" variant="outline" className="h-7" onClick={() => void day.planHabit(h)}>
                  <CalendarPlus className="size-3.5" /> Planla
                </Button>
              ) : (
                open !== h.id && (
                  <Button type="button" size="sm" variant="outline" className="h-7" onClick={() => setOpen(h.id)}>
                    <Check className="size-3.5" /> Yaptım
                  </Button>
                )
              )}
            </div>
            {open === h.id && (
              <TimesRow
                saveText="Kaydet"
                onCancel={() => setOpen(null)}
                onSave={(t) => {
                  setOpen(null);
                  void day.logHabit(h, t);
                }}
              />
            )}
          </div>
        ))}
      </Section>
    </div>
  );
}

/** Bad habits step (reflect): for each habit, the logs of the day and "Ekle" with a time range or without a time. */
function BadHabits({ day }: { day: DayData }) {
  const [open, setOpen] = useState<number | null>(null);
  if (day.badHabits.length === 0)
    return <p className="text-sm text-muted-foreground">Takip ettiğin kötü alışkanlık yok. Tekrarlayanlar → Kötü alışkanlıklar'dan ekleyebilirsin.</p>;
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">Yaptın mı? Her sefer için bir kayıt ekle; saat isteğe bağlı. Hiç yapmadıysan geç.</p>
      {day.badHabits.map((h: BadHabit) => {
        const logs = day.myLogs.filter((l: HabitLog) => l.habitId === h.id);
        const total = logs.reduce((s, l) => s + Math.max(1, l.quantity ?? 1), 0);
        return (
          <div key={h.id} className="rounded-lg border bg-card px-2.5 py-2">
            <div className="flex items-center gap-2 text-sm">
              <TriangleAlert className="size-4 shrink-0" style={{ color: h.color }} />
              <span className="min-w-0 flex-1 truncate font-medium">{h.name}</span>
              <span className={cn("shrink-0 text-xs", total ? "text-red-500" : "text-emerald-600")}>
                {total ? (h.counter ? `${total} adet` : `${total} kez`) : "temiz"}
              </span>
              {h.counter && (
                <Button type="button" size="sm" variant="outline" className="h-7 px-2" onClick={() => void day.logHabit(h, { startTime: null, endTime: null, quantity: 1 })}>
                  <Plus className="size-3.5" /> +1
                </Button>
              )}
              {open !== h.id && (
                <Button type="button" size="sm" variant="outline" className="h-7" onClick={() => setOpen(h.id)}>
                  <Plus className="size-3.5" /> {h.counter ? "Saatli" : "Yaptım"}
                </Button>
              )}
            </div>
            {logs.map((l) => (
              <div key={l.id} className="flex items-center gap-2 pt-1 pl-6 text-xs text-muted-foreground">
                <span className="flex-1 tabular-nums">
                  {timeText(l.startTime, l.endTime)}
                  {l.quantity > 1 && ` · ×${l.quantity}`}
                </span>
                <Button type="button" size="icon" variant="ghost" className="size-6" aria-label="Sil" onClick={() => void day.deleteLog(l)}>
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            ))}
            {open === h.id && (
              <TimesRow
                saveText="Ekle"
                onCancel={() => setOpen(null)}
                onSave={(t) => {
                  setOpen(null);
                  void day.logHabit(h, t);
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Place step (plan): the hour grid of the day; drag items or click any item to set/edit its time. */
function Place({ date, day }: { date: string; day: DayData }) {
  const dnd = useDayDnd(date, day);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const editing = editingKey ? day.items.find((i) => i.key === editingKey) ?? null : null;
  const untimed = day.items.filter((i) => !i.start).length;

  const setTime = (it: DayItem, startTime: string | null, endTime: string | null) => {
    if (it.kind === "part") void api.patch(`/api/blocks/${it.block.id}`, { date, endDate: null, startTime, endTime });
    else if (it.kind === "habit") day.moveHabit(it.log, { startTime, endTime });
    else void api.patch(`/api/calendar-events/${it.event.id}`, { date, endDate: null, startTime, endTime });
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        İşleri sürükleyip saatlerine bırak ya da bir işe dokunup saatini seç. {untimed > 0 ? `Saatsiz: ${untimed} iş.` : "Hepsinin saati var."}
      </p>
      {editing && (
        <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">{itemTitle(editing)}</span>
            <Button type="button" size="icon" variant="ghost" className="size-6" aria-label="Kapat" onClick={() => setEditingKey(null)}>
              <X className="size-3.5" />
            </Button>
          </div>
          <TimeRangeFields
            startTime={editing.start}
            endTime={editing.end}
            onChange={(s, e) => setTime(editing, s, e)}
          />
        </div>
      )}
      <DndContext sensors={dnd.sensors} onDragStart={dnd.onDragStart} onDragMove={dnd.onDragMove} onDragEnd={dnd.onDragEnd} onDragCancel={dnd.onDragCancel}>
        <TimeView
          items={day.items}
          date={date}
          open={(it) => setEditingKey(it.key === editingKey ? null : it.key)}
          mark={day.mark}
          gridRef={dnd.gridRef}
          fromRef={dnd.fromRef}
          drag={dnd.drag}
        />
        <DragCard drag={dnd.drag} />
      </DndContext>
    </div>
  );
}

function Summary({ day, mode }: { day: DayData; mode: WizardMode }) {
  const { state } = useStore();
  const parts = day.items.filter((i) => i.kind === "part");
  const tasks = [...new Map(parts.map((i) => (i.kind === "part" ? [i.task.id, i.task] : [0, null]))).values()].filter((t): t is Task => !!t);
  const sp = tasks.reduce((s, t) => s + (t.sp ?? 0), 0);
  const habits = day.items.filter((i) => i.kind === "habit" && i.habit.kind === "good");
  const eventsCount = day.items.filter((i) => i.kind === "event").length;
  if (mode === "plan") {
    const timed = day.items.filter((i) => i.start).length;
    return (
      <div className="space-y-2 text-sm">
        <p className="text-base font-medium">Gün hazır. 👍</p>
        <p>
          {tasks.length} görev · {fmtSp(sp)} SP · {habits.length} alışkanlık · {eventsCount} etkinlik
        </p>
        <p className="text-muted-foreground">
          {timed} işin saati var, {day.items.length - timed} saatsiz.
        </p>
      </div>
    );
  }
  const markable = day.items.filter((i) => !(i.kind === "habit" && i.habit.kind === "bad"));
  const done = markable.filter((i) => i.status === "done").length;
  const missed = markable.filter((i) => i.status === "missed").length;
  const open = markable.length - done - missed;
  const doneTaskSp = tasks.filter((t) => parts.filter((i) => i.kind === "part" && i.task.id === t.id).every((i) => i.status === "done")).reduce((s, t) => s + (t.sp ?? 0), 0);
  const goodDone = habits.filter((i) => i.status === "done").length;
  const bad = day.myLogs.filter((l) => day.badHabits.some((h) => h.id === l.habitId));
  return (
    <div className="space-y-2 text-sm">
      <p className="text-base font-medium">{open === 0 ? "Gün kapandı. 👏" : "Neredeyse bitti."}</p>
      <p>
        ✓ {done} yapıldı · ✕ {missed} yapılmadı{open > 0 && ` · ${open} işaretsiz`}
      </p>
      <p>
        {fmtSp(doneTaskSp)}/{fmtSp(sp)} SP · {goodDone}/{habits.length} iyi alışkanlık
      </p>
      <p className={bad.length ? "text-red-500" : "text-emerald-600"}>
        {bad.length
          ? `Kötü alışkanlık: ${day.badHabits
              .map((h) => [h.name, bad.filter((l) => l.habitId === h.id).length] as const)
              .filter(([, n]) => n > 0)
              .map(([n, c]) => `${n} ${c} kez`)
              .join(", ")}`
          : "Kötü alışkanlık yok: temiz gün."}
      </p>
      {state.me && <p className="text-xs text-muted-foreground">Seriler ve haftalık sayılar Dashboard'da.</p>}
    </div>
  );
}

/** Reflect tasks step: mark parts and events, and add what was done without a plan. */
function ReflectTasks({ date, day }: { date: string; day: DayData }) {
  const list = day.items.filter((i) => i.kind !== "habit");
  return (
    <div className="space-y-5">
      <Section title="Planladıkların" hint="✓ yapıldı, ✕ yapılmadı.">
        {list.length === 0 && <p className="text-sm text-muted-foreground">Bu gün için plan yoktu.</p>}
        {list.map((it) => (
          <div key={it.key} className={rowCls}>
            <span className="w-20 shrink-0 text-xs text-muted-foreground tabular-nums">{timeText(it.start, it.end)}</span>
            <span className={cn("min-w-0 flex-1 truncate", it.status === "missed" && "line-through")}>{itemTitle(it)}</span>
            {it.kind === "part" && <SpBadge sp={it.task.sp} />}
            <Marks status={it.status} onChange={(s) => day.mark(it, s)} />
          </div>
        ))}
      </Section>
      <Section title="Başka ne yaptın?" hint="Planda olmayan işleri yapıldı olarak ekle.">
        <QuickAdd date={date} done placeholder="Yaptığın bir iş" />
      </Section>
    </div>
  );
}

export function DayWizard({ mode, onClose }: { mode: WizardMode; onClose: () => void }) {
  const { state } = useStore();
  const today = state.today;
  const choices =
    mode === "plan"
      ? [
          { date: today, label: "Bugün" },
          { date: addDays(today, 1), label: "Yarın" },
        ]
      : [
          { date: addDays(today, -1), label: "Dün" },
          { date: today, label: "Bugün" },
        ];
  const [date, setDate] = useState(mode === "plan" && isEvening() ? addDays(today, 1) : today);
  const [step, setStep] = useState(0);
  const day = useDayData(date);
  const steps = mode === "plan" ? PLAN_STEPS : REFLECT_STEPS;
  const last = step === steps.length - 1;
  const Icon = mode === "plan" ? CalendarPlus : MoonStar;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[100dvh] flex-col gap-0 p-0 max-sm:h-[100dvh] max-sm:max-w-full max-sm:rounded-none sm:max-h-[90dvh] sm:max-w-2xl">
        <DialogHeader className="border-b p-4 text-left">
          <DialogTitle className="flex items-center gap-2">
            <Icon className="size-4" /> {mode === "plan" ? "Günü planla" : "Günü değerlendir"}
            <span className="font-normal text-muted-foreground">· {longDate(date)}</span>
          </DialogTitle>
          <DialogDescription className="sr-only">Adım adım gün {mode === "plan" ? "planı" : "değerlendirmesi"}</DialogDescription>
          <ol className="flex flex-wrap gap-1 pt-1">
            {steps.map((s, i) => (
              <li key={s}>
                <button
                  type="button"
                  onClick={() => setStep(i)}
                  className={cn(
                    "rounded-full px-2 py-0.5 text-xs",
                    i === step ? "bg-primary text-primary-foreground" : i < step ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted",
                  )}
                >
                  {i + 1}. {s}
                </button>
              </li>
            ))}
          </ol>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {step === 0 && (
            <div className="space-y-3">
              <p className="text-sm">{mode === "plan" ? "Hangi günü planlıyoruz?" : "Hangi günü değerlendiriyoruz?"}</p>
              <div className="grid grid-cols-2 gap-2">
                {choices.map((c) => (
                  <button
                    key={c.date}
                    type="button"
                    onClick={() => setDate(c.date)}
                    className={cn("rounded-lg border p-3 text-left", date === c.date ? "border-primary bg-primary/5 ring-1 ring-primary" : "hover:bg-accent")}
                  >
                    <p className="font-medium">{c.label}</p>
                    <p className="text-xs text-muted-foreground">{longDate(c.date)}</p>
                  </button>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">
                O gün şimdiden {day.items.length} iş var. Her adım hemen kaydedilir; istediğin an kapatabilirsin.
              </p>
            </div>
          )}
          {step === 1 && (mode === "plan" ? <PlanTasks date={date} day={day} /> : <ReflectTasks date={date} day={day} />)}
          {step === 2 && <GoodHabits day={day} mode={mode} />}
          {step === 3 && (mode === "plan" ? <Place date={date} day={day} /> : <BadHabits day={day} />)}
          {step === 4 && <Summary day={day} mode={mode} />}
        </div>
        <div className="flex items-center gap-2 border-t p-3">
          <Button type="button" variant="ghost" disabled={step === 0} onClick={() => setStep((s) => s - 1)}>
            Geri
          </Button>
          <span className="ml-auto text-xs text-muted-foreground">
            {step + 1}/{steps.length}
          </span>
          <Button type="button" onClick={() => (last ? onClose() : setStep((s) => s + 1))}>
            {last ? "Bitti" : "İleri"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
