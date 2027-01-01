// Metrics dashboard. Definitions: openwiki/metrics.md.
import type { HabitStats, Metrics, RetroItem, SprintStats } from "@shared/types.ts";
import { ArrowDown, ArrowUp, ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api } from "@/lib/api";
import { shortDate, weekLabel } from "@/lib/dates";
import { useStore } from "@/lib/store";
import { RETRO_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { CategoryDot, EmptyState, UserAvatar, fmtSp, spLabel } from "../common";
import { GridLegend, HabitCard } from "../HabitCards";

import { AXIS, Panel, SOURCE_COLOR, Tile, TOOLTIP } from "./parts";
import { SprintReport, useSprintReport } from "./SprintReport";
import { RetroColumns } from "../planning/RetroStep";

/** The active sprint's report and live retro (same columns as planning RetroStep), full width. */
function CurrentSprint({ sprint, person }: { sprint: SprintStats["sprint"]; person: number | null }) {
  const report = useSprintReport(sprint.id, person);
  if (!report) return null;
  return (
    <section className="space-y-4 rounded-lg border p-4 lg:col-span-2">
      <h3 className="text-sm font-medium">Bu hafta · {weekLabel(sprint)}</h3>
      <SprintReport report={report} hideOpen />
      <div className="space-y-2 border-t pt-4">
        <h4 className="text-sm font-medium">Hafta değerlendirmesi (Retro)</h4>
        <RetroColumns sprintId={sprint.id} person={person} />
      </div>
    </section>
  );
}

function SprintRow({ s }: { s: SprintStats }) {
  const { state } = useStore();
  const [open, setOpen] = useState(false);
  const [retro, setRetro] = useState<RetroItem[] | null>(null);
  const toggle = () => {
    setOpen(!open);
    if (!retro) void api.get<RetroItem[]>(`/api/retro/${s.sprint.id}`).then(setRetro);
  };
  return (
    <div className="border-b last:border-b-0">
      <button onClick={toggle} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-left text-sm">
        <span className="w-24 font-medium">{weekLabel(s.sprint, "short")}</span>
        <span className="w-28 text-xs text-muted-foreground">
          {shortDate(s.sprint.startDate)} – {shortDate(s.sprint.endDate)}
        </span>
        {s.perUser.map((p) => {
          const u = state.users.find((x) => x.id === p.userId);
          const hit = p.targetSp > 0 && p.doneSp >= p.targetSp;
          return (
            <span key={p.userId} className="flex items-center gap-1 tabular-nums">
              <UserAvatar user={u} className="size-4" />
              <span className={cn(hit && "font-medium")}>{fmtSp(p.doneSp)}</span>
              <span className="text-muted-foreground">/ {p.targetSp}</span>
              {hit && <span className="text-xs text-emerald-600">✓</span>}
            </span>
          );
        })}
        <span className="text-xs text-muted-foreground">{s.sprint.status === "active" ? "devam ediyor" : `${s.doneCount}/${s.taskCount} görev`}</span>
        <ChevronDown className={cn("ml-auto size-4 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div className="space-y-2 pb-3 text-sm">
          {s.sprint.goal && <p>🎯 {s.sprint.goal}</p>}
          {retro && retro.length === 0 && <p className="text-xs text-muted-foreground">Retro notu yok.</p>}
          {retro && retro.length > 0 && (
            <div className="grid gap-2 sm:grid-cols-3">
              {(["good", "bad", "try"] as const).map((k) => (
                <div key={k}>
                  <p className="text-xs font-medium text-muted-foreground">{RETRO_LABEL[k]}</p>
                  <ul className="list-disc pl-4 text-sm">
                    {retro.filter((r) => r.kind === k).map((r) => (
                      <li key={r.id}>{r.text}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Good habits: more is better. Definitions: openwiki/habits.md. */
function GoodHabitsPanel({ habits, person, className }: { habits: HabitStats[]; person: number | null; className?: string }) {
  return (
    <Panel
      className={className}
      title="İyi alışkanlıklar"
      hint="Çok olan iyidir. Izgara: son 18 hafta, her kare bir gün. Seri: hedefi tutturulan art arda dönem."
    >
      {habits.length === 0 && (
        <p className="text-sm text-muted-foreground">Takip edilen iyi alışkanlık yok. Tekrarlayanlar sayfasından ekleyin veya katılın.</p>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {habits.map((h) => (
          <HabitCard key={h.habitId} h={h} person={person} />
        ))}
      </div>
      {habits.length > 0 && <GridLegend text="Çerçeveli kare: bugün." />}
    </Panel>
  );
}

/** Carry-over rate per sprint: lower is better. Definitions: openwiki/metrics.md. */
function CarryOverPanel({ rows, sprints, className }: { rows: Metrics["carryOver"]; sprints: SprintStats[]; className?: string }) {
  const sprintById = new Map(sprints.map((s) => [s.sprint.id, s.sprint]));
  const data = rows.map((r) => {
    const sp = sprintById.get(r.sprintId);
    return { name: sp ? weekLabel(sp, "short") : `H${r.number}`, rate: Math.round(r.rate * 100), carried: r.carried, base: r.base };
  });
  const avg = rows.length ? Math.round((rows.reduce((s, r) => s + r.rate, 0) / rows.length) * 100) : null;
  const last = rows.at(-1);
  const prev = rows.at(-2);
  const diff = last && prev ? Math.round((last.rate - prev.rate) * 100) : 0;
  return (
    <Panel className={className} title="Devreden iş oranı" hint="Bir önceki haftadan devreden işlerin oranı. Az olan iyidir.">
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">İkinci haftadan sonra burada görünür.</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-6 text-xs text-muted-foreground tabular-nums">
            <div>
              <p>Son hafta</p>
              <p className="flex items-center gap-1 text-base font-semibold text-foreground">
                %{Math.round(last!.rate * 100)}
                {diff !== 0 && (
                  <span className={cn("flex items-center text-xs font-medium", diff < 0 ? "text-emerald-600" : "text-red-500")} title="Bir önceki haftaya göre">
                    {diff < 0 ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />}
                    {Math.abs(diff)} puan
                  </span>
                )}
              </p>
              <p>
                {last!.carried}/{last!.base} iş
              </p>
            </div>
            <div>
              <p>Ortalama</p>
              <p className="text-base font-semibold text-foreground">%{avg}</p>
              <p>{rows.length} hafta</p>
            </div>
          </div>
          <div className="h-44">
            <ResponsiveContainer>
              <LineChart data={data} margin={{ left: -20, right: 8, top: 4 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="name" tick={AXIS} tickLine={false} axisLine={false} />
                <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} unit="%" domain={[0, "auto"]} />
                <Tooltip
                  {...TOOLTIP}
                  cursor={{ stroke: "var(--border)" }}
                  formatter={(value, _name, item) => [`%${value} (${item.payload.carried}/${item.payload.base} iş)`, "Devreden"]}
                />
                <Line dataKey="rate" name="Devreden" stroke="var(--foreground)" strokeWidth={2} dot={{ r: 4 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </Panel>
  );
}

/** Bad habits: lower is better. Definitions: openwiki/habits.md. */
function HabitsPanel({ habits, person, className }: { habits: HabitStats[]; person: number | null; className?: string }) {
  return (
    <Panel
      className={className}
      title="Kötü alışkanlıklar"
      hint="Az olan iyidir. Izgara: son 18 hafta, renkli kare kayıt olan gün. Temiz: son kayıttan bu yana geçen gün."
    >
      {habits.length === 0 && (
        <p className="text-sm text-muted-foreground">Takip edilen kötü alışkanlık yok. Tekrarlayanlar sayfasından ekleyin veya katılın.</p>
      )}
      <div className="grid gap-3 lg:grid-cols-2">
        {habits.map((h) => (
          <HabitCard key={h.habitId} h={h} person={person} />
        ))}
      </div>
    </Panel>
  );
}

/** Whose numbers: null = all people (total), else one person. Saved on this device. */
function usePerson(): [number | null, (id: number | null) => void] {
  const [id, setId] = useState<number | null>(() => {
    try {
      const n = Number(localStorage.getItem("la.dashUser"));
      return n > 0 ? n : null;
    } catch {
      return null;
    }
  });
  const set = (next: number | null) => {
    try {
      localStorage.setItem("la.dashUser", next ? String(next) : "");
    } catch {}
    setId(next);
  };
  return [id, set];
}

function PersonPicker({ value, onChange }: { value: number | null; onChange: (id: number | null) => void }) {
  const { state } = useStore();
  const item = (active: boolean) =>
    cn("flex h-8 items-center gap-1.5 rounded-md px-3 text-sm transition-colors", active ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground");
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg bg-muted p-0.5" role="tablist" aria-label="Kimin metrikleri">
      <button type="button" role="tab" aria-selected={value === null} className={item(value === null)} onClick={() => onChange(null)}>
        Toplam
      </button>
      {state.users.map((u) => (
        <button key={u.id} type="button" role="tab" aria-selected={value === u.id} className={item(value === u.id)} onClick={() => onChange(u.id)}>
          <UserAvatar user={u} className="size-5" /> {u.name}
        </button>
      ))}
    </div>
  );
}

export default function DashboardPage() {
  const { state } = useStore();
  const [m, setM] = useState<Metrics | null>(null);
  const [person, setPerson] = usePerson();
  const v = state.versions;
  useEffect(() => {
    void api.get<Metrics>(`/api/metrics${person ? `?userId=${person}` : ""}`).then(setM);
  }, [person, state.activeGroupId, v["task.upsert"], v["habitLog.upsert"], v["habitLog.delete"], v["habit.changed"], state.activeSprint?.id]);

  const picker = (
    <div className="flex flex-wrap items-center gap-2">
      <PersonPicker value={person} onChange={setPerson} />
      <p className="text-xs text-muted-foreground">
        {person ? "Sadece bu kişinin işleri. Ortak görev iki kişiye de sayılır." : "Herkesin işleri; ortak görev bir kez sayılır."}
      </p>
    </div>
  );

  if (!m) return <p className="text-sm text-muted-foreground">Yükleniyor…</p>;
  if (m.sprints.length === 0)
    return (
      <div className="space-y-4">
        {picker}
        <EmptyState title="Henüz hafta yok. İlk haftayı tamamlayınca metrikler burada görünür." />
        <HabitsPanel habits={m.habits.filter((h) => h.kind === "bad")} person={person} />
        <GoodHabitsPanel habits={m.habits.filter((h) => h.kind === "good")} person={person} />
      </div>
    );

  const users = state.users;
  const closed = m.sprints.filter((s) => s.sprint.status === "closed");
  const current = m.sprints.find((s) => s.sprint.status === "active");
  const last3 = closed.slice(-3);
  const avgVelocity = last3.length ? Math.round(last3.reduce((s, x) => s + x.totalDoneSp, 0) / last3.length) : null;
  const lastCarry = m.carryOver.at(-1);

  const hasBadHabitSp = m.sprints.some((s) => s.badHabitSp > 0);
  const velocity = m.sprints.map((s) => ({
    name: weekLabel(s.sprint, "short"),
    ...Object.fromEntries(s.perUser.map((p) => [`u${p.userId}`, p.doneSp])),
    target: s.perUser.reduce((a, p) => a + p.targetSp, 0),
    total: s.totalDoneSp,
    potential: s.totalDoneSp + s.badHabitSp,
  }));
  // Done SP per source plus bad-habit opportunity-cost SP (with a person filter: that person's items).
  const split = m.sprints.map((s) => ({
    name: weekLabel(s.sprint, "short"),
    task: s.bySource.task.done,
    event: s.bySource.event.done,
    habit: s.bySource.habit.done,
    badHabit: s.badHabitSp,
  }));
  const catTotal = Math.max(1, ...m.categories.map((c) => c.recentSp));

  return (
    <div className="space-y-4">
      {picker}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Tile
          label="Bu hafta"
          value={current ? `${fmtSp(current.totalDoneSp)} Efor` : "—"}
          sub={current ? `${fmtSp(current.totalPlannedSp)} Efor planlandı` : "aktif hafta yok"}
        />
        <Tile label="Ortalama hız" value={avgVelocity != null ? `${avgVelocity} Efor` : "—"} sub={person ? "son 3 hafta" : "son 3 hafta, toplam"} />
        <Tile
          label="Hedef tutma"
          value={(() => {
            const t = m.hitRate.find((h) => h.userId === null)!;
            return t.total ? `%${Math.round((t.hit / t.total) * 100)}` : "—";
          })()}
          sub={m.hitRate
            .filter((h) => h.userId !== null)
            .map((h) => `${users.find((u) => u.id === h.userId)?.name} ${h.hit}/${h.total}`)
            .join(" · ")}
        />
        <Tile label="Devreden iş oranı" value={lastCarry ? `%${Math.round(lastCarry.rate * 100)}` : "—"} sub="son hafta" />
        <Tile
          label="Plan dışı iş"
          value={current ? `${current.unplannedCount} iş` : "—"}
          sub={current ? `${fmtSp(current.unplannedSp)} Efor · bu hafta` : undefined}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Haftalık Efor" hint="Hafta başına tamamlanan Efor.">
          <div className="h-56">
            <ResponsiveContainer>
              <BarChart data={velocity} barGap={2} margin={{ left: -20, right: 4, top: 4 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="name" tick={AXIS} tickLine={false} axisLine={false} />
                <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...TOOLTIP} />
                <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
                {person ? (
                  users
                    .filter((u) => u.id === person)
                    .map((u) => <Bar key={u.id} dataKey={`u${u.id}`} name={u.name} fill={u.color} radius={[4, 4, 0, 0]} maxBarSize={28} />)
                ) : (
                  <Bar dataKey="total" name="Toplam" fill="var(--primary)" radius={[4, 4, 0, 0]} maxBarSize={28} />
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel title="Toplam Efor ve hedef" hint="Tamamlanan toplam Efor ile hedefin değişimi. Kırmızı çizgi: kötü alışkanlık vakti de eklenseydi.">
          <div className="h-56">
            <ResponsiveContainer>
              <LineChart data={velocity} margin={{ left: -20, right: 8, top: 4 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="name" tick={AXIS} tickLine={false} axisLine={false} />
                <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...TOOLTIP} cursor={{ stroke: "var(--border)" }} />
                <Legend iconType="plainline" wrapperStyle={{ fontSize: 12 }} />
                <Line dataKey="total" name="Tamamlanan" stroke="var(--foreground)" strokeWidth={2} dot={{ r: 4 }} />
                <Line dataKey="target" name="Hedef" stroke="var(--muted-foreground)" strokeWidth={2} strokeDasharray="4 4" dot={false} />
                {hasBadHabitSp && (
                  <Line dataKey="potential" name="Potansiyel" stroke="#ef4444" strokeWidth={1.5} strokeDasharray="3 3" dot={false} />
                )}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel title="Efor dağılımı" hint="Hafta başına tamamlanan Efor: görevler, etkinlikler ve iyi alışkanlıklar. Kırmızı kısım: kötü alışkanlık kayıp kapasitesi (tamamlanana dahil değil).">
          <div className="h-56">
            <ResponsiveContainer>
              <BarChart data={split} margin={{ left: -20, right: 4, top: 4 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="name" tick={AXIS} tickLine={false} axisLine={false} />
                <YAxis tick={AXIS} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...TOOLTIP} />
                <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="task" name="Görevler" stackId="sp" fill="var(--primary)" maxBarSize={28} />
                <Bar dataKey="event" name="Etkinlikler" stackId="sp" fill={SOURCE_COLOR.event} maxBarSize={28} />
                <Bar dataKey="habit" name="İyi alışkanlıklar" stackId="sp" fill={SOURCE_COLOR.habit} radius={hasBadHabitSp ? [0, 0, 0, 0] : [4, 4, 0, 0]} maxBarSize={28} />
                {hasBadHabitSp && (
                  <Bar
                    dataKey="badHabit"
                    name="Kötü alışkanlık (kayıp)"
                    stackId="sp"
                    fill="#ef4444"
                    fillOpacity={0.35}
                    stroke="#ef4444"
                    strokeDasharray="3 2"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                  />
                )}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        {current && <CurrentSprint sprint={current.sprint} person={person} />}

        <Panel title="Kategoriler" hint="Son 4 haftada tamamlanan Efor.">
          {m.categories.length === 0 && <p className="text-sm text-muted-foreground">Henüz tamamlanan görev yok.</p>}
          <div className="space-y-2.5">
            {[...m.categories]
              .sort((a, b) => b.recentSp - a.recentSp)
              .map((c) => {
                const cat = state.categories.find((x) => x.id === c.categoryId);
                return (
                  <div key={c.categoryId ?? 0} className="space-y-1">
                    <div className="flex items-center gap-2 text-sm">
                      <CategoryDot category={cat} />
                      <span>{cat?.name ?? "Kategorisiz"}</span>
                      <span className="ml-auto text-muted-foreground tabular-nums">
                        {fmtSp(c.recentSp)} Efor <span className="text-xs">(toplam {fmtSp(c.allSp)})</span>
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-muted">
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${(c.recentSp / catTotal) * 100}%`, backgroundColor: cat?.color ?? "var(--muted-foreground)" }}
                      />
                    </div>
                  </div>
                );
              })}
          </div>
        </Panel>

        <CarryOverPanel rows={m.carryOver} sprints={m.sprints} />

        <GoodHabitsPanel habits={m.habits.filter((h) => h.kind === "good")} person={person} className="lg:col-span-2" />

        <HabitsPanel habits={m.habits.filter((h) => h.kind === "bad")} person={person} className="lg:col-span-2" />

        <Panel title="Plan dışı işler" hint="Hafta başladıktan sonra eklenen işler. Pay: tamamlanan Efor içindeki oranı.">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="pb-1 font-normal">Hafta</th>
                <th className="pb-1 font-normal">İş</th>
                <th className="pb-1 font-normal">Efor</th>
                <th className="pb-1 text-right font-normal">Pay</th>
              </tr>
            </thead>
            <tbody className="tabular-nums">
              {[...m.sprints].reverse().map((s) => (
                <tr key={s.sprint.id} className="border-t">
                  <td className="py-1.5">{weekLabel(s.sprint, "short")}</td>
                  <td>{s.unplannedCount}</td>
                  <td>
                    {fmtSp(s.unplannedDoneSp)} / {fmtSp(s.unplannedSp)}
                  </td>
                  <td className="text-right text-muted-foreground">
                    {s.totalDoneSp ? `%${Math.round((s.unplannedDoneSp / s.totalDoneSp) * 100)}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        <Panel title="Tahmin doğruluğu" hint="Efor değerine göre 'Devam ediyor'dan 'Tamamlandı'ya geçen medyan süre.">
          {m.estimateAccuracy.length === 0 ? (
            <p className="text-sm text-muted-foreground">Veri için görevleri önce "Devam ediyor"a taşıyın.</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="pb-1 font-normal">Efor</th>
                  <th className="pb-1 font-normal">Medyan süre</th>
                  <th className="pb-1 text-right font-normal">Görev</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {m.estimateAccuracy.map((e) => (
                  <tr key={e.sp} className="border-t">
                    <td className="py-1.5 font-medium">{spLabel(e.sp)}</td>
                    <td>{e.medianHours < 24 ? `${e.medianHours} sa` : `${Math.round((e.medianHours / 24) * 10) / 10} gün`}</td>
                    <td className="text-right text-muted-foreground">{e.count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Panel>
      </div>

      <Panel title="Geçmiş haftalar" hint="Satıra dokunarak hedef ve değerlendirme notlarını açın.">
        <div>
          {[...m.sprints].reverse().map((s) => (
            <SprintRow key={s.sprint.id} s={s} />
          ))}
        </div>
      </Panel>
    </div>
  );
}
