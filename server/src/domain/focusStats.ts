import type { BreakCategory, FocusDay, FocusSession, FocusStats, InterruptReason } from "../../../shared/types.ts";
import { spanMs } from "./focus.ts";
import { addDays, localNow, localToUtc } from "./time.ts";

const MIN = 60_000;
const ON_PLAN = 0.9;
const OVERRUN_GRACE_MS = 2 * MIN;

export function workByHour(sessions: FocusSession[], now: number): number[] {
  const out = Array.from({ length: 24 }, () => 0);
  for (const s of sessions)
    for (const seg of s.segments) {
      if (seg.kind !== "work") continue;
      let t = Date.parse(seg.startedAt);
      const end = seg.endedAt ? Date.parse(seg.endedAt) : now;
      while (t < end) {
        const ln = localNow(new Date(t));
        const hour = Number(ln.time.slice(0, 2));
        const boundary =
          hour === 23 ? localToUtc(addDays(ln.date, 1), "00:00").getTime() : localToUtc(ln.date, `${String(hour + 1).padStart(2, "0")}:00`).getTime();
        const stop = Math.min(end, boundary > t ? boundary : t + MIN);
        out[hour] += stop - t;
        t = stop;
      }
    }
  return out;
}

export function workByWeekday(days: FocusDay[]): number[] {
  const out = Array.from({ length: 7 }, () => 0);
  for (const d of days) out[localNow(localToUtc(d.date, "12:00")).weekday] += d.workMs;
  return out;
}

function roundWork(s: FocusSession, roundId: number, now: number): number {
  const round = s.rounds.find((r) => r.id === roundId);
  const ms = s.segments.filter((x) => x.kind === "work" && x.roundId === roundId).reduce((sum, x) => sum + spanMs(x, now), 0);
  return Math.max(0, ms - (round?.lostMin ?? 0) * MIN);
}

export function computeFocusStats(
  sessions: FocusSession[],
  days: FocusDay[],
  opts: { from: string; to: string; firstDate: string | null; now: number },
): FocusStats {
  const { now } = opts;
  const ended = sessions.filter((s) => s.status !== "active");
  const totals = {
    workMs: days.reduce((s, d) => s + d.workMs, 0),
    breakMs: days.reduce((s, d) => s + d.breakMs, 0),
    interruptionMs: days.reduce((s, d) => s + d.interruptionMs, 0),
    sessions: sessions.length,
    finished: sessions.filter((s) => s.status === "finished").length,
    cancelled: sessions.filter((s) => s.status === "cancelled").length,
    autoStopped: sessions.filter((s) => s.status === "auto_stopped").length,
    activeDays: days.filter((d) => d.workMs >= MIN).length,
    avgSessionMs: ended.length ? Math.round(ended.reduce((s, x) => s + x.workMs, 0) / ended.length) : 0,
  };

  const plan = { rounds: 0, onPlan: 0, plannedMs: 0, workMs: 0 };
  for (const s of sessions) {
    if (s.mode !== "timed") continue;
    const last = s.segments[s.segments.length - 1];
    for (const r of s.rounds) {
      if (r.workMin === null) continue;
      if (s.status === "active" && r.id === last?.roundId) continue;
      if (!s.segments.some((x) => x.kind === "work" && x.roundId === r.id)) continue;
      const planned = (r.workMin + r.extraMin) * MIN;
      const work = roundWork(s, r.id, now);
      plan.rounds++;
      plan.plannedMs += planned;
      plan.workMs += work;
      if (work >= planned * ON_PLAN) plan.onPlan++;
    }
  }

  const reasons = new Map<InterruptReason, { count: number; ms: number }>();
  for (const s of sessions)
    for (const seg of s.segments) {
      if (seg.kind !== "interruption") continue;
      const key = seg.reason ?? "other";
      const x = reasons.get(key) ?? { count: 0, ms: 0 };
      x.count++;
      x.ms += spanMs(seg, now);
      reasons.set(key, x);
    }

  const breaks = { count: 0, planned: 0, overrun: 0, totalMs: 0, plannedMs: 0 };
  const kinds = new Map<string, { category: BreakCategory; activityId: number | null; count: number; ms: number; nextCount: number; nextWorkMs: number; nextInterruptions: number }>();
  for (const s of sessions)
    for (const seg of s.segments) {
      if (seg.kind !== "break" || !seg.endedAt) continue;
      const ms = spanMs(seg, now);
      const round = s.rounds.find((r) => r.id === seg.roundId);
      breaks.count++;
      breaks.totalMs += ms;
      if (round?.breakMin) {
        breaks.planned++;
        breaks.plannedMs += round.breakMin * MIN;
        if (ms > round.breakMin * MIN + OVERRUN_GRACE_MS) breaks.overrun++;
      }
      if (!seg.breakCategory) continue;
      const key = `${seg.breakCategory}:${seg.breakActivityId ?? ""}`;
      const k = kinds.get(key) ?? { category: seg.breakCategory, activityId: seg.breakActivityId, count: 0, ms: 0, nextCount: 0, nextWorkMs: 0, nextInterruptions: 0 };
      k.count++;
      k.ms += ms;
      const next = round ? s.rounds.find((r) => r.idx === round.idx + 1) : undefined;
      if (next && s.segments.some((x) => x.kind === "work" && x.roundId === next.id) && !(s.status === "active" && s.segments[s.segments.length - 1]?.roundId === next.id)) {
        k.nextCount++;
        k.nextWorkMs += roundWork(s, next.id, now);
        k.nextInterruptions += s.segments.filter((x) => x.kind === "interruption" && x.roundId === next.id).length;
      }
      kinds.set(key, k);
    }

  const taskMs = new Map<number, number>();
  for (const s of sessions)
    for (const seg of s.segments) if (seg.kind === "work" && seg.taskId) taskMs.set(seg.taskId, (taskMs.get(seg.taskId) ?? 0) + spanMs(seg, now));

  return {
    from: opts.from,
    to: opts.to,
    firstDate: opts.firstDate,
    days,
    totals,
    byHour: workByHour(sessions, now),
    byWeekday: workByWeekday(days),
    plan,
    interruptions: [...reasons.entries()].map(([reason, x]) => ({ reason, ...x })).sort((a, b) => b.count - a.count),
    cancels: sessions.filter((s) => s.status === "cancelled").map((s) => ({ startedAt: s.startedAt, reason: s.cancelReason ?? "", workMs: s.workMs })),
    breaks: {
      count: breaks.count,
      overrun: breaks.overrun,
      planned: breaks.planned,
      avgMs: breaks.count ? Math.round(breaks.totalMs / breaks.count) : 0,
      avgPlannedMs: breaks.planned ? Math.round(breaks.plannedMs / breaks.planned) : 0,
    },
    breakKinds: [...kinds.values()]
      .map((k) => ({
        category: k.category,
        activityId: k.activityId,
        count: k.count,
        avgMs: Math.round(k.ms / k.count),
        nextCount: k.nextCount,
        nextAvgWorkMs: k.nextCount ? Math.round(k.nextWorkMs / k.nextCount) : null,
        nextAvgInterruptions: k.nextCount ? k.nextInterruptions / k.nextCount : null,
      }))
      .sort((a, b) => b.count - a.count),
    tasks: [...taskMs.entries()]
      .map(([taskId, ms]) => ({ taskId, ms }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 8),
  };
}
