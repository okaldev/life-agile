// Tekrarlayanlar page: duties (recurring rules, list and form), good habits and bad habits tabs.
// See openwiki/recurring.md and openwiki/habits.md.
import type { Metrics, RecurringFreq, RecurringRule } from "@shared/types.ts";
import { Clock, Plus, Repeat, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TimeProp } from "../ItemFields";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { WEEKDAY_SHORT } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { Assignees, CategoryDot, EmptyState, SpBadge } from "../common";
import { useConfirm } from "../ConfirmDialog";
import { RecurringBody } from "../HabitCards";
import { PopoverValue, taskFields, WorkspacePill } from "../TaskView";
import { HabitsTab } from "./HabitsTab";

export type RuleDraft = Omit<RecurringRule, "id"> & { id?: number };
type Draft = RuleDraft;

const FREQ_LABEL: Record<RecurringFreq, string> = { daily: "Her gün", weekdays: "Hafta içi", weekly: "Seçili günler" };

export function describeRule(r: Pick<RecurringRule, "freq" | "weekdaysMask" | "startTime" | "endTime" | "timesPerWeek" | "dayOfMonth">): string {
  if (r.timesPerWeek) return `Haftada ${r.timesPerWeek} kez · gün serbest`;
  const time = r.startTime ? ` · ${r.startTime}${r.endTime ? `–${r.endTime}` : ""}` : "";
  if (r.dayOfMonth) return `Her ayın ${r.dayOfMonth}. günü${time}`;
  const days =
    r.freq === "weekly" ? WEEKDAY_SHORT.filter((_, i) => r.weekdaysMask & (1 << i)).join(", ") || "gün yok" : FREQ_LABEL[r.freq];
  return days + time;
}

export function RuleForm({
  draft,
  onClose,
  submit,
  title,
  hint,
}: {
  draft: Draft;
  onClose: () => void;
  /** Custom save (e.g. convert a task). Default: create or update a rule. */
  submit?: (body: Record<string, unknown>) => Promise<void>;
  title?: string;
  hint?: string;
}) {
  const { state } = useStore();
  const [d, setD] = useState<Draft>(draft);
  const [groupId, setGroupId] = useState<number | null>(state.activeGroupId ?? state.groups[0]?.id ?? null);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const flex = !!d.timesPerWeek;
  const monthly = !!d.dayOfMonth;
  const valid = d.title.trim() && d.assigneeIds.length > 0 && (flex || monthly || d.freq !== "weekly" || d.weekdaysMask > 0);

  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!valid) return;
    const body = {
      title: d.title,
      description: d.description,
      categoryId: d.categoryId,
      freq: d.freq,
      weekdaysMask: d.weekdaysMask,
      startTime: flex ? null : d.startTime,
      endTime: !flex && d.startTime ? d.endTime : null,
      timesPerWeek: d.timesPerWeek,
      dayOfMonth: d.dayOfMonth,
      defaultSp: d.defaultSp,
      active: d.active,
      assigneeIds: d.assigneeIds,
      ...(!d.id && !submit ? { groupId } : {}),
    };
    if (submit) await submit(body);
    else if (d.id) await api.patch(`/api/recurring/${d.id}`, body);
    else await api.post("/api/recurring", body);
    onClose();
  };

  // Shared pickers of the task view: people, default SP, category.
  const f = taskFields(
    { assigneeIds: d.assigneeIds, status: "todo", sp: d.defaultSp, categoryId: d.categoryId, priority: 0, dueDate: null },
    (p) => {
      if (p.assigneeIds) set({ assigneeIds: p.assigneeIds });
      if ("sp" in p) set({ defaultSp: p.sp ?? null });
      if ("categoryId" in p) set({ categoryId: p.categoryId ?? null });
    },
    state,
  );
  const freqText = flex
    ? `Haftada ${d.timesPerWeek} kez`
    : monthly
      ? `Her ayın ${d.dayOfMonth}. günü`
      : d.freq === "weekly"
        ? WEEKDAY_SHORT.filter((_, i) => d.weekdaysMask & (1 << i)).join(", ") || "Gün seçin"
        : FREQ_LABEL[d.freq];
  const choice = (active: boolean) =>
    cn("rounded-md border px-2.5 py-1.5 text-sm", active ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent");

  return (
    <form onSubmit={save}>
      <DialogHeader className="space-y-1 border-b p-4 pr-12">
        <DialogTitle className={cn(!title && "sr-only")}>{title ?? (d.id ? "Tekrarlayan görevi düzenle" : "Yeni tekrarlayan görev")}</DialogTitle>
        <DialogDescription className={cn(!hint && "sr-only")}>{hint ?? "Değişiklik bugünden sonraki açık tekrarlara uygulanır."}</DialogDescription>
        <input
          autoFocus={!d.title}
          placeholder="Tekrarlayan görev (örn. Mesaiye git)"
          value={d.title}
          onChange={(e) => set({ title: e.target.value })}
          className="-mx-2 w-[calc(100%+1rem)] rounded-md bg-transparent px-2 py-1 text-lg font-semibold outline-none placeholder:text-muted-foreground/60 focus:bg-accent/40"
        />
        <div className="-ml-1 flex flex-wrap items-center text-sm text-muted-foreground">
          {f.owner("inline")}
          <span className="px-0.5">·</span>
          {f.sp("inline")}
          <span className="px-0.5 text-xs">her tekrar</span>
        </div>
      </DialogHeader>
      <div className="space-y-4 p-4">
        <div className="flex flex-wrap gap-1.5">
          <PopoverValue
            look="pill"
            width="w-80"
            className={cn(!flex && !monthly && d.freq === "weekly" && d.weekdaysMask === 0 && "border-amber-500/60 text-amber-700 dark:text-amber-300")}
            display={
              <>
                <Repeat className="size-3.5 text-muted-foreground" />
                {freqText}
              </>
            }
          >
            {() => (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {(Object.keys(FREQ_LABEL) as RecurringFreq[]).map((fr) => (
                    <button key={fr} type="button" onClick={() => set({ freq: fr, timesPerWeek: null, dayOfMonth: null })} className={choice(!flex && !monthly && d.freq === fr)}>
                      {FREQ_LABEL[fr]}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => set({ freq: "weekly", weekdaysMask: 0, dayOfMonth: null, timesPerWeek: d.timesPerWeek ?? 2 })}
                    className={choice(flex)}
                  >
                    Haftada N kez
                  </button>
                  <button
                    type="button"
                    onClick={() => set({ freq: "weekly", weekdaysMask: 0, timesPerWeek: null, dayOfMonth: d.dayOfMonth ?? 1 })}
                    className={choice(monthly)}
                  >
                    Ayda bir
                  </button>
                </div>
                {flex && (
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-1.5">
                      {[1, 2, 3, 4, 5, 6].map((n) => (
                        <button key={n} type="button" onClick={() => set({ timesPerWeek: n })} className={cn("size-8", choice(d.timesPerWeek === n))}>
                          {n}
                        </button>
                      ))}
                      <span className="text-sm text-muted-foreground">kez / hafta</span>
                    </div>
                    <p className="text-xs text-muted-foreground">Her sprintte bu kadar günsüz görev oluşur. Günü takvime sürükleyerek siz seçersiniz.</p>
                  </div>
                )}
                {monthly && (
                  <div className="space-y-1.5">
                    <div className="grid grid-cols-7 gap-1">
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                        <button
                          key={day}
                          type="button"
                          onClick={() => set({ dayOfMonth: day })}
                          className={cn("rounded-md border py-1 text-xs tabular-nums", d.dayOfMonth === day ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent")}
                        >
                          {day}
                        </button>
                      ))}
                    </div>
                    <p className="text-xs text-muted-foreground">Her ayın seçili gününde oluşur (kısa aylarda ayın son gününe denk gelir).</p>
                  </div>
                )}
                {!flex && !monthly && d.freq === "weekly" && (
                  <div className="grid grid-cols-7 gap-1">
                    {WEEKDAY_SHORT.map((w, i) => (
                      <button
                        key={w}
                        type="button"
                        onClick={() => set({ weekdaysMask: d.weekdaysMask ^ (1 << i) })}
                        className={cn("rounded-md border py-1.5 text-xs", d.weekdaysMask & (1 << i) ? "border-primary bg-primary text-primary-foreground" : "hover:bg-accent")}
                      >
                        {w}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </PopoverValue>
          {!flex && (
            <TimeProp startTime={d.startTime} endTime={d.endTime} onChange={(startTime, endTime) => set({ startTime, endTime })} />
          )}
          {f.category("pill")}
          <button
            type="button"
            onClick={() => set({ active: !d.active })}
            aria-pressed={d.active}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs",
              d.active ? "hover:bg-accent" : "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300",
            )}
            title="Durdurulan kural yeni tekrar oluşturmaz"
          >
            <span className={cn("size-2 rounded-full", d.active ? "bg-emerald-500" : "bg-amber-500")} />
            {d.active ? "Aktif" : "Durduruldu"}
          </button>
          {!d.id && !submit && <WorkspacePill value={groupId} onSelect={(id) => setGroupId(id)} />}
        </div>
        <Textarea
          placeholder="Açıklama ekle…"
          rows={2}
          value={d.description}
          onChange={(e) => set({ description: e.target.value })}
          className="resize-none border-dashed shadow-none"
        />
      </div>
      <DialogFooter className="border-t p-4">
        <Button type="button" variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button type="submit" disabled={!valid}>
          {d.id ? "Kaydet" : "Oluştur"}
        </Button>
      </DialogFooter>
    </form>
  );
}

const TABS = [
  { id: "sorumluluk", label: "Sorumluluklar" },
  { id: "iyi", label: "İyi alışkanlıklar" },
  { id: "kotu", label: "Kötü alışkanlıklar" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/** Tekrarlayanlar: duties (recurring task rules), good habits and bad habits. The tab is in the URL (?tab=) and saved per device. */
export default function RecurringPage() {
  const [tab, setTab] = useState<TabId>(() => {
    let t = new URLSearchParams(window.location.search).get("tab");
    try {
      t ??= localStorage.getItem("la.recurringTab");
    } catch {}
    const id = TABS.find((x) => x.id === t)?.id ?? "sorumluluk";
    try {
      localStorage.setItem("la.recurringTab", id);
    } catch {}
    return id;
  });
  const choose = (t: TabId) => {
    setTab(t);
    const url = new URL(window.location.href);
    try {
      localStorage.setItem("la.recurringTab", t);
    } catch {}
    if (t === "sorumluluk") url.searchParams.delete("tab");
    else url.searchParams.set("tab", t);
    history.replaceState(history.state, "", url);
  };
  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <div className="inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg bg-muted p-0.5" role="tablist" aria-label="Tekrarlayanlar">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => choose(t.id)}
            className={cn(
              "flex h-8 shrink-0 items-center rounded-md px-3 text-sm whitespace-nowrap transition-colors",
              tab === t.id ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "sorumluluk" && <DutiesTab />}
      {tab === "iyi" && <HabitsTab kind="good" />}
      {tab === "kotu" && <HabitsTab kind="bad" />}
    </div>
  );
}

/** Duties: recurring task rules (for example work hours). They become tasks in every sprint. */
function DutiesTab() {
  const { state } = useStore();
  const [draft, setDraft] = useState<Draft | null>(null);
  const empty = (): Draft => ({
    title: "",
    description: "",
    categoryId: null,
    freq: "weekdays",
    weekdaysMask: 0,
    startTime: null,
    endTime: null,
    defaultSp: 1,
    active: true,
    assigneeIds: state.me ? [state.me.id] : [],
    timesPerWeek: null,
    dayOfMonth: null,
  });
  const ask = useConfirm();
  const remove = async (r: RecurringRule) => {
    if (!(await ask({ title: `"${r.title}" silinsin mi?`, description: "Gelecekteki açık tekrarları da silinir. Geçmiş kayıtlar kalır." })))
      return;
    await api.del(`/api/recurring/${r.id}`);
  };
  const me = state.me?.id;
  const [ruleStats, setRuleStats] = useState<Metrics["recurring"]>([]);
  const v = state.versions;
  useEffect(() => {
    if (me) void api.get<Metrics>(`/api/metrics?userId=${me}`).then((m) => setRuleStats(m.recurring));
  }, [me, v["task.upsert"], v["task.delete"], v["recurring.changed"]]);
  const mine = state.rules.filter((r) => me != null && r.assigneeIds.includes(me));
  const others = state.rules.filter((r) => me == null || !r.assigneeIds.includes(me));
  const renderRow = (r: RecurringRule) => {
    const st = ruleStats.find((x) => x.ruleId === r.id);
    const color = state.categories.find((c) => c.id === r.categoryId)?.color ?? "#6366f1";
    return (
      <div key={r.id} className={cn("space-y-3 rounded-lg border p-3", !r.active && "opacity-50")}>
        <div className="flex items-center gap-3">
          <Repeat className="size-4 shrink-0 text-muted-foreground" />
          <button className="min-w-0 flex-1 text-left" onClick={() => setDraft({ ...r })}>
            <p className="flex items-center gap-2 text-sm font-medium">
              <CategoryDot category={state.categories.find((c) => c.id === r.categoryId)} />
              {r.title}
              {!r.active && <span className="text-xs font-normal text-muted-foreground">(duraklatıldı)</span>}
            </p>
            <p className="flex items-center gap-1 text-xs text-muted-foreground">
              <Clock className="size-3" /> {describeRule(r)}
            </p>
          </button>
          <Assignees ids={r.assigneeIds} />
          <SpBadge sp={r.defaultSp} />
          <Button variant="ghost" size="icon" className="size-8" onClick={() => remove(r)} aria-label="Sil">
            <Trash2 className="size-4" />
          </Button>
        </div>
        {st && (
          <div className="sm:pl-7">
            <RecurringBody r={st} color={color} />
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <p className="text-sm text-muted-foreground">Mesai gibi zorunluluklar. Her sprintte görev olarak otomatik oluşur.</p>
        <Button size="sm" className="ml-auto" onClick={() => setDraft(empty())}>
          <Plus className="size-4" /> Ekle
        </Button>
      </div>
      {state.rules.length === 0 ? (
        <EmptyState title="Henüz sorumluluk yok.">
          <Button variant="outline" size="sm" onClick={() => setDraft({ ...empty(), title: "Mesaiye git", startTime: "09:00", endTime: "18:00" })}>
            Örnek: Mesaiye git
          </Button>
        </EmptyState>
      ) : (
        <div className="space-y-4">
          {mine.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-muted-foreground">Benim sorumluluklarım</h3>
              {mine.map(renderRow)}
            </div>
          )}
          {others.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-medium text-muted-foreground">Diğer sorumluluklar</h3>
              {others.map(renderRow)}
            </div>
          )}
        </div>
      )}
      <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent
          className="thin-scroll max-h-[92dvh] gap-0 overflow-y-auto p-0 sm:max-w-lg"
          // Do not focus (and select) the first field on open; empty forms focus their title with autoFocus.
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          {draft && <RuleForm draft={draft} onClose={() => setDraft(null)} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
