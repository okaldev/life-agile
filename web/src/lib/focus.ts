import type { FocusLive, FocusPlanRound, FocusSession, TaskBlock } from "@shared/types.ts";
import { useEffect, useState } from "react";
import { getAppTimeZone } from "./dates";

const MIN = 60_000;

export function durationLabel(ms: number): string {
  const total = Math.max(0, Math.round(ms / MIN));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} dk`;
  if (m === 0) return `${h} sa`;
  return `${h} sa ${m} dk`;
}

export function clockLabel(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function liveWorkMs(live: FocusLive, now: number): number {
  return live.workMs + (live.phase === "work" ? Math.max(0, now - Date.parse(live.at)) : 0);
}

export function remainingMs(live: FocusLive, now: number): number | null {
  if (!live.blockEndsAt || live.phase !== "work") return null;
  return Date.parse(live.blockEndsAt) - now;
}

export function breakLeftMs(live: FocusLive, now: number): number | null {
  if (!live.breakEndsAt || live.phase !== "break") return null;
  return Date.parse(live.breakEndsAt) - now;
}

export function checkDue(live: FocusLive, now: number): boolean {
  return !!live.checkAt && Date.parse(live.checkAt) <= now;
}

export function planLabel(rounds: FocusPlanRound[]): string {
  if (rounds.length === 1) return `${rounds[0].workMin} dk`;
  const same = rounds.every((r, i) => r.workMin === rounds[0].workMin && (i === rounds.length - 1 || r.breakMin === rounds[0].breakMin));
  if (same) return `${rounds.length} × ${rounds[0].workMin}/${rounds[0].breakMin}`;
  return rounds.map((r) => (r.breakMin ? `${r.workMin}/${r.breakMin}` : `${r.workMin}`)).join(" · ");
}

export function phaseElapsedMs(live: FocusLive, now: number): number {
  return Math.max(0, now - Date.parse(live.phaseStartedAt));
}

export function useNow(ms = 1000, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms, active]);
  return now;
}

const timeFmt = () =>
  new Intl.DateTimeFormat("tr-TR", { timeZone: getAppTimeZone(), hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateFmt = () => new Intl.DateTimeFormat("en-CA", { timeZone: getAppTimeZone() });

export function localClock(iso: string): string {
  return timeFmt().format(new Date(iso));
}

export function localDate(iso: string): string {
  return dateFmt().format(new Date(iso));
}

export function sessionTaskIds(s: FocusSession): number[] {
  const ids = new Set(s.taskIds);
  for (const seg of s.segments) if (seg.taskId) ids.add(seg.taskId);
  return [...ids];
}

export interface StartRequest {
  taskIds?: number[];
  mode?: "open" | "timed";
  workMin?: number;
  rounds?: FocusPlanRound[];
  blockId?: number;
}

export type FocusUiRequest =
  | { kind: "start"; req: StartRequest }
  | { kind: "interrupt" }
  | { kind: "review" }
  | { kind: "switch" }
  | { kind: "next" }
  | { kind: "plan" }
  | { kind: "remind" };

type Listener = (r: FocusUiRequest) => void;
const listeners = new Set<Listener>();

export function openFocusUi(r: FocusUiRequest): void {
  for (const l of listeners) l(r);
}

export function partMinutes(b: Pick<TaskBlock, "date" | "endDate" | "startTime" | "endTime">): number | null {
  if (!b.startTime || !b.endTime || (b.endDate && b.endDate !== b.date)) return null;
  const [sh, sm] = b.startTime.split(":").map(Number);
  const [eh, em] = b.endTime.split(":").map(Number);
  const min = eh * 60 + em - (sh * 60 + sm);
  return min >= 1 && min <= 600 ? min : null;
}

export function partStart(taskId: number, b: TaskBlock): StartRequest {
  const min = partMinutes(b);
  return min ? { taskIds: [taskId], blockId: b.id, mode: "timed", workMin: min } : { taskIds: [taskId], blockId: b.id, mode: "open" };
}

export function openFocusStart(req: StartRequest = {}): void {
  openFocusUi({ kind: "start", req });
}

export function onFocusUi(l: Listener): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
