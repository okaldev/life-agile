// Create / edit an ordinary daily activity ("Günlük iş"): always zero SP, excluded from busy hours and metrics.
// Supports reusable preset chips (like habits) and one-off free-text titles without creating a preset.
import type { MarkStatus } from "@shared/types.ts";
import { Coffee, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { useConfirm } from "../ConfirmDialog";
import { PanelDescription as DialogDescription, PanelFooter as DialogFooter, PanelHeader as DialogHeader, PanelTitle as DialogTitle } from "../DetailPanel";
import { MarkProp, PeopleProp, WhenProp } from "../ItemFields";
import { WorkspacePill } from "../TaskView";
import { MarkBanner } from "./CalendarDialogs";

export interface OrdinaryDraft {
  id?: number;
  title?: string;
  note?: string;
  date: string;
  endDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  attendeeIds?: number[];
  status?: MarkStatus;
}

export function OrdinaryForm({ draft, onClose }: { draft: OrdinaryDraft; onClose: () => void }) {
  const { state } = useStore();
  const ask = useConfirm();
  const [d, setD] = useState({
    title: draft.title ?? "",
    note: draft.note ?? "",
    date: draft.date,
    endDate: draft.endDate ?? null,
    startTime: draft.startTime ?? null,
    endTime: draft.endTime ?? null,
    attendeeIds: draft.attendeeIds ?? (state.me ? [state.me.id] : []),
    status: draft.status ?? ("done" as MarkStatus),
    groupId: state.activeGroupId ?? state.groups[0]?.id ?? null,
  });
  const [addingPreset, setAddingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<typeof d>) => setD((x) => ({ ...x, ...p }));
  const editing = !!draft.id;
  const valid = d.title.trim().length > 0 && d.attendeeIds.length > 0;

  const quickMark = async (status: MarkStatus) => {
    set({ status });
    if (draft.id) await api.patch(`/api/calendar-events/${draft.id}`, { status });
  };

  const addPreset = async () => {
    const name = presetName.trim();
    if (!name) return;
    await api.post("/api/ordinary-presets", { name });
    set({ title: name });
    setPresetName("");
    setAddingPreset(false);
  };

  const removePreset = async (id: number, name: string) => {
    if (!(await ask({ title: `"${name}" sabiti silinsin mi?`, description: "Geçmiş kayıtlar kalır." }))) return;
    await api.del(`/api/ordinary-presets/${id}`);
  };

  const save = async (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    try {
      const endDate = d.endDate && d.endDate > d.date ? d.endDate : null;
      const body = {
        title: d.title.trim(),
        note: d.note,
        kind: "other",
        ordinary: true,
        date: d.date,
        endDate,
        startTime: d.startTime,
        endTime: d.startTime ? d.endTime : null,
        attendeeIds: d.attendeeIds,
        status: d.status,
        sp: null,
        ...(!editing ? { groupId: d.groupId } : {}),
      };
      if (editing) await api.patch(`/api/calendar-events/${draft.id}`, body);
      else await api.post("/api/calendar-events", body);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!(await ask({ title: "Günlük iş silinsin mi?", destructive: true, confirmText: "Sil" }))) return;
    await api.del(`/api/calendar-events/${draft.id}`);
    onClose();
  };

  return (
    <form onSubmit={save}>
      <DialogHeader className="space-y-1 border-b p-4 pr-12">
        <DialogTitle className="flex items-center gap-2 text-base">
          <Coffee className="size-4 text-slate-500" /> {editing ? "Günlük iş" : "Günlük iş ekle"}
        </DialogTitle>
        <DialogDescription>eforu yoktur, meşgul saatlere ve analizlere katılmaz.</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 p-4">
        {editing && d.status === "planned" && (
          <MarkBanner label="Bu kayıt" date={d.date} startTime={d.startTime} endTime={d.endTime} onMark={(s) => void quickMark(s)} />
        )}

        {/* Reusable presets (chips) + inline add */}
        <div className="space-y-2">
          <Label>Sabitler</Label>
          <div className="flex flex-wrap gap-1.5">
            {state.ordinaryPresets.map((p) => (
              <span
                key={p.id}
                className={cn(
                  "group inline-flex items-center rounded-md border text-sm",
                  d.title === p.name ? "border-foreground bg-accent font-medium" : "hover:bg-accent",
                )}
              >
                <button type="button" onClick={() => set({ title: p.name })} className="px-2.5 py-1">
                  {p.name}
                </button>
                <button
                  type="button"
                  onClick={() => void removePreset(p.id, p.name)}
                  aria-label={`${p.name} sabitini sil`}
                  className="pr-1.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:text-destructive"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
            {!addingPreset && (
              <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => setAddingPreset(true)}>
                <Plus className="size-3.5" /> Sabit ekle
              </Button>
            )}
          </div>
          {addingPreset && (
            <div className="flex gap-1.5">
              <Input
                autoFocus
                placeholder="Örn. Kahve molası, Alışveriş…"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void addPreset();
                  } else if (e.key === "Escape") {
                    setAddingPreset(false);
                    setPresetName("");
                  }
                }}
                className="h-8"
              />
              <Button type="button" size="sm" className="h-8" disabled={!presetName.trim()} onClick={() => void addPreset()}>
                Ekle
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8"
                onClick={() => {
                  setAddingPreset(false);
                  setPresetName("");
                }}
              >
                Vazgeç
              </Button>
            </div>
          )}
        </div>

        {/* Free-text title for one-off activities (does not create a preset) */}
        <div className="space-y-1.5">
          <Label htmlFor="ordinary-title">Başlık (tek seferlik de yazabilirsin)</Label>
          <Input
            id="ordinary-title"
            autoFocus={!editing}
            placeholder="Örn. Yemek hazırlama, kargo bekleme…"
            value={d.title}
            onChange={(e) => set({ title: e.target.value })}
          />
        </div>

        {/* Shared fields: Zaman, Kişiler, Durum (no Efor) */}
        <div className="flex flex-wrap gap-1.5">
          <WhenProp
            value={{ date: d.date, endDate: d.endDate, startTime: d.startTime, endTime: d.endTime }}
            onChange={(p) => set({ ...p, date: p.date ?? d.date } as Partial<typeof d>)}
          />
          <PeopleProp ids={d.attendeeIds} onChange={(attendeeIds) => set({ attendeeIds })} />
          <MarkProp status={d.status} onChange={(status) => (editing ? void quickMark(status) : set({ status }))} />
          {!editing && <WorkspacePill value={d.groupId} onSelect={(groupId) => set({ groupId })} />}
        </div>

        <Textarea
          placeholder="Not ekle…"
          rows={2}
          value={d.note}
          onChange={(e) => set({ note: e.target.value })}
          className="resize-none border-dashed shadow-none"
        />
      </div>
      <DialogFooter className="flex-row border-t p-4">
        {editing && (
          <Button type="button" variant="ghost" size="icon" className="mr-auto text-destructive" onClick={() => void remove()} aria-label="Sil">
            <Trash2 className="size-4" />
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={onClose}>
          Vazgeç
        </Button>
        <Button type="submit" disabled={!valid || busy}>
          {editing ? "Kaydet" : "Ekle"}
        </Button>
      </DialogFooter>
    </form>
  );
}
