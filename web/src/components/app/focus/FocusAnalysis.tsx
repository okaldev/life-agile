import type { FocusStats } from "@shared/types.ts";
import { useEffect, useMemo, useState } from "react";
import {
  Bar,
  BarChart,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { api, ApiError } from "@/lib/api";
import { addDays, fmt, todayLocal } from "@/lib/dates";
import { durationLabel, localDate } from "@/lib/focus";
import { usePartner, useStore } from "@/lib/store";
import {
  BREAK_CATEGORY_LABEL,
  INTERRUPT_LABEL,
  WEEKDAY_SHORT,
} from "@/lib/strings";
import { AXIS, Panel, Tile, TOOLTIP } from "../dashboard/parts";

const MIN = 60_000;
const RANGES = [7, 28, 90];
const ENOUGH_DAYS = 14;

const short = (ms: number) =>
  ms > 0 && ms < MIN ? "1 dk'dan kısa" : durationLabel(ms);
const hoursAxis = (ms: number) => `${Math.round((ms / 3_600_000) * 10) / 10}`;

export function useFocusPrefs(): [
  { shareStats: boolean; checkMin: number } | null,
  (p: Partial<{ shareStats: boolean; checkMin: number }>) => void,
] {
  const [prefs, setPrefs] = useState<{
    shareStats: boolean;
    checkMin: number;
  } | null>(null);
  useEffect(() => {
    void api
      .get<{ shareStats: boolean; checkMin: number }>("/api/focus/prefs")
      .then(setPrefs);
  }, []);
  const update = (p: Partial<{ shareStats: boolean; checkMin: number }>) =>
    void api
      .patch<{ shareStats: boolean; checkMin: number }>("/api/focus/prefs", p)
      .then(setPrefs);
  return [prefs, update];
}

export function ShareSwitch() {
  const [prefs, update] = useFocusPrefs();
  const partner = usePartner();
  return (
    <label className="flex items-center gap-3">
      <span className="flex-1">
        <span className="block text-sm">
          {partner
            ? `${partner.name} analizimi görsün`
            : "Partnerim analizimi görsün"}
        </span>
        <span className="block text-xs text-muted-foreground">
          Açıkken partnerin odak analizini ve sprint raporundaki odak saatlerini
          görür. Kayıtların tek tek açılmaz.
        </span>
      </span>
      <Switch
        checked={!!prefs?.shareStats}
        disabled={!prefs}
        onCheckedChange={(v) => update({ shareStats: v })}
      />
    </label>
  );
}

function insights(s: FocusStats, self: boolean): string[] {
  const out: string[] = [];
  const hours = s.byHour
    .map((ms, h) => ({ h, ms }))
    .filter((x) => x.ms >= 10 * MIN);
  if (hours.length >= 3) {
    const top = [...hours]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 3)
      .map((x) => x.h)
      .sort((a, b) => a - b);
    out.push(
      `En çok ${top.map((h) => `${String(h).padStart(2, "0")}:00`).join(", ")} saatlerinde ${self ? "çalışıyorsun" : "çalışıyor"}.`,
    );
  }
  if (s.plan.rounds >= 4) {
    const rate = s.plan.onPlan / s.plan.rounds;
    if (rate < 0.6)
      out.push(
        `Süreli blokların %${Math.round(rate * 100)}'i planlanan süreye ulaştı. Daha kısa bloklar denemek işe yarayabilir.`,
      );
    else if (rate >= 0.85)
      out.push(
        `Süreli blokların %${Math.round(rate * 100)}'i plana uygun bitti.`,
      );
  }
  if (s.breaks.planned >= 4 && s.breaks.overrun / s.breaks.planned >= 0.5)
    out.push(
      `Araların ${s.breaks.overrun}/${s.breaks.planned} tanesi planlanandan 2 dk'dan fazla uzun sürdü.`,
    );
  const kinds = s.breakKinds.filter(
    (k) => k.nextCount >= 3 && k.nextAvgWorkMs !== null,
  );
  if (kinds.length >= 2) {
    const all =
      kinds.reduce((sum, k) => sum + k.nextAvgWorkMs! * k.nextCount, 0) /
      kinds.reduce((sum, k) => sum + k.nextCount, 0);
    const worst = [...kinds].sort(
      (a, b) => a.nextAvgWorkMs! - b.nextAvgWorkMs!,
    )[0];
    const best = [...kinds].sort(
      (a, b) => b.nextAvgWorkMs! - a.nextAvgWorkMs!,
    )[0];
    const name = (k: (typeof kinds)[number]) =>
      k.name ?? BREAK_CATEGORY_LABEL[k.category];
    if (all - worst.nextAvgWorkMs! >= 5 * MIN)
      out.push(
        `"${name(worst)}" arasından sonraki bloklar ortalamadan ${durationLabel(all - worst.nextAvgWorkMs!)} kısa.`,
      );
    if (best.nextAvgWorkMs! - all >= 5 * MIN)
      out.push(
        `"${name(best)}" arasından sonraki bloklar ortalamadan ${durationLabel(best.nextAvgWorkMs! - all)} uzun.`,
      );
  }
  const work = s.totals.workMs;
  if (work >= 60 * MIN && s.totals.interruptionMs > 0) {
    const perHour =
      s.interruptions.reduce((n, x) => n + x.count, 0) / (work / 3_600_000);
    if (perHour >= 1)
      out.push(
        `Çalışma saati başına ${perHour.toFixed(1).replace(".", ",")} kesinti oluyor.`,
      );
  }
  return out;
}

function Stats({ s, self }: { s: FocusStats; self: boolean }) {
  const { state } = useStore();
  const days = s.days.map((d) => ({
    name: s.days.length > 14 ? fmt(d.date, "d.M") : fmt(d.date, "EEE d"),
    work: d.workMs,
  }));
  const peak = Math.max(...s.byHour);
  const hours = s.byHour.map((ms, h) => ({
    name: String(h).padStart(2, "0"),
    work: ms,
  }));
  const weekdays = s.byWeekday.map((ms, i) => ({
    name: WEEKDAY_SHORT[i],
    work: ms,
  }));
  const notes = insights(s, self);
  const span = s.firstDate
    ? Math.round(
        (Date.parse(todayLocal()) - Date.parse(s.firstDate)) / 86_400_000,
      ) + 1
    : 0;
  const t = s.totals;
  const interruptions = s.interruptions.reduce((n, x) => n + x.count, 0);
  return (
    <div className="space-y-4">
      {(span < ENOUGH_DAYS || t.sessions === 0) && (
        <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
          {span === 0
            ? "Henüz kayıt yok."
            : t.sessions === 0
              ? "Bu aralıkta kayıt yok."
              : `${span} günlük kayıt var.`}
          {span < ENOUGH_DAYS &&
            ` Yorumlar yaklaşık ${ENOUGH_DAYS} günlük kayıttan sonra daha anlamlı olur.`}
        </p>
      )}
      {t.sessions > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Tile
              label="Odak süresi"
              value={durationLabel(t.workMs)}
              sub={
                t.activeDays
                  ? `${t.activeDays} gün · günde ${durationLabel(t.workMs / t.activeDays)}`
                  : "—"
              }
            />
            <Tile
              label="Oturum"
              value={t.sessions}
              sub={
                t.sessions ? `ortalama ${durationLabel(t.avgSessionMs)}` : "—"
              }
            />
            <Tile
              label="Plana uyum"
              value={
                s.plan.rounds
                  ? `%${Math.round((s.plan.onPlan / s.plan.rounds) * 100)}`
                  : "—"
              }
              sub={
                s.plan.rounds
                  ? `${s.plan.onPlan}/${s.plan.rounds} süreli blok · ${durationLabel(s.plan.workMs)} / ${durationLabel(s.plan.plannedMs)}`
                  : "Süreli blok yok"
              }
            />
            <Tile
              label="Kesinti"
              value={interruptions}
              sub={interruptions ? short(t.interruptionMs) : "—"}
            />
            <Tile
              label="Ara"
              value={s.breaks.count}
              sub={
                s.breaks.count
                  ? `ortalama ${durationLabel(s.breaks.avgMs)}${s.breaks.planned ? ` · plan ${durationLabel(s.breaks.avgPlannedMs)}` : ""}`
                  : "—"
              }
            />
            <Tile
              label="İptal · kendiliğinden kapanan"
              value={`${t.cancelled} · ${t.autoStopped}`}
              sub={`${t.finished} oturum bitirildi`}
            />
          </div>

          {notes.length > 0 && (
            <Panel title="Gözlemler">
              <ul className="list-disc space-y-1 pl-5 text-sm">
                {notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Panel>
          )}

          <Panel title="Günlere göre" hint="Saat">
            <div className="h-44">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={days} margin={{ left: -24, right: 4, top: 4 }}>
                  <XAxis
                    dataKey="name"
                    tick={AXIS}
                    tickLine={false}
                    axisLine={false}
                    interval="preserveStartEnd"
                  />
                  <YAxis
                    tick={AXIS}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={hoursAxis}
                  />
                  <Tooltip
                    {...TOOLTIP}
                    formatter={(v) => [durationLabel(Number(v)), "Odak"]}
                  />
                  <Bar
                    dataKey="work"
                    fill="#10b981"
                    radius={[4, 4, 0, 0]}
                    maxBarSize={28}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </Panel>

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="Saatlere göre" hint="Toplam odak, en yoğun saat koyu">
              <div className="h-40">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={hours}
                    margin={{ left: -24, right: 4, top: 4 }}
                  >
                    <XAxis
                      dataKey="name"
                      tick={AXIS}
                      tickLine={false}
                      axisLine={false}
                      interval={2}
                    />
                    <YAxis
                      tick={AXIS}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={hoursAxis}
                    />
                    <Tooltip
                      {...TOOLTIP}
                      labelFormatter={(l) => `${l}:00`}
                      formatter={(v) => [durationLabel(Number(v)), "Odak"]}
                    />
                    <Bar dataKey="work" radius={[3, 3, 0, 0]}>
                      {hours.map((h) => (
                        <Cell
                          key={h.name}
                          fill={
                            peak > 0 && h.work === peak ? "#047857" : "#6ee7b7"
                          }
                        />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </Panel>
            <Panel title="Haftanın günlerine göre" hint="Toplam odak">
              <div className="h-40">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={weekdays}
                    margin={{ left: -24, right: 4, top: 4 }}
                  >
                    <XAxis
                      dataKey="name"
                      tick={AXIS}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      tick={AXIS}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={hoursAxis}
                    />
                    <Tooltip
                      {...TOOLTIP}
                      formatter={(v) => [durationLabel(Number(v)), "Odak"]}
                    />
                    <Bar
                      dataKey="work"
                      fill="#10b981"
                      radius={[4, 4, 0, 0]}
                      maxBarSize={32}
                    />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </Panel>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel
              title="Ara türü ve sonraki blok"
              hint="Bir ara türünden sonraki turda ortalama çalışma ve kesinti"
            >
              {s.breakKinds.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Türü seçilmiş ara yok.
                </p>
              ) : (
                <table className="w-full text-sm">
                  <thead className="text-xs text-muted-foreground">
                    <tr>
                      <th className="pb-1 text-left font-normal">Tür</th>
                      <th className="pb-1 text-right font-normal">Kez</th>
                      <th className="pb-1 text-right font-normal">Süre</th>
                      <th className="pb-1 text-right font-normal">
                        Sonraki blok
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.breakKinds.map((k) => (
                      <tr
                        key={`${k.category}:${k.activityId}`}
                        className="border-t"
                      >
                        <td className="py-1">
                          {BREAK_CATEGORY_LABEL[k.category]}
                          {k.name && (
                            <span className="text-muted-foreground">
                              : {k.name}
                            </span>
                          )}
                        </td>
                        <td className="py-1 text-right tabular-nums">
                          {k.count}
                        </td>
                        <td className="py-1 text-right tabular-nums">
                          {durationLabel(k.avgMs)}
                        </td>
                        <td className="py-1 text-right tabular-nums">
                          {k.nextAvgWorkMs === null ? (
                            "—"
                          ) : (
                            <>
                              {durationLabel(k.nextAvgWorkMs)}
                              {k.nextAvgInterruptions ? (
                                <span className="text-muted-foreground">
                                  {" "}
                                  ·{" "}
                                  {k.nextAvgInterruptions
                                    .toFixed(1)
                                    .replace(".", ",")}{" "}
                                  kesinti
                                </span>
                              ) : null}
                            </>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Panel>
            <Panel title="Kesintiler">
              {s.interruptions.length === 0 ? (
                <p className="text-sm text-muted-foreground">Kesinti yok.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {s.interruptions.map((x) => (
                    <li key={x.reason} className="flex justify-between">
                      <span>{INTERRUPT_LABEL[x.reason]}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {x.count} kez · {short(x.ms)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Panel title="En çok çalışılan görevler">
              {s.tasks.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  Göreve yazılmış süre yok.
                </p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {s.tasks.map((x) => (
                    <li key={x.taskId} className="flex gap-2">
                      <span className="min-w-0 flex-1 truncate">
                        {state.tasks[x.taskId]?.title ??
                          "Başka sprintten bir görev"}
                      </span>
                      <span className="tabular-nums text-muted-foreground">
                        {durationLabel(x.ms)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <Panel title="İptal edilen oturumlar">
              {s.cancels.length === 0 ? (
                <p className="text-sm text-muted-foreground">İptal yok.</p>
              ) : (
                <ul className="space-y-1 text-sm">
                  {s.cancels.map((x) => (
                    <li key={x.startedAt} className="flex gap-2">
                      <span className="shrink-0 text-muted-foreground">
                        {fmt(localDate(x.startedAt), "d MMM")}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {x.reason}
                      </span>
                      <span className="tabular-nums text-muted-foreground">
                        {short(x.workMs)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}

export function FocusAnalysis() {
  const { state } = useStore();
  const partner = usePartner();
  const [days, setDays] = useState(28);
  const [who, setWho] = useState<number | null>(null);
  const [sharing, setSharing] = useState<number[]>([]);
  const [stats, setStats] = useState<FocusStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = state.versions["focus.changed"] ?? 0;
  const to = todayLocal();
  const from = addDays(to, -(days - 1));
  const userId = who ?? state.me?.id ?? null;

  useEffect(() => {
    void api.get<number[]>("/api/focus/sharing").then(setSharing);
  }, [version]);

  useEffect(() => {
    if (!userId) return;
    setError(null);
    api
      .get<FocusStats>(
        `/api/focus/stats?userId=${userId}&from=${from}&to=${to}`,
      )
      .then(setStats)
      .catch((e) => {
        setStats(null);
        setError(
          e instanceof ApiError && e.status === 403
            ? "Bu kişi odak analizini paylaşmıyor."
            : "Analiz yüklenemedi.",
        );
      });
  }, [userId, from, to, version]);

  const people = useMemo(
    () =>
      [
        state.me,
        partner && sharing.includes(partner.id) ? partner : null,
      ].filter((x): x is NonNullable<typeof x> => !!x),
    [state.me, partner, sharing],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {people.length > 1 &&
          people.map((p) => (
            <Button
              key={p.id}
              size="sm"
              variant={userId === p.id ? "default" : "outline"}
              onClick={() => setWho(p.id)}
            >
              {p.id === state.me?.id ? "Ben" : p.name}
            </Button>
          ))}
        <div className="ml-auto flex gap-1.5">
          {RANGES.map((r) => (
            <Button
              key={r}
              size="sm"
              variant={days === r ? "default" : "outline"}
              onClick={() => setDays(r)}
            >
              Son {r} gün
            </Button>
          ))}
        </div>
      </div>
      {error && <p className="text-sm text-muted-foreground">{error}</p>}
      {stats && <Stats s={stats} self={userId === state.me?.id} />}
      {userId === state.me?.id && (
        <div className="rounded-lg border p-3">
          <ShareSwitch />
        </div>
      )}
    </div>
  );
}
