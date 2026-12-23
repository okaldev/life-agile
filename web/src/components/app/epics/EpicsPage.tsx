// Epics: a big goal that groups tasks. Cards with progress; a click opens the epic in the detail panel. See openwiki/epics.md.
import { Check, Plus } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { EmptyState } from "../common";
import { usePanel } from "../DetailPanel";
import { COLORS, EpicForm, ProgressBar, useEpicSummaries, type Draft } from "./EpicDetail";

export default function EpicsPage() {
  const list = useEpicSummaries();
  const panel = usePanel();
  const [showDone, setShowDone] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const selected = panel.current?.kind === "epic" ? panel.current.id : null;
  const shown = (list ?? []).filter((e) => showDone || e.status === "open" || e.id === selected);
  const doneCount = (list ?? []).filter((e) => e.status === "done").length;

  return (
    <div className="mx-auto max-w-5xl space-y-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm text-muted-foreground">Görevleri büyük hedeflerde toplayın.</p>
        {doneCount > 0 && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch checked={showDone} onCheckedChange={setShowDone} /> Tamamlananlar ({doneCount})
          </label>
        )}
        <Button size="sm" className="ml-auto" onClick={() => setDraft({ title: "", description: "", color: COLORS[0] })}>
          <Plus className="size-4" /> Yeni epik
        </Button>
      </div>
      {list === null ? (
        <p className="text-sm text-muted-foreground">Yükleniyor…</p>
      ) : shown.length === 0 ? (
        <EmptyState title="Henüz epik yok.">
          <Button variant="outline" size="sm" onClick={() => setDraft({ title: "Ev taşıma", description: "", color: COLORS[0] })}>
            Örnek: Ev taşıma
          </Button>
        </EmptyState>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((e) => (
            <button
              key={e.id}
              onClick={() => panel.open({ kind: "epic", id: e.id })}
              className={cn(
                "w-full space-y-2 rounded-lg border bg-card p-3 text-left transition-colors hover:bg-accent/50",
                e.id === selected && "ring-2 ring-primary/60",
                e.status === "done" && "opacity-60",
              )}
              style={{ borderLeft: `3px solid ${e.color}` }}
            >
              <p className="flex items-center gap-2 text-sm font-medium">
                <span className="truncate">{e.title}</span>
                {e.status === "done" && <Check className="size-3.5 shrink-0 text-emerald-600" />}
              </p>
              {e.description && <p className="line-clamp-2 text-xs text-muted-foreground">{e.description}</p>}
              <ProgressBar e={e} />
            </button>
          ))}
        </div>
      )}
      <Dialog open={!!draft} onOpenChange={(o) => !o && setDraft(null)}>
        <DialogContent className="gap-0 p-0 sm:max-w-md" onOpenAutoFocus={(ev) => ev.preventDefault()}>
          {draft && (
            <EpicForm
              draft={draft}
              onClose={(saved) => {
                setDraft(null);
                if (saved && !draft.id) panel.open({ kind: "epic", id: saved.id });
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
