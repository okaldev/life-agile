import type { FocusDay, FocusSegmentKind } from "../../../shared/types.ts";
import { addDays, localToUtc, today } from "./time.ts";

export interface SpanLike {
  kind: FocusSegmentKind;
  startedAt: string;
  endedAt: string | null;
  roundId?: number;
}

const MIN = 60_000;

export function spanMs(s: Pick<SpanLike, "startedAt" | "endedAt">, now: number): number {
  const end = s.endedAt ? Date.parse(s.endedAt) : now;
  return Math.max(0, end - Date.parse(s.startedAt));
}

export interface Totals {
  workMs: number;
  breakMs: number;
  interruptionMs: number;
}

export function totals(segments: SpanLike[], lostMin: number, now: number): Totals {
  const t: Totals = { workMs: 0, breakMs: 0, interruptionMs: 0 };
  for (const s of segments) {
    const ms = spanMs(s, now);
    if (s.kind === "work") t.workMs += ms;
    else if (s.kind === "break") t.breakMs += ms;
    else t.interruptionMs += ms;
  }
  t.workMs = Math.max(0, t.workMs - lostMin * MIN);
  return t;
}

export function roundWorkMs(segments: SpanLike[], roundId: number, now: number): number {
  return segments.filter((s) => s.kind === "work" && s.roundId === roundId).reduce((sum, s) => sum + spanMs(s, now), 0);
}

export function blockEnd(plannedMin: number, closedWorkMs: number, openStartedAt: string): number {
  return Date.parse(openStartedAt) + Math.max(0, plannedMin * MIN - closedWorkMs);
}

export function splitByDay(segments: SpanLike[], now: number): Map<string, Totals> {
  const out = new Map<string, Totals>();
  for (const s of segments) {
    let start = Date.parse(s.startedAt);
    const end = s.endedAt ? Date.parse(s.endedAt) : now;
    let date = today(new Date(start));
    while (start < end) {
      const boundary = localToUtc(addDays(date, 1), "00:00").getTime();
      const part = Math.min(end, boundary) - start;
      const t = out.get(date) ?? { workMs: 0, breakMs: 0, interruptionMs: 0 };
      if (s.kind === "work") t.workMs += part;
      else if (s.kind === "break") t.breakMs += part;
      else t.interruptionMs += part;
      out.set(date, t);
      start = boundary;
      date = addDays(date, 1);
    }
  }
  return out;
}

export function dayList(byDay: Map<string, Totals>, from: string, to: string): FocusDay[] {
  const days: FocusDay[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const t = byDay.get(d) ?? { workMs: 0, breakMs: 0, interruptionMs: 0 };
    days.push({ date: d, ...t });
  }
  return days;
}

export function minutesLost(ms: number): number {
  return Math.round(ms / MIN);
}

export const CHECK_EVERY_MIN = 60;
export const CHECK_ANSWER_MIN = 15;
export const BREAK_GRACE_MIN = 30;
export const REVIEW_NUDGE_MIN = 30;

export function checkAt(startedAt: string, lastConfirmedAt: string | null, firstMin: number): number {
  const first = lastConfirmedAt === null || lastConfirmedAt === startedAt;
  return Date.parse(lastConfirmedAt ?? startedAt) + (first ? firstMin : CHECK_EVERY_MIN) * MIN;
}

export type CheckState = "none" | "ask" | "stop";

export function checkState(at: number, now: number): CheckState {
  if (now < at) return "none";
  return now < at + CHECK_ANSWER_MIN * MIN ? "ask" : "stop";
}

export function breakEnd(startedAt: string, breakMin: number): number {
  return Date.parse(startedAt) + breakMin * MIN;
}

export type BreakState = "running" | "over" | "stop";

export function breakState(end: number, now: number): BreakState {
  if (now < end) return "running";
  return now < end + BREAK_GRACE_MIN * MIN ? "over" : "stop";
}

export function needsCheck(mode: string, phase: string | null): boolean {
  return (mode === "open" && phase === "work") || phase === "interrupted";
}
