// One sprint's numbers (GET /api/sprints/:id/report): shown in the retro step and on the dashboard,
// so both talk about the same data. See openwiki/metrics.md "Sprint report".
import type { MissedKind, MissedSummary, SpSource, SprintReport as Report } from "@shared/types.ts";
import { CalendarClock, CircleCheck, Repeat, TriangleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { api } from "@/lib/api";
import { fmt } from "@/lib/dates";
import { hoverProps, markStyle, PartnerTag, usePartnerMark } from "@/lib/hover";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { durationLabel } from "@/lib/focus";
import { Assignees, CategoryDot, fmtSp, UserAvatar } from "../common";
import { useTaskDialog } from "../TaskDialog";
import { AXIS, Panel, SOURCE_COLOR, TOOLTIP } from "./parts";

const SOURCE_LABEL: Record<SpSource, string> = { task: "Görevler", event: "Etkinlikler", habit: "Alışkanlıklar" };
const SOURCE_FILL: Record<SpSource, string> = { task: "var(--primary)", ...SOURCE_COLOR };

export function useSprintReport(sprintId: number | undefined, userId: number | null = null): Report | null {
  const { state } = useStore();
  const v = state.versions;
  const [report, setReport] = useState<Report | null>(null);
  useEffect(() => {
    if (!sprintId) return setReport(null);
    void api
      .get<Report>(`/api/sprints/${sprintId}/report${userId ? `?userId=${userId}` : ""}`)
      .then(setReport)
      .catch(() => setReport(null));
  }, [sprintId, userId, state.activeGroupId, v["task.upsert"], v["task.delete"], v["calendarEvent.upsert"], v["habitLog.upsert"], v["sprint.changed"], v["focus.changed"]]);
  return report;
}

function Box({ label, value, sub, tone, hoverKey }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "good" | "warn"; hoverKey: string }) {
  const mark = usePartnerMark(hoverKey);
  return (
    <div {...hoverProps(hoverKey)} className={cn("relative rounded-lg border p-3", mark && "ring-2")} style={markStyle(mark)}>
      <PartnerTag mark={mark} />
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-semibold tabular-nums">{value}</p>
      {sub && <p className={cn("text-xs text-muted-foreground", tone === "good" && "text-emerald-600", tone === "warn" && "text-amber-600")}>{sub}</p>}
    </div>
  );
}

/** Planned and done SP of one source as a bar with a filled part. */
function SourceBar({ source, planned, done, max, hoverKey }: { source: SpSource; planned: number; done: number; max: number; hoverKey: string }) {
  const mark = usePartnerMark(hoverKey);
  return (
    <div {...hoverProps(hoverKey)} className={cn("relative space-y-1 rounded-md p-1 -m-1", mark && "ring-2")} style={markStyle(mark)}>
      <PartnerTag mark={mark} />
      <div className="flex items-center gap-2 text-xs">
        <span className="size-2 rounded-full" style={{ background: SOURCE_FILL[source] }} />
        <span>{SOURCE_LABEL[source]}</span>
        <span className="ml-auto tabular-nums text-muted-foreground">
          <b className="text-foreground">{fmtSp(done)}</b> / {fmtSp(planned)} Efor
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="relative h-full rounded-full"
          style={{ width: `${(planned / max) * 100}%`, background: `color-mix(in oklab, ${SOURCE_FILL[source]} 30%, transparent)` }}
        >
          <div className="absolute inset-y-0 left-0 rounded-full" style={{ width: planned ? `${(done / planned) * 100}%` : 0, background: SOURCE_FILL[source] }} />
        </div>
      </div>
    </div>
  );
}

function HoverRow({ hoverKey, className, children }: { hoverKey: string; className?: string; children: React.ReactNode }) {
  const mark = usePartnerMark(hoverKey);
  return (
    <li {...hoverProps(hoverKey)} className={cn("relative rounded", mark && "ring-2", className)} style={markStyle(mark)}>
      <PartnerTag mark={mark} />
      {children}
    </li>
  );
}

function HoverBlock({ hoverKey, className, children }: { hoverKey: string; className?: string; children: React.ReactNode }) {
  const mark = usePartnerMark(hoverKey);
  return (
    <div {...hoverProps(hoverKey)} className={cn("relative rounded-md", mark && "ring-2", className)} style={markStyle(mark)}>
      <PartnerTag mark={mark} />
      {children}
    </div>
  );
}

export function SprintReport({ report: r, className, hideOpen = false }: { report: Report; className?: string; hideOpen?: boolean }) {
  const { state } = useStore();
  const s = r.stats;
  const sid = s.sprint.id;
  const visibleUsers = s.perUser.filter((p) => state.users.some((u) => u.id === p.userId));
  const max = Math.max(1, ...(["task", "event", "habit"] as SpSource[]).map((k) => s.bySource[k].planned), s.badHabitSp);
  const burn = r.burndown.map((b) => ({ ...b, name: fmt(b.date, "EEE") }));
  const burnMark = usePartnerMark(`report:${sid}:burndown`);
  return (
    <div className={cn("space-y-4", className)}>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {visibleUsers.map((p) => {
          const u = state.users.find((x) => x.id === p.userId)!;
          const hit = p.targetSp > 0 && p.doneSp >= p.targetSp;
          return (
            <Box
              key={p.userId}
              hoverKey={`report:${sid}:user:${p.userId}`}
              label={u.name}
              value={
                <>
                  {fmtSp(p.doneSp)}
                  <span className="text-sm font-normal text-muted-foreground"> / {p.targetSp} Efor</span>
                </>
              }
              sub={p.targetSp > 0 ? (hit ? "Hedef tuttu" : `Hedef: %${Math.round((p.doneSp / p.targetSp) * 100)}`) : "Hedef yok"}
              tone={hit ? "good" : undefined}
            />
          );
        })}
        <Box
          hoverKey={`report:${sid}:totalSp`}
          label="Toplam Efor"
          value={
            <>
              {fmtSp(s.totalDoneSp)}
              <span className="text-sm font-normal text-muted-foreground"> / {fmtSp(s.totalPlannedSp)}</span>
            </>
          }
          sub={`${s.doneCount} / ${s.taskCount} görev tamam`}
        />
        <Box hoverKey={`report:${sid}:unplanned`} label="Plan dışı iş" value={`${s.unplannedCount} iş`} sub={`${fmtSp(s.unplannedSp)} Efor · ${fmtSp(s.unplannedDoneSp)} Efor bitti`} />
        {!hideOpen && (
          <Box
            hoverKey={`report:${sid}:open`}
            label="Açık kalan"
            value={`${r.open.count} iş`}
            sub={r.open.count ? `${fmtSp(r.open.sp)} Efor backlog'a döner` : "Hepsi bitti"}
            tone={r.open.count ? "warn" : "good"}
          />
        )}
        {r.focus && (
          <Box
            hoverKey={`report:${sid}:focus`}
            label="Odak süresi"
            value={durationLabel(
              r.focus.users.filter((f) => visibleUsers.some((p) => p.userId === f.userId) || visibleUsers.length === 0).reduce((sum, f) => sum + (f.workMs ?? 0), 0),
            )}
            sub={
              <span className="block space-y-0.5">
                {r.focus.users
                  .filter((f) => visibleUsers.some((p) => p.userId === f.userId))
                  .map((f) => {
                    const u = state.users.find((x) => x.id === f.userId);
                    if (!u) return null;
                    return (
                      <span key={f.userId} className="block">
                        {u.name}:{" "}
                        {`${durationLabel(f.workMs ?? 0)}${f.spPerHour !== null ? ` · ${String(f.spPerHour).replace(".", ",")} Efor/sa` : ""}`}
                      </span>
                    );
                  })}
              </span>
            }
          />
        )}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <div {...hoverProps(`report:${sid}:burndown`)} className={cn("relative rounded-lg", burnMark && "ring-2")} style={markStyle(burnMark)}>
          <PartnerTag mark={burnMark} />
          <Panel title="Burndown" hint="Haftada kalan görev eforu ve ideal çizgi.">
            <div className="h-48">
              <ResponsiveContainer>
                <LineChart data={burn} margin={{ left: -20, right: 8, top: 4 }}>
                  <CartesianGrid vertical={false} stroke="var(--border)" />
                  <XAxis dataKey="name" tick={AXIS} tickLine={false} axisLine={false} />
                  <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
                  <Tooltip {...TOOLTIP} cursor={{ stroke: "var(--border)" }} />
                  <Legend iconType="plainline" wrapperStyle={{ fontSize: 12 }} />
                  <Line dataKey="ideal" name="İdeal" stroke="var(--muted-foreground)" strokeWidth={2} strokeDasharray="4 4" dot={false} />
                  <Line dataKey="remaining" name="Kalan" stroke="var(--foreground)" strokeWidth={2} dot={{ r: 3 }} connectNulls={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </Panel>
        </div>
        <Panel title="Efor dağılımı" hint="Planlanan ve tamamlanan Efor: görevler, etkinlikler, iyi alışkanlıklar.">
          <div className="space-y-3">
            {(["task", "event", "habit"] as SpSource[]).map((k) => (
              <SourceBar key={k} hoverKey={`report:${sid}:source:${k}`} source={k} planned={s.bySource[k].planned} done={s.bySource[k].done} max={max} />
            ))}
            {s.badHabitSp > 0 && (
              <div className="space-y-1 border-t pt-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="size-2 rounded-full bg-red-500" />
                  <span className="text-red-600 dark:text-red-400">Kötü alışkanlık (kayıp)</span>
                  <span className="ml-auto tabular-nums text-red-600 dark:text-red-400">
                    <b>−{fmtSp(s.badHabitSp)} Efor</b>
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full border border-dashed border-red-500 bg-red-500/30" style={{ width: `${(s.badHabitSp / max) * 100}%` }} />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Tamamlanan efora dahil değil · potansiyel toplam: {fmtSp(s.totalDoneSp + s.badHabitSp)} Efor
                </p>
              </div>
            )}
          </div>
          {visibleUsers.length > 1 && (
            <div className="space-y-1 border-t pt-2 text-xs text-muted-foreground">
              {visibleUsers.map((p) => {
                const u = state.users.find((x) => x.id === p.userId)!;
                return (
                  <HoverBlock key={p.userId} hoverKey={`report:${sid}:userSource:${p.userId}`} className="flex items-center gap-1.5 px-1 py-0.5 -mx-1">
                    <UserAvatar user={u} className="size-4" />
                    {u.name}: görev {fmtSp(p.bySource.task.done)} · etkinlik {fmtSp(p.bySource.event.done)} · alışkanlık {fmtSp(p.bySource.habit.done)} Efor
                  </HoverBlock>
                );
              })}
            </div>
          )}
        </Panel>
      </div>

      <div className={cn("grid gap-4", hideOpen ? "lg:grid-cols-2" : "lg:grid-cols-3")}>
        {!hideOpen && (
          <Panel title="Açık kalan işler" hint="Bitmeyen görevlerin istatistik özeti (tekrarlayanlar hariç).">
            {r.open.tasks.length === 0 ? (
              <p className="text-sm text-muted-foreground">Açık iş yok.</p>
            ) : (
              <OpenSummaryView sid={sid} open={r.open} />
            )}
          </Panel>
        )}
        <Panel title="Kaçanlar" hint="Yapılmadı işaretlenen işlerin tür, kategori ve Efor özeti.">
          {r.missedSummary.totalCount === 0 && <p className="text-sm text-muted-foreground">Kaçan yok.</p>}
          {r.missedSummary.totalCount > 0 && <MissedSummaryView sid={sid} summary={r.missedSummary} />}
          {r.unmarked > 0 && (
            <p className="flex items-center gap-1.5 text-xs text-amber-600">
              <TriangleAlert className="size-3.5" /> {r.unmarked} geçmiş madde işaretlenmedi
            </p>
          )}
        </Panel>
        <Panel title="Alışkanlıklar" hint="Bu haftanın günlerinde.">
          {r.habits.length === 0 && <p className="text-sm text-muted-foreground">Kayıt yok.</p>}
          <ul className="space-y-1 text-sm">
            {r.habits.map((h) => (
              <HoverRow key={h.habitId} hoverKey={`report:${sid}:habit:${h.habitId}`} className="flex items-center gap-2 px-1 py-0.5">
                {h.kind === "good" ? (
                  <CircleCheck className="size-3.5 shrink-0" style={{ color: h.color }} />
                ) : (
                  <TriangleAlert className="size-3.5 shrink-0" style={{ color: h.color }} />
                )}
                <span className="min-w-0 flex-1 truncate">{h.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {h.kind === "good" ? `${h.done} kez yapıldı${h.missed ? ` · ${h.missed} kaçtı` : ""}` : `${h.done} kez`}
                </span>
              </HoverRow>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}

const MISSED_KIND_META: Record<MissedKind, { label: string; unit: string; color: string }> = {
  task: { label: "Görevler", unit: "görev", color: "var(--primary)" },
  recurring: { label: "Sorumluluklar", unit: "tekrar", color: "#f59e0b" },
  habit: { label: "Alışkanlıklar", unit: "kayıt", color: SOURCE_COLOR.habit },
  event: { label: "Etkinlikler", unit: "etkinlik", color: SOURCE_COLOR.event },
};

function OpenSummaryView({ sid, open }: { sid: number; open: Report["open"] }) {
  const { state } = useStore();
  const { openTask } = useTaskDialog();
  const [expanded, setExpanded] = useState(false);

  const inProgressCount = open.tasks.filter((t) => t.status === "in_progress").length;

  // Group open tasks by resolved category (merging unknown/null into one "Kategorisiz" bucket).
  const catMap = new Map<number | null, { categoryId: number | null; count: number; sp: number }>();
  for (const t of open.tasks) {
    const cat = state.categories.find((c) => c.id === t.categoryId);
    const key = cat ? cat.id : null;
    const row = catMap.get(key) ?? { categoryId: key, count: 0, sp: 0 };
    row.count += 1;
    row.sp += t.sp ?? 0;
    catMap.set(key, row);
  }
  const byCategory = [...catMap.values()].sort((a, b) => b.count - a.count || b.sp - a.sp);
  const maxCat = Math.max(1, ...byCategory.map((c) => c.count));

  // Group open tasks by known person when multiple users exist.
  const byUser = state.users
    .map((u) => {
      const list = open.tasks.filter((t) => t.assigneeIds.includes(u.id));
      return { user: u, count: list.length, sp: list.reduce((sum, t) => sum + (t.sp ?? 0), 0) };
    })
    .filter((r) => r.count > 0);

  return (
    <div className="space-y-4">
      <HoverBlock hoverKey={`report:${sid}:openSummary`} className="grid grid-cols-3 gap-2 rounded-md bg-muted/50 p-2.5 text-center tabular-nums">
        <div>
          <p className="text-base font-semibold text-amber-600 dark:text-amber-400">{open.count}</p>
          <p className="text-[11px] text-muted-foreground">Açık görev</p>
        </div>
        <div>
          <p className="text-base font-semibold">{fmtSp(open.sp)} Efor</p>
          <p className="text-[11px] text-muted-foreground">Kalan puan</p>
        </div>
        <div>
          <p className="text-base font-semibold">{inProgressCount}</p>
          <p className="text-[11px] text-muted-foreground">Devam eden</p>
        </div>
      </HoverBlock>

      {byCategory.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">Kategoriye göre</p>
          {byCategory.map((row) => {
            const cat = state.categories.find((c) => c.id === row.categoryId);
            return (
              <HoverBlock key={row.categoryId ?? 0} hoverKey={`report:${sid}:openCat:${row.categoryId ?? 0}`} className="space-y-1 p-1 -m-1">
                <div className="flex items-center gap-1.5 text-xs">
                  <CategoryDot category={cat} />
                  <span className="truncate">{cat?.name ?? "Kategorisiz"}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                    <b className="text-foreground">{row.count}</b> görev{row.sp > 0 ? ` · ${fmtSp(row.sp)} Efor` : ""}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${(row.count / maxCat) * 100}%`, backgroundColor: cat?.color ?? "var(--muted-foreground)" }}
                  />
                </div>
              </HoverBlock>
            );
          })}
        </div>
      )}

      {state.users.length > 1 && byUser.length > 0 && (
        <div className="space-y-1.5 border-t pt-3">
          <p className="text-xs font-medium text-muted-foreground">Kişiye göre</p>
          {byUser.map(({ user, count, sp }) => (
            <HoverBlock key={user.id} hoverKey={`report:${sid}:openUser:${user.id}`} className="flex items-center gap-2 px-1 py-0.5 -mx-1 text-xs">
              <UserAvatar user={user} className="size-4" />
              <span className="truncate">{user.name}</span>
              <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                <b className="text-foreground">{count}</b> görev{sp > 0 ? ` · ${fmtSp(sp)} Efor` : ""}
              </span>
            </HoverBlock>
          ))}
        </div>
      )}

      <div className="border-t pt-2">
        <button
          type="button"
          onClick={() => setExpanded((x) => !x)}
          className="text-xs text-muted-foreground hover:text-foreground"
        >
          {expanded ? "Listeyi gizle" : `Görevleri göster (${open.tasks.length})`}
        </button>
        {expanded && (
          <ul className="mt-2 space-y-1">
            {open.tasks.map((t) => (
              <HoverRow key={t.id} hoverKey={`task:${t.id}`}>
                <button className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-xs hover:bg-accent" onClick={() => openTask(t.id)}>
                  <Assignees ids={t.assigneeIds} className="[&>*]:size-4 [&>*]:text-[8px]" />
                  <span className="min-w-0 flex-1 truncate">{t.title}</span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">{t.sp == null ? "puansız" : `${fmtSp(t.sp)} Efor`}</span>
                </button>
              </HoverRow>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function MissedSummaryView({ sid, summary }: { sid: number; summary: MissedSummary }) {
  const { state } = useStore();
  // Merge categories whose categoryId does not exist in state.categories into one "Kategorisiz" bucket.
  const mergedCatMap = new Map<number | null, { categoryId: number | null; items: number; sp: number }>();
  for (const row of summary.byCategory) {
    const cat = state.categories.find((c) => c.id === row.categoryId);
    const key = cat ? cat.id : null;
    const acc = mergedCatMap.get(key) ?? { categoryId: key, items: 0, sp: 0 };
    acc.items += row.items;
    acc.sp += row.sp;
    mergedCatMap.set(key, acc);
  }
  const mergedCategories = [...mergedCatMap.values()].sort((a, b) => b.items - a.items || b.sp - a.sp);
  const maxKind = Math.max(1, ...summary.byKind.map((k) => k.count));
  const maxCat = Math.max(1, ...mergedCategories.map((c) => c.items));
  const taskItems = summary.byKind.filter((k) => k.kind === "task" || k.kind === "recurring").reduce((n, k) => n + k.items, 0);

  return (
    <div className="space-y-4">
      <HoverBlock hoverKey={`report:${sid}:missedSummary`} className="grid grid-cols-3 gap-2 rounded-md bg-muted/50 p-2.5 text-center tabular-nums">
        <div>
          <p className="text-base font-semibold text-red-600 dark:text-red-400">{summary.totalCount}</p>
          <p className="text-[11px] text-muted-foreground">Kaçan kayıt</p>
        </div>
        <div>
          <p className="text-base font-semibold">{fmtSp(summary.totalSp)} Efor</p>
          <p className="text-[11px] text-muted-foreground">Kaçan puan</p>
        </div>
        <div>
          <p className="text-base font-semibold">{taskItems}</p>
          <p className="text-[11px] text-muted-foreground">Farklı görev</p>
        </div>
      </HoverBlock>

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">Türe göre</p>
        {summary.byKind.map((row) => {
          const meta = MISSED_KIND_META[row.kind];
          return (
            <HoverBlock key={row.kind} hoverKey={`report:${sid}:missedKind:${row.kind}`} className="space-y-1 p-1 -m-1">
              <div className="flex items-center gap-1.5 text-xs">
                {row.kind === "event" ? (
                  <CalendarClock className="size-3.5 shrink-0 text-muted-foreground" />
                ) : row.kind === "recurring" || row.kind === "habit" ? (
                  <Repeat className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <X className="size-3.5 shrink-0 text-red-500" />
                )}
                <span>{meta.label}</span>
                <span className="ml-auto text-muted-foreground tabular-nums">
                  <b className="text-foreground">{row.items}</b> {meta.unit}
                  {row.count > row.items ? ` (${row.count} parça)` : ""}
                  {row.sp > 0 ? ` · ${fmtSp(row.sp)} Efor` : ""}
                </span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full" style={{ width: `${(row.count / maxKind) * 100}%`, backgroundColor: meta.color }} />
              </div>
            </HoverBlock>
          );
        })}
      </div>

      {mergedCategories.length > 0 && (
        <div className="space-y-2 border-t pt-3">
          <p className="text-xs font-medium text-muted-foreground">Kategoriye göre</p>
          {mergedCategories.map((row) => {
            const cat = state.categories.find((c) => c.id === row.categoryId);
            return (
              <HoverBlock key={row.categoryId ?? 0} hoverKey={`report:${sid}:missedCat:${row.categoryId ?? 0}`} className="space-y-1 p-1 -m-1">
                <div className="flex items-center gap-1.5 text-xs">
                  <CategoryDot category={cat} />
                  <span className="truncate">{cat?.name ?? "Kategorisiz"}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                    <b className="text-foreground">{row.items}</b> görev{row.sp > 0 ? ` · ${fmtSp(row.sp)} Efor` : ""}
                  </span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full"
                    style={{ width: `${(row.items / maxCat) * 100}%`, backgroundColor: cat?.color ?? "var(--muted-foreground)" }}
                  />
                </div>
              </HoverBlock>
            );
          })}
        </div>
      )}
    </div>
  );
}
