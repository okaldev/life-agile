// Good or bad habits tab of the Tekrarlayanlar page: my tracked habits with personal goals,
// other people's habits I can join, quick log, add, edit and archive. See openwiki/habits.md.
import type { BadHabit, HabitKind, HabitMember, HabitPeriod, HabitStats, HabitTargetUnit } from "@shared/types.ts";
import { Archive, ArchiveRestore, Check, Flame, Hash, Plus, Sparkles, Trophy, UserMinus, UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { HABIT_COLORS, HABIT_KIND } from "../calendar/HabitLogForm";
import { EmptyState, UserAvatar } from "../common";
import { usePanel } from "../DetailPanel";
import { SpProp } from "../ItemFields";
import { HabitTargetPicker, periodLabel, progressText, streakUnit, targetLabel, WeekBars } from "../HabitBits";

function Stat({ label, value, className, title }: { label: string; value: React.ReactNode; className?: string; title?: string }) {
  return (
    <div title={title}>
      <p>{label}</p>
      <p className={cn("flex items-center gap-1 text-base font-semibold text-foreground", className)}>{value}</p>
    </div>
  );
}

function HabitRow({
  habit,
  member,
  stats,
  onLogged,
}: {
  habit: BadHabit;
  member: HabitMember;
  stats: HabitStats | undefined;
  onLogged: () => void;
}) {
  const { state } = useStore();
  const panel = usePanel();
  const good = habit.kind === "good";
  const [busy, setBusy] = useState(false);

  const timedGoal = member.targetUnit === "minutes";
  const counter = habit.counter;

  /** Counter habit: +1 logs one more for today. Good count habit: one tap logs today. Bad or duration-goal: opens form. */
  const log = async () => {
    if (counter) {
      setBusy(true);
      try {
        await api.post("/api/habit-logs", { habitId: habit.id, date: state.today, quantity: 1 });
        toast.success(`${habit.name}: +1 kaydedildi.`);
        onLogged();
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!good || timedGoal) return panel.open({ kind: "habit", draft: { habitId: habit.id, kind: habit.kind, date: state.today } });
    setBusy(true);
    try {
      await api.post("/api/habit-logs", { habitId: habit.id, date: state.today });
      toast.success(`${habit.name}: bugün kaydedildi.`);
      onLogged();
    } finally {
      setBusy(false);
    }
  };

  const setTarget = async (targetPeriod: HabitPeriod, targetCount: number, targetUnit: HabitTargetUnit) => {
    await api.put(`/api/habits/${habit.id}/member`, { targetPeriod, targetCount, targetUnit });
    onLogged();
  };

  const leave = async () => {
    await api.del(`/api/habits/${habit.id}/member`);
    toast.success(`${habit.name}: takipten çıkıldı.`);
    onLogged();
  };

  const unit = streakUnit(stats?.targetPeriod ?? member.targetPeriod);

  return (
    <div className={cn("space-y-2 rounded-lg border p-3", habit.archived && "opacity-55")}>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="color"
          defaultValue={habit.color}
          onBlur={(e) => e.target.value !== habit.color && void api.patch(`/api/habits/${habit.id}`, { color: e.target.value })}
          className="size-7 shrink-0 cursor-pointer rounded border bg-transparent"
          aria-label="Renk"
        />
        <Input
          defaultValue={habit.name}
          className="h-8 min-w-32 flex-1 border-transparent px-1.5 font-medium shadow-none hover:border-input focus-visible:border-input"
          onBlur={(e) => e.target.value.trim() && e.target.value !== habit.name && void api.patch(`/api/habits/${habit.id}`, { name: e.target.value })}
          aria-label="Ad"
        />
        <span className="flex shrink-0 -space-x-1" title={habit.members.map((m) => state.users.find((u) => u.id === m.userId)?.name).filter(Boolean).join(", ")}>
          {habit.members.map((m) => {
            const u = state.users.find((x) => x.id === m.userId);
            return u ? <UserAvatar key={u.id} user={u} className="size-5 ring-1 ring-background" /> : null;
          })}
        </span>
        {!habit.archived && (
          <HabitTargetPicker
            kind={habit.kind}
            period={member.targetPeriod}
            count={member.targetCount}
            unit={member.targetUnit}
            onChange={(p, c, u) => void setTarget(p, c, u)}
          />
        )}
        {!habit.archived && (
          <button
            type="button"
            onClick={() => void api.patch(`/api/habits/${habit.id}`, { counter: !counter })}
            title="Sayaçlı alışkanlık (adet sayar, örn. kaç adet sigara)"
            aria-pressed={counter}
            className={cn(
              "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2 text-xs",
              counter ? "border-primary bg-primary/15 font-medium text-foreground" : "text-muted-foreground hover:bg-accent",
            )}
          >
            <Hash className="size-3" /> Sayaç
          </button>
        )}
        {/* Default SP of a new log (the log form can change it). */}
        <span title="Yeni kayıtların varsayılan SP'si" className="shrink-0">
          <SpProp value={habit.sp} onChange={(sp) => void api.patch(`/api/habits/${habit.id}`, { sp })} />
        </span>
        {!habit.archived && (
          <Button
            size="sm"
            variant={!counter && good && !timedGoal && stats?.loggedToday ? "secondary" : "outline"}
            className="h-8 shrink-0"
            disabled={busy || (!counter && good && !timedGoal && stats?.loggedToday)}
            title={!counter && good && !timedGoal && stats?.loggedToday ? "Bugün kaydedildi. Başka bir gün için takvimi kullan." : undefined}
            onClick={() => void log()}
          >
            {counter ? (
              <>
                <Plus className="size-4" /> +1
              </>
            ) : good && !timedGoal ? (
              <>
                <Check className="size-4" />
                {stats?.loggedToday ? "Bugün yapıldı" : "Bugün yaptım"}
              </>
            ) : (
              <>
                <Plus className="size-4" /> Kaydet
              </>
            )}
          </Button>
        )}
        {!habit.archived && (
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0 text-muted-foreground"
            onClick={() => void leave()}
            aria-label="Takipten çık"
            title="Takipten çık (geçmiş kayıtların kalır)"
          >
            <UserMinus className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          onClick={() => void api.patch(`/api/habits/${habit.id}`, { archived: !habit.archived })}
          aria-label={habit.archived ? "Arşivden çıkar" : "Arşivle"}
          title={habit.archived ? "Arşivden çıkar" : "Arşivle"}
        >
          {habit.archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
        </Button>
      </div>
      {stats && (
        <div className="flex flex-wrap items-end gap-x-5 gap-y-2 pl-9 text-xs text-muted-foreground tabular-nums">
          {good ? (
            <>
              <Stat
                label={periodLabel(stats.targetPeriod)}
                value={progressText(stats.periodDone, stats.targetCount, stats.targetUnit)}
                className={stats.periodMet ? "text-emerald-600" : "text-foreground"}
                title={`Hedef: ${targetLabel(habit.kind, stats.targetPeriod, stats.targetCount, stats.targetUnit)}`}
              />
              <Stat
                label="Seri"
                value={
                  <>
                    <Flame className="size-3.5" /> {stats.streak} {unit}
                  </>
                }
                className={stats.streak ? "text-orange-500" : "text-muted-foreground"}
                title={stats.periodMet ? "Bu dönem hedefi tamamlandı" : "Bu dönem hedefi henüz tamamlanmadı"}
              />
              <Stat label="Bu hafta" value={stats.thisWeek} title={`Geçen hafta bu güne kadar: ${stats.lastWeekToDate}`} />
              <Stat label="30 gün" value={`${stats.activeDays30} g`} />
              <Stat
                label="Rekor"
                value={
                  <>
                    <Trophy className="size-3.5" /> {stats.longestStreak90} {unit}
                  </>
                }
                title="En uzun hedef serisi"
              />
            </>
          ) : (
            <>
              <Stat
                label="Temiz"
                value={
                  <>
                    <Sparkles className="size-3.5" /> {stats.cleanDays} g
                  </>
                }
                className="text-emerald-600"
                title={`Son 90 günde en uzun temiz seri: ${stats.longestClean90} gün`}
              />
              {stats.targetCount > 0 && (
                <Stat
                  label={periodLabel(stats.targetPeriod)}
                  value={progressText(stats.periodDone, stats.targetCount, stats.targetUnit)}
                  className={stats.periodMet ? "text-emerald-600" : "text-red-500"}
                  title={`Limit: ${targetLabel(habit.kind, stats.targetPeriod, stats.targetCount, stats.targetUnit)}`}
                />
              )}
              <Stat label="Bu hafta" value={stats.thisWeek} title={`Geçen hafta bu güne kadar: ${stats.lastWeekToDate}`} />
              <Stat label="30 gün" value={stats.last30} />
            </>
          )}
          <WeekBars h={stats} />
        </div>
      )}
    </div>
  );
}

/** Active habit tracked by someone else: shows who tracks it and lets the current user join. */
function OtherHabitRow({ habit, onJoined }: { habit: BadHabit; onJoined: () => void }) {
  const { state } = useStore();
  const [busy, setBusy] = useState(false);
  const join = async () => {
    setBusy(true);
    try {
      await api.put(`/api/habits/${habit.id}/member`, {
        targetPeriod: "day",
        targetCount: habit.kind === "good" ? 1 : 0,
      });
      toast.success(`${habit.name}: takibe eklendi.`);
      onJoined();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-sm">
      <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: habit.color }} />
      <span className="font-medium">{habit.name}</span>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {habit.members.map((m) => {
          const u = state.users.find((x) => x.id === m.userId);
          if (!u) return null;
          return (
            <span key={u.id} className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5">
              <UserAvatar user={u} className="size-4 text-[8px]" />
              {u.name} · {targetLabel(habit.kind, m.targetPeriod, m.targetCount, m.targetUnit)}
            </span>
          );
        })}
      </div>
      <Button type="button" size="sm" variant="outline" className="ml-auto h-7" disabled={busy} onClick={() => void join()}>
        <UserPlus className="size-3.5" /> Katıl
      </Button>
    </div>
  );
}

export function HabitsTab({ kind }: { kind: HabitKind }) {
  const { state } = useStore();
  const v = state.versions;
  const K = HABIT_KIND[kind];
  const me = state.me?.id;
  const allOfKind = state.habits.filter((h) => h.kind === kind).sort((a, b) => Number(a.archived) - Number(b.archived) || a.id - b.id);
  const myHabits = allOfKind.filter((h) => me != null && h.members.some((m) => m.userId === me));
  const otherHabits = allOfKind.filter((h) => !h.archived && (me == null || !h.members.some((m) => m.userId === me)));

  const [stats, setStats] = useState<HabitStats[]>([]);
  const [reload, setReload] = useState(0);
  const [name, setName] = useState("");
  const [color, setColor] = useState(HABIT_COLORS[kind][0]);
  const [targetPeriod, setTargetPeriod] = useState<HabitPeriod>("day");
  const [targetCount, setTargetCount] = useState(kind === "good" ? 1 : 0);
  const [targetUnit, setTargetUnit] = useState<HabitTargetUnit>("count");
  const [counter, setCounter] = useState(false);

  useEffect(() => {
    setTargetPeriod("day");
    setTargetCount(kind === "good" ? 1 : 0);
    setTargetUnit("count");
    setCounter(false);
    setColor(HABIT_COLORS[kind][0]);
  }, [kind]);

  useEffect(() => {
    if (me) void api.get<HabitStats[]>(`/api/habit-stats?userId=${me}`).then(setStats);
  }, [me, reload, v["habitLog.upsert"], v["habitLog.delete"], v["habit.changed"]]);

  const add = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!name.trim()) return;
    await api.post("/api/habits", { name, color, kind, targetPeriod, targetCount, targetUnit, counter });
    setName("");
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {kind === "good"
          ? "Takip ettiğin iyi alışkanlıklar ve kişisel hedeflerin. Hedefine ulaştığın dönemler seri olur."
          : "Takip ettiğin kötü alışkanlıklar. Sadece kendi takip ettiklerin için temiz gün ve istatistik hesaplanır."}{" "}
        Takvimde "Ekle → {K.label}" ile saatli kayıt da girebilirsin.
      </p>
      {myHabits.length === 0 ? (
        <EmptyState title={`Takip ettiğin ${K.label.toLocaleLowerCase("tr")} yok.`} />
      ) : (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">Benim alışkanlıklarım</h3>
          {myHabits.map((h) => {
            const member = h.members.find((m) => m.userId === me)!;
            return (
              <HabitRow
                key={h.id}
                habit={h}
                member={member}
                stats={stats.find((s) => s.habitId === h.id)}
                onLogged={() => setReload((n) => n + 1)}
              />
            );
          })}
        </div>
      )}
      {otherHabits.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-xs font-medium text-muted-foreground">Diğer alışkanlıklar (istersen katıl)</h3>
          {otherHabits.map((h) => (
            <OtherHabitRow key={h.id} habit={h} onJoined={() => setReload((n) => n + 1)} />
          ))}
        </div>
      )}
      <form onSubmit={add} className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed p-3">
        <input type="color" value={color} onChange={(e) => setColor(e.target.value)} className="size-7 shrink-0 rounded border bg-transparent" aria-label="Renk" />
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={K.example} className="h-8 min-w-40 flex-1" />
        <button
          type="button"
          onClick={() => setCounter(!counter)}
          title="Sayaçlı alışkanlık (adet sayar)"
          aria-pressed={counter}
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-2 text-xs",
            counter ? "border-primary bg-primary/15 font-medium text-foreground" : "text-muted-foreground hover:bg-accent",
          )}
        >
          <Hash className="size-3" /> Sayaç
        </button>
        <HabitTargetPicker
          kind={kind}
          period={targetPeriod}
          count={targetCount}
          unit={targetUnit}
          onChange={(p, c, u) => {
            setTargetPeriod(p);
            setTargetCount(c);
            setTargetUnit(u);
          }}
        />
        <Button type="submit" size="sm" variant="secondary" disabled={!name.trim()}>
          <Plus className="size-4" /> Ekle
        </Button>
      </form>
    </div>
  );
}
