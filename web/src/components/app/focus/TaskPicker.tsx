import type { Task } from "@shared/types.ts";
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { useStore } from "@/lib/store";
import { CategoryDot, SpBadge } from "../common";

export function TaskPicker({ exclude = [], onPick }: { exclude?: number[]; onPick: (t: Task) => void }) {
  const { state } = useStore();
  const [q, setQ] = useState("");
  const candidates = useMemo(() => {
    const open = new Set([state.activeSprint?.id, state.plannedSprint?.id, null]);
    const me = state.me?.id;
    const needle = q.toLocaleLowerCase("tr");
    return Object.values(state.tasks)
      .filter((t) => t.status !== "done" && !t.cancelledAt && open.has(t.sprintId) && !exclude.includes(t.id))
      .filter((t) => t.title.toLocaleLowerCase("tr").includes(needle))
      .sort(
        (a, b) =>
          Number(!a.assigneeIds.includes(me ?? -1)) - Number(!b.assigneeIds.includes(me ?? -1)) ||
          Number(a.sprintId === null) - Number(b.sprintId === null) ||
          a.id - b.id,
      );
  }, [state.tasks, state.activeSprint, state.plannedSprint, state.me, q, exclude]);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
        <Input autoFocus placeholder="Görev ara…" value={q} onChange={(e) => setQ(e.target.value)} className="h-9 pl-8" />
      </div>
      <div className="thin-scroll max-h-56 space-y-0.5 overflow-y-auto">
        {candidates.length === 0 && <p className="p-2 text-sm text-muted-foreground">Görev bulunamadı.</p>}
        {candidates.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => onPick(t)}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
          >
            <CategoryDot category={state.categories.find((c) => c.id === t.categoryId)} />
            <span className="flex-1 truncate">{t.title}</span>
            {t.sprintId === null && <span className="text-xs text-muted-foreground">backlog</span>}
            <SpBadge sp={t.sp} />
          </button>
        ))}
      </div>
    </div>
  );
}
