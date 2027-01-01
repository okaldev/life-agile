import { CalendarClock } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { fmt, shortDate, weekLabel } from "@/lib/dates";
import { useHolidays } from "@/lib/holidays";
import { useStore } from "@/lib/store";
import { sumSp, UserAvatar, fmtSp } from "../common";
import { GoalEditor } from "../SprintHeader";
import { useAvailability, availableDays } from "./EstimationStep";

export function StartStep() {
  const { state } = useStore();
  const planned = state.plannedSprint!;
  const [busy, setBusy] = useState(false);
  const tasks = Object.values(state.tasks).filter((t) => t.sprintId === planned.id && !t.cancelledAt);
  const avail = useAvailability(planned.startDate, planned.endDate);
  const holidays = useHolidays(planned.startDate, planned.endDate);
  const missing = tasks.filter((t) => t.sp == null).length;

  const savePlan = async () => {
    setBusy(true);
    try {
      await api.post("/api/planning/finish");
      window.location.href = "/board";
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-xl space-y-4">
      <div className="space-y-4 rounded-lg border p-4">
        <div>
          <h3 className="font-semibold">{weekLabel(planned)}</h3>
          <p className="text-sm text-muted-foreground">
            {shortDate(planned.startDate)} – {shortDate(planned.endDate)} · {tasks.length} görev · {fmtSp(sumSp(tasks))} Efor
          </p>
        </div>
        <GoalEditor sprint={planned} />
        <div className="divide-y rounded-md border">
          {state.users.map((u) => {
            const target = planned.members.find((m) => m.userId === u.id)?.targetSp ?? 0;
            const sp = sumSp(tasks, u.id);
            return (
              <div key={u.id} className="flex items-center gap-2 p-2.5 text-sm">
                <UserAvatar user={u} className="size-5" />
                <span className="font-medium">{u.name}</span>
                <span className="text-xs text-muted-foreground">{availableDays(avail, u.id, holidays)} gün</span>
                <span className="ml-auto tabular-nums">
                  {fmtSp(sp)} Efor planlandı · hedef {target}
                </span>
              </div>
            );
          })}
        </div>
        {missing > 0 && <p className="text-sm text-amber-600">{missing} görevin puanı yok. Yine de kaydedebilirsiniz.</p>}
        <p className="rounded-md bg-muted/60 p-3 text-sm">
          Plan <b>{fmt(planned.startDate, "d MMMM EEEE")} 00:00</b>'da kendiliğinden başlar.
          {state.activeSprint &&
            ` ${weekLabel(state.activeSprint)} o zamana kadar çalışmaya devam eder; devreden görevler board'da kalır, o arada bitenler ${weekLabel(state.activeSprint, "short")} haftasına sayılır.`}
        </p>
      </div>
      <Button size="lg" className="w-full" onClick={() => void savePlan()} disabled={busy}>
        <CalendarClock className="size-4" /> Planı kaydet
      </Button>
    </div>
  );
}
