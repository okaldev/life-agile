import type { FocusRange, FocusSegment, FocusSession } from "@shared/types.ts";
import { useEffect, useMemo, useState } from "react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api";
import { addDays, timeToMinutes } from "@/lib/dates";
import { durationLabel, localClock, localDate, useNow } from "@/lib/focus";
import { useStore } from "@/lib/store";
import { BREAK_CATEGORY_LABEL, INTERRUPT_LABEL } from "@/lib/strings";
import { cn } from "@/lib/utils";
import { useActivities } from "./FocusBreak";

const KIND_LABEL: Record<string, string> = { work: "Çalışma", break: "Ara", interruption: "Kesinti" };

const LOOK: Record<string, string> = {
  work: "bg-emerald-500",
  break: "border-l-[3px] border-dashed border-sky-500",
  interruption: "bg-amber-500",
};

interface Piece {
  key: string;
  date: string;
  from: number;
  to: number;
  seg: FocusSegment;
  session: FocusSession;
  end: string;
}

function minuteOf(iso: string): number {
  return timeToMinutes(localClock(iso));
}

function piecesOf(sessions: FocusSession[], now: number): Piece[] {
  const out: Piece[] = [];
  const nowIso = new Date(now).toISOString();
  for (const session of sessions)
    for (const seg of session.segments) {
      const end = seg.endedAt ?? nowIso;
      if (Date.parse(end) <= Date.parse(seg.startedAt)) continue;
      const first = localDate(seg.startedAt);
      const last = localDate(end);
      for (let d = first; d <= last; d = addDays(d, 1)) {
        const from = d === first ? minuteOf(seg.startedAt) : 0;
        const to = d === last ? minuteOf(end) : 24 * 60;
        if (to <= from) continue;
        out.push({ key: `${seg.id}@${d}`, date: d, from, to, seg, session, end });
      }
    }
  return out;
}

export function useMyFocusRange(from: string, to: string): FocusSession[] {
  const { state } = useStore();
  const [data, setData] = useState<FocusRange | null>(null);
  const version = state.versions["focus.changed"] ?? 0;
  useEffect(() => {
    void api.get<FocusRange>(`/api/focus/range?from=${from}&to=${to}`).then(setData);
  }, [from, to, version]);
  return data?.sessions ?? [];
}

function Details({ p, names }: { p: Piece; names: Record<number, string> }) {
  const { state } = useStore();
  const { seg, session } = p;
  const task = seg.taskId ? state.tasks[seg.taskId] : null;
  const ms = Date.parse(p.end) - Date.parse(seg.startedAt);
  const round = session.rounds.find((r) => r.id === seg.roundId);
  return (
    <div className="space-y-1.5 text-sm">
      <div className="flex items-baseline gap-2">
        <span className="font-medium">{KIND_LABEL[seg.kind]}</span>
        <span className="tabular-nums text-muted-foreground">
          {localClock(seg.startedAt)}–{seg.endedAt ? localClock(seg.endedAt) : "şimdi"}
        </span>
        <span className="ml-auto tabular-nums">{durationLabel(ms)}</span>
      </div>
      {seg.kind === "work" && <p className="truncate">{task?.title ?? <span className="text-muted-foreground">Görevsiz çalışma</span>}</p>}
      {seg.kind === "break" && seg.breakCategory && (
        <p>
          {BREAK_CATEGORY_LABEL[seg.breakCategory]}
          {seg.breakActivityId && names[seg.breakActivityId] ? `: ${names[seg.breakActivityId]}` : ""}
        </p>
      )}
      {seg.kind === "interruption" && seg.reason && <p>{INTERRUPT_LABEL[seg.reason]}</p>}
      {seg.note && <p className="text-muted-foreground">{seg.note}</p>}
      {seg.kind === "work" && round?.note && <p className="text-muted-foreground">Blok notu: {round.note}</p>}
      <a href="/zaman" className="block text-xs text-primary hover:underline">
        Zaman sayfasında aç
      </a>
    </div>
  );
}

export function FocusTrack({
  dates,
  columns,
  colWidth,
  hourPx,
}: {
  dates: string[];
  columns: number[];
  colWidth: string;
  hourPx: number;
}) {
  const { state } = useStore();
  const sessions = useMyFocusRange(dates[0], dates[dates.length - 1]);
  const live = state.me ? state.focus[state.me.id] : undefined;
  const now = useNow(30_000, !!live);
  const [activities] = useActivities();
  const names = useMemo(() => Object.fromEntries(activities.map((a) => [a.id, a.name])), [activities]);
  const pieces = useMemo(() => piecesOf(sessions, now), [sessions, now]);
  return (
    <>
      {pieces.map((p) => {
        const idx = columns.indexOf(dates.indexOf(p.date));
        if (idx < 0) return null;
        return (
          <Popover key={p.key}>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={`${KIND_LABEL[p.seg.kind]} ${localClock(p.seg.startedAt)}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="group absolute z-20 flex w-2.5 justify-center"
                style={{
                  top: (p.from / 60) * hourPx,
                  height: Math.max(((p.to - p.from) / 60) * hourPx, 2),
                  left: `calc(${colWidth} * ${idx + 1} - 14px)`,
                }}
              >
                <span className={cn("h-full w-1 rounded-sm group-hover:w-1.5", LOOK[p.seg.kind], !p.seg.endedAt && "animate-pulse")} />
              </button>
            </PopoverTrigger>
            <PopoverContent side="left" align="start" className="w-64">
              <Details p={p} names={names} />
            </PopoverContent>
          </Popover>
        );
      })}
    </>
  );
}
